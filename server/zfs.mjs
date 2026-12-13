// ZFS Master integration for Unraid:
//   - Zero-cost live ARC & kernel pool telemetry from /host/proc/spl/kstat/zfs & /host/emhttp/disks.ini
//   - Automatic ZFS Master plugin config discovery (/boot/config/plugins/zfs.master/zfs.master.cfg)
//   - Batched, cached, spin-down-friendly native zpool/zfs reads & allowlisted actions over saved Host SSH
import fs from 'node:fs/promises';
import path from 'node:path';
import { p } from './config.mjs';
import { HttpError, num, parseIni, readText } from './util.mjs';
import { execSavedSsh, hasSavedSshCredentials } from './ssh.mjs';

const POOL_RE = /^[a-zA-Z][a-zA-Z0-9_.:-]{0,63}$/;
const DATASET_RE = /^[a-zA-Z][a-zA-Z0-9_.:/ -]{0,255}$/;
const SNAP_SHORT_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;
const QUOTA_RE = /^(?:none|\d+(?:\.\d+)?[KMGTPE]?)$/i;
const MOUNTPOINT_RE = /^(?:none|legacy|\/mnt\/[a-zA-Z0-9_./-]{1,200})$/;

const ALLOWED_COMPRESS = new Set(['on', 'off', 'lz4', 'zstd', 'zstd-fast', 'gzip', 'lzjb', 'zle']);
const ALLOWED_RECORDSIZE = new Set(['4K', '8K', '16K', '32K', '64K', '128K', '256K', '512K', '1M']);
const ALLOWED_ON_OFF = new Set(['on', 'off']);
const DOCKER_HASH_BASENAME_RE = /^[a-f0-9]{64}(?:-init)?$/i;

const CACHE_TTL_MS = 60_000;
const KB = 1024;

let zfsCache = { at: 0, data: null };
let zfsInflight = null;

export function invalidateZfsCache() {
  zfsCache = { at: 0, data: null };
}

const shQuote = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;

export function validatePoolName(name) {
  const s = String(name ?? '').trim();
  if (!POOL_RE.test(s) || s.includes('..')) {
    throw new HttpError(400, 'Invalid ZFS pool name');
  }
  return s;
}

export function validateDatasetName(name, { requireChild = false } = {}) {
  const s = String(name ?? '').trim();
  if (
    !DATASET_RE.test(s) ||
    s.startsWith('/') ||
    s.endsWith('/') ||
    s.includes('//') ||
    s.includes('..') ||
    s.includes('@') ||
    s.includes('#')
  ) {
    throw new HttpError(400, 'Invalid ZFS dataset name');
  }
  const parts = s.split('/');
  if (!POOL_RE.test(parts[0])) throw new HttpError(400, 'Invalid ZFS pool prefix in dataset name');
  if (parts.some((seg) => !seg || seg !== seg.trim())) {
    throw new HttpError(400, 'Invalid ZFS dataset segment');
  }
  if (requireChild && parts.length < 2) {
    throw new HttpError(400, 'Cannot run this action on a root pool — specify a child dataset');
  }
  return s;
}

export function validateSnapshotFullName(fullName) {
  const s = String(fullName ?? '').trim();
  const at = s.indexOf('@');
  if (at <= 0 || at !== s.lastIndexOf('@')) {
    throw new HttpError(400, 'Snapshot name must be in dataset@snapshot format');
  }
  const dataset = validateDatasetName(s.slice(0, at));
  const snap = validateSnapShortName(s.slice(at + 1));
  return `${dataset}@${snap}`;
}

export function validateSnapShortName(name) {
  const s = String(name ?? '').trim();
  if (!SNAP_SHORT_RE.test(s) || s.includes('..')) {
    throw new HttpError(
      400,
      'Snapshot name must start with a letter or digit and use only letters, digits, dots, dashes, colons or underscores',
    );
  }
  return s;
}

function defaultSnapshotName(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
}

/* ----------------------------------------------------------------- Parsers */
export function parseArcStats(text) {
  if (!text) return null;
  const kv = {};
  for (const line of String(text).split('\n')) {
    const m = line.match(/^(\S+)\s+\d+\s+(\d+)/);
    if (m) kv[m[1]] = Number(m[2]);
  }
  if (kv.size === undefined && kv.hits === undefined) return null;
  const hits = kv.hits ?? 0;
  const misses = kv.misses ?? 0;
  const total = hits + misses;
  const hitRatioPct = total > 0 ? Math.round((hits / total) * 1000) / 10 : 0;
  const l2Hits = kv.l2_hits ?? 0;
  const l2Misses = kv.l2_misses ?? 0;
  const l2Total = l2Hits + l2Misses;
  const l2HitRatioPct = l2Total > 0 ? Math.round((l2Hits / l2Total) * 1000) / 10 : 0;
  return {
    sizeBytes: kv.size ?? 0,
    targetBytes: kv.c ?? 0,
    minBytes: kv.c_min ?? 0,
    maxBytes: kv.c_max ?? 0,
    mfuBytes: kv.mfu_size ?? 0,
    mruBytes: kv.mru_size ?? 0,
    hits,
    misses,
    hitRatioPct,
    demandHits: (kv.demand_data_hits ?? 0) + (kv.demand_metadata_hits ?? 0),
    demandMisses: (kv.demand_data_misses ?? 0) + (kv.demand_metadata_misses ?? 0),
    prefetchHits: (kv.prefetch_data_hits ?? 0) + (kv.prefetch_metadata_hits ?? 0),
    prefetchMisses: (kv.prefetch_data_misses ?? 0) + (kv.prefetch_metadata_misses ?? 0),
    l2SizeBytes: kv.l2_size ?? 0,
    l2Hits,
    l2Misses,
    l2HitRatioPct,
  };
}

export function parseZfsMasterConfig(text) {
  if (!text) {
    return { installed: false, exclusionPattern: '', snapshotPattern: '', destructiveMode: false };
  }
  const ini = parseIni(text);
  const flat = ini.default ?? ini;
  return {
    installed: true,
    exclusionPattern: String(
      flat.datasets_exclusion ?? flat.exclusion_pattern ?? flat.EXCLUSION_PATTERN ?? '',
    ).trim(),
    snapshotPattern: String(
      flat.default_snapshot_pattern ?? flat.snapshot_pattern ?? flat.SNAPSHOT_PATTERN ?? '',
    ).trim(),
    destructiveMode: /^(yes|true|1)$/i.test(
      String(flat.destructive_mode ?? flat.DESTRUCTIVE_MODE ?? ''),
    ),
  };
}

export function parseZpoolList(text) {
  const pools = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const cols = trimmed.split('\t');
    if (cols.length < 8) continue;
    const [name, size, alloc, free, frag, cap, dedup, health] = cols;
    const sizeBytes = num(size, 0);
    const allocBytes = num(alloc, 0);
    const freeBytes = num(free, 0);
    const fragPct = frag === '-' ? null : num(frag.replace(/%$/, ''), null);
    const capPct = cap === '-' ? (sizeBytes > 0 ? Math.round((allocBytes / sizeBytes) * 100) : 0) : num(cap.replace(/%$/, ''), 0);
    const dedupNum = dedup === '-' ? 1 : num(dedup.replace(/x$/i, ''), 1);
    pools.push({
      name,
      sizeBytes,
      allocBytes,
      freeBytes,
      fragPct,
      capPct,
      dedup: dedupNum,
      health: String(health || 'UNKNOWN').toUpperCase(),
    });
  }
  return pools;
}

export function parseZpoolStatus(text) {
  const byPool = new Map();
  const blocks = String(text ?? '')
    .split(/(?=^\s*pool:\s+)/m)
    .map((b) => b.trim())
    .filter((b) => /^pool:\s+/.test(b));

  for (const block of blocks) {
    const lines = block.split(/\r?\n/);
    const name = lines[0].replace(/^pool:\s+/, '').trim();
    let state = 'UNKNOWN';
    let scanRaw = '';
    let statusMsg = '';
    let actionMsg = '';
    let errorsMsg = '';
    let section = '';
    const vdevs = [];
    let inConfigTable = false;
    let baseIndent = -1;

    for (let i = 1; i < lines.length; i++) {
      const raw = lines[i];
      const trimmed = raw.trim();
      let m;
      if ((m = raw.match(/^\s*state:\s*(.+)$/))) {
        state = m[1].trim().toUpperCase();
        section = 'state';
        inConfigTable = false;
      } else if ((m = raw.match(/^\s*status:\s*(.*)$/))) {
        statusMsg = m[1].trim();
        section = 'status';
        inConfigTable = false;
      } else if ((m = raw.match(/^\s*action:\s*(.*)$/))) {
        actionMsg = m[1].trim();
        section = 'action';
        inConfigTable = false;
      } else if ((m = raw.match(/^\s*scan:\s*(.*)$/))) {
        scanRaw = m[1].trim();
        section = 'scan';
        inConfigTable = false;
      } else if (/^\s*config:\s*$/.test(raw)) {
        section = 'config';
        inConfigTable = false;
      } else if ((m = raw.match(/^\s*errors:\s*(.*)$/))) {
        errorsMsg = m[1].trim();
        section = 'errors';
        inConfigTable = false;
      } else if (section === 'scan' && trimmed && !/^\w+:/.test(trimmed)) {
        scanRaw += ` ${trimmed}`;
      } else if (section === 'status' && trimmed && !/^\w+:/.test(trimmed)) {
        statusMsg += ` ${trimmed}`;
      } else if (section === 'action' && trimmed && !/^\w+:/.test(trimmed)) {
        actionMsg += ` ${trimmed}`;
      } else if (section === 'config') {
        if (/^\s*NAME\s+STATE\s+READ\s+WRITE\s+CKSUM/i.test(raw)) {
          inConfigTable = true;
          continue;
        }
        if (!inConfigTable || !trimmed) continue;
        // Stop on extra sections like "logs", "cache", "spares" — keep them as header vdev entries!
        const expanded = raw.replace(/\t/g, '        ');
        const indent = expanded.length - expanded.trimStart().length;
        const rowMatch = trimmed.match(/^(\S+)\s+(ONLINE|DEGRADED|FAULTED|OFFLINE|UNAVAIL|REMOVED|AVAIL|INUSE|SPLIT)\s+(\d+)\s+(\d+)\s+(\d+)(?:\s+(.*))?$/);
        if (rowMatch) {
          if (baseIndent < 0) baseIndent = indent;
          const depth = Math.max(0, Math.round((indent - baseIndent) / 2));
          const vName = rowMatch[1];
          const isGroup =
            depth === 0 ||
            /^(?:mirror|raidz\d?|draid\d?|replacing|spare|special|dedup|logs|cache)(?:-\d+)?$/i.test(vName);
          vdevs.push({
            name: vName,
            state: rowMatch[2],
            read: Number(rowMatch[3]),
            write: Number(rowMatch[4]),
            cksum: Number(rowMatch[5]),
            note: (rowMatch[6] ?? '').trim(),
            depth,
            isGroup,
          });
        } else if (/^(logs|cache|spares|special|dedup)$/i.test(trimmed)) {
          vdevs.push({
            name: trimmed,
            state: '',
            read: 0,
            write: 0,
            cksum: 0,
            note: '',
            depth: 1,
            isGroup: true,
          });
        }
      }
    }

    const scanState = /scrub in progress/i.test(scanRaw)
      ? 'scrubbing'
      : /resilver in progress/i.test(scanRaw)
        ? 'resilvering'
        : /scrub paused/i.test(scanRaw)
          ? 'paused'
          : /scrub canceled/i.test(scanRaw)
            ? 'canceled'
            : /scrub repaired|resilvered/i.test(scanRaw)
              ? 'completed'
              : 'idle';
    const pctMatch = scanRaw.match(/(\d+(?:\.\d+)?)%\s+done/i);
    const errMatch = scanRaw.match(/with\s+(\d+)\s+errors?/i);
    const dateMatch = scanRaw.match(/on\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+[\d:]+\s+\d{4})/);
    const repairedMatch = scanRaw.match(/(?:scrub repaired|resilvered)\s+([^\s]+(?:\s+[KMGTPE]?B)?)/i);

    const leafVdevs = vdevs.filter((v) => !v.isGroup);
    const errSource = leafVdevs.length > 0 ? leafVdevs : vdevs.slice(0, 1);
    const readErrors = errSource.reduce((acc, v) => acc + v.read, 0);
    const writeErrors = errSource.reduce((acc, v) => acc + v.write, 0);
    const cksumErrors = errSource.reduce((acc, v) => acc + v.cksum, 0);

    byPool.set(name, {
      name,
      state,
      status: statusMsg || null,
      action: actionMsg || null,
      errors: errorsMsg || 'No known data errors',
      readErrors,
      writeErrors,
      cksumErrors,
      scan: {
        raw: scanRaw || 'No scrub recorded',
        state: scanState,
        progressPct: pctMatch ? Number(pctMatch[1]) : null,
        errors: errMatch ? Number(errMatch[1]) : 0,
        lastDate: dateMatch ? dateMatch[1] : null,
        repaired: repairedMatch ? repairedMatch[1] : null,
      },
      vdevs,
    });
  }
  return byPool;
}

function buildExclusionMatcher(pattern) {
  if (!pattern) return null;
  try {
    return new RegExp(pattern);
  } catch {
    return null;
  }
}

export function parseZfsDatasets(text, exclusionPattern = '') {
  const re = buildExclusionMatcher(exclusionPattern);
  const datasets = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const cols = trimmed.split('\t');
    if (cols.length < 10) continue;
    const [
      name,
      type,
      used,
      avail,
      refer,
      mountpoint,
      compressratio,
      compression,
      quota,
      readonly,
      atime = 'on',
      recordsize = '',
      encryption = 'off',
      keystatus = '-',
      origin = '-',
    ] = cols;
    const parts = name.split('/');
    const pool = parts[0];
    const base = parts[parts.length - 1];
    const parent = parts.length > 1 ? parts.slice(0, -1).join('/') : null;
    const isDockerLayer =
      DOCKER_HASH_BASENAME_RE.test(base) ||
      parts.some((seg) => /^(?:docker-)?overlay\d?$/i.test(seg)) ||
      (origin !== '-' && DOCKER_HASH_BASENAME_RE.test(base));
    const excluded = Boolean(isDockerLayer || (re && re.test(name)));
    datasets.push({
      name,
      pool,
      parent,
      depth: parts.length - 1,
      type: type === 'volume' ? 'volume' : 'filesystem',
      usedBytes: num(used, 0),
      availBytes: num(avail, 0),
      referBytes: num(refer, 0),
      mountpoint: mountpoint && mountpoint !== '-' ? mountpoint : null,
      compressRatio: num(String(compressratio ?? '1').replace(/x$/i, ''), 1),
      compression: compression || 'off',
      quotaBytes: quota && quota !== '-' && quota !== 'none' && quota !== '0' ? num(quota, 0) : 0,
      readonly: readonly === 'on',
      atime: atime === 'on',
      recordsizeBytes: num(recordsize, 0),
      encryption: encryption && encryption !== '-' && encryption !== 'off' ? encryption : null,
      keystatus: keystatus && keystatus !== '-' ? keystatus : null,
      origin: origin && origin !== '-' ? origin : null,
      snapshotCount: 0,
      snapshotsUsedBytes: 0,
      excluded,
    });
  }
  return datasets;
}

export function parseZfsSnapshots(text) {
  const snapshots = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const cols = trimmed.split('\t');
    if (cols.length < 4) continue;
    const [fullName, used, refer, creation] = cols;
    const at = fullName.indexOf('@');
    if (at <= 0) continue;
    const sec = num(creation, 0);
    snapshots.push({
      fullName,
      dataset: fullName.slice(0, at),
      name: fullName.slice(at + 1),
      usedBytes: num(used, 0),
      referBytes: num(refer, 0),
      createdAt: sec > 0 ? new Date(sec * 1000).toISOString() : null,
    });
  }
  snapshots.sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')));
  return snapshots;
}

/* ----------------------------------------------------- Kernel /proc Reader */
async function readProcZfs() {
  const zfsProcDir = p.proc('spl', 'kstat', 'zfs');
  const [arcRaw, cfgRaw, disksRaw, entries] = await Promise.all([
    readText(path.join(zfsProcDir, 'arcstats')),
    readText(p.boot('plugins', 'zfs.master', 'zfs.master.cfg')),
    readText(p.emhttp('disks.ini')),
    fs.readdir(zfsProcDir, { withFileTypes: true }).catch(() => []),
  ]);

  const arc = parseArcStats(arcRaw);
  const pluginConfig = parseZfsMasterConfig(cfgRaw);

  // Correlate Unraid pool capacity from disks.ini for zero-SSH pool overview
  const disksIni = parseIni(disksRaw ?? '');
  const emhttpPools = new Map();
  for (const [key, d] of Object.entries(disksIni)) {
    if (!d || typeof d !== 'object') continue;
    if (!/zfs/i.test(String(d.fsType ?? ''))) continue;
    // Pool members in Unraid disks.ini are named <pool>, <pool>2, <pool>3...
    const poolName = String(d.name ?? key).replace(/\d+$/, '') || key;
    const prev = emhttpPools.get(poolName) ?? {
      sizeBytes: 0,
      usedBytes: 0,
      freeBytes: 0,
      devices: 0,
      errors: 0,
    };
    const fsSize = num(d.fsSize, 0) * KB;
    const fsFree = num(d.fsFree, 0) * KB;
    if (fsSize > prev.sizeBytes) {
      prev.sizeBytes = fsSize;
      prev.freeBytes = fsFree;
      prev.usedBytes = Math.max(0, fsSize - fsFree);
    }
    prev.devices += 1;
    prev.errors += num(d.numErrors, 0);
    emhttpPools.set(poolName, prev);
  }

  const procPools = [];
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const st = (await readText(path.join(zfsProcDir, ent.name, 'state')))?.trim();
    if (!st) continue;
    const em = emhttpPools.get(ent.name);
    const sizeBytes = em?.sizeBytes ?? 0;
    const allocBytes = em?.usedBytes ?? 0;
    const freeBytes = em?.freeBytes ?? 0;
    procPools.push({
      name: ent.name,
      sizeBytes,
      allocBytes,
      freeBytes,
      fragPct: null,
      capPct: sizeBytes > 0 ? Math.round((allocBytes / sizeBytes) * 100) : 0,
      dedup: 1,
      health: st.toUpperCase(),
      status: null,
      action: null,
      errors: 'Connect SSH for full scrub & vdev diagnostics',
      readErrors: em?.errors ?? 0,
      writeErrors: 0,
      cksumErrors: 0,
      scan: null,
      vdevs: [],
      datasetCount: 0,
      snapshotCount: 0,
    });
  }

  // If /proc/spl/kstat/zfs had no pool subdirs (e.g. non-Linux test fixture), include disks.ini zfs pools
  if (procPools.length === 0 && emhttpPools.size > 0) {
    for (const [name, em] of emhttpPools) {
      procPools.push({
        name,
        sizeBytes: em.sizeBytes,
        allocBytes: em.usedBytes,
        freeBytes: em.freeBytes,
        fragPct: null,
        capPct: em.sizeBytes > 0 ? Math.round((em.usedBytes / em.sizeBytes) * 100) : 0,
        dedup: 1,
        health: 'ONLINE',
        status: null,
        action: null,
        errors: 'Connect SSH for full scrub & vdev diagnostics',
        readErrors: em.errors,
        writeErrors: 0,
        cksumErrors: 0,
        scan: null,
        vdevs: [],
        datasetCount: 0,
        snapshotCount: 0,
      });
    }
  }

  procPools.sort((a, b) => a.name.localeCompare(b.name));
  return { arc, pools: procPools, pluginConfig };
}

/* ----------------------------------------------------- Batched SSH Fetch */
const MARK_LIST = '===HALO_ZPOOL_LIST===';
const MARK_STATUS = '===HALO_ZPOOL_STATUS===';
const MARK_DATASETS = '===HALO_ZFS_DATASETS===';
const MARK_SNAPSHOTS = '===HALO_ZFS_SNAPSHOTS===';

const BATCH_ZFS_CMD = [
  'if ! command -v zpool >/dev/null 2>&1; then echo "===HALO_NO_ZFS==="; exit 0; fi',
  `printf '${MARK_LIST}\\n'`,
  'zpool list -Hp -o name,size,alloc,free,frag,cap,dedup,health 2>/dev/null || true',
  `printf '${MARK_STATUS}\\n'`,
  'zpool status -p 2>/dev/null || true',
  `printf '${MARK_DATASETS}\\n'`,
  'zfs list -Hp -t filesystem,volume -o name,type,used,avail,refer,mountpoint,compressratio,compression,quota,readonly,atime,recordsize,encryption,keystatus,origin 2>/dev/null || true',
  `printf '${MARK_SNAPSHOTS}\\n'`,
  'zfs list -Hp -t snapshot -o name,used,refer,creation 2>/dev/null || true',
].join('\n');

function extractSection(stdout, startMark, nextMark) {
  const s = stdout.indexOf(startMark);
  if (s < 0) return '';
  const bodyStart = s + startMark.length;
  const e = nextMark ? stdout.indexOf(nextMark, bodyStart) : stdout.length;
  return (e < 0 ? stdout.slice(bodyStart) : stdout.slice(bodyStart, e)).trim();
}

export function parseBatchedZfsOutput(stdout, exclusionPattern = '') {
  if (stdout.includes('===HALO_NO_ZFS===')) {
    return { zfsInstalled: false, pools: [], datasets: [], snapshots: [] };
  }
  const listRaw = extractSection(stdout, MARK_LIST, MARK_STATUS);
  const statusRaw = extractSection(stdout, MARK_STATUS, MARK_DATASETS);
  const datasetsRaw = extractSection(stdout, MARK_DATASETS, MARK_SNAPSHOTS);
  const snapsRaw = extractSection(stdout, MARK_SNAPSHOTS, null);

  const listPools = parseZpoolList(listRaw);
  const statusByPool = parseZpoolStatus(statusRaw);
  const datasets = parseZfsDatasets(datasetsRaw, exclusionPattern);
  const snapshots = parseZfsSnapshots(snapsRaw);

  const dsByName = new Map(datasets.map((d) => [d.name, d]));
  const snapsByPool = new Map();
  for (const sn of snapshots) {
    const ds = dsByName.get(sn.dataset);
    if (ds) {
      ds.snapshotCount += 1;
      ds.snapshotsUsedBytes += sn.usedBytes;
    }
    const pool = sn.dataset.split('/')[0];
    snapsByPool.set(pool, (snapsByPool.get(pool) ?? 0) + 1);
  }

  const dsCountByPool = new Map();
  for (const d of datasets) {
    if (!d.excluded) dsCountByPool.set(d.pool, (dsCountByPool.get(d.pool) ?? 0) + 1);
  }

  const pools = listPools.map((pl) => {
    const st = statusByPool.get(pl.name);
    return {
      ...pl,
      status: st?.status ?? null,
      action: st?.action ?? null,
      errors: st?.errors ?? 'No known data errors',
      readErrors: st?.readErrors ?? 0,
      writeErrors: st?.writeErrors ?? 0,
      cksumErrors: st?.cksumErrors ?? 0,
      scan: st?.scan ?? null,
      vdevs: st?.vdevs ?? [],
      datasetCount: dsCountByPool.get(pl.name) ?? 0,
      snapshotCount: snapsByPool.get(pl.name) ?? 0,
    };
  });

  return { zfsInstalled: true, pools, datasets, snapshots };
}

async function fetchFullViaSsh(pluginConfig) {
  const res = await execSavedSsh(BATCH_ZFS_CMD, { timeoutMs: 25_000 });
  const parsed = parseBatchedZfsOutput(res.stdout ?? '', pluginConfig?.exclusionPattern ?? '');
  const now = Date.now();
  const payload = { ...parsed, fetchedAt: new Date(now).toISOString() };
  zfsCache = { at: now, data: payload };
  return payload;
}

/* ----------------------------------------------------------- Public Read API */
// Zero-SSH Dashboard endpoint: reads live /proc ARC + kernel pool state and merges any cached SSH dataset/scrub stats.
export async function getZfsSummary() {
  const [proc, sshConfigured] = await Promise.all([readProcZfs(), hasSavedSshCredentials()]);
  const cached = zfsCache.data;
  const pools = cached?.pools?.length ? cached.pools : proc.pools;
  const visibleDatasets = cached ? cached.datasets.filter((d) => !d.excluded).length : 0;
  return {
    mode: cached ? 'ssh-cached' : 'proc',
    sshConfigured,
    hasZfs: Boolean(proc.arc || pools.length > 0),
    fetchedAt: cached?.fetchedAt ?? null,
    arc: proc.arc,
    pools: pools.map((pl) => ({
      name: pl.name,
      sizeBytes: pl.sizeBytes,
      allocBytes: pl.allocBytes,
      freeBytes: pl.freeBytes,
      fragPct: pl.fragPct,
      capPct: pl.capPct,
      dedup: pl.dedup,
      health: pl.health,
      readErrors: pl.readErrors ?? 0,
      writeErrors: pl.writeErrors ?? 0,
      cksumErrors: pl.cksumErrors ?? 0,
      scan: pl.scan ?? null,
      datasetCount: pl.datasetCount ?? 0,
      snapshotCount: pl.snapshotCount ?? 0,
    })),
    datasetCount: visibleDatasets,
    snapshotCount: cached?.snapshots?.length ?? 0,
    pluginInstalled: proc.pluginConfig.installed,
  };
}

export async function getZfsOverview({ refresh = false } = {}) {
  const [proc, sshConfigured] = await Promise.all([readProcZfs(), hasSavedSshCredentials()]);
  if (!sshConfigured) {
    return {
      mode: 'proc',
      sshConfigured: false,
      zfsInstalled: Boolean(proc.arc || proc.pools.length > 0),
      fetchedAt: null,
      error: null,
      arc: proc.arc,
      pools: proc.pools,
      datasets: [],
      snapshots: [],
      pluginConfig: proc.pluginConfig,
    };
  }

  const now = Date.now();
  if (!refresh && zfsCache.data && now - zfsCache.at < CACHE_TTL_MS) {
    return {
      mode: 'ssh',
      sshConfigured: true,
      error: null,
      arc: proc.arc,
      pluginConfig: proc.pluginConfig,
      ...zfsCache.data,
    };
  }

  try {
    if (!zfsInflight) {
      zfsInflight = fetchFullViaSsh(proc.pluginConfig).finally(() => {
        zfsInflight = null;
      });
    }
    const data = await zfsInflight;
    return {
      mode: 'ssh',
      sshConfigured: true,
      error: null,
      arc: proc.arc,
      pluginConfig: proc.pluginConfig,
      ...data,
    };
  } catch (err) {
    return {
      mode: zfsCache.data ? 'ssh-cached' : 'proc',
      sshConfigured: true,
      zfsInstalled: Boolean(proc.arc || proc.pools.length > 0),
      fetchedAt: zfsCache.data?.fetchedAt ?? null,
      error: err.message,
      arc: proc.arc,
      pools: zfsCache.data?.pools ?? proc.pools,
      datasets: zfsCache.data?.datasets ?? [],
      snapshots: zfsCache.data?.snapshots ?? [],
      pluginConfig: proc.pluginConfig,
    };
  }
}

/* ------------------------------------------------------------- SSH Actions */
async function runZfsCmd(cmd, errorPrefix, timeoutMs = 30_000) {
  const res = await execSavedSsh(cmd, { timeoutMs });
  if (res.code !== 0) {
    const detail = (res.stderr || res.stdout || 'command failed').trim();
    throw new HttpError(502, `${errorPrefix}: ${detail}`);
  }
  invalidateZfsCache();
  return (res.stdout + res.stderr).trim();
}

export async function poolAction(pool, action) {
  const cleanPool = validatePoolName(pool);
  const qPool = shQuote(cleanPool);
  const map = {
    scrub: [`zpool scrub ${qPool}`, `Started scrub on ${cleanPool}`],
    'scrub-pause': [`zpool scrub -p ${qPool}`, `Paused scrub on ${cleanPool}`],
    'scrub-stop': [`zpool scrub -s ${qPool}`, `Stopped scrub on ${cleanPool}`],
    trim: [`zpool trim ${qPool}`, `Started trim on ${cleanPool}`],
    'trim-stop': [`zpool trim -s ${qPool}`, `Stopped trim on ${cleanPool}`],
  };
  const entry = map[action];
  if (!entry) throw new HttpError(400, `Unknown ZFS pool action: ${action}`);
  const output = await runZfsCmd(`${entry[0]} 2>&1`, `zpool ${action} failed`);
  return { ok: true, message: entry[1], output };
}

export async function createSnapshot(input = {}) {
  const dataset = validateDatasetName(input.dataset);
  const shortName = input.name ? validateSnapShortName(input.name) : defaultSnapshotName();
  const fullName = `${dataset}@${shortName}`;
  const flags = input.recursive ? '-r ' : '';
  await runZfsCmd(`zfs snapshot ${flags}${shQuote(fullName)} 2>&1`, 'Could not create snapshot');
  return { ok: true, fullName, dataset, name: shortName };
}

export async function destroySnapshot(fullName, { recursive = false } = {}) {
  const clean = validateSnapshotFullName(fullName);
  const flags = recursive ? '-r ' : '';
  await runZfsCmd(`zfs destroy ${flags}${shQuote(clean)} 2>&1`, 'Could not destroy snapshot');
  return { ok: true, fullName: clean };
}

export async function destroySnapshotsBatch(names = []) {
  if (!Array.isArray(names) || names.length === 0 || names.length > 200) {
    throw new HttpError(400, 'Provide between 1 and 200 snapshot names');
  }
  const clean = names.map((n) => validateSnapshotFullName(n));
  const script = clean.map((n) => `zfs destroy ${shQuote(n)}`).join(' && ');
  await runZfsCmd(`${script} 2>&1`, 'Could not destroy snapshots', 60_000);
  return { ok: true, deleted: clean.length };
}

export async function rollbackSnapshot(fullName, { destroyRecent = false } = {}) {
  const clean = validateSnapshotFullName(fullName);
  const flags = destroyRecent ? '-r ' : '';
  await runZfsCmd(`zfs rollback ${flags}${shQuote(clean)} 2>&1`, 'Could not roll back snapshot', 60_000);
  return { ok: true, fullName: clean };
}

export async function cloneSnapshot(fullName, targetDataset) {
  const cleanSnap = validateSnapshotFullName(fullName);
  const cleanTarget = validateDatasetName(targetDataset, { requireChild: true });
  await runZfsCmd(
    `zfs clone ${shQuote(cleanSnap)} ${shQuote(cleanTarget)} 2>&1`,
    'Could not clone snapshot',
  );
  return { ok: true, fullName: cleanSnap, target: cleanTarget };
}

function buildDatasetPropArgs(props = {}, flag = '-o') {
  const args = [];
  if (props.compression !== undefined && props.compression !== '') {
    const v = String(props.compression).trim();
    if (!ALLOWED_COMPRESS.has(v)) throw new HttpError(400, `Unsupported compression: ${v}`);
    args.push(`${flag} compression=${shQuote(v)}`);
  }
  if (props.quota !== undefined && props.quota !== '') {
    const v = String(props.quota).trim();
    if (!QUOTA_RE.test(v)) throw new HttpError(400, 'Quota must be "none" or a size like 500G or 2T');
    args.push(`${flag} quota=${shQuote(v)}`);
  }
  if (props.readonly !== undefined && props.readonly !== '') {
    const v = typeof props.readonly === 'boolean' ? (props.readonly ? 'on' : 'off') : String(props.readonly).trim();
    if (!ALLOWED_ON_OFF.has(v)) throw new HttpError(400, 'readonly must be on or off');
    args.push(`${flag} readonly=${shQuote(v)}`);
  }
  if (props.atime !== undefined && props.atime !== '') {
    const v = typeof props.atime === 'boolean' ? (props.atime ? 'on' : 'off') : String(props.atime).trim();
    if (!ALLOWED_ON_OFF.has(v)) throw new HttpError(400, 'atime must be on or off');
    args.push(`${flag} atime=${shQuote(v)}`);
  }
  if (props.recordsize !== undefined && props.recordsize !== '') {
    const v = String(props.recordsize).trim().toUpperCase();
    if (!ALLOWED_RECORDSIZE.has(v)) throw new HttpError(400, `Unsupported recordsize: ${v}`);
    args.push(`${flag} recordsize=${shQuote(v)}`);
  }
  if (props.mountpoint !== undefined && props.mountpoint !== '') {
    const v = String(props.mountpoint).trim();
    if (!MOUNTPOINT_RE.test(v) || v.includes('..')) {
      throw new HttpError(400, 'Mountpoint must be "none", "legacy", or a path under /mnt/...');
    }
    args.push(`${flag} mountpoint=${shQuote(v)}`);
  }
  return args;
}

export async function createDataset(input = {}) {
  const name = validateDatasetName(input.name, { requireChild: true });
  const optArgs = buildDatasetPropArgs(input, '-o');
  const pFlag = input.createParents ? '-p ' : '';
  const opts = optArgs.length > 0 ? `${optArgs.join(' ')} ` : '';
  await runZfsCmd(`zfs create ${pFlag}${opts}${shQuote(name)} 2>&1`, 'Could not create dataset');
  return { ok: true, name };
}

export async function updateDataset(name, props = {}) {
  const clean = validateDatasetName(name);
  const setArgs = buildDatasetPropArgs(props, '').map((s) => s.trim());
  if (setArgs.length === 0) throw new HttpError(400, 'Provide at least one dataset property to update');
  await runZfsCmd(`zfs set ${setArgs.join(' ')} ${shQuote(clean)} 2>&1`, 'Could not update dataset properties');
  return { ok: true, name: clean };
}

export async function destroyDataset(name, { recursive = false } = {}) {
  const clean = validateDatasetName(name, { requireChild: true });
  const flags = recursive ? '-r ' : '';
  await runZfsCmd(`zfs destroy ${flags}${shQuote(clean)} 2>&1`, 'Could not destroy dataset', 60_000);
  return { ok: true, name: clean };
}
