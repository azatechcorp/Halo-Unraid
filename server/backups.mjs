// Incremental hard-linked snapshot backup engine (Time Machine style):
// cron scheduling, glob exclusions, live progress & throughput, retention pruning, and copy/in-place restore.
import fs from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { config, p } from './config.mjs';
import { HttpError, createMutex, log, readJson, writeJson } from './util.mjs';
import { describeCron, matches, nextRun, parseCron } from './cron.mjs';

const FILE = () => p.conf('backups.json');
const SNAP_RE = /^\d{4}-\d{2}-\d{2}_\d{6}$/;

let jobs = [];
const running = new Map(); // id -> { abort, progress, speed, file }
const listeners = new Set();
const storeMutex = createMutex();

export const onBackupEvent = (fn) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};
const emit = (ev) => listeners.forEach((fn) => fn(ev));

const persistJobs = () =>
  storeMutex(() =>
    writeJson(FILE(), {
      jobs: jobs.map(({ progress, speedMBs, currentFile, ...persisted }) => persisted),
    }),
  );

export async function initBackups() {
  jobs = (await readJson(FILE(), { jobs: [] })).jobs ?? [];
  for (const j of jobs) {
    if (j.status === 'running') {
      j.status = 'failed';
      j.lastError = 'Interrupted by a restart';
    }
    if (j.destination) {
      const entries = await fs.readdir(j.destination).catch(() => []);
      for (const name of entries) {
        if (name.startsWith('.inprogress-')) {
          await fs.rm(path.join(j.destination, name), { recursive: true, force: true }).catch(() => {});
        }
      }
    }
  }
  await persistJobs();

  const tick = () => {
    const now = new Date();
    now.setSeconds(0, 0);
    for (const j of jobs) {
      if (!j.enabled || running.has(j.id) || j.lastFiredMinute === now.getTime()) continue;
      try {
        if (matches(parseCron(j.schedule), now)) {
          j.lastFiredMinute = now.getTime();
          runJob(j.id).catch(() => {});
        }
      } catch {
        // Ignore invalid cron expression
      }
    }
  };
  setInterval(tick, 20_000).unref?.();
}

const isWithinRoots = (candidate, roots = config.backupRoots) =>
  roots.some((r) => candidate === r || candidate.startsWith(r + path.sep));

async function resolveRealBackupRoots() {
  return Promise.all(config.backupRoots.map((r) => fs.realpath(r).catch(() => path.resolve(r))));
}

async function resolveRealWithAncestor(target) {
  const abs = path.resolve(target);
  const tail = [];
  let cur = abs;
  for (;;) {
    try {
      const real = await fs.realpath(cur);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

async function validateJobInput(input = {}) {
  const name = String(input.name ?? '').trim();
  if (!name) throw new HttpError(400, 'Give the job a name');

  const rawSrc = String(input.source ?? '');
  const rawDst = String(input.destination ?? '');
  const source = path.resolve(rawSrc);
  const destination = path.resolve(rawDst);

  if (!path.isAbsolute(rawSrc) || !isWithinRoots(source)) {
    throw new HttpError(400, `Source must be inside ${config.backupRoots.join(' or ')}`);
  }
  if (!path.isAbsolute(rawDst) || !isWithinRoots(destination)) {
    throw new HttpError(400, `Destination must be inside ${config.backupRoots.join(' or ')}`);
  }

  try {
    if (!(await fs.stat(source)).isDirectory()) throw new Error();
  } catch {
    throw new HttpError(400, `Source folder ${source} does not exist`);
  }

  const rootsReal = await resolveRealBackupRoots();
  const realSrc = await fs.realpath(source);
  const realDest = await resolveRealWithAncestor(destination);
  if (!isWithinRoots(realSrc, rootsReal)) {
    throw new HttpError(403, `Source escapes ${config.backupRoots.join(' or ')}`);
  }
  if (!isWithinRoots(realDest, rootsReal)) {
    throw new HttpError(403, `Destination escapes ${config.backupRoots.join(' or ')}`);
  }
  if (
    realDest === realSrc ||
    realDest.startsWith(realSrc + path.sep) ||
    realSrc.startsWith(realDest + path.sep)
  ) {
    throw new HttpError(400, 'Source and destination must not contain each other');
  }

  const schedule = String(input.schedule ?? '0 3 * * *').trim();
  try {
    parseCron(schedule);
  } catch (err) {
    throw new HttpError(400, err.message);
  }

  const retention = Math.max(1, Math.min(365, Number(input.retention) || 7));
  const exclude = (Array.isArray(input.exclude) ? input.exclude : String(input.exclude ?? '').split('\n'))
    .map((s) => String(s).trim().slice(0, 200))
    .filter(Boolean)
    .slice(0, 50);

  return {
    name,
    source,
    destination,
    schedule,
    retention,
    exclude,
    enabled: input.enabled !== false,
  };
}

let nextRunMinute = -1;
const nextRunCache = new Map();

function cachedNextRun(schedule) {
  const minute = Math.floor(Date.now() / 60_000);
  if (minute !== nextRunMinute) {
    nextRunMinute = minute;
    nextRunCache.clear();
  }
  if (!nextRunCache.has(schedule)) {
    let iso = null;
    try {
      iso = nextRun(schedule)?.toISOString() ?? null;
    } catch {
      iso = null;
    }
    nextRunCache.set(schedule, iso);
  }
  return nextRunCache.get(schedule);
}

function viewJob(j) {
  const active = running.get(j.id);
  return {
    ...j,
    scheduleLabel: describeCron(j.schedule),
    nextRun: j.enabled ? cachedNextRun(j.schedule) : null,
    progress: active?.progress ?? (j.status === 'success' ? 100 : 0),
    speedMBs: active?.speed ?? 0,
    currentFile: active?.file ?? null,
  };
}

export const listBackups = () => jobs.map(viewJob);

export async function saveBackup(input = {}) {
  const validated = await validateJobInput(input);
  if (input.id) {
    const existing = jobs.find((x) => x.id === input.id);
    if (!existing) throw new HttpError(404, 'Backup job not found');
    Object.assign(existing, validated);
    await persistJobs();
    return viewJob(existing);
  }
  const created = {
    id: crypto.randomUUID(),
    ...validated,
    status: 'idle',
    lastRun: null,
    lastSizeBytes: 0,
    lastError: null,
    history: [],
    createdAt: new Date().toISOString(),
  };
  jobs.push(created);
  await persistJobs();
  return viewJob(created);
}

export async function setEnabled(id, enabled) {
  const job = jobs.find((x) => x.id === id);
  if (!job) throw new HttpError(404, 'Backup job not found');
  job.enabled = Boolean(enabled);
  await persistJobs();
  return viewJob(job);
}

export async function deleteBackup(id) {
  if (running.has(id)) throw new HttpError(409, 'Cancel the running backup first');
  const prevLen = jobs.length;
  jobs = jobs.filter((j) => j.id !== id);
  if (jobs.length === prevLen) throw new HttpError(404, 'Backup job not found');
  await persistJobs();
}

export function cancelBackup(id) {
  const active = running.get(id);
  if (!active) throw new HttpError(409, 'This job is not running');
  active.abort = true;
}

/* ---------------------------------------------------------- Snapshot Engine */
const MAX_WALK_ITEMS = 250_000;

/** Linear-time wildcard matcher (*, **, ?) — immune to catastrophic regex backtracking. */
function matchGlob(pattern, text) {
  const p = String(pattern).slice(0, 200).replace(/\*{3,}/g, '**');
  const s = String(text);
  let pi = 0;
  let si = 0;
  let starP = -1;
  let starS = 0;
  let starCrossSlash = false;

  while (si < s.length) {
    if (pi < p.length && p[pi] === '*') {
      const isDouble = p[pi + 1] === '*';
      starCrossSlash = isDouble;
      pi += isDouble ? 2 : 1;
      starP = pi;
      starS = si;
    } else if (pi < p.length && ((p[pi] === '?' && s[si] !== '/') || p[pi] === s[si])) {
      pi++;
      si++;
    } else if (starP !== -1) {
      if (!starCrossSlash && s[starS] === '/') return false;
      starS++;
      si = starS;
      pi = starP;
    } else {
      return false;
    }
  }
  while (pi < p.length && p[pi] === '*') pi++;
  return pi === p.length;
}

async function walkTree(root, excludePatterns) {
  const items = [];
  const patterns = (excludePatterns ?? []).filter(Boolean).map(String);
  const shouldSkip = (rel) =>
    patterns.some((pat) => matchGlob(pat, rel) || matchGlob(pat, path.basename(rel)));

  async function recurse(rel) {
    if (items.length >= MAX_WALK_ITEMS) return;
    let dirents;
    try {
      dirents = await fs.readdir(path.join(root, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of dirents) {
      if (items.length >= MAX_WALK_ITEMS) break;
      const nextRel = rel ? `${rel}/${d.name}` : d.name;
      if (shouldSkip(nextRel)) continue;
      if (d.isSymbolicLink()) {
        try {
          const lst = await fs.lstat(path.join(root, nextRel));
          items.push({ rel: nextRel, size: lst.size, mtimeMs: lst.mtimeMs, link: true, mode: lst.mode });
        } catch {
          // Vanished
        }
      } else if (d.isDirectory()) {
        items.push({ rel: nextRel, dir: true });
        await recurse(nextRel);
      } else if (d.isFile()) {
        try {
          const st = await fs.lstat(path.join(root, nextRel));
          items.push({ rel: nextRel, size: st.size, mtimeMs: st.mtimeMs, link: false, mode: st.mode });
        } catch {
          // Vanished
        }
      }
    }
  }
  await recurse('');
  return items;
}

async function listSnapshotsAt(destDir) {
  let names = [];
  try {
    names = (await fs.readdir(destDir)).filter((n) => SNAP_RE.test(n)).sort().reverse();
  } catch {
    return [];
  }
  return Promise.all(
    names.map(async (name) => ({
      name,
      ...(await readJson(path.join(destDir, name, '.halo-snapshot.json'), {})),
    })),
  );
}

export async function listSnapshots(id) {
  const job = jobs.find((x) => x.id === id);
  if (!job) throw new HttpError(404, 'Backup job not found');
  return listSnapshotsAt(job.destination);
}

const formatSnapshotStamp = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}_${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}${String(d.getSeconds()).padStart(2, '0')}`;

async function ensureSafeDir(toRoot, realToRoot, relDir) {
  const parts = String(relDir ?? '')
    .split(/[/\\]+/)
    .filter((s) => s && s !== '.');
  let cur = toRoot;
  for (const seg of parts) {
    if (seg === '..') throw new Error('Backup path traversal blocked');
    cur = path.join(cur, seg);
    let lst = null;
    try {
      lst = await fs.lstat(cur);
    } catch {
      // Does not exist yet
    }
    if (lst?.isSymbolicLink()) {
      throw new Error(`Refusing to follow symlinked directory during backup/restore: ${relDir}`);
    }
    if (!lst) {
      await fs.mkdir(cur);
    } else if (!lst.isDirectory()) {
      throw new Error(`Expected directory at ${relDir}`);
    }
  }
  const realCur = await fs.realpath(cur);
  if (realCur !== realToRoot && !realCur.startsWith(realToRoot + path.sep)) {
    throw new Error('Destination directory escapes target root');
  }
}

async function copyTree(files, fromRoot, toRoot, runState, linkRoot) {
  const started = Date.now();
  let processedBytes = 0;
  let copied = 0;
  let linked = 0;
  let sizeWritten = 0;
  const totalBytes = files.reduce((acc, f) => acc + (f.dir || f.link ? 0 : f.size ?? 0), 0);
  const progressDenom = totalBytes || 1;

  await fs.mkdir(toRoot, { recursive: true });
  const realToRoot = await fs.realpath(toRoot);

  const prevMeta = new Map();
  if (linkRoot) {
    for (const f of await walkTree(linkRoot, ['.halo-snapshot.json'])) {
      if (!f.dir && !f.link) prevMeta.set(f.rel, f);
    }
  }

  for (const f of files) {
    if (runState.abort) throw new Error('Cancelled');
    const to = path.join(toRoot, f.rel);
    const from = path.join(fromRoot, f.rel);
    if (f.dir) {
      await ensureSafeDir(toRoot, realToRoot, f.rel);
      continue;
    }

    const parentRel = path.posix.dirname(f.rel.replace(/\\/g, '/'));
    if (parentRel && parentRel !== '.') {
      await ensureSafeDir(toRoot, realToRoot, parentRel);
    }
    runState.file = f.rel;

    try {
      const lst = await fs.lstat(to);
      if (lst.isSymbolicLink()) await fs.unlink(to);
    } catch {
      // Destination does not exist yet
    }

    if (f.link) {
      try {
        const linkTarget = await fs.readlink(from);
        const resolved = path.resolve(path.dirname(to), linkTarget);
        if (resolved === realToRoot || resolved.startsWith(realToRoot + path.sep)) {
          await fs.symlink(linkTarget, to);
        }
      } catch {
        // Best-effort symlink replication (skip escaping symlinks)
      }
      continue;
    }

    const prev = prevMeta.get(f.rel);
    if (prev && prev.size === f.size && Math.abs(prev.mtimeMs - f.mtimeMs) < 1) {
      try {
        await fs.link(path.join(linkRoot, f.rel), to);
        linked++;
        processedBytes += f.size;
        runState.progress = Math.min(99.9, (processedBytes / progressDenom) * 100);
        continue;
      } catch {
        // Cross-device or link limit -> fall through to stream copy
      }
    }

    await pipeline(
      createReadStream(from),
      new Transform({
        transform(chunk, _enc, cb) {
          if (runState.abort) return cb(new Error('Cancelled'));
          processedBytes += chunk.length;
          sizeWritten += chunk.length;
          runState.progress = Math.min(99.9, (processedBytes / progressDenom) * 100);
          runState.speed = sizeWritten / 1e6 / Math.max(0.001, (Date.now() - started) / 1000);
          cb(null, chunk);
        },
      }),
      createWriteStream(to, { mode: f.mode & 0o777 }),
    );
    await fs.utimes(to, new Date(), new Date(f.mtimeMs)).catch(() => {});
    copied++;
  }

  return {
    total: totalBytes,
    copied,
    linked,
    sizeWritten,
    files: files.filter((f) => !f.dir).length,
  };
}

export async function runJob(id) {
  const job = jobs.find((x) => x.id === id);
  if (!job) throw new HttpError(404, 'Backup job not found');
  if (running.has(id)) throw new HttpError(409, 'This job is already running');

  const runState = { abort: false, progress: 0, speed: 0, file: null };
  running.set(id, runState);
  job.status = 'running';
  job.lastError = null;
  await persistJobs();

  const started = Date.now();
  const snap = formatSnapshotStamp();
  const workDir = path.join(job.destination, `.inprogress-${snap}`);

  void (async () => {
    try {
      const rootsReal = await resolveRealBackupRoots();
      const realSrc = await fs.realpath(job.source);
      const realDest = await resolveRealWithAncestor(job.destination);
      if (!isWithinRoots(realSrc, rootsReal) || !isWithinRoots(realDest, rootsReal)) {
        throw new Error('Backup path escapes allowed roots');
      }

      await fs.mkdir(job.destination, { recursive: true });
      const prevSnap = (await listSnapshotsAt(job.destination))[0]?.name;
      const files = await walkTree(job.source, job.exclude ?? []);
      const res = await copyTree(
        files,
        job.source,
        workDir,
        runState,
        prevSnap ? path.join(job.destination, prevSnap) : null,
      );

      const meta = {
        createdAt: new Date().toISOString(),
        source: job.source,
        files: res.files,
        bytes: res.total,
        copiedBytes: res.sizeWritten,
        copied: res.copied,
        linked: res.linked,
        durationSec: Math.round((Date.now() - started) / 1000),
      };
      await fs.mkdir(workDir, { recursive: true });
      await writeJson(path.join(workDir, '.halo-snapshot.json'), meta);
      await fs.rename(workDir, path.join(job.destination, snap));

      const all = await listSnapshotsAt(job.destination);
      for (const old of all.slice(job.retention)) {
        await fs.rm(path.join(job.destination, old.name), { recursive: true, force: true });
      }

      Object.assign(job, {
        status: 'success',
        lastRun: meta.createdAt,
        lastSizeBytes: res.total,
      });
      job.history = [
        {
          at: meta.createdAt,
          status: 'success',
          durationSec: meta.durationSec,
          sizeBytes: res.total,
          copiedBytes: res.sizeWritten,
          snapshot: snap,
        },
        ...(job.history ?? []),
      ].slice(0, 30);

      log(`backup "${job.name}" → ${snap}: ${res.files} files, ${res.copied} copied, ${res.linked} linked`);
      emit({ type: 'backup-complete', name: job.name, ok: true });
    } catch (err) {
      await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
      const cancelled = err.message === 'Cancelled';
      Object.assign(job, {
        status: cancelled ? 'idle' : 'failed',
        lastError: cancelled ? 'Cancelled' : err.message,
        lastRun: new Date().toISOString(),
      });
      job.history = [
        {
          at: job.lastRun,
          status: cancelled ? 'cancelled' : 'failed',
          durationSec: Math.round((Date.now() - started) / 1000),
          sizeBytes: 0,
          error: err.message,
        },
        ...(job.history ?? []),
      ].slice(0, 30);
      log(`backup "${job.name}" ${cancelled ? 'cancelled' : `failed: ${err.message}`}`);
      emit({ type: 'backup-complete', name: job.name, ok: false, error: err.message });
    } finally {
      running.delete(id);
      await persistJobs();
    }
  })();

  return viewJob(job);
}

export async function restoreSnapshot(id, snapshot, inPlace = false) {
  const job = jobs.find((x) => x.id === id);
  if (!job) throw new HttpError(404, 'Backup job not found');
  if (!SNAP_RE.test(String(snapshot ?? ''))) throw new HttpError(400, 'Pick a snapshot');

  const rootsReal = await resolveRealBackupRoots();
  const realDest = await resolveRealWithAncestor(job.destination);
  if (!isWithinRoots(realDest, rootsReal)) {
    throw new HttpError(403, 'Snapshot destination escapes allowed roots');
  }

  const from = path.join(job.destination, snapshot);
  try {
    await fs.access(from);
  } catch {
    throw new HttpError(404, 'That snapshot no longer exists');
  }

  const to = inPlace ? job.source : `${job.source}.restore-${snapshot}`;
  const realTo = await resolveRealWithAncestor(to);
  if (!isWithinRoots(realTo, rootsReal)) {
    throw new HttpError(403, 'Restore target escapes allowed roots');
  }

  const files = await walkTree(from, ['.halo-snapshot.json']);
  const runState = { abort: false, progress: 0, speed: 0, file: null };
  const res = await copyTree(files, from, to, runState, null);
  return { target: to, files: res.files };
}
