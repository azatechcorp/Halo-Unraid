// Unraid Array, Disks, SMART health & acknowledgments, Parity checks, Shares, and Share ACL matrix.
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config, p } from './config.mjs';
import { HttpError, Ring, createMutex, exists, num, parseIni, readJson, readText, writeJson } from './util.mjs';
import { gqlStatus, mutateFirst, query } from './unraid.mjs';

const KB = 1024;
const ACK_FILE = () => p.conf('disk-acks.json');
const ackMutex = createMutex();
let ackCache = null;
let ackCachePath = '';

async function loadAcks() {
  const target = ACK_FILE();
  if (!ackCache || ackCachePath !== target) {
    ackCache = await readJson(target, {});
    ackCachePath = target;
  }
  return ackCache;
}

async function saveAcks(data) {
  ackCache = data;
  ackCachePath = ACK_FILE();
  await writeJson(ackCachePath, data);
}

const ackKeyFor = (disk) => (disk.serial && disk.serial !== '—' ? disk.serial : disk.id);
const findAck = (acks, disk) =>
  (disk.serial && disk.serial !== '—' ? acks[disk.serial] : null) ?? acks[disk.id] ?? null;

function applyAck(disk, ack) {
  const attrs = disk.smart.map((attr) => {
    const ackedRaw = ack?.attrs?.[String(attr.id)];
    const acked = Boolean(attr.critical && attr.raw > 0 && typeof ackedRaw === 'number' && attr.raw <= ackedRaw);
    return typeof ackedRaw === 'number' ? { ...attr, acked, ackedRaw } : attr;
  });
  const errorsAcked = disk.errors > 0 && typeof ack?.errors === 'number' && disk.errors <= ack.errors;
  const unackedCritical = attrs.filter((a) => a.critical && a.raw > 0 && !a.acked);
  const hasUnackedErrors = disk.errors > 0 && !errorsAcked;
  const statusOk = (disk.rawStatus || 'DISK_OK') === 'DISK_OK' || /DISK_OK/i.test(disk.rawStatus || 'DISK_OK');
  const isHot = disk.temp !== null && disk.temp >= disk.warnTemp;
  const isCrit = disk.temp !== null && disk.temp >= disk.critTemp;
  const health =
    !statusOk || isCrit
      ? 'danger'
      : hasUnackedErrors || unackedCritical.length > 0 || isHot
        ? 'warn'
        : 'ok';
  return { ...disk, smart: attrs, health, acked: ack ?? null, errorsAcked };
}

const tempHist = new Map();
function trackTemp(id, temp) {
  if (!tempHist.has(id)) tempHist.set(id, new Ring(90));
  if (temp !== null) tempHist.get(id).push(temp);
  return tempHist.get(id).values;
}

export const emhttpAvailable = () => exists(p.emhttp('disks.ini'));

/* ------------------------------------------------------------------- SMART */
const CRITICAL_ATA_IDS = new Set([5, 187, 188, 197, 198, 199]);

export function parseSmart(text) {
  const attrs = [];
  const info = {};
  if (!text) return { attrs, info };

  for (const line of text.split('\n')) {
    const m = line.match(
      /^\s*(\d{1,3})\s+([A-Za-z0-9_-]+)\s+0x[0-9a-f]{4}\s+(\d{3})\s+(\d{3})\s+(\d{3}|---)\s+\S+\s+\S+\s+\S+\s+(\d+)/i,
    );
    if (m) {
      const id = Number(m[1]);
      attrs.push({
        id,
        name: m[2],
        value: Number(m[3]),
        worst: Number(m[4]),
        thresh: m[5] === '---' ? 0 : Number(m[5]),
        raw: Number(m[6]),
        critical: CRITICAL_ATA_IDS.has(id),
      });
      continue;
    }
    const kv = line.match(/^([A-Za-z][A-Za-z /-]+?):\s+(.+)$/);
    if (kv) info[kv[1].trim()] = kv[2].trim();
  }

  if (attrs.length === 0) {
    const parseNvmeVal = (k) =>
      info[k] !== undefined
        ? num(String(info[k]).replace(/[,%]| Celsius/g, '').split(' ')[0], NaN)
        : NaN;
    const nvmeRows = [
      ['Critical Warning', parseInt(info['Critical Warning'] ?? '', 16), true],
      ['Percentage Used', parseNvmeVal('Percentage Used'), false],
      ['Available Spare', parseNvmeVal('Available Spare'), false],
      ['Power On Hours', parseNvmeVal('Power On Hours'), false],
      ['Unsafe Shutdowns', parseNvmeVal('Unsafe Shutdowns'), false],
      ['Media and Data Integrity Errors', parseNvmeVal('Media and Data Integrity Errors'), true],
      ['Error Information Log Entries', parseNvmeVal('Error Information Log Entries'), false],
      ['Temperature', parseNvmeVal('Temperature'), false],
    ];
    nvmeRows.forEach(([name, raw, critical], idx) => {
      if (Number.isFinite(raw)) {
        attrs.push({ id: idx + 1, name, value: raw, worst: raw, thresh: 0, raw, critical });
      }
    });
  }
  return { attrs, info };
}

const smartCache = new Map();

async function smartFor(name, smartFiles) {
  let target = null;
  if (smartFiles) {
    if (smartFiles.has(name)) target = p.emhttp('smart', name);
    else if (smartFiles.has(`${name}.ssa`)) target = p.emhttp('smart', `${name}.ssa`);
    else return { attrs: [], info: {} };
  }
  const now = Date.now();
  const candidates = target ? [target] : [p.emhttp('smart', name), p.emhttp('smart', `${name}.ssa`)];
  for (const file of candidates) {
    let st;
    try {
      st = await fs.stat(file);
    } catch {
      continue;
    }
    const cached = smartCache.get(file);
    if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs && now - st.mtimeMs > 2000) {
      return cached.parsed;
    }
    const text = await readText(file);
    if (text) {
      const parsed = parseSmart(text);
      smartCache.set(file, { size: st.size, mtimeMs: st.mtimeMs, parsed });
      return parsed;
    }
  }
  return { attrs: [], info: {} };
}

/* --------------------------------------------------------------- disks.ini */
const ROLE_MAP = { Parity: 'parity', Data: 'data', Cache: 'cache', Flash: 'flash' };

function splitDiskId(id) {
  if (!id) return { model: '—', serial: '—' };
  const idx = id.lastIndexOf('_');
  return idx > 0
    ? { model: id.slice(0, idx).replace(/_/g, ' '), serial: id.slice(idx + 1) }
    : { model: id, serial: '—' };
}

let dynamixDisplayCache = { at: 0, path: '', hot: 0, max: 0 };
async function readDynamixTempThresholds() {
  const cfgPath = p.boot('plugins', 'dynamix', 'dynamix.cfg');
  const now = Date.now();
  if (dynamixDisplayCache.path === cfgPath && now - dynamixDisplayCache.at < 30_000) {
    return dynamixDisplayCache;
  }
  const parsed = parseIni(await readText(cfgPath));
  const display = parsed.display ?? parsed;
  dynamixDisplayCache = {
    at: now,
    path: cfgPath,
    hot: num(display?.hot, 0),
    max: num(display?.max, 0),
  };
  return dynamixDisplayCache;
}

async function disksFromIni(vars, acks, disksIniText, smartFiles) {
  const ini = parseIni(disksIniText);
  const dyn = await readDynamixTempThresholds();
  const rawHot = num(vars.hot || vars.display_hot, 0) || dyn.hot || 45;
  const rawMax = num(vars.max || vars.display_max, 0) || dyn.max || 55;
  const globalHot = rawHot > 0 ? rawHot : 45;
  const globalMax = rawMax > 0 ? rawMax : 55;

  const entries = Object.entries(ini).filter(([, d]) => d.device || !/NP/.test(d.status ?? ''));
  const smarts = await Promise.all(entries.map(([key]) => smartFor(key, smartFiles)));

  return entries.map(([key, d], idx) => {
    const role =
      ROLE_MAP[d.type] ??
      (key === 'flash' ? 'flash' : key.startsWith('parity') ? 'parity' : key.startsWith('disk') ? 'data' : 'cache');
    const spunDown = d.spundown === '1' || /blink/.test(d.color ?? '');
    const temp = d.temp && d.temp !== '*' && !spunDown ? num(d.temp, null) : null;
    const { model, serial } = splitDiskId(d.id);
    const smart = smarts[idx];
    const ok = (d.status ?? 'DISK_OK') === 'DISK_OK';
    const errors = num(d.numErrors);
    const isNvme = /nvme/i.test(d.device ?? '') || d.transport === 'nvme';
    const dHot = num(d.hotTemp, 0);
    const dMax = num(d.maxTemp, 0);
    const warnTemp = dHot > 0 ? dHot : isNvme ? Math.max(globalHot, 60) : globalHot;
    const critTemp = dMax > 0 ? dMax : isNvme ? Math.max(globalMax, 70) : globalMax;
    const poh = smart.attrs.find((a) => a.id === 9 || a.name === 'Power On Hours')?.raw ?? 0;

    const base = {
      id: key,
      name: d.name ? d.name.replace(/^(\w)/, (c) => c.toUpperCase()).replace(/^(\D+?)(\d+)$/, '$1 $2') : key,
      role,
      device: d.device || '—',
      model,
      serial,
      sizeBytes: num(d.size) * KB,
      usedBytes: d.fsSize ? Math.max(0, num(d.fsSize) - num(d.fsFree)) * KB : 0,
      fsSizeBytes: num(d.fsSize) * KB,
      fs: d.fsType && d.fsType !== 'auto' ? d.fsType : role === 'parity' ? '—' : d.fsType || '—',
      kind:
        role === 'flash' || d.transport === 'usb'
          ? 'USB'
          : isNvme
            ? 'NVMe'
            : d.rotational === '0'
              ? 'SSD'
              : 'HDD',
      temp,
      status: !ok
        ? /DSBL/.test(d.status)
          ? 'disabled'
          : /NP/.test(d.status)
            ? 'missing'
            : /INVALID|EMULATED/.test(d.status)
              ? 'emulated'
              : 'disabled'
        : spunDown
          ? 'standby'
          : 'active',
      rawStatus: d.status ?? 'DISK_OK',
      health: 'ok',
      reads: num(d.numReads),
      writes: num(d.numWrites),
      errors,
      powerOnHours: poh,
      smart: smart.attrs,
      smartInfo: smart.info,
      tempHistory: trackTemp(key, temp),
      warnTemp,
      critTemp,
    };
    return applyAck(base, findAck(acks, base));
  });
}

/* -------------------------------------------------------------- Parity log */
const MONTHS = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };

function normalizeSpeedMBs(raw) {
  const val = typeof raw === 'number' ? raw : parseFloat(String(raw ?? '').replace(/[^0-9.]/g, ''));
  if (!Number.isFinite(val) || val <= 0) return 0;
  return val > 1e5 ? Math.round(val / 1e6) : Math.round(val);
}

export function parseParityLog(text) {
  const out = [];
  for (const line of String(text ?? '').split('\n')) {
    const fields = line.split('|');
    if (fields.length < 5) continue;
    const m = fields[0].trim().match(/^(\d{4})\s+(\w{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})/);
    if (!m) continue;
    const date = new Date(
      Number(m[1]),
      MONTHS[m[2]] ?? 0,
      Number(m[3]),
      Number(m[4]),
      Number(m[5]),
      Number(m[6]),
    ).toISOString();
    const exit = num(fields[3]);
    const errors = num(fields[4]);
    out.push({
      date,
      durationSec: num(fields[1]),
      speedMBs: normalizeSpeedMBs(fields[2]),
      errors,
      action: fields[5]?.trim() || 'check',
      result: exit === -4 ? 'Canceled' : exit !== 0 ? 'Error' : errors > 0 ? 'Errors' : 'OK',
    });
  }
  return out.reverse();
}

let parityLogCache = { path: '', size: -1, mtimeMs: -1, history: [] };

async function readParityHistory() {
  const file = p.boot('parity-checks.log');
  let st;
  try {
    st = await fs.stat(file);
  } catch {
    return [];
  }
  if (
    parityLogCache.path === file &&
    parityLogCache.size === st.size &&
    parityLogCache.mtimeMs === st.mtimeMs &&
    Date.now() - st.mtimeMs > 2000
  ) {
    return parityLogCache.history;
  }
  const history = parseParityLog(await readText(file));
  parityLogCache = { path: file, size: st.size, mtimeMs: st.mtimeMs, history };
  return history;
}

async function parityFromVar(vars) {
  const history = await readParityHistory();
  const pos = num(vars.mdResyncPos);
  const size = num(vars.mdResyncSize);
  const running = pos > 0;
  const paused = running && num(vars.mdResync) === 0;
  const dt = num(vars.mdResyncDt);
  const db = num(vars.mdResyncDb);
  const speedBytesPerSec = dt > 0 ? (db * KB) / dt : 0;
  const progress = size > 0 ? Math.min(100, (pos / size) * 100) : 0;
  const lastCheck =
    num(vars.sbSynced2) > 0
      ? {
          date: new Date(num(vars.sbSynced2) * 1000).toISOString(),
          durationSec: Math.max(0, num(vars.sbSynced2) - num(vars.sbSynced)),
          errors: num(vars.sbSyncErrs),
          speedMBs: history[0]?.speedMBs ?? 0,
        }
      : history[0] ?? null;

  return {
    running,
    paused,
    correcting: vars.mdResyncCorr === '1',
    action: vars.mdResyncAction ?? '',
    progress,
    speedMBs: speedBytesPerSec / 1e6,
    etaSec: speedBytesPerSec > 0 ? ((size - pos) * KB) / speedBytesPerSec : 0,
    errors: running ? num(vars.sbSyncErrs) : 0,
    lastCheck,
    history,
    lastExit: vars.sbSyncExit ?? null,
  };
}

/* ------------------------------------------------------------------- Array */
let arrayInFlight = null;
let canSpinCache = { at: 0, sock: '', value: false };

function checkCanSpin() {
  const now = Date.now();
  if (canSpinCache.sock !== config.emhttpdSocket || now - canSpinCache.at > 10_000) {
    canSpinCache = { at: now, sock: config.emhttpdSocket, value: exists(config.emhttpdSocket) };
  }
  return canSpinCache.value;
}

async function fetchArray() {
  const [vText, dText, acks, smartNames] = await Promise.all([
    readText(p.emhttp('var.ini')),
    readText(p.emhttp('disks.ini')),
    loadAcks(),
    fs.readdir(p.emhttp('smart')).catch(() => null),
  ]);
  if (dText === null) return getArrayFromApi();
  const vars = parseIni(vText);
  const smartFiles = smartNames ? new Set(smartNames) : null;
  const [disks, parity] = await Promise.all([disksFromIni(vars, acks, dText, smartFiles), parityFromVar(vars)]);
  const activeDiskIds = new Set(disks.map((d) => d.id));
  for (const id of tempHist.keys()) {
    if (!activeDiskIds.has(id)) tempHist.delete(id);
  }
  if (smartFiles) {
    for (const file of smartCache.keys()) {
      if (!smartFiles.has(path.basename(file))) smartCache.delete(file);
    }
  }
  const dataDisks = disks.filter((d) => d.role === 'data');
  const rawState = (vars.mdState ?? 'STOPPED').toUpperCase();
  return {
    source: 'emhttp',
    state: /STARTED/.test(rawState) ? 'STARTED' : /STOP/.test(rawState) ? 'STOPPED' : rawState,
    fsState: vars.fsState ?? '',
    totalBytes: dataDisks.reduce((acc, d) => acc + d.fsSizeBytes, 0),
    usedBytes: dataDisks.reduce((acc, d) => acc + d.usedBytes, 0),
    protected: disks.some((d) => d.role === 'parity' && d.status !== 'missing'),
    parity,
    disks,
    canSpin: checkCanSpin(),
  };
}

export function getArray() {
  if (!arrayInFlight) {
    arrayInFlight = fetchArray().finally(() => {
      arrayInFlight = null;
    });
  }
  return arrayInFlight;
}

async function getArrayFromApi() {
  const devTree = {
    id: 1,
    name: 1,
    device: 1,
    size: 1,
    status: 1,
    type: 1,
    temp: 1,
    fsSize: 1,
    fsFree: 1,
    fsUsed: 1,
    fsType: 1,
    numReads: 1,
    numWrites: 1,
    numErrors: 1,
    isSpinning: 1,
    rotational: 1,
    transport: 1,
  };
  const [d, acks] = await Promise.all([
    query('array', {
      array: {
        state: 1,
        capacity: { kilobytes: { free: 1, used: 1, total: 1 } },
        parities: devTree,
        disks: devTree,
        caches: devTree,
        boot: devTree,
      },
      parityHistory: { date: 1, duration: 1, speed: 1, status: 1, errors: 1 },
    }),
    loadAcks(),
  ]);

  const arr = d.array ?? {};
  const mapDisk = (x, role) => {
    const errors = num(x.numErrors);
    const ok = /DISK_OK/i.test(x.status ?? 'DISK_OK');
    const temp = x.isSpinning === false || x.temp == null ? null : num(x.temp, null);
    const isNvme = /nvme/i.test(x.device ?? '') || x.transport === 'nvme';
    const base = {
      id: x.id ?? x.name,
      name: String(x.name ?? '')
        .replace(/^(\w)/, (c) => c.toUpperCase())
        .replace(/^(\D+?)(\d+)$/, '$1 $2'),
      role,
      device: x.device ?? '—',
      model: '—',
      serial: '—',
      sizeBytes: num(x.size) * KB,
      usedBytes: num(x.fsUsed) * KB || Math.max(0, num(x.fsSize) - num(x.fsFree)) * KB,
      fsSizeBytes: num(x.fsSize) * KB,
      fs: String(x.fsType ?? '—').toLowerCase(),
      kind: isNvme ? 'NVMe' : role === 'flash' ? 'USB' : x.rotational === false ? 'SSD' : 'HDD',
      temp,
      status: !ok ? 'disabled' : x.isSpinning === false ? 'standby' : 'active',
      rawStatus: x.status ?? 'DISK_OK',
      health: 'ok',
      reads: num(x.numReads),
      writes: num(x.numWrites),
      errors,
      powerOnHours: 0,
      smart: [],
      smartInfo: {},
      tempHistory: trackTemp(x.id ?? x.name, temp),
      warnTemp: isNvme ? 60 : 45,
      critTemp: isNvme ? 70 : 55,
    };
    return applyAck(base, findAck(acks, base));
  };

  const history = (d.parityHistory ?? []).map((h) => ({
    date: h.date,
    durationSec: num(h.duration),
    speedMBs: normalizeSpeedMBs(h.speed),
    errors: num(h.errors),
    action: 'check',
    result: /cancel/i.test(h.status ?? '') ? 'Canceled' : num(h.errors) > 0 ? 'Errors' : 'OK',
  }));

  const disks = [
    ...(arr.parities ?? []).map((x) => mapDisk(x, 'parity')),
    ...(arr.disks ?? []).map((x) => mapDisk(x, 'data')),
    ...(arr.caches ?? []).map((x) => mapDisk(x, 'cache')),
    ...(arr.boot ? [mapDisk(arr.boot, 'flash')] : []),
  ];

  return {
    source: 'api',
    state: String(arr.state ?? 'UNKNOWN').toUpperCase(),
    fsState: '',
    totalBytes: num(arr.capacity?.kilobytes?.total) * KB,
    usedBytes: num(arr.capacity?.kilobytes?.used) * KB,
    protected: (arr.parities ?? []).length > 0,
    parity: {
      running: false,
      paused: false,
      correcting: false,
      action: '',
      progress: 0,
      speedMBs: 0,
      etaSec: 0,
      errors: 0,
      lastCheck: history[0] ?? null,
      history,
      lastExit: null,
    },
    disks,
    canSpin: checkCanSpin(),
  };
}

/* ---------------------------------------------------------------- Commands */
export async function emcmd(cmd) {
  if (!exists(config.emhttpdSocket)) {
    throw new HttpError(
      501,
      'This needs the emhttpd socket. Mount /var/run/emhttpd.socket into the container (see the template).',
    );
  }
  const vars = parseIni(await readText(p.emhttp('var.ini')));
  const body = `csrf_token=${encodeURIComponent(vars.csrf_token ?? '')}&${cmd}`;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath: config.emhttpdSocket,
        path: '/update',
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'content-length': Buffer.byteLength(body),
        },
        timeout: 20_000,
      },
      (res) => {
        res.resume();
        res.on('end', () => {
          arrayInFlight = null;
          if ((res.statusCode ?? 500) < 400) resolve();
          else reject(new HttpError(502, `emhttpd refused the command (${res.statusCode})`));
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('emhttpd timed out')));
    req.on('error', (err) => reject(new HttpError(502, `emhttpd: ${err.message}`)));
    req.end(body);
  });
}

async function viaApiOrEmcmd(variants, cmd) {
  if (gqlStatus.configured) {
    try {
      const res = await mutateFirst(variants);
      arrayInFlight = null;
      return res;
    } catch (err) {
      if (!cmd || !exists(config.emhttpdSocket)) throw err;
    }
  }
  if (cmd) return emcmd(cmd);
  throw new HttpError(503, 'Configure the unRAID API (UNRAID_URL + UNRAID_API_KEY) to run this command');
}

export async function setArrayState(desired) {
  if (desired !== 'START' && desired !== 'STOP') {
    throw new HttpError(400, 'desired must be START or STOP');
  }
  await viaApiOrEmcmd(
    [
      `mutation { array { setState(input: { desiredState: ${desired} }) { state } } }`,
      `mutation { setArrayState(input: { desiredState: ${desired} }) { state } }`,
    ],
    desired === 'START' ? 'startState=STOPPED&cmdStart=Start' : 'startState=STARTED&cmdStop=Stop',
  );
}

export async function parityCheck(action) {
  const gqlField = {
    start: ['start(correct: false)'],
    'start-correct': ['start(correct: true)'],
    pause: ['pause'],
    resume: ['resume'],
    cancel: ['cancel'],
  }[action];
  if (!gqlField) throw new HttpError(400, 'Unknown parity action');
  const variants = gqlField.flatMap((f) => [
    `mutation { parityCheck { ${f} } }`,
    `mutation { parityCheck { ${f} { __typename } } }`,
  ]);
  const cmd = {
    start: 'cmdCheck=Check',
    'start-correct': 'cmdCheck=Check&optionCorrect=correct',
    pause: 'cmdCheckPause=Pause',
    resume: 'cmdCheckResume=Resume',
    cancel: 'cmdNoCheck=Cancel',
  }[action];
  await viaApiOrEmcmd(variants, cmd);
}

const DISK_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

export async function spinDisk(id, up) {
  if (!DISK_ID_RE.test(String(id ?? '')) || String(id).includes('..')) {
    throw new HttpError(400, 'Bad disk id');
  }
  await emcmd(`${up ? 'cmdSpinup' : 'cmdSpindown'}=${encodeURIComponent(id)}`);
}

/* --------------------------------------------------- Shares & Unraid Users */
export async function getShares() {
  const iniText = await readText(p.emhttp('shares.ini'));
  if (iniText !== null) {
    const shares = parseIni(iniText);
    return Object.entries(shares).map(([key, s]) => ({
      name: s.name ?? key,
      comment: s.comment ?? '',
      cache: s.useCache ?? s.shareUseCache ?? '',
      pool: s.cachePool ?? '',
      sizeBytes: num(s.size) * KB,
      usedBytes: num(s.used) * KB,
      freeBytes: num(s.free) * KB,
    }));
  }
  if (gqlStatus.configured) {
    try {
      const d = await query('shares', {
        shares: { name: 1, comment: 1, cache: 1, free: 1, size: 1, used: 1 },
      });
      return (d.shares ?? []).map((s) => ({
        name: s.name ?? 'share',
        comment: s.comment ?? '',
        cache: String(s.cache ?? ''),
        pool: '',
        sizeBytes: num(s.size) * KB,
        usedBytes: num(s.used) * KB,
        freeBytes: num(s.free) * KB,
      }));
    } catch {
      return [];
    }
  }
  return [];
}

export async function getUnraidUsers() {
  const [usersRaw, secRaw] = await Promise.all([
    readText(p.emhttp('users.ini')),
    readText(p.emhttp('sec.ini')),
  ]);
  const usersIni = parseIni(usersRaw);
  const secIni = parseIni(secRaw);
  const splitList = (s) => String(s ?? '').split(/[,\s]+/).filter(Boolean);
  const users = Object.entries(usersIni).map(([k, u]) => ({
    name: u.name ?? k,
    description: u.desc ?? '',
    idx: num(u.idx),
  }));

  const access = {};
  for (const [share, s] of Object.entries(secIni)) {
    access[share] = {};
    for (const u of users) {
      if (u.name === 'root') {
        access[share][u.name] = 'n/a';
        continue;
      }
      const canRead = splitList(s.readList).includes(u.name);
      const canWrite = splitList(s.writeList).includes(u.name);
      let perm = 'none';
      if (s.export === '-') perm = 'none';
      else if (s.security === 'public') perm = 'write';
      else if (s.security === 'secure') perm = canWrite ? 'write' : 'read';
      else perm = canWrite ? 'write' : canRead ? 'read' : 'none';
      access[share][u.name] = perm;
    }
    access[share].__security = s.security ?? (s.export === '-' ? 'not exported' : '');
  }
  return { users, access, available: exists(p.emhttp('users.ini')) };
}

export async function readDiskSmartRaw(id) {
  if (!DISK_ID_RE.test(String(id ?? '')) || String(id).includes('..')) {
    throw new HttpError(400, 'Bad disk id');
  }
  for (const name of [id, `${id}.ssa`]) {
    try {
      return await fs.readFile(p.emhttp('smart', name), 'utf8');
    } catch {
      // Try next extension
    }
  }
  return null;
}

export async function acknowledgeDisk(id, { attrId, actor } = {}) {
  return ackMutex(async () => {
    const arr = await getArray();
    const disk = arr.disks.find((d) => d.id === id);
    if (!disk) throw new HttpError(404, 'Disk not found');

    const acks = { ...(await loadAcks()) };
    const key = ackKeyFor(disk);
    const prev = findAck(acks, disk) ?? { attrs: {} };
    const nextAttrs = { ...(prev.attrs ?? {}) };
    let nextErrors = prev.errors;

    if (attrId !== undefined && attrId !== null && attrId !== '') {
      const aid = Number(attrId);
      const attr = disk.smart.find((a) => a.id === aid);
      if (!attr) throw new HttpError(404, 'SMART attribute not found on this disk');
      nextAttrs[String(attr.id)] = attr.raw;
    } else {
      for (const a of disk.smart) {
        if (a.critical && a.raw > 0) nextAttrs[String(a.id)] = a.raw;
      }
      if (disk.errors > 0) nextErrors = disk.errors;
    }

    const entry = {
      at: new Date().toISOString(),
      by: actor ?? '',
      ...(nextErrors !== undefined ? { errors: nextErrors } : {}),
      attrs: nextAttrs,
    };
    if (key !== disk.id) delete acks[disk.id];
    acks[key] = entry;
    await saveAcks(acks);
    arrayInFlight = null;
    return applyAck(disk, entry);
  });
}

export async function clearDiskAck(id, { attrId } = {}) {
  return ackMutex(async () => {
    const arr = await getArray();
    const disk = arr.disks.find((d) => d.id === id);
    if (!disk) throw new HttpError(404, 'Disk not found');

    const acks = { ...(await loadAcks()) };
    const key = ackKeyFor(disk);
    const prev = findAck(acks, disk);
    if (!prev) return disk;

    if (attrId !== undefined && attrId !== null && attrId !== '') {
      const nextAttrs = { ...(prev.attrs ?? {}) };
      delete nextAttrs[String(Number(attrId))];
      if (Object.keys(nextAttrs).length === 0 && !prev.errors) {
        delete acks[key];
        delete acks[disk.id];
      } else {
        acks[key] = { ...prev, attrs: nextAttrs };
      }
    } else {
      delete acks[key];
      delete acks[disk.id];
    }
    await saveAcks(acks);
    arrayInFlight = null;
    return applyAck(disk, acks[key] ?? null);
  });
}
