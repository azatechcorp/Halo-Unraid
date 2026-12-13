// Docker settings, default prune policies, scheduled Docker automations
// (image update watcher, scheduled prune, auto-heal, optional Trivy vulnerability scan),
// and live Node.js / Docker Engine runtime diagnostics.
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import v8 from 'node:v8';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { spawn } from 'node:child_process';
import { config, p } from './config.mjs';
import {
  HttpError,
  classifyIpAddress,
  createMutex,
  getServerLogs,
  log,
  readJson,
  validateHttpUrl,
  writeJson,
} from './util.mjs';
import { decryptSecret, encryptSecret } from './vault.mjs';
import { describeCron, matches, nextRun, parseCron } from './cron.mjs';
import {
  checkUpdates,
  containerAction,
  dockerSocketAvailable,
  engine,
  invalidateContainersCache,
  listContainers,
  onDockerImageEvent,
  ownContainerId,
  setRegistryHooks,
} from './docker.mjs';
import { invalidateUsageIndex } from './resources.mjs';
import { event, suppress } from './notify.mjs';

const FILE = () => p.conf('docker-settings.json');
const DOCKER_CONFIG_DIR = () => p.conf('docker-config');
const mutex = createMutex();

const CONTAINER_PRUNE_MODES = new Set(['none', 'stopped', 'older']);
const IMAGE_PRUNE_MODES = new Set(['none', 'dangling', 'unused', 'older']);
const VOLUME_PRUNE_MODES = new Set(['none', 'anonymous', 'all']);
const NETWORK_PRUNE_MODES = new Set(['none', 'unused', 'older']);
const BUILD_CACHE_PRUNE_MODES = new Set(['none', 'unused', 'all', 'older']);
const REGISTRY_MODES = new Set(['auto', 'dockerhub', 'ghcr', 'default']);
const REGISTRY_HOST_RE = /^[a-z0-9][a-z0-9.-]{0,200}(?::\d{1,5})?(?:\/[a-z0-9._/-]{1,120})?$/i;
const DOCKER_HUB_HOSTS = new Set([
  'docker.io',
  'index.docker.io',
  'index.docker.io/v1',
  'registry-1.docker.io',
  'registry.hub.docker.com',
]);
const DURATION_RE = /^\d+[smhd]$/i;

const DEFAULTS = {
  general: {
    defaultRegistry: '',
    baseServerUrl: '',
    updateCheckRegistry: 'auto',
    autoInjectEnv: false,
  },
  registries: [],
  prune: {
    containers: { mode: 'stopped', olderThan: '24h' },
    images: { mode: 'dangling', olderThan: '168h' },
    volumes: { mode: 'none' },
    networks: { mode: 'unused', olderThan: '24h' },
    buildCache: { mode: 'unused', olderThan: '168h' },
  },
  automations: {
    updateWatcher: {
      enabled: true,
      cron: '0 */6 * * *',
      eventDriven: false,
    },
    scheduledPrune: {
      enabled: false,
      cron: '0 3 * * 0',
    },
    autoHeal: {
      enabled: false,
      cron: '*/5 * * * *',
      mode: 'labels',
      labels: ['autoheal'],
      cooldownMin: 15,
    },
    vulnScan: {
      enabled: false,
      cron: '0 2 * * 1',
    },
  },
  githubTokenEnc: null,
  lastPrune: null,
  lastUpdateWatch: null,
  lastAutoHeal: null,
  lastVulnScan: null,
};

let store = structuredClone(DEFAULTS);
let cachedGithubToken = '';
const cachedRegistryPasswords = new Map(); // registry id -> plaintext password
let dockerConfigReady = false;
let tickTimer = null;
let pruneRunning = false;
let watchRunning = false;
let healRunning = false;
let scanRunning = false;
let trivyAvailableCache = null;
let eventDrivenTimer = null;
let unsubImageEvent = null;
const healCooldowns = new Map(); // containerId -> timestamp ms

/* ----------------------------------------------------- Event Loop Sampling */
const elMonitor = monitorEventLoopDelay({ resolution: 20 });
elMonitor.enable();
const elSamples = []; // newest first, up to 24 samples (in ms)
let elTimer = null;
const startedAtMs = Date.now();

function sampleEventLoop() {
  const meanMs = Math.max(0, Number((elMonitor.mean / 1e6).toFixed(2)));
  const maxMs = Math.max(0, Number((elMonitor.max / 1e6).toFixed(2)));
  const p99Ms = Math.max(0, Number((elMonitor.percentile(99) / 1e6).toFixed(2)));
  elSamples.unshift({ at: new Date().toISOString(), meanMs, p99Ms, maxMs });
  if (elSamples.length > 24) elSamples.length = 24;
  elMonitor.reset();
}

function startEventLoopSampler() {
  if (elTimer) return;
  elTimer = setInterval(sampleEventLoop, 5000);
  elTimer.unref?.();
}

/* ------------------------------------------------------- Normalization I/O */
function normalizeDuration(val, fallback) {
  const s = String(val ?? '').trim().toLowerCase();
  return DURATION_RE.test(s) ? s : fallback;
}

function normalizeCron(val, fallback) {
  const s = String(val ?? '').trim();
  try {
    parseCron(s);
    return s;
  } catch {
    return fallback;
  }
}

function normalizeRegistryHost(raw, { allowEmpty = false } = {}) {
  const s = String(raw ?? '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
  if (!s) {
    if (allowEmpty) return '';
    throw new HttpError(400, 'Enter a registry host (e.g. ghcr.io, docker.io, or registry.local:5000)');
  }
  if (s.includes('..') || /\s/.test(s) || s.startsWith('-') || !REGISTRY_HOST_RE.test(s)) {
    throw new HttpError(400, `Invalid Docker registry address "${s}"`);
  }
  return s.toLowerCase();
}

function isDockerHubHost(host) {
  const h = String(host ?? '').trim().toLowerCase().replace(/\/+$/, '');
  return !h || DOCKER_HUB_HOSTS.has(h);
}

function registryHostKey(host) {
  const h = String(host ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
  if (isDockerHubHost(h)) return 'docker.io';
  return h.split('/')[0];
}

function extractImageRegistryHost(ref) {
  const clean = String(ref ?? '').trim().split('@')[0];
  const slash = clean.indexOf('/');
  if (slash <= 0) return 'docker.io';
  const first = clean.slice(0, slash);
  if (first.includes('.') || first.includes(':') || first === 'localhost') {
    return registryHostKey(first);
  }
  return 'docker.io';
}

export function resolveImageRef(rawRef) {
  const ref = String(rawRef ?? '').trim();
  if (!ref) return ref;
  const def = store.general.defaultRegistry?.trim();
  if (!def || isDockerHubHost(def)) return ref;
  const slash = ref.indexOf('/');
  if (slash > 0) {
    const first = ref.slice(0, slash);
    if (first.includes('.') || first.includes(':') || first === 'localhost') return ref;
  }
  return `${def}/${ref}`;
}

export function getRegistryAuthHeader(imageRef) {
  const targetHost = extractImageRegistryHost(imageRef);
  const match = store.registries.find(
    (r) => registryHostKey(r.url) === targetHost && (r.username || cachedRegistryPasswords.get(r.id)),
  );
  if (!match) return null;
  const password = cachedRegistryPasswords.get(match.id) ?? '';
  if (!match.username && !password) return null;
  const serveraddress = isDockerHubHost(match.url) ? 'https://index.docker.io/v1/' : match.url;
  const payload = JSON.stringify({
    username: match.username || '',
    password,
    serveraddress,
  });
  return Buffer.from(payload, 'utf8').toString('base64');
}

async function syncDockerConfigFile() {
  const auths = {};
  for (const r of store.registries) {
    const password = cachedRegistryPasswords.get(r.id) ?? '';
    if (!r.username && !password) continue;
    const key = isDockerHubHost(r.url) ? 'https://index.docker.io/v1/' : r.url;
    auths[key] = {
      auth: Buffer.from(`${r.username || ''}:${password}`, 'utf8').toString('base64'),
    };
  }
  const dir = DOCKER_CONFIG_DIR();
  const cfgPath = path.join(dir, 'config.json');
  if (Object.keys(auths).length === 0) {
    dockerConfigReady = false;
    await fs.rm(cfgPath, { force: true }).catch(() => {});
    return;
  }
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await writeJson(cfgPath, { auths });
  dockerConfigReady = true;
}

export function getDockerConfigDir() {
  return dockerConfigReady ? DOCKER_CONFIG_DIR() : null;
}

function hydrateSettings(raw = {}) {
  const g = raw?.general ?? {};
  const pr = raw?.prune ?? {};
  const au = raw?.automations ?? {};
  const regs = Array.isArray(raw?.registries)
    ? raw.registries
        .filter((r) => r && typeof r === 'object' && typeof r.url === 'string' && r.url.trim())
        .map((r) => ({
          id: String(r.id || crypto.randomBytes(6).toString('hex')),
          name: String(r.name || r.url).trim().slice(0, 80),
          url: String(r.url).trim().toLowerCase(),
          username: String(r.username ?? '').trim().slice(0, 128),
          passwordEnc: r.passwordEnc ?? null,
          insecure: Boolean(r.insecure),
        }))
    : [];
  let defReg = '';
  if (typeof g.defaultRegistry === 'string' && g.defaultRegistry.trim()) {
    try {
      defReg = normalizeRegistryHost(g.defaultRegistry, { allowEmpty: true });
    } catch {
      defReg = '';
    }
  }
  return {
    general: {
      defaultRegistry: defReg,
      baseServerUrl: typeof g.baseServerUrl === 'string' ? g.baseServerUrl : '',
      updateCheckRegistry: REGISTRY_MODES.has(g.updateCheckRegistry) ? g.updateCheckRegistry : 'auto',
      autoInjectEnv: Boolean(g.autoInjectEnv),
    },
    registries: regs,
    prune: {
      containers: {
        mode: CONTAINER_PRUNE_MODES.has(pr.containers?.mode) ? pr.containers.mode : 'stopped',
        olderThan: normalizeDuration(pr.containers?.olderThan, '24h'),
      },
      images: {
        mode: IMAGE_PRUNE_MODES.has(pr.images?.mode) ? pr.images.mode : 'dangling',
        olderThan: normalizeDuration(pr.images?.olderThan, '168h'),
      },
      volumes: {
        mode: VOLUME_PRUNE_MODES.has(pr.volumes?.mode) ? pr.volumes.mode : 'none',
      },
      networks: {
        mode: NETWORK_PRUNE_MODES.has(pr.networks?.mode) ? pr.networks.mode : 'unused',
        olderThan: normalizeDuration(pr.networks?.olderThan, '24h'),
      },
      buildCache: {
        mode: BUILD_CACHE_PRUNE_MODES.has(pr.buildCache?.mode) ? pr.buildCache.mode : 'unused',
        olderThan: normalizeDuration(pr.buildCache?.olderThan, '168h'),
      },
    },
    automations: {
      updateWatcher: {
        enabled: au.updateWatcher?.enabled !== undefined ? Boolean(au.updateWatcher.enabled) : true,
        cron: normalizeCron(au.updateWatcher?.cron, DEFAULTS.automations.updateWatcher.cron),
        eventDriven: Boolean(au.updateWatcher?.eventDriven),
      },
      scheduledPrune: {
        enabled: Boolean(au.scheduledPrune?.enabled),
        cron: normalizeCron(au.scheduledPrune?.cron, DEFAULTS.automations.scheduledPrune.cron),
      },
      autoHeal: {
        enabled: Boolean(au.autoHeal?.enabled),
        cron: normalizeCron(au.autoHeal?.cron, DEFAULTS.automations.autoHeal.cron),
        mode: au.autoHeal?.mode === 'all' ? 'all' : 'labels',
        labels: Array.isArray(au.autoHeal?.labels)
          ? au.autoHeal.labels.map((s) => String(s).trim()).filter(Boolean)
          : ['autoheal'],
        cooldownMin: Math.max(1, Math.min(1440, Number(au.autoHeal?.cooldownMin) || 15)),
      },
      vulnScan: {
        enabled: Boolean(au.vulnScan?.enabled),
        cron: normalizeCron(au.vulnScan?.cron, DEFAULTS.automations.vulnScan.cron),
      },
    },
    githubTokenEnc: raw?.githubTokenEnc ?? null,
    lastPrune: raw?.lastPrune ?? null,
    lastUpdateWatch: raw?.lastUpdateWatch ?? null,
    lastAutoHeal: raw?.lastAutoHeal ?? null,
    lastVulnScan: raw?.lastVulnScan ?? null,
  };
}

const maskToken = (tok) => (tok ? `••••${String(tok).slice(-4)}` : '');

function safeNextIso(enabled, cronExpr) {
  if (!enabled) return null;
  try {
    return nextRun(cronExpr)?.toISOString() ?? null;
  } catch {
    return null;
  }
}

async function detectTrivy() {
  if (trivyAvailableCache !== null) return trivyAvailableCache;
  trivyAvailableCache = await new Promise((resolve) => {
    const child = spawn('trivy', ['--version'], { stdio: 'ignore' });
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0));
  });
  return trivyAvailableCache;
}

export async function initDockerSettings() {
  const saved = await readJson(FILE(), {});
  store = hydrateSettings(saved);
  if (store.githubTokenEnc) {
    try {
      cachedGithubToken = await decryptSecret(store.githubTokenEnc);
    } catch {
      cachedGithubToken = '';
    }
  } else {
    cachedGithubToken = '';
  }

  cachedRegistryPasswords.clear();
  for (const r of store.registries) {
    if (!r.passwordEnc) continue;
    try {
      cachedRegistryPasswords.set(r.id, await decryptSecret(r.passwordEnc));
    } catch {
      cachedRegistryPasswords.delete(r.id);
    }
  }
  await syncDockerConfigFile().catch((err) => log('docker-config sync:', err.message));
  setRegistryHooks({ resolveImageRef, getRegistryAuthHeader });

  startEventLoopSampler();

  unsubImageEvent?.();
  unsubImageEvent = onDockerImageEvent(() => {
    if (!store.automations.updateWatcher.enabled || !store.automations.updateWatcher.eventDriven) return;
    if (eventDrivenTimer) return;
    eventDrivenTimer = setTimeout(() => {
      eventDrivenTimer = null;
      void runUpdateWatch('event').catch((err) => log('update-watcher:', err.message));
    }, 15_000);
    eventDrivenTimer.unref?.();
  });

  if (tickTimer) clearInterval(tickTimer);
  tickTimer = setInterval(() => void schedulerTick().catch((err) => log('docker-settings tick:', err.message)), 30_000);
  tickTimer.unref?.();
}

export function getAutoInjectEnv() {
  return Boolean(store.general.autoInjectEnv);
}

export function getBaseServerUrl() {
  return store.general.baseServerUrl || '';
}

export function getGithubToken() {
  return cachedGithubToken;
}

function publicRegistry(r) {
  const pw = cachedRegistryPasswords.get(r.id) ?? '';
  const defKey = store.general.defaultRegistry ? registryHostKey(store.general.defaultRegistry) : 'docker.io';
  return {
    id: r.id,
    name: r.name,
    url: r.url,
    username: r.username,
    passwordSet: Boolean(pw),
    passwordHint: maskToken(pw),
    insecure: Boolean(r.insecure),
    isDefault:
      Boolean(store.general.defaultRegistry)
        ? store.general.defaultRegistry === r.url || defKey === registryHostKey(r.url)
        : isDockerHubHost(r.url),
  };
}

export async function getDockerSettings() {
  const trivyAvailable = await detectTrivy();
  return {
    general: { ...store.general },
    registries: store.registries.map(publicRegistry),
    prune: structuredClone(store.prune),
    automations: {
      updateWatcher: {
        ...store.automations.updateWatcher,
        cronDescription: describeCron(store.automations.updateWatcher.cron),
        next: safeNextIso(
          store.automations.updateWatcher.enabled,
          store.automations.updateWatcher.cron,
        ),
        running: watchRunning,
      },
      scheduledPrune: {
        ...store.automations.scheduledPrune,
        cronDescription: describeCron(store.automations.scheduledPrune.cron),
        next: safeNextIso(
          store.automations.scheduledPrune.enabled,
          store.automations.scheduledPrune.cron,
        ),
        running: pruneRunning,
      },
      autoHeal: {
        ...store.automations.autoHeal,
        cronDescription: describeCron(store.automations.autoHeal.cron),
        next: safeNextIso(store.automations.autoHeal.enabled, store.automations.autoHeal.cron),
        running: healRunning,
      },
      vulnScan: {
        ...store.automations.vulnScan,
        cronDescription: describeCron(store.automations.vulnScan.cron),
        next: safeNextIso(store.automations.vulnScan.enabled, store.automations.vulnScan.cron),
        running: scanRunning,
        trivyAvailable,
      },
      githubTokenSet: Boolean(cachedGithubToken),
      githubTokenHint: maskToken(cachedGithubToken),
    },
    lastPrune: store.lastPrune,
    lastUpdateWatch: store.lastUpdateWatch,
    lastAutoHeal: store.lastAutoHeal,
    lastVulnScan: store.lastVulnScan,
  };
}

function validateCronOrThrow(expr, label) {
  const clean = String(expr ?? '').trim();
  try {
    parseCron(clean);
  } catch (err) {
    throw new HttpError(400, `${label}: ${err.message}`);
  }
  return clean;
}

function validateDurationOrThrow(val, label) {
  const clean = String(val ?? '').trim().toLowerCase();
  if (!DURATION_RE.test(clean)) {
    throw new HttpError(400, `${label}: enter a duration like 24h, 7d, or 30m`);
  }
  return clean;
}

export function saveDockerSettings(patch = {}) {
  return mutex(async () => {
    const next = structuredClone(store);

    if (patch.general && typeof patch.general === 'object') {
      if (patch.general.defaultRegistry !== undefined) {
        const cleanReg = normalizeRegistryHost(patch.general.defaultRegistry, { allowEmpty: true });
        next.general.defaultRegistry = isDockerHubHost(cleanReg) ? '' : cleanReg;
      }
      if (patch.general.baseServerUrl !== undefined) {
        const raw = String(patch.general.baseServerUrl ?? '').trim();
        next.general.baseServerUrl = raw
          ? validateHttpUrl(raw, 'Base Server URL').replace(/\/+$/, '')
          : '';
      }
      if (patch.general.updateCheckRegistry !== undefined) {
        const reg = String(patch.general.updateCheckRegistry);
        if (!REGISTRY_MODES.has(reg)) throw new HttpError(400, 'Invalid update check registry');
        next.general.updateCheckRegistry = reg;
      }
      if (patch.general.autoInjectEnv !== undefined) {
        next.general.autoInjectEnv = Boolean(patch.general.autoInjectEnv);
      }
    }

    if (patch.prune && typeof patch.prune === 'object') {
      const pIn = patch.prune;
      if (pIn.containers) {
        if (pIn.containers.mode !== undefined) {
          if (!CONTAINER_PRUNE_MODES.has(pIn.containers.mode)) {
            throw new HttpError(400, 'Invalid container prune mode');
          }
          next.prune.containers.mode = pIn.containers.mode;
        }
        if (pIn.containers.olderThan !== undefined) {
          next.prune.containers.olderThan = validateDurationOrThrow(
            pIn.containers.olderThan,
            'Containers older than',
          );
        }
      }
      if (pIn.images) {
        if (pIn.images.mode !== undefined) {
          if (!IMAGE_PRUNE_MODES.has(pIn.images.mode)) {
            throw new HttpError(400, 'Invalid image prune mode');
          }
          next.prune.images.mode = pIn.images.mode;
        }
        if (pIn.images.olderThan !== undefined) {
          next.prune.images.olderThan = validateDurationOrThrow(
            pIn.images.olderThan,
            'Images older than',
          );
        }
      }
      if (pIn.volumes && pIn.volumes.mode !== undefined) {
        if (!VOLUME_PRUNE_MODES.has(pIn.volumes.mode)) {
          throw new HttpError(400, 'Invalid volume prune mode');
        }
        next.prune.volumes.mode = pIn.volumes.mode;
      }
      if (pIn.networks) {
        if (pIn.networks.mode !== undefined) {
          if (!NETWORK_PRUNE_MODES.has(pIn.networks.mode)) {
            throw new HttpError(400, 'Invalid network prune mode');
          }
          next.prune.networks.mode = pIn.networks.mode;
        }
        if (pIn.networks.olderThan !== undefined) {
          next.prune.networks.olderThan = validateDurationOrThrow(
            pIn.networks.olderThan,
            'Networks older than',
          );
        }
      }
      if (pIn.buildCache) {
        if (pIn.buildCache.mode !== undefined) {
          if (!BUILD_CACHE_PRUNE_MODES.has(pIn.buildCache.mode)) {
            throw new HttpError(400, 'Invalid build cache prune mode');
          }
          next.prune.buildCache.mode = pIn.buildCache.mode;
        }
        if (pIn.buildCache.olderThan !== undefined) {
          next.prune.buildCache.olderThan = validateDurationOrThrow(
            pIn.buildCache.olderThan,
            'Build cache older than',
          );
        }
      }
    }

    if (patch.automations && typeof patch.automations === 'object') {
      const aIn = patch.automations;
      if (aIn.updateWatcher) {
        if (aIn.updateWatcher.enabled !== undefined) {
          next.automations.updateWatcher.enabled = Boolean(aIn.updateWatcher.enabled);
        }
        if (aIn.updateWatcher.cron !== undefined) {
          next.automations.updateWatcher.cron = validateCronOrThrow(
            aIn.updateWatcher.cron,
            'Image Update Watcher schedule',
          );
        }
        if (aIn.updateWatcher.eventDriven !== undefined) {
          next.automations.updateWatcher.eventDriven = Boolean(aIn.updateWatcher.eventDriven);
        }
      }
      if (aIn.scheduledPrune) {
        if (aIn.scheduledPrune.enabled !== undefined) {
          next.automations.scheduledPrune.enabled = Boolean(aIn.scheduledPrune.enabled);
        }
        if (aIn.scheduledPrune.cron !== undefined) {
          next.automations.scheduledPrune.cron = validateCronOrThrow(
            aIn.scheduledPrune.cron,
            'Scheduled Prune schedule',
          );
        }
      }
      if (aIn.autoHeal) {
        if (aIn.autoHeal.enabled !== undefined) {
          next.automations.autoHeal.enabled = Boolean(aIn.autoHeal.enabled);
        }
        if (aIn.autoHeal.cron !== undefined) {
          next.automations.autoHeal.cron = validateCronOrThrow(
            aIn.autoHeal.cron,
            'Auto-Heal schedule',
          );
        }
        if (aIn.autoHeal.mode !== undefined) {
          if (!['all', 'labels'].includes(aIn.autoHeal.mode)) {
            throw new HttpError(400, 'Auto-Heal mode must be all or labels');
          }
          next.automations.autoHeal.mode = aIn.autoHeal.mode;
        }
        if (aIn.autoHeal.labels !== undefined) {
          if (!Array.isArray(aIn.autoHeal.labels)) {
            throw new HttpError(400, 'Auto-Heal labels must be a list');
          }
          next.automations.autoHeal.labels = aIn.autoHeal.labels
            .map((s) => String(s).trim())
            .filter(Boolean);
        }
        if (aIn.autoHeal.cooldownMin !== undefined) {
          const n = Number(aIn.autoHeal.cooldownMin);
          if (!Number.isFinite(n) || n < 1 || n > 1440) {
            throw new HttpError(400, 'Auto-Heal cooldown must be 1–1440 minutes');
          }
          next.automations.autoHeal.cooldownMin = Math.round(n);
        }
      }
      if (aIn.vulnScan) {
        if (aIn.vulnScan.enabled !== undefined) {
          next.automations.vulnScan.enabled = Boolean(aIn.vulnScan.enabled);
        }
        if (aIn.vulnScan.cron !== undefined) {
          next.automations.vulnScan.cron = validateCronOrThrow(
            aIn.vulnScan.cron,
            'Vulnerability Scan schedule',
          );
        }
      }
      if (aIn.clearGithubToken) {
        next.githubTokenEnc = null;
        cachedGithubToken = '';
      } else if (typeof aIn.githubToken === 'string' && aIn.githubToken.trim()) {
        const tok = aIn.githubToken.trim();
        if (tok.length > 512) throw new HttpError(400, 'GitHub token is too long');
        next.githubTokenEnc = await encryptSecret(tok);
        cachedGithubToken = tok;
      }
    }

    store = next;
    await writeJson(FILE(), store);
    log('docker-settings: saved');
    return getDockerSettings();
  });
}

/* ----------------------------------------------------- Docker Registries */
export function saveRegistry(input = {}) {
  return mutex(async () => {
    const id = input.id ? String(input.id).trim() : '';
    const url = normalizeRegistryHost(input.url);
    const name = String(input.name ?? '').trim().slice(0, 80) || url;
    const username = String(input.username ?? '').trim().slice(0, 128);
    const insecure = Boolean(input.insecure);
    const setAsDefault = Boolean(input.setAsDefault);

    const existingIdx = id ? store.registries.findIndex((r) => r.id === id) : -1;
    if (id && existingIdx < 0) throw new HttpError(404, 'Registry not found');
    if (existingIdx < 0 && store.registries.length >= 24) {
      throw new HttpError(400, 'Up to 24 registries are supported');
    }

    const dup = store.registries.find(
      (r, i) => i !== existingIdx && registryHostKey(r.url) === registryHostKey(url) && r.url === url,
    );
    if (dup) throw new HttpError(409, `A registry for "${url}" already exists`);

    const regId = existingIdx >= 0 ? store.registries[existingIdx].id : crypto.randomBytes(6).toString('hex');
    let passwordEnc = existingIdx >= 0 ? store.registries[existingIdx].passwordEnc : null;
    let plainPassword = existingIdx >= 0 ? cachedRegistryPasswords.get(regId) ?? '' : '';

    if (input.clearPassword) {
      passwordEnc = null;
      plainPassword = '';
    } else if (typeof input.password === 'string' && input.password.length > 0) {
      if (input.password.length > 1024) throw new HttpError(400, 'Registry password/token is too long');
      passwordEnc = await encryptSecret(input.password);
      plainPassword = input.password;
    }

    const entry = { id: regId, name, url, username, passwordEnc, insecure };
    const next = structuredClone(store);
    if (existingIdx >= 0) next.registries[existingIdx] = entry;
    else next.registries.push(entry);

    if (setAsDefault) {
      next.general.defaultRegistry = isDockerHubHost(url) ? '' : url;
    }

    store = next;
    if (plainPassword) cachedRegistryPasswords.set(regId, plainPassword);
    else cachedRegistryPasswords.delete(regId);

    await writeJson(FILE(), store);
    await syncDockerConfigFile();
    log('docker-registry:', `${existingIdx >= 0 ? 'updated' : 'added'} ${url}`);
    return getDockerSettings();
  });
}

export function deleteRegistry(id) {
  return mutex(async () => {
    const cleanId = String(id ?? '').trim();
    const idx = store.registries.findIndex((r) => r.id === cleanId);
    if (idx < 0) throw new HttpError(404, 'Registry not found');
    const removed = store.registries[idx];
    const next = structuredClone(store);
    next.registries.splice(idx, 1);
    if (next.general.defaultRegistry && next.general.defaultRegistry === removed.url) {
      next.general.defaultRegistry = '';
    }
    store = next;
    cachedRegistryPasswords.delete(cleanId);
    await writeJson(FILE(), store);
    await syncDockerConfigFile();
    log('docker-registry:', `removed ${removed.url}`);
    return getDockerSettings();
  });
}

async function isSafeBearerRealm(tokenUrl, { allowInsecure = false } = {}) {
  if (tokenUrl.protocol !== 'https:' && !(allowInsecure && tokenUrl.protocol === 'http:')) {
    return false;
  }
  const host = tokenUrl.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    return allowInsecure && host !== '169.254.169.254';
  }
  const direct = classifyIpAddress(host);
  if (direct.valid) {
    if (direct.linkLocal || direct.unspecified) return false;
    return allowInsecure ? true : !direct.private;
  }
  try {
    const records = await dns.lookup(host, { all: true });
    for (const r of records) {
      const cls = classifyIpAddress(r.address);
      if (cls.valid && (cls.linkLocal || cls.unspecified || (!allowInsecure && cls.private))) {
        return false;
      }
    }
  } catch {
    return false;
  }
  return true;
}

export async function testRegistry(input = {}) {
  const id = input.id ? String(input.id).trim() : '';
  const saved = id ? store.registries.find((r) => r.id === id) : null;
  const url = normalizeRegistryHost(input.url || saved?.url);
  const insecure = input.insecure !== undefined ? Boolean(input.insecure) : Boolean(saved?.insecure);
  const username =
    input.username !== undefined ? String(input.username).trim() : (saved?.username ?? '');
  // Only reuse saved password when target registry URL and TLS mode match the saved profile verbatim
  const sameSavedRegistry = Boolean(saved && saved.url === url && Boolean(saved.insecure) === insecure);
  const password =
    typeof input.password === 'string' && input.password.length > 0
      ? input.password
      : sameSavedRegistry
        ? (cachedRegistryPasswords.get(saved.id) ?? '')
        : '';

  const probeHost = isDockerHubHost(url) ? 'registry-1.docker.io' : url.split('/')[0];
  const proto = insecure ? 'http' : 'https';
  const endpoint = `${proto}://${probeHost}/v2/`;
  const headers = { accept: 'application/json' };
  if (username || password) {
    headers.authorization = `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`;
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  timer.unref?.();
  try {
    const res = await fetch(endpoint, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: ctrl.signal,
    });
    const hasAuthChallenge = Boolean(res.headers.get('www-authenticate'));
    const challenge = res.headers.get('www-authenticate') ?? '';
    await res.body?.cancel().catch(() => {});

    if (res.status === 200) {
      return {
        ok: true,
        status: res.status,
        endpoint,
        authRequired: false,
        message: `Connected to ${probeHost} (HTTP 200).`,
      };
    }
    if (res.status === 401 && hasAuthChallenge) {
      // Bearer token registries (Docker Hub, GHCR, Quay) respond 401 on /v2/ with Bearer realm — test token exchange if creds given.
      const realmMatch = /realm="([^"]+)"/i.exec(challenge);
      const serviceMatch = /service="([^"]+)"/i.exec(challenge);
      if (realmMatch && (username || password)) {
        try {
          const tokenUrl = new URL(realmMatch[1]);
          if (await isSafeBearerRealm(tokenUrl, { allowInsecure: insecure })) {
            if (serviceMatch) tokenUrl.searchParams.set('service', serviceMatch[1]);
            const tRes = await fetch(tokenUrl, {
              method: 'GET',
              headers: {
                authorization: `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`,
              },
              redirect: 'error',
              signal: ctrl.signal,
            });
            await tRes.body?.cancel().catch(() => {});
            if (tRes.ok) {
              return {
                ok: true,
                status: tRes.status,
                endpoint,
                authRequired: true,
                message: `Authenticated successfully with ${probeHost}.`,
              };
            }
            return {
              ok: false,
              status: tRes.status,
              endpoint,
              authRequired: true,
              message: `${probeHost} rejected the credentials (HTTP ${tRes.status}).`,
            };
          }
        } catch {
          // Fall back to reachability result below
        }
      }
      return {
        ok: true,
        status: res.status,
        endpoint,
        authRequired: true,
        message: username
          ? `${probeHost} is reachable (Bearer auth challenge received).`
          : `${probeHost} is reachable (authentication required for private images).`,
      };
    }
    return {
      ok: false,
      status: res.status,
      endpoint,
      authRequired: res.status === 401 || res.status === 403,
      message: `${probeHost} responded with HTTP ${res.status}.`,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      endpoint,
      authRequired: false,
      message:
        err?.name === 'AbortError'
          ? `Timed out reaching ${endpoint}`
          : `Couldn’t reach ${endpoint}: ${err?.message ?? 'network error'}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

/* ----------------------------------------------------------- Prune Runner */
function dockerUntil(duration) {
  // Docker accepts Go duration strings directly in `until` filter (e.g. "24h", "168h"); convert "7d" -> "168h".
  const m = /^(\d+)([smhd])$/i.exec(String(duration ?? '').trim());
  if (!m) return '24h';
  const n = Number(m[1]);
  const unit = m[2].toLowerCase();
  if (unit === 'd') return `${n * 24}h`;
  return `${n}${unit}`;
}

export async function runPrune(overridePolicy = null, trigger = 'manual') {
  if (!dockerSocketAvailable()) {
    throw new HttpError(501, 'Docker prune needs the Docker socket mounted (/var/run/docker.sock)');
  }
  if (pruneRunning) throw new HttpError(409, 'A prune run is already in progress');
  pruneRunning = true;
  const policy = overridePolicy ? { ...store.prune, ...overridePolicy } : store.prune;
  const summary = {
    at: new Date().toISOString(),
    minute: Math.floor(Date.now() / 60_000),
    trigger,
    reclaimedBytes: 0,
    containers: { deleted: 0, reclaimed: 0, skipped: policy.containers.mode === 'none' },
    images: { deleted: 0, reclaimed: 0, skipped: policy.images.mode === 'none' },
    volumes: { deleted: 0, reclaimed: 0, skipped: policy.volumes.mode === 'none' },
    networks: { deleted: 0, reclaimed: 0, skipped: policy.networks.mode === 'none' },
    buildCache: { deleted: 0, reclaimed: 0, skipped: policy.buildCache.mode === 'none' },
    errors: [],
  };

  try {
    // Containers
    if (policy.containers.mode !== 'none') {
      try {
        const filters =
          policy.containers.mode === 'older'
            ? { until: [dockerUntil(policy.containers.olderThan)] }
            : {};
        const qs = Object.keys(filters).length
          ? `?filters=${encodeURIComponent(JSON.stringify(filters))}`
          : '';
        const res = await engine('POST', `/containers/prune${qs}`, undefined, { timeout: 120_000 });
        summary.containers.deleted = res?.ContainersDeleted?.length ?? 0;
        summary.containers.reclaimed = res?.SpaceReclaimed ?? 0;
        summary.reclaimedBytes += summary.containers.reclaimed;
      } catch (err) {
        summary.errors.push(`containers: ${err.message}`);
      }
    }

    // Images
    if (policy.images.mode !== 'none') {
      try {
        const filters = {};
        if (policy.images.mode === 'dangling') {
          filters.dangling = ['true'];
        } else if (policy.images.mode === 'unused') {
          filters.dangling = ['false'];
        } else if (policy.images.mode === 'older') {
          filters.dangling = ['false'];
          filters.until = [dockerUntil(policy.images.olderThan)];
        }
        const qs = `?filters=${encodeURIComponent(JSON.stringify(filters))}`;
        const res = await engine('POST', `/images/prune${qs}`, undefined, { timeout: 180_000 });
        const entries = Array.isArray(res?.ImagesDeleted) ? res.ImagesDeleted : [];
        summary.images.deleted = entries.filter((e) => e?.Deleted || e?.Untagged).length;
        summary.images.reclaimed = res?.SpaceReclaimed ?? 0;
        summary.reclaimedBytes += summary.images.reclaimed;
      } catch (err) {
        summary.errors.push(`images: ${err.message}`);
      }
    }

    // Volumes
    if (policy.volumes.mode !== 'none') {
      try {
        const qs =
          policy.volumes.mode === 'all'
            ? `?filters=${encodeURIComponent(JSON.stringify({ all: ['true'] }))}`
            : '';
        let res;
        try {
          res = await engine('POST', `/volumes/prune${qs}`, undefined, { timeout: 120_000 });
        } catch (err) {
          if (qs && (err.status === 400 || /invalid filter/i.test(err.message ?? ''))) {
            res = await engine('POST', '/volumes/prune', undefined, { timeout: 120_000 });
          } else {
            throw err;
          }
        }
        summary.volumes.deleted = res?.VolumesDeleted?.length ?? 0;
        summary.volumes.reclaimed = res?.SpaceReclaimed ?? 0;
        summary.reclaimedBytes += summary.volumes.reclaimed;
      } catch (err) {
        summary.errors.push(`volumes: ${err.message}`);
      }
    }

    // Networks
    if (policy.networks.mode !== 'none') {
      try {
        const filters =
          policy.networks.mode === 'older'
            ? { until: [dockerUntil(policy.networks.olderThan)] }
            : {};
        const qs = Object.keys(filters).length
          ? `?filters=${encodeURIComponent(JSON.stringify(filters))}`
          : '';
        const res = await engine('POST', `/networks/prune${qs}`, undefined, { timeout: 120_000 });
        summary.networks.deleted = res?.NetworksDeleted?.length ?? 0;
      } catch (err) {
        summary.errors.push(`networks: ${err.message}`);
      }
    }

    // Build Cache
    if (policy.buildCache.mode !== 'none') {
      try {
        const params = new URLSearchParams();
        if (policy.buildCache.mode === 'all') {
          params.set('all', '1');
        } else if (policy.buildCache.mode === 'older') {
          params.set('filters', JSON.stringify({ until: [dockerUntil(policy.buildCache.olderThan)] }));
        }
        const qs = params.toString() ? `?${params.toString()}` : '';
        const res = await engine('POST', `/build/prune${qs}`, undefined, { timeout: 180_000 });
        summary.buildCache.deleted = res?.CachesDeleted?.length ?? 0;
        summary.buildCache.reclaimed = res?.SpaceReclaimed ?? 0;
        summary.reclaimedBytes += summary.buildCache.reclaimed;
      } catch (err) {
        summary.errors.push(`build cache: ${err.message}`);
      }
    }

    invalidateContainersCache();
    invalidateUsageIndex();
    store.lastPrune = summary;
    await writeJson(FILE(), store);
    log(
      'docker-prune:',
      `${trigger} reclaimed ${summary.reclaimedBytes}B (${summary.containers.deleted}c/${summary.images.deleted}i/${summary.volumes.deleted}v/${summary.networks.deleted}n/${summary.buildCache.deleted}bc)`,
    );
    return summary;
  } finally {
    pruneRunning = false;
  }
}

/* ----------------------------------------------------- Automation Runners */
export async function runUpdateWatch(trigger = 'manual') {
  if (watchRunning) return store.lastUpdateWatch;
  watchRunning = true;
  try {
    const res = await checkUpdates();
    const record = {
      at: new Date().toISOString(),
      minute: Math.floor(Date.now() / 60_000),
      trigger,
      total: res.total,
      updates: res.updates,
      unknownCount: res.unknown.length,
    };
    store.lastUpdateWatch = record;
    await writeJson(FILE(), store);
    log('update-watcher:', `${trigger} found ${res.updates.length}/${res.total} updates`);
    return record;
  } finally {
    watchRunning = false;
  }
}

export async function runAutoHeal(trigger = 'manual') {
  if (!dockerSocketAvailable()) {
    throw new HttpError(501, 'Auto-Heal needs the Docker socket mounted (/var/run/docker.sock)');
  }
  if (healRunning) throw new HttpError(409, 'Auto-Heal check is already running');
  healRunning = true;
  const now = Date.now();
  const cooldownMs = (store.automations.autoHeal.cooldownMin || 15) * 60_000;
  const healed = [];
  const failed = [];
  try {
    const selfId = ownContainerId();
    const ctrs = await listContainers({ background: true });
    const liveIds = new Set(ctrs.map((c) => c.id));
    for (const [cid, ts] of healCooldowns) {
      if (now - ts >= cooldownMs || !liveIds.has(cid)) healCooldowns.delete(cid);
    }
    for (const c of ctrs) {
      if (c.state !== 'running' || c.health !== 'unhealthy') continue;
      if (selfId && (c.id.startsWith(selfId) || selfId.startsWith(c.id))) continue;
      if (store.automations.autoHeal.mode === 'labels') {
        const wanted = store.automations.autoHeal.labels;
        const ok =
          wanted.length > 0 &&
          wanted.some((lbl) => String(c.labels?.[lbl] ?? '').toLowerCase() === 'true');
        if (!ok) continue;
      }
      const lastHeal = healCooldowns.get(c.id) ?? 0;
      if (now - lastHeal < cooldownMs) continue;
      try {
        suppress(`ctr:${c.id}`, 5 * 60_000);
        suppress(`ctr:${c.name}`, 5 * 60_000);
        await containerAction(c.id, 'restart');
        healCooldowns.set(c.id, now);
        healed.push(c.name);
        log('auto-heal:', `restarted unhealthy container ${c.name}`);
      } catch (err) {
        failed.push({ name: c.name, error: err.message });
      }
    }
    const record = {
      at: new Date().toISOString(),
      minute: Math.floor(now / 60_000),
      trigger,
      healed,
      failed,
    };
    store.lastAutoHeal = record;
    await writeJson(FILE(), store);
    if (healed.length > 0 || failed.length > 0) {
      event('containerStopped', {
        title: `Auto-Heal: ${healed.length} restarted${failed.length ? ` · ${failed.length} failed` : ''}`,
        message: [
          ...healed.map((n) => `↻ ${n} (unhealthy)`),
          ...failed.map((f) => `✗ ${f.name}: ${f.error}`),
        ].join('\n'),
        severity: failed.length > 0 ? 'warning' : 'info',
      });
    }
    return record;
  } finally {
    healRunning = false;
  }
}

export async function runVulnScan(trigger = 'manual') {
  const hasTrivy = await detectTrivy();
  if (!hasTrivy) {
    throw new HttpError(501, 'Trivy binary is not available on this host');
  }
  if (!dockerSocketAvailable()) {
    throw new HttpError(501, 'Vulnerability scan needs the Docker socket mounted');
  }
  if (scanRunning) throw new HttpError(409, 'A vulnerability scan is already running');
  scanRunning = true;
  try {
    const cacheDir = p.conf('trivy-cache');
    await fs.mkdir(cacheDir, { recursive: true }).catch(() => {});
    const scanEnv = {
      ...process.env,
      TRIVY_CACHE_DIR: process.env.TRIVY_CACHE_DIR || cacheDir,
    };
    delete scanEnv.UNRAID_API_KEY;
    delete scanEnv.HALO_ADMIN_PASSWORD;
    delete scanEnv.HALO_ADMIN_USER;
    if (config.dockerSocket.startsWith('/') && !process.env.DOCKER_HOST) {
      scanEnv.DOCKER_HOST = `unix://${config.dockerSocket}`;
    }
    const dockerCfgDir = getDockerConfigDir();
    if (dockerCfgDir && !process.env.DOCKER_CONFIG) {
      scanEnv.DOCKER_CONFIG = dockerCfgDir;
    }

    const ctrs = await listContainers({ background: true });
    const uniqueRefs = [
      ...new Set(
        ctrs
          .map((c) => `${c.image}:${c.tag}`)
          .filter((r) => r && !r.startsWith(':') && !r.startsWith('-')),
      ),
    ];
    const MAX_TRIVY_STDOUT = 32 * 1024 * 1024;
    const MAX_TRIVY_STDERR = 256 * 1024;
    const results = [];
    for (const ref of uniqueRefs.slice(0, 30)) {
      const counts = { critical: 0, high: 0, medium: 0, low: 0 };
      let error = null;
      try {
        const raw = await new Promise((resolve, reject) => {
          const chunks = [];
          const errChunks = [];
          let outBytes = 0;
          let errBytes = 0;
          let settled = false;
          let killTimer = null;
          const child = spawn(
            'trivy',
            ['image', '--quiet', '--scanners', 'vuln', '--image-src', 'docker,remote', '--format', 'json', '--', ref],
            { env: scanEnv },
          );
          const stopChild = () => {
            try {
              child.stdout?.destroy();
              child.stderr?.destroy();
              child.kill('SIGTERM');
            } catch {
              // Ignore
            }
            killTimer = setTimeout(() => {
              try {
                child.kill('SIGKILL');
              } catch {
                // Ignore
              }
            }, 5000);
            killTimer.unref?.();
          };
          const finish = (err, val) => {
            if (settled) return;
            settled = true;
            clearTimeout(t);
            clearTimeout(killTimer);
            if (err) reject(err);
            else resolve(val);
          };
          const t = setTimeout(() => {
            stopChild();
            finish(new Error('Scan timed out'));
          }, 180_000);
          t.unref?.();
          child.stdout.on('data', (d) => {
            if (settled) return;
            outBytes += d.length;
            if (outBytes > MAX_TRIVY_STDOUT) {
              stopChild();
              finish(new Error('Trivy output exceeded 32 MiB limit'));
              return;
            }
            chunks.push(d);
          });
          child.stderr.on('data', (d) => {
            if (settled || errBytes >= MAX_TRIVY_STDERR) return;
            errBytes += d.length;
            errChunks.push(d);
          });
          child.on('error', (e) => finish(e));
          child.on('close', (code) => {
            if (code !== 0) {
              const errMsg = Buffer.concat(errChunks).toString('utf8').trim().split('\n').pop();
              finish(new Error(errMsg || `trivy exited with code ${code}`));
            } else {
              finish(null, Buffer.concat(chunks).toString('utf8'));
            }
          });
        });
        const report = JSON.parse(raw || '{}');
        for (const r of report.Results ?? []) {
          for (const v of r.Vulnerabilities ?? []) {
            const sev = String(v.Severity ?? '').toLowerCase();
            if (sev in counts) counts[sev] += 1;
          }
        }
      } catch (err) {
        error = err.message;
      }
      results.push({ image: ref, ...counts, error });
    }
    const record = {
      at: new Date().toISOString(),
      minute: Math.floor(Date.now() / 60_000),
      trigger,
      scanned: results.length,
      results,
    };
    store.lastVulnScan = record;
    await writeJson(FILE(), store);
    log('vuln-scan:', `${trigger} scanned ${results.length} images`);
    return record;
  } finally {
    scanRunning = false;
  }
}

async function schedulerTick() {
  const now = new Date();
  const minuteBucket = Math.floor(now.getTime() / 60_000);

  const tryRun = (cfg, lastRun, fn) => {
    if (!cfg?.enabled) return;
    if (lastRun?.minute === minuteBucket) return;
    try {
      const parsed = parseCron(cfg.cron);
      if (matches(parsed, now)) {
        void fn('schedule').catch((err) => log('automation:', err.message));
      }
    } catch {
      // Invalid cron
    }
  };

  tryRun(store.automations.updateWatcher, store.lastUpdateWatch, runUpdateWatch);
  tryRun(store.automations.scheduledPrune, store.lastPrune, (t) => runPrune(null, t));
  tryRun(store.automations.autoHeal, store.lastAutoHeal, runAutoHeal);
  if (trivyAvailableCache) {
    tryRun(store.automations.vulnScan, store.lastVulnScan, runVulnScan);
  }
}

/* ----------------------------------------------------- Runtime Diagnostics */
export async function getDockerDiagnostics() {
  const mem = process.memoryUsage();
  const heapStats = v8.getHeapStatistics();
  const activeResources =
    typeof process.getActiveResourcesInfo === 'function' ? process.getActiveResourcesInfo() : [];

  let dockerInfo = null;
  let dockerDf = null;
  if (dockerSocketAvailable()) {
    const [infoRes, dfRes] = await Promise.allSettled([
      engine('GET', '/info', undefined, { timeout: 6000 }),
      engine('GET', '/system/df', undefined, { timeout: 12_000 }),
    ]);
    if (infoRes.status === 'fulfilled' && infoRes.value && typeof infoRes.value === 'object') {
      const d = infoRes.value;
      dockerInfo = {
        serverVersion: d.ServerVersion ?? null,
        apiVersion: d.ApiVersion ?? null,
        os: d.OperatingSystem ?? null,
        arch: d.Architecture ?? null,
        storageDriver: d.Driver ?? null,
        cgroupDriver: d.CgroupDriver ?? null,
        cgroupVersion: d.CgroupVersion ?? null,
        containers: d.Containers ?? 0,
        containersRunning: d.ContainersRunning ?? 0,
        containersPaused: d.ContainersPaused ?? 0,
        containersStopped: d.ContainersStopped ?? 0,
        images: d.Images ?? 0,
        ncpu: d.NCPU ?? 0,
        memTotal: d.MemTotal ?? 0,
      };
    }
    if (dfRes.status === 'fulfilled' && dfRes.value && typeof dfRes.value === 'object') {
      const df = dfRes.value;
      const sum = (arr, fn) => (Array.isArray(arr) ? arr.reduce((a, x) => a + (fn(x) || 0), 0) : 0);
      const imagesTotal = sum(df.Images, (i) => i.Size);
      const imagesActive = Array.isArray(df.Images)
        ? df.Images.filter((i) => (i.Containers ?? 0) > 0).length
        : 0;
      const imagesReclaimable = sum(df.Images, (i) => ((i.Containers ?? 0) === 0 ? i.Size : 0));
      const containersTotal = sum(df.Containers, (c) => c.SizeRw ?? 0);
      const containersReclaimable = sum(df.Containers, (c) =>
        c.State !== 'running' ? c.SizeRw ?? 0 : 0,
      );
      const volumesTotal = sum(df.Volumes, (v) => v.UsageData?.Size ?? 0);
      const volumesReclaimable = sum(df.Volumes, (v) =>
        (v.UsageData?.RefCount ?? 0) === 0 ? v.UsageData?.Size ?? 0 : 0,
      );
      const buildCacheTotal = sum(df.BuildCache, (b) => b.Size);
      const buildCacheReclaimable = sum(df.BuildCache, (b) => (!b.InUse ? b.Size : 0));
      dockerDf = {
        images: {
          count: Array.isArray(df.Images) ? df.Images.length : 0,
          active: imagesActive,
          size: imagesTotal,
          reclaimable: imagesReclaimable,
        },
        containers: {
          count: Array.isArray(df.Containers) ? df.Containers.length : 0,
          active: Array.isArray(df.Containers)
            ? df.Containers.filter((c) => c.State === 'running').length
            : 0,
          size: containersTotal,
          reclaimable: containersReclaimable,
        },
        volumes: {
          count: Array.isArray(df.Volumes) ? df.Volumes.length : 0,
          active: Array.isArray(df.Volumes)
            ? df.Volumes.filter((v) => (v.UsageData?.RefCount ?? 0) > 0).length
            : 0,
          size: volumesTotal,
          reclaimable: volumesReclaimable,
        },
        buildCache: {
          count: Array.isArray(df.BuildCache) ? df.BuildCache.length : 0,
          active: Array.isArray(df.BuildCache) ? df.BuildCache.filter((b) => b.InUse).length : 0,
          size: buildCacheTotal,
          reclaimable: buildCacheReclaimable,
        },
      };
    }
  }

  return {
    capturedAt: new Date().toISOString(),
    runtime: {
      nodeVersion: process.version,
      platform: `${process.platform}/${process.arch}`,
      cpus: os.cpus().length,
      pid: process.pid,
      uptimeSec: Math.floor((Date.now() - startedAtMs) / 1000),
      activeResources: activeResources.length,
      resourceSummary: activeResources.reduce((acc, r) => {
        acc[r] = (acc[r] || 0) + 1;
        return acc;
      }, {}),
      dockerSocket: dockerSocketAvailable(),
    },
    memory: {
      rss: mem.rss,
      heapUsed: mem.heapUsed,
      heapTotal: mem.heapTotal,
      heapLimit: heapStats.heap_size_limit,
      external: mem.external,
      arrayBuffers: mem.arrayBuffers,
      malloced: heapStats.malloced_memory,
      nativeContexts: heapStats.number_of_native_contexts,
    },
    eventLoop: {
      meanMs: Math.max(0, Number((elMonitor.mean / 1e6).toFixed(2))),
      p99Ms: Math.max(0, Number((elMonitor.percentile(99) / 1e6).toFixed(2))),
      maxMs: Math.max(0, Number((elMonitor.max / 1e6).toFixed(2))),
      samples: elSamples.slice(0, 16),
    },
    docker: dockerInfo,
    diskUsage: dockerDf,
    logs: getServerLogs(120),
  };
}
