// Watchtower-style scheduled container auto-updates (opt-in, cron-driven, self-container safe).
import { p } from './config.mjs';
import { HttpError, log, readJson, writeJson } from './util.mjs';
import { describeCron, matches, nextRun, parseCron } from './cron.mjs';
import { getJob, listContainers, ownContainerId, startUpdate } from './docker.mjs';
import { event, suppress } from './notify.mjs';

const FILE = () => p.conf('autoupdate.json');
const DEFAULTS = {
  enabled: false,
  cron: '0 4 * * *',
  mode: 'all',
  labels: ['auto-update'],
  names: [],
  lastRun: null,
};

let cfg = { ...DEFAULTS };
let running = false;
let timer = null;

export async function initAutoUpdate() {
  cfg = { ...DEFAULTS, ...(await readJson(FILE(), {})) };
  if (!Array.isArray(cfg.labels)) cfg.labels = [...DEFAULTS.labels];
  if (!Array.isArray(cfg.names)) cfg.names = [];
  if (timer) clearInterval(timer);
  timer = setInterval(() => void tick().catch((err) => log('autoupdate:', err.message)), 30_000);
  timer.unref?.();
}

function computeNextIso() {
  if (!cfg.enabled) return null;
  try {
    return nextRun(cfg.cron)?.toISOString() ?? null;
  } catch {
    return null;
  }
}

export const isAutoUpdateRunning = () => running;

export function getAutoUpdate() {
  return {
    ...cfg,
    running,
    next: computeNextIso(),
    cronDescription: describeCron(cfg.cron),
  };
}

export async function saveAutoUpdate(patch = {}) {
  const next = { ...cfg };
  if (patch.enabled !== undefined) next.enabled = Boolean(patch.enabled);
  if (patch.cron !== undefined) {
    const cronExpr = String(patch.cron).trim();
    try {
      parseCron(cronExpr);
    } catch (err) {
      throw new HttpError(400, err.message);
    }
    next.cron = cronExpr;
  }
  if (patch.mode !== undefined) {
    if (!['all', 'labels', 'list'].includes(patch.mode)) {
      throw new HttpError(400, 'Mode must be all, labels or list');
    }
    next.mode = patch.mode;
  }
  if (patch.labels !== undefined) {
    if (!Array.isArray(patch.labels) || patch.labels.some((l) => typeof l !== 'string' || !l.trim())) {
      throw new HttpError(400, 'Labels must be a list of strings');
    }
    next.labels = patch.labels.map((l) => l.trim()).filter(Boolean);
  }
  if (patch.names !== undefined) {
    if (!Array.isArray(patch.names)) throw new HttpError(400, 'Names must be a list');
    next.names = patch.names.map((n) => String(n).trim()).filter(Boolean);
  }
  cfg = next;
  await writeJson(FILE(), cfg);
  log('autoupdate: settings saved', { enabled: cfg.enabled, cron: cfg.cron, mode: cfg.mode });
  return getAutoUpdate();
}

async function tick() {
  if (!cfg.enabled || running) return;
  let parsed;
  try {
    parsed = parseCron(cfg.cron);
  } catch {
    return;
  }
  const now = new Date();
  if (!matches(parsed, now)) return;
  const minuteBucket = Math.floor(now.getTime() / 60_000);
  if (cfg.lastRun?.minute === minuteBucket) return;
  await runAutoUpdate('schedule');
}

function matchesLabel(container, labels) {
  return (
    labels.length > 0 &&
    labels.some((label) => String(container.labels?.[label] ?? '').toLowerCase() === 'true')
  );
}

async function waitForUpdateJob(jobId) {
  for (let i = 0; i < 720; i++) {
    const job = getJob(jobId);
    if (job.state === 'done') return job.result;
    if (job.state === 'failed') throw new Error(job.error ?? 'update failed');
    await new Promise((r) => setTimeout(r, 2500));
  }
  throw new Error('timed out');
}

export async function runAutoUpdate(trigger = 'manual') {
  if (running) throw new HttpError(409, 'Auto-update is already running');
  running = true;
  const results = [];
  try {
    const selfId = ownContainerId();
    let targets = (await listContainers()).filter(
      (c) => c.state === 'running' && (!selfId || (!c.id.startsWith(selfId) && !selfId.startsWith(c.id))),
    );
    if (cfg.mode === 'labels') {
      targets = targets.filter((c) => matchesLabel(c, cfg.labels));
    } else if (cfg.mode === 'list') {
      targets = targets.filter((c) => cfg.names.includes(c.name));
    }

    for (const ctr of targets) {
      let targetId = ctr.id;
      try {
        const fresh = (await listContainers().catch(() => [])).find((x) => x.name === ctr.name);
        if (fresh?.id) targetId = fresh.id;
        suppress(`ctr:${targetId}`, 30 * 60_000);
        suppress(`ctr:${ctr.name}`, 30 * 60_000);
        const { job } = startUpdate(targetId);
        const res = await waitForUpdateJob(job);
        results.push({ id: res?.id ?? targetId, name: ctr.name, ok: true, unchanged: Boolean(res?.unchanged) });
        log('autoupdate:', `${ctr.name} → ${res?.unchanged ? 'already current' : 'updated'}`);
      } catch (err) {
        results.push({ id: targetId, name: ctr.name, ok: false, error: err.message });
      }
    }

    cfg.lastRun = {
      at: new Date().toISOString(),
      minute: Math.floor(Date.now() / 60_000),
      trigger,
      results,
    };
    await writeJson(FILE(), cfg);

    const updated = results.filter((r) => r.ok && !r.unchanged);
    const failed = results.filter((r) => !r.ok);
    if (updated.length > 0 || failed.length > 0) {
      event('autoUpdate', {
        title: `Auto-update: ${updated.length} updated · ${failed.length} failed`,
        message: [
          ...updated.map((r) => `✓ ${r.name}`),
          ...failed.map((r) => `✗ ${r.name}: ${r.error}`),
        ]
          .join('\n')
          .slice(0, 1200),
        severity: failed.length > 0 ? 'warning' : 'info',
      });
    }
    return results;
  } finally {
    running = false;
  }
}
