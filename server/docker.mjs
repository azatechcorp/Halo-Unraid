// Docker Engine API over /var/run/docker.sock (with Linux cgroup v2/v1 direct telemetry),
// Unraid GraphQL API fallback & template update integration, background pull/recreate jobs,
// --net=container: dependent rebuilding, registry digest update checks, and NDJSON activity stream.
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import crypto from 'node:crypto';
import { config } from './config.mjs';
import { HttpError, Ring, exists, log, num, redactEnvList, sleep } from './util.mjs';
import { gqlStatus, isSchemaError, mutate, mutateFirst, query } from './unraid.mjs';

export const dockerSocketAvailable = () => exists(config.dockerSocket);

export function imagePath(ref) {
  const parts = String(ref ?? '').split('/');
  if (parts.length === 0 || parts.some((s) => !s || s === '.' || s === '..')) {
    throw new HttpError(400, 'Bad image reference');
  }
  return parts.map((s) => encodeURIComponent(s).replace(/%3A/gi, ':')).join('/');
}

export function safeContainerId(id) {
  const s = String(id ?? '');
  if (!s || s.includes('..') || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(s)) {
    throw new HttpError(400, 'Bad container id');
  }
  return s;
}

const dockerAgent = new http.Agent({ keepAlive: true, maxSockets: 6, keepAliveMsecs: 15_000 });
const MAX_ENGINE_BYTES = 64 * 1024 * 1024;

export function engine(method, apiPath, body, { raw = false, timeout = 30_000, headers: extraHeaders = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const reqHeaders = {
      ...extraHeaders,
      ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
    };
    const req = http.request(
      {
        agent: dockerAgent,
        socketPath: config.dockerSocket,
        path: apiPath,
        method,
        timeout,
        headers: reqHeaders,
      },
      (res) => {
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > MAX_ENGINE_BYTES) {
            req.destroy(new Error('Docker API response exceeded 64 MiB limit'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          if ((res.statusCode ?? 500) >= 400) {
            let msg = buf.toString('utf8');
            try {
              msg = JSON.parse(msg).message ?? msg;
            } catch {
              // Keep raw text
            }
            const status = [400, 404, 409].includes(res.statusCode) ? res.statusCode : 502;
            return reject(new HttpError(status, `Docker: ${msg.trim()}`));
          }
          if (raw) return resolve(buf);
          const text = buf.toString('utf8');
          try {
            resolve(text ? JSON.parse(text) : null);
          } catch {
            resolve(text);
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('Docker API timed out')));
    req.on('error', (err) => reject(new HttpError(502, `Docker socket: ${err.message}`)));
    req.end(payload);
  });
}

/* ----------------------------------------------------------- Live Stats */
const stats = new Map();
let statsTimer = null;
let statsRunning = false;
let lastDockerReadAt = 0;
let lastStatsViewAt = 0;
let lastStatsAt = 0;

const readSmall = async (file) => {
  try {
    return await fsp.readFile(file, 'utf8');
  } catch {
    return null;
  }
};

let cgroupLayout = null;
let cgroupCheckedAt = 0;

async function detectCgroupLayout(sampleIds) {
  const ids = Array.isArray(sampleIds) ? sampleIds.filter(Boolean).slice(0, 3) : [sampleIds].filter(Boolean);
  if (process.platform !== 'linux' || ids.length === 0) return 'none';
  const roots = [...new Set(['/host/cgroup', `${config.hostSys}/fs/cgroup`, '/sys/fs/cgroup'])];
  for (const sampleId of ids) {
    for (const base of roots) {
      const v2Candidates = [
        (id) => `${base}/docker/${id}`,
        (id) => `${base}/system.slice/docker-${id}.scope`,
        (id) => `${base}/unified/docker/${id}`,
      ];
      for (const dirOf of v2Candidates) {
        if (await readSmall(`${dirOf(sampleId)}/cpu.stat`)) {
          return {
            kind: 'v2',
            paths: (id) => {
              const d = dirOf(id);
              return {
                cpu: `${d}/cpu.stat`,
                mem: `${d}/memory.current`,
                memStat: `${d}/memory.stat`,
                memMax: `${d}/memory.max`,
              };
            },
          };
        }
      }
      if (await readSmall(`${base}/cpuacct/docker/${sampleId}/cpuacct.usage`)) {
        return {
          kind: 'v1',
          paths: (id) => ({
            cpu: `${base}/cpuacct/docker/${id}/cpuacct.usage`,
            mem: `${base}/memory/docker/${id}/memory.usage_in_bytes`,
            memStat: `${base}/memory/docker/${id}/memory.stat`,
            memMax: `${base}/memory/docker/${id}/memory.limit_in_bytes`,
          }),
        };
      }
    }
  }
  return 'none';
}

async function sampleContainerCgroup(id, layout) {
  const f = layout.paths(id);
  const [cpuTxt, memTxt, statTxt, maxTxt] = await Promise.all([
    readSmall(f.cpu),
    readSmall(f.mem),
    readSmall(f.memStat),
    readSmall(f.memMax),
  ]);
  if (!cpuTxt || !memTxt) return false;

  let cpuNs = 0;
  if (layout.kind === 'v2') {
    const m = cpuTxt.match(/^usage_usec\s+(\d+)/m);
    if (!m) return false;
    cpuNs = Number(m[1]) * 1000;
  } else {
    cpuNs = num(cpuTxt.trim(), -1);
    if (cpuNs < 0) return false;
  }

  const nowNs = Number(process.hrtime.bigint());
  const rawMem = num(memTxt.trim(), 0);
  const inactive = num(
    statTxt?.match(/^(?:total_inactive_file|inactive_file)\s+(\d+)/m)?.[1] ??
      statTxt?.match(/^cache\s+(\d+)/m)?.[1],
    0,
  );
  const maxRaw = maxTxt?.trim();
  const maxNum = maxRaw && maxRaw !== 'max' ? num(maxRaw, 0) : 0;
  const limit = maxNum > 0 && maxNum < 1e15 ? maxNum : 0;

  const entry = stats.get(id) ?? { hist: new Ring(90) };
  if (entry.cgPrev && nowNs > entry.cgPrev.nowNs && cpuNs >= entry.cgPrev.cpuNs) {
    entry.cpu = Math.max(0, ((cpuNs - entry.cgPrev.cpuNs) / (nowNs - entry.cgPrev.nowNs)) * 100);
  }
  entry.cgPrev = { cpuNs, nowNs };
  entry.mem = Math.max(0, rawMem - inactive);
  entry.limit = limit;
  entry.hist.push(entry.cpu ?? 0);
  stats.set(id, entry);
  return true;
}

export function touchDockerActivity() {
  lastDockerReadAt = Date.now();
}

export function touchDockerStatsActivity() {
  const now = Date.now();
  const wasIdle = now - lastStatsViewAt > 25_000;
  lastStatsViewAt = now;
  lastDockerReadAt = now;
  if (wasIdle && statsTimer && !statsRunning) void sampleStats(true);
}

async function sampleStats(force = false) {
  if (statsRunning) return;
  const now = Date.now();
  const viewingStats = now - lastStatsViewAt < 25_000;
  if (!viewingStats && !force) return;

  const usingCgroup = cgroupLayout && cgroupLayout !== 'none';
  const cadence = usingCgroup ? 8000 : 20_000;
  if (!force && lastStatsAt && now - lastStatsAt < cadence) return;

  statsRunning = true;
  lastStatsAt = now;
  try {
    let list;
    try {
      list = await engine('GET', '/containers/json');
    } catch {
      return;
    }
    if (!Array.isArray(list)) return;

    if (
      list.length > 0 &&
      (cgroupLayout === null || (cgroupLayout === 'none' && now - cgroupCheckedAt > 10 * 60_000))
    ) {
      cgroupCheckedAt = now;
      cgroupLayout = await detectCgroupLayout(list.map((c) => c.Id));
    }

    if (cgroupLayout && cgroupLayout !== 'none') {
      let okCount = 0;
      for (let i = 0; i < list.length; i += 8) {
        const res = await Promise.all(list.slice(i, i + 8).map((c) => sampleContainerCgroup(c.Id, cgroupLayout)));
        okCount += res.filter(Boolean).length;
      }
      if (okCount === 0 && list.length > 0) cgroupLayout = 'none';
    }

    if (!cgroupLayout || cgroupLayout === 'none') {
      for (let i = 0; i < list.length; i += 2) {
        if (i > 0) await sleep(100);
        await Promise.all(
          list.slice(i, i + 2).map(async (c) => {
            try {
              const s = await engine('GET', `/containers/${c.Id}/stats?stream=false&one-shot=true`, undefined, {
                timeout: 8000,
              });
              const e = stats.get(c.Id) ?? { hist: new Ring(90) };
              const cpuTotal = num(s.cpu_stats?.cpu_usage?.total_usage);
              const sys = num(s.cpu_stats?.system_cpu_usage);
              const cpus =
                num(s.cpu_stats?.online_cpus) || (s.cpu_stats?.cpu_usage?.percpu_usage?.length ?? 1);
              const preSys = num(s.precpu_stats?.system_cpu_usage, 0);
              if (e.prev && sys > e.prev.sys) {
                e.cpu = Math.max(0, ((cpuTotal - e.prev.cpu) / (sys - e.prev.sys)) * cpus * 100);
              } else if (preSys > 0 && sys > preSys) {
                const pct =
                  ((cpuTotal - num(s.precpu_stats?.cpu_usage?.total_usage)) / (sys - preSys)) * cpus * 100;
                e.cpu = Number.isFinite(pct) && pct > 0 ? pct : 0;
              }
              e.prev = { cpu: cpuTotal, sys };
              const ms = s.memory_stats ?? {};
              e.mem = Math.max(
                0,
                num(ms.usage) -
                  num(ms.stats?.inactive_file ?? ms.stats?.total_inactive_file ?? ms.stats?.cache),
              );
              e.limit = num(ms.limit);
              e.hist.push(e.cpu ?? 0);
              stats.set(c.Id, e);
            } catch {
              // Container stopped mid-sample
            }
          }),
        );
      }
    }

    const alive = new Set(list.map((c) => c.Id));
    for (const id of stats.keys()) {
      if (!alive.has(id)) stats.delete(id);
    }
  } finally {
    statsRunning = false;
  }
}

export function startDockerSampler() {
  if (statsTimer || !dockerSocketAvailable()) return;
  statsTimer = setInterval(() => void sampleStats(false), 8000);
  statsTimer.unref?.();
}

/* ----------------------------------------------------------- Container List */
async function fetchExtras() {
  if (!gqlStatus.configured) return new Map();
  const d = await query('dockerExtras', {
    docker: { containers: { id: 1, names: 1, autoStart: 1, isUpdateAvailable: 1, isOrphaned: 1 } },
  });
  return new Map(
    (d.docker?.containers ?? []).map((c) => [String((c.names ?? [])[0] ?? '').replace(/^\//, ''), c]),
  );
}

const apiExtras = () => fetchExtras().catch(() => new Map());

let extrasCache = { at: 0, p: null };
const invalidateExtras = () => {
  extrasCache = { at: 0, p: null };
};

function cachedExtras() {
  if (!extrasCache.p || Date.now() - extrasCache.at > 120_000) {
    const p = fetchExtras();
    extrasCache = { at: Date.now(), p };
    p.catch(() => {
      if (extrasCache.p === p) invalidateExtras();
    });
  }
  return extrasCache.p.catch(() => new Map());
}

let containersCache = { at: 0, p: null };
export const invalidateContainersCache = () => {
  containersCache = { at: 0, p: null };
};

const normalizeState = (s) =>
  ['running', 'exited', 'paused', 'restarting', 'created', 'dead'].includes(s) ? s : 'exited';

function splitImage(ref) {
  let clean = String(ref ?? '');
  const at = clean.indexOf('@');
  if (at > 0) clean = clean.slice(0, at);
  const colon = clean.lastIndexOf(':');
  return colon > clean.lastIndexOf('/') ? [clean.slice(0, colon), clean.slice(colon + 1)] : [clean, 'latest'];
}

const knownUpdates = new Map(); // name -> { imageId, available, at }
const KNOWN_TTL_MS = 6 * 3_600_000;

function resolveUpdateFlag(name, imageId, apiFlag) {
  const k = knownUpdates.get(name);
  if (k && k.imageId === imageId && Date.now() - k.at < KNOWN_TTL_MS) return k.available;
  return Boolean(apiFlag);
}

export function parseHealth(status) {
  const s = String(status ?? '');
  if (/\(healthy\)/i.test(s)) return 'healthy';
  if (/\(unhealthy\)/i.test(s)) return 'unhealthy';
  if (/\(health:\s*starting\)/i.test(s)) return 'starting';
  return null;
}

async function fetchContainers() {
  if (!dockerSocketAvailable()) return listFromApi();
  const [list, extras] = await Promise.all([engine('GET', '/containers/json?all=1'), cachedExtras()]);
  return (Array.isArray(list) ? list : [])
    .map((c) => {
      const name = String(c.Names?.[0] ?? c.Id).replace(/^\//, '');
      const [image, tag = 'latest'] = splitImage(c.Image);
      const s = stats.get(c.Id);
      const x = extras.get(name);
      const labels = c.Labels ?? {};
      const ports = [...new Set((c.Ports ?? []).map((pt) => `${pt.PublicPort ?? pt.PrivatePort}/${pt.Type}`))];
      const seenPortMap = new Set();
      const portMap = [];
      for (const pt of c.Ports ?? []) {
        if (!pt.PublicPort) continue;
        const key = `${pt.PublicPort}:${pt.PrivatePort}/${pt.Type ?? 'tcp'}`;
        if (seenPortMap.has(key)) continue;
        seenPortMap.add(key);
        portMap.push({ private: pt.PrivatePort, public: pt.PublicPort, type: pt.Type ?? 'tcp' });
      }
      const ips = Object.values(c.NetworkSettings?.Networks ?? {})
        .map((ep) => String(ep?.IPAddress ?? '').trim())
        .filter(Boolean);
      const health = parseHealth(c.Status);
      return {
        id: c.Id,
        name,
        image,
        tag,
        state: normalizeState(c.State),
        health,
        status: c.Status,
        autoStart: x?.autoStart ?? null,
        updateAvailable: resolveUpdateFlag(name, c.ImageID, x?.isUpdateAvailable),
        labels,
        cpu: c.State === 'running' ? s?.cpu ?? 0 : 0,
        memBytes: c.State === 'running' ? s?.mem ?? 0 : 0,
        memLimit: s?.limit ?? 0,
        network: c.HostConfig?.NetworkMode ?? Object.keys(c.NetworkSettings?.Networks ?? {})[0] ?? '—',
        ip: ips[0] ?? null,
        ports,
        portMap,
        webUi: labels['net.unraid.docker.webui'] || null,
        icon: labels['net.unraid.docker.icon'] || null,
        managed: labels['net.unraid.docker.managed'] ?? null,
        createdAt: new Date(num(c.Created) * 1000).toISOString(),
        cpuHistory: s?.hist.values ?? [],
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function listContainers(opts = {}) {
  if (opts.stats) touchDockerStatsActivity();
  else if (!opts.background) touchDockerActivity();
  const now = Date.now();
  if (!containersCache.p || now - containersCache.at > 1000) {
    const p = fetchContainers();
    containersCache = { at: now, p };
    p.catch(() => {
      if (containersCache.p === p) invalidateContainersCache();
    });
  }
  return containersCache.p;
}

async function listFromApi() {
  const d = await query('docker', {
    docker: {
      containers: {
        id: 1,
        names: 1,
        image: 1,
        state: 1,
        status: 1,
        autoStart: 1,
        isUpdateAvailable: 1,
        webUiUrl: 1,
        iconUrl: 1,
        networkSettings: 1,
        hostConfig: { networkMode: 1 },
        created: 1,
        ports: { privatePort: 1, publicPort: 1, type: 1 },
      },
    },
  });
  return (d.docker?.containers ?? [])
    .map((c) => {
      const [image, tag] = splitImage(c.image ?? '');
      const apiIps = Object.values(c.networkSettings?.Networks ?? {})
        .map((ep) => String(ep?.IPAddress ?? '').trim())
        .filter(Boolean);
      return {
        id: c.id,
        name: String((c.names ?? [])[0] ?? c.id).replace(/^\//, ''),
        image,
        tag,
        state: normalizeState(String(c.state ?? '').toLowerCase()),
        health: parseHealth(c.status),
        status: c.status ?? '',
        autoStart: c.autoStart ?? null,
        updateAvailable: Boolean(c.isUpdateAvailable),
        cpu: 0,
        memBytes: 0,
        memLimit: 0,
        network: c.hostConfig?.networkMode ?? '—',
        ip: apiIps[0] ?? null,
        ports: (c.ports ?? []).map((pt) => `${pt.publicPort ?? pt.privatePort}/${String(pt.type).toLowerCase()}`),
        portMap: (c.ports ?? [])
          .filter((pt) => pt.publicPort)
          .map((pt) => ({ private: pt.privatePort, public: pt.publicPort })),
        webUi: c.webUiUrl || null,
        icon: c.iconUrl || null,
        managed: null,
        createdAt: c.created ? new Date(num(c.created) * 1000).toISOString() : '',
        cpuHistory: [],
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/* --------------------------------------------------------- Lifecycle Actions */
const usageInvalidators = new Set();
export function onDockerMutation(fn) {
  usageInvalidators.add(fn);
}
function notifyMutation() {
  invalidateExtras();
  invalidateContainersCache();
  for (const fn of usageInvalidators) {
    try {
      fn();
    } catch {
      // Ignore
    }
  }
}

export async function containerAction(id, action) {
  const cid = safeContainerId(id);
  if (!['start', 'stop', 'restart', 'pause', 'unpause'].includes(action)) {
    throw new HttpError(400, 'Unknown action');
  }
  notifyMutation();
  if (dockerSocketAvailable()) {
    await engine(
      'POST',
      `/containers/${encodeURIComponent(cid)}/${action}${action === 'stop' || action === 'restart' ? '?t=10' : ''}`,
    );
    notifyMutation();
    return;
  }
  const runVerb = (verb) =>
    mutateFirst(
      [
        `mutation($id: PrefixedID!) { docker { ${verb}(id: $id) { id } } }`,
        `mutation($id: String!) { docker { ${verb}(id: $id) { id } } }`,
        `mutation($id: ID!) { docker { ${verb}(id: $id) { id } } }`,
      ],
      { id: cid },
    );
  if (action === 'restart') {
    await runVerb('stop');
    await runVerb('start');
    notifyMutation();
    return;
  }
  await runVerb(action);
  notifyMutation();
}

/* --------------------------------------------------------- Pull & Recreate */
const refPath = (ref) => ref.split('/').map(encodeURIComponent).join('/');
const isPinnedDigest = (ref) => ref.includes('@') || ref.startsWith('sha256:');

let registryHooks = {
  resolveImageRef: (ref) => ref,
  getRegistryAuthHeader: () => null,
};

export function setRegistryHooks(hooks = {}) {
  registryHooks = {
    resolveImageRef: typeof hooks.resolveImageRef === 'function' ? hooks.resolveImageRef : (r) => r,
    getRegistryAuthHeader:
      typeof hooks.getRegistryAuthHeader === 'function' ? hooks.getRegistryAuthHeader : () => null,
  };
}

function friendlyPullError(msg, ref) {
  if (/toomanyrequests|rate limit/i.test(msg)) {
    return `Docker Hub's download limit was reached, so ${ref} couldn't be pulled. Try again in a few hours, or sign in to Docker Hub on the server.`;
  }
  if (/unauthorized|denied|authentication required/i.test(msg)) {
    return `The registry refused access to ${ref}. Private images need a "docker login" on the server. (${msg})`;
  }
  if (/manifest unknown|manifest for .* not found|not found/i.test(msg)) {
    return `${ref} wasn't found in its registry — the tag may have been renamed or removed. (${msg})`;
  }
  if (/no space left/i.test(msg)) {
    return `The Docker image (docker.img or its folder) is full, so ${ref} couldn't be pulled. Free up space and try again.`;
  }
  if (/timeout|no such host|connection refused|network is unreachable|TLS handshake/i.test(msg)) {
    return `Couldn't reach the registry for ${ref}: ${msg}`;
  }
  return `Couldn't pull ${ref}: ${msg}`;
}

async function pullImage(image, tag, onStep) {
  const ref = `${image}:${tag}`;
  onStep?.(`Pulling ${ref}`);
  const authHeader = registryHooks.getRegistryAuthHeader(image);
  const apiPath = `/images/create?fromImage=${encodeURIComponent(image)}&tag=${encodeURIComponent(tag)}`;

  return new Promise((resolve, reject) => {
    let settled = false;
    let unchanged = false;
    let carry = '';
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(val);
    };

    const req = http.request(
      {
        agent: dockerAgent,
        socketPath: config.dockerSocket,
        path: apiPath,
        method: 'POST',
        timeout: 20 * 60_000,
        headers: authHeader ? { 'X-Registry-Auth': authHeader } : {},
      },
      (res) => {
        const statusCode = res.statusCode ?? 500;
        if (statusCode >= 400) {
          const errChunks = [];
          let errLen = 0;
          res.on('data', (c) => {
            if (errLen < 16_384) {
              errChunks.push(c);
              errLen += c.length;
            }
          });
          res.on('end', () => {
            let msg = Buffer.concat(errChunks).toString('utf8');
            try {
              msg = JSON.parse(msg).message ?? msg;
            } catch {
              // Keep raw text
            }
            finish(new HttpError(502, friendlyPullError(msg.trim(), ref)));
          });
          return;
        }

        const handleLine = (line) => {
          const trimmed = line.trim();
          if (!trimmed) return;
          let parsed;
          try {
            parsed = JSON.parse(trimmed);
          } catch {
            return;
          }
          const errMsg = parsed?.errorDetail?.message ?? parsed?.error;
          if (errMsg) {
            req.destroy();
            finish(new HttpError(502, friendlyPullError(String(errMsg), ref)));
            return;
          }
          if (parsed?.status) {
            onStep?.(parsed.status);
            if (/up to date/i.test(parsed.status)) unchanged = true;
          }
        };

        res.on('data', (chunk) => {
          if (settled) return;
          carry += chunk.toString('utf8');
          let nl;
          while ((nl = carry.indexOf('\n')) >= 0) {
            const line = carry.slice(0, nl);
            carry = carry.slice(nl + 1);
            handleLine(line);
            if (settled) return;
          }
          if (carry.length > 128 * 1024) carry = carry.slice(-64 * 1024);
        });
        res.on('end', () => {
          if (carry) handleLine(carry);
          finish(null, { unchanged });
        });
        res.on('error', (err) => finish(new HttpError(502, friendlyPullError(err.message, ref))));
      },
    );

    req.on('timeout', () => req.destroy(new Error('Docker API timed out')));
    req.on('error', (err) => finish(new HttpError(502, friendlyPullError(err.message, ref))));
    req.end();
  });
}

const jsonEqual = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

function buildFreshConfig(cfg, oldImageCfg, containerId, networkMode, portBindings) {
  const next = { ...cfg };
  if (oldImageCfg) {
    const imgEnv = new Set(oldImageCfg.Env ?? []);
    next.Env = (cfg.Env ?? []).filter((e) => !imgEnv.has(e));
    const imgLabels = oldImageCfg.Labels ?? {};
    next.Labels = Object.fromEntries(
      Object.entries(cfg.Labels ?? {}).filter(([k, v]) => imgLabels[k] !== v),
    );
    for (const key of [
      'Cmd',
      'Entrypoint',
      'WorkingDir',
      'User',
      'StopSignal',
      'Healthcheck',
      'Shell',
      'OnBuild',
      'ArgsEscaped',
    ]) {
      if (jsonEqual(cfg[key], oldImageCfg[key])) delete next[key];
    }
    const imgVols = oldImageCfg.Volumes ?? {};
    if (next.Volumes) {
      next.Volumes = Object.fromEntries(Object.entries(next.Volumes).filter(([k]) => !(k in imgVols)));
    }
    const imgPorts = oldImageCfg.ExposedPorts ?? {};
    if (next.ExposedPorts) {
      next.ExposedPorts = Object.fromEntries(
        Object.entries(next.ExposedPorts).filter(([k]) => !(k in imgPorts) || (portBindings && k in portBindings)),
      );
    }
  }
  if (next.Hostname && containerId.startsWith(next.Hostname)) delete next.Hostname;
  if (String(networkMode ?? '').startsWith('container:')) {
    delete next.Hostname;
    delete next.Domainname;
    delete next.ExposedPorts;
    delete next.MacAddress;
  }
  return next;
}

async function replaceContainer(info, { imageRef, config: ctrCfg, hostConfig, start = info.State.Running }) {
  const id = info.Id;
  const name = info.Name.replace(/^\//, '');
  const wasRunning = Boolean(info.State?.Running);
  const networks = String(hostConfig.NetworkMode ?? '').startsWith('container:')
    ? {}
    : info.NetworkSettings?.Networks ?? {};
  const netNames = Object.keys(networks);
  const modeNet = String(hostConfig.NetworkMode ?? '');
  const primary = modeNet && modeNet in networks ? modeNet : netNames[0];
  const others = netNames.filter((n) => n !== primary);

  const buildEndpoint = (n) => {
    const ep = networks[n];
    return {
      IPAMConfig: ep.IPAMConfig,
      Links: ep.Links,
      Aliases: (ep.Aliases ?? []).filter((a) => a !== info.Config?.Hostname && !id.startsWith(a)),
      MacAddress: ep.MacAddress || undefined,
    };
  };

  const body = {
    ...ctrCfg,
    Image: imageRef,
    HostConfig: hostConfig,
    NetworkingConfig: primary ? { EndpointsConfig: { [primary]: buildEndpoint(primary) } } : undefined,
  };

  const backupName = `${name}-halo-old-${Date.now()}`;
  if (wasRunning) await engine('POST', `/containers/${id}/stop?t=15`, undefined, { timeout: 60_000 });
  await engine('POST', `/containers/${id}/rename?name=${encodeURIComponent(backupName)}`);

  let created;
  try {
    created = await engine('POST', `/containers/create?name=${encodeURIComponent(name)}`, body);
    for (const net of others) {
      await engine('POST', `/networks/${encodeURIComponent(net)}/connect`, {
        Container: created.Id,
        EndpointConfig: buildEndpoint(net),
      });
    }
    if (start) await engine('POST', `/containers/${created.Id}/start`, undefined, { timeout: 60_000 });
  } catch (err) {
    log(`replacing ${name} failed, rolling back: ${err.message}`);
    if (created?.Id) await engine('DELETE', `/containers/${created.Id}?force=true`).catch(() => {});
    await engine('POST', `/containers/${id}/rename?name=${encodeURIComponent(name)}`).catch(() => {});
    if (wasRunning) await engine('POST', `/containers/${id}/start`).catch(() => {});
    throw new HttpError(
      502,
      `${name} couldn't be recreated, so the original was put back: ${err.message.replace(/^Docker: /, '')}`,
    );
  }

  await engine('DELETE', `/containers/${id}?force=true`).catch(() => {});
  return created.Id;
}

async function rebuildDependents(oldId, name, parentRunning) {
  const rebuilt = [];
  const failed = [];
  const all = await engine('GET', '/containers/json?all=1');
  for (const c of Array.isArray(all) ? all : []) {
    const mode = String(c.HostConfig?.NetworkMode ?? '');
    if (!mode.startsWith('container:')) continue;
    const target = mode.slice('container:'.length);
    if (target !== name && !(target.length >= 12 && oldId.startsWith(target))) continue;

    const info = await engine('GET', `/containers/${c.Id}/json`);
    const depName = info.Name.replace(/^\//, '');
    const hostConfig = { ...info.HostConfig, NetworkMode: `container:${name}` };
    try {
      await replaceContainer(info, {
        imageRef: info.Config.Image,
        config: buildFreshConfig(info.Config, null, info.Id, hostConfig.NetworkMode),
        hostConfig,
        start: Boolean(info.State?.Running && parentRunning),
      });
      rebuilt.push(depName);
      log(`rebuilt ${depName}: its network container ${name} was recreated`);
    } catch (err) {
      failed.push(`${depName}: ${err.message}`);
    }
  }
  return { rebuilt, failed };
}

let cachedSelfId;
export function ownContainerId() {
  if (cachedSelfId !== undefined) return cachedSelfId;
  try {
    const mountinfo = fs.readFileSync('/proc/self/mountinfo', 'utf8');
    const m = mountinfo.match(/\/containers\/([0-9a-f]{64})\/hostname/);
    if (m) {
      cachedSelfId = m[1];
      return cachedSelfId;
    }
    const cgroup = fs.readFileSync('/proc/self/cgroup', 'utf8');
    const cm = cgroup.match(/docker[-/]([0-9a-f]{64})/);
    cachedSelfId = cm ? cm[1] : null;
  } catch {
    cachedSelfId = null;
  }
  return cachedSelfId;
}

async function refreshUnraidDigests() {
  if (!gqlStatus.configured) return 'off';
  try {
    await mutate('mutation { refreshDockerDigests }', {}, { timeout: 5 * 60_000 });
    return 'refreshed';
  } catch (err) {
    return isSchemaError(err) ? 'unsupported' : `failed: ${err.message}`;
  }
}

async function unraidNativeUpdate(apiId, onStep) {
  onStep('unRAID is pulling and rebuilding from the template');
  try {
    await mutate(
      'mutation($id: PrefixedID!) { docker { updateContainer(id: $id) { id } } }',
      { id: apiId },
      { timeout: 30 * 60_000 },
    );
    return true;
  } catch (err) {
    if (isSchemaError(err)) return null;
    throw new HttpError(502, `unRAID couldn't update it: ${err.message}`);
  }
}

async function engineUpdate(info, onStep) {
  const name = info.Name.replace(/^\//, '');
  const imageRef = info.Config.Image;
  if (isPinnedDigest(imageRef)) {
    throw new HttpError(
      400,
      `${name} is pinned to an exact image (${imageRef.slice(0, 40)}…). Change it to a tag in the template to update.`,
    );
  }
  const [image, tag] = splitImage(imageRef);
  onStep(`Pulling ${image}:${tag}`);
  await pullImage(image, tag);

  const fresh = await engine('GET', `/images/${refPath(`${image}:${tag}`)}/json`);
  if (fresh.Id === info.Image) {
    knownUpdates.set(name, { imageId: info.Image, available: false, at: Date.now() });
    return { unchanged: true };
  }

  onStep('Recreating the container');
  const oldImage = await engine('GET', `/images/${encodeURIComponent(info.Image)}/json`).catch(() => null);
  const nextCfg = buildFreshConfig(
    info.Config,
    oldImage?.Config,
    info.Id,
    info.HostConfig?.NetworkMode,
    info.HostConfig?.PortBindings,
  );
  const newId = await replaceContainer(info, {
    imageRef,
    config: nextCfg,
    hostConfig: info.HostConfig,
  });

  onStep('Reconnecting containers that share its network');
  const deps = await rebuildDependents(info.Id, name, Boolean(info.State?.Running));

  await engine('DELETE', `/images/${encodeURIComponent(info.Image)}`).catch(() => {});
  knownUpdates.set(name, { imageId: fresh.Id, available: false, at: Date.now() });
  void refreshUnraidDigests();
  return { unchanged: false, id: newId, dependents: deps.rebuilt, dependentErrors: deps.failed };
}

async function runUpdate(id, onStep) {
  if (!dockerSocketAvailable()) {
    const ok = await unraidNativeUpdate(id, onStep);
    if (ok === null) {
      throw new HttpError(
        501,
        'This unRAID version can’t update containers through its API. Mount the Docker socket (/var/run/docker.sock) or use unRAID’s Docker page.',
      );
    }
    return { unchanged: false, via: 'unraid' };
  }

  const info = await engine('GET', `/containers/${encodeURIComponent(id)}/json`);
  const name = info.Name.replace(/^\//, '');
  const selfId = ownContainerId();
  const extra = (await apiExtras()).get(name);

  if (extra?.id && extra.isOrphaned !== true) {
    const ok = await unraidNativeUpdate(extra.id, onStep);
    if (ok) {
      const current = await engine('GET', `/containers/${encodeURIComponent(name)}/json`).catch(() => null);
      if (current) knownUpdates.set(name, { imageId: current.Image, available: false, at: Date.now() });
      return { unchanged: Boolean(current && current.Image === info.Image), id: current?.Id, via: 'unraid' };
    }
  }

  if (selfId && info.Id === selfId) {
    throw new HttpError(
      409,
      'Halo can’t replace its own container while it’s running. Update Halo from unRAID’s Docker page.',
    );
  }
  return { ...(await engineUpdate(info, onStep)), via: 'halo' };
}

/* ----------------------------------------------------------- Background Jobs */
const jobs = new Map();
const updating = new Set();

function pruneJobs() {
  const now = Date.now();
  for (const [k, j] of jobs) {
    if (j.state !== 'running' && now - (j.finishedAt ?? j.at) > 3_600_000) jobs.delete(k);
  }
  while (jobs.size > 100) {
    const oldest = [...jobs.entries()].find(([, j]) => j.state !== 'running');
    if (!oldest) break;
    jobs.delete(oldest[0]);
  }
}

export function startUpdate(id) {
  const cid = safeContainerId(id);
  if (updating.has(cid)) throw new HttpError(409, 'This container is already being updated');
  pruneJobs();
  const job = crypto.randomUUID();
  const entry = {
    id: job,
    container: cid,
    state: 'running',
    step: 'Starting',
    result: null,
    error: null,
    at: Date.now(),
  };
  jobs.set(job, entry);
  updating.add(cid);

  runUpdate(cid, (step) => {
    entry.step = step;
  })
    .then((res) => {
      entry.state = 'done';
      entry.result = res;
    })
    .catch((err) => {
      entry.state = 'failed';
      entry.error = err.message;
      log(`update ${cid} failed: ${err.message}`);
    })
    .finally(() => {
      updating.delete(cid);
      entry.at = Date.now();
      entry.finishedAt = entry.at;
      notifyMutation();
    });

  return { job };
}

export function getJob(jobId) {
  const j = jobs.get(jobId);
  if (!j) throw new HttpError(404, 'Update job not found (Halo may have restarted)');
  return { state: j.state, step: j.step, result: j.result, error: j.error };
}

/* ----------------------------------------------------- Registry Digest Check */
async function engineCheck() {
  const list = await engine('GET', '/containers/json?all=1');
  const byRef = new Map();
  for (const c of Array.isArray(list) ? list : []) {
    if (c.Image && !isPinnedDigest(c.Image)) {
      if (!byRef.has(c.Image)) byRef.set(c.Image, []);
      byRef.get(c.Image).push(c);
    }
  }

  const unknown = [];
  const queue = [...byRef.entries()];
  const worker = async () => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      const [ref, ctrs] = item;
      const [image, tag] = splitImage(ref);
      try {
        const local = await engine('GET', `/images/${refPath(`${image}:${tag}`)}/json`);
        if (!local.RepoDigests?.length) throw new Error('built locally — no registry to compare with');
        const authHeader = registryHooks.getRegistryAuthHeader(image);
        const remote = await engine('GET', `/distribution/${refPath(`${image}:${tag}`)}/json`, undefined, {
          timeout: 30_000,
          headers: authHeader ? { 'X-Registry-Auth': authHeader } : {},
        });
        const digest = remote?.Descriptor?.digest;
        if (!digest) throw new Error('registry gave no digest');
        const tagCurrent = local.RepoDigests.some((d) => d.endsWith(`@${digest}`));
        for (const c of ctrs) {
          knownUpdates.set(c.Names[0].replace(/^\//, ''), {
            imageId: c.ImageID,
            available: !tagCurrent || c.ImageID !== local.Id,
            at: Date.now(),
          });
        }
      } catch (err) {
        for (const c of ctrs) {
          unknown.push({
            name: c.Names[0].replace(/^\//, ''),
            reason: String(err.message).replace(/^Docker: /, ''),
          });
        }
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  const activeNames = new Set(
    (Array.isArray(list) ? list : []).map((c) => String((c.Names ?? [])[0] ?? '').replace(/^\//, '')).filter(Boolean),
  );
  const now = Date.now();
  for (const [k, v] of knownUpdates) {
    if (!activeNames.has(k) || now - (v?.at ?? 0) > KNOWN_TTL_MS) knownUpdates.delete(k);
  }
  return { unknown };
}

export async function checkUpdates() {
  const [unraid, halo] = await Promise.all([
    refreshUnraidDigests(),
    dockerSocketAvailable() ? engineCheck() : null,
  ]);
  notifyMutation();
  const list = await listContainers();
  return {
    updates: list.filter((c) => c.updateAvailable).map((c) => c.name),
    total: list.length,
    unknown: halo?.unknown ?? [],
    unraid,
  };
}

let checkTimer = null;
export function startUpdateChecks() {
  if (checkTimer || !dockerSocketAvailable() || gqlStatus.configured) return;
  const run = () => void engineCheck().catch((err) => log('update check failed:', err.message));
  setTimeout(run, 60_000).unref?.();
  checkTimer = setInterval(run, 12 * 3_600_000);
  checkTimer.unref?.();
}

/* ----------------------------------------------------------- Container Logs */
export async function containerLogs(id, tail = 300) {
  if (!dockerSocketAvailable()) {
    throw new HttpError(501, 'Container logs need the Docker socket mounted (/var/run/docker.sock)');
  }
  const cid = safeContainerId(id);
  const encoded = encodeURIComponent(cid);
  const info = await engine('GET', `/containers/${encoded}/json`);
  const safeTail = Math.max(1, Math.min(2000, Number(tail) || 300));
  const buf = await engine(
    'GET',
    `/containers/${encoded}/logs?stdout=1&stderr=1&timestamps=1&tail=${safeTail}`,
    undefined,
    { raw: true },
  );

  let text = '';
  if (info.Config?.Tty) {
    text = buf.toString('utf8');
  } else {
    const parts = [];
    for (let i = 0; i + 8 <= buf.length; ) {
      const len = buf.readUInt32BE(i + 4);
      const end = Math.min(buf.length, i + 8 + len);
      parts.push(buf.subarray(i + 8, end).toString('utf8'));
      i = end;
      if (len === 0 && i === buf.length) break;
    }
    text = parts.join('');
  }

  return text
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const m = line.match(/^(\d{4}-\d{2}-\d{2}T\S+)\s(.*)$/);
      return m ? { ts: m[1], line: m[2] } : { ts: null, line };
    });
}

/* -------------------------------------------------- Inspect / Delete / Create */
function parseInspectPorts(ports) {
  if (Array.isArray(ports)) {
    return ports
      .filter(Boolean)
      .map((pt) => ({ ip: pt.HostIp, hostPort: pt.HostPort, containerPort: `${pt.PrivatePort}/${pt.Type}` }));
  }
  if (!ports || typeof ports !== 'object') return [];
  const out = [];
  for (const [containerPort, bindings] of Object.entries(ports)) {
    if (Array.isArray(bindings) && bindings.length > 0) {
      for (const b of bindings) {
        out.push({ ip: b?.HostIp || undefined, hostPort: b?.HostPort || undefined, containerPort });
      }
    } else {
      out.push({ containerPort });
    }
  }
  return out;
}

export async function inspectContainer(id, { includeSecrets = true } = {}) {
  if (!dockerSocketAvailable()) {
    throw new HttpError(501, 'Container details need the Docker socket mounted (/var/run/docker.sock)');
  }
  const cid = safeContainerId(id);
  const d = await engine('GET', `/containers/${encodeURIComponent(cid)}/json`);
  const hc = d.HostConfig ?? {};
  const cfg = d.Config ?? {};
  const ns = d.NetworkSettings ?? {};
  const rawEnv = cfg.Env ?? [];
  return {
    id: d.Id,
    name: String(d.Name ?? '').replace(/^\//, ''),
    image: cfg.Image,
    status: d.State?.Status,
    created: d.Created,
    startedAt: d.State?.StartedAt,
    finishedAt: d.State?.FinishedAt,
    env: includeSecrets ? rawEnv : redactEnvList(rawEnv),
    envRedacted: !includeSecrets,
    cmd: cfg.Cmd,
    entrypoint: cfg.Entrypoint,
    workingDir: cfg.WorkingDir,
    user: cfg.User,
    labels: cfg.Labels ?? {},
    binds: hc.Binds ?? [],
    restartPolicy: hc.RestartPolicy?.Name,
    networkMode: hc.NetworkMode,
    privileged: Boolean(hc.Privileged),
    memory: hc.Memory || undefined,
    cpus: hc.NanoCpus ? hc.NanoCpus / 1e9 : undefined,
    ports: parseInspectPorts(ns.Ports),
    networks: Object.entries(ns.Networks ?? {}).map(([k, v]) => ({ name: k, ip: v?.IPAddress })),
    logDriver: hc.LogConfig?.Type,
  };
}

export async function deleteContainer(id, force = false) {
  if (!dockerSocketAvailable()) {
    throw new HttpError(501, 'Deleting containers needs the Docker socket mounted (/var/run/docker.sock)');
  }
  const cid = safeContainerId(id);
  const selfId = ownContainerId();
  if (selfId) {
    if (selfId === cid || (cid.length >= 12 && selfId.startsWith(cid))) {
      throw new HttpError(409, 'Halo can’t delete its own container');
    }
    const info = await engine('GET', `/containers/${encodeURIComponent(cid)}/json`).catch(() => null);
    if (info?.Id === selfId) throw new HttpError(409, 'Halo can’t delete its own container');
  }
  try {
    await engine('DELETE', `/containers/${encodeURIComponent(cid)}?force=${force ? 1 : 0}`);
  } catch (err) {
    if (err.status === 409) {
      throw new HttpError(409, `${cid.slice(0, 12)} is still running — stop it first, or delete with force.`);
    }
    throw err;
  }
  notifyMutation();
  return { ok: true };
}

export async function createContainer(input = {}) {
  if (!dockerSocketAvailable()) {
    throw new HttpError(501, 'Creating containers needs the Docker socket mounted (/var/run/docker.sock)');
  }
  const name = String(input.name ?? '').trim();
  if (name && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(name)) {
    throw new HttpError(
      400,
      'Container name must start with a letter or number and use only letters, numbers, dots, dashes or underscores',
    );
  }
  const rawImage = String(input.image ?? '').trim();
  if (!rawImage) throw new HttpError(400, 'An image is required (e.g. nginx:latest)');
  const image = registryHooks.resolveImageRef(rawImage);
  const [imgName, imgTag] = splitImage(image);

  try {
    await engine('GET', `/images/${imagePath(image)}/json`);
  } catch (err) {
    if (err.status !== 404) throw err;
    await pullImage(imgName, imgTag);
  }

  const env = Array.isArray(input.env)
    ? input.env
        .filter((x) => x && String(x.key ?? '').trim())
        .map((x) => `${String(x.key).trim()}=${x.value ?? ''}`)
    : undefined;

  const portBindings = {};
  const exposedPorts = {};
  for (const pt of Array.isArray(input.ports) ? input.ports : []) {
    if (!pt?.container) continue;
    const proto = pt.proto === 'udp' ? 'udp' : 'tcp';
    const key = `${pt.container}/${proto}`;
    exposedPorts[key] = {};
    (portBindings[key] ??= []).push({ HostPort: pt.host ? String(pt.host) : '' });
  }

  const binds = (Array.isArray(input.binds) ? input.binds : [])
    .map((b) => String(b ?? '').trim())
    .filter(Boolean);
  const restart = ['no', 'always', 'unless-stopped', 'on-failure'].includes(input.restart)
    ? input.restart
    : 'unless-stopped';

  const created = await engine(
    'POST',
    `/containers/create${name ? `?name=${encodeURIComponent(name)}` : ''}`,
    {
      Image: image,
      Env: env?.length ? env : undefined,
      Cmd: Array.isArray(input.cmd) && input.cmd.length > 0 ? input.cmd.map(String) : undefined,
      ExposedPorts: Object.keys(exposedPorts).length > 0 ? exposedPorts : undefined,
      HostConfig: {
        PortBindings: Object.keys(portBindings).length > 0 ? portBindings : undefined,
        Binds: binds.length > 0 ? binds : undefined,
        NetworkMode: String(input.network ?? 'bridge'),
        RestartPolicy: { Name: restart },
        Privileged: Boolean(input.privileged),
      },
    },
  );

  if (input.start !== false) {
    try {
      await engine('POST', `/containers/${created.Id}/start`);
    } catch (err) {
      notifyMutation();
      throw new HttpError(502, `Created, but couldn’t start it: ${err.message}`);
    }
  }

  notifyMutation();
  return { id: created.Id, warnings: created.Warnings ?? [] };
}

/* ---------------------------------------------------------- Image Pull Job */
export function startImagePull(ref) {
  if (!dockerSocketAvailable()) {
    throw new HttpError(501, 'Pulling images needs the Docker socket mounted (/var/run/docker.sock)');
  }
  const rawRef = String(ref ?? '').trim();
  if (!rawRef) throw new HttpError(400, 'An image reference is required (e.g. nginx:latest)');
  const cleanRef = registryHooks.resolveImageRef(rawRef);
  pruneJobs();
  const [image, tag] = splitImage(cleanRef);
  const id = crypto.randomUUID();
  jobs.set(id, {
    state: 'running',
    at: Date.now(),
    step: `Pulling ${image}:${tag}`,
    result: null,
    error: null,
    name: cleanRef,
  });

  const finish = (state, error, result = null) => {
    const j = jobs.get(id);
    if (j) Object.assign(j, { state, error: error ?? null, result, finishedAt: Date.now() });
    notifyMutation();
  };

  void (async () => {
    try {
      const res = await pullImage(image, tag, (step) => {
        const j = jobs.get(id);
        if (j) j.step = step;
      });
      finish('done', null, { unchanged: Boolean(res?.unchanged), via: 'halo' });
    } catch (err) {
      finish('failed', err.message);
    }
  })();

  return { job: id };
}

/* ----------------------------------------------------------- Activity Feed */
const activity = [];
let activitySince = Math.floor(Date.now() / 1000) - 2;
let activityTimer = null;
const imageEventListeners = new Set();

export function onDockerImageEvent(fn) {
  imageEventListeners.add(fn);
  return () => imageEventListeners.delete(fn);
}

function mapDockerEvent(ev) {
  const actor = ev.Actor ?? {};
  const attrs = actor.Attributes ?? {};
  const name = attrs.name || attrs['com.docker.compose.project'] || String(actor.ID ?? '').slice(0, 12);
  const detail = attrs.image ? `${ev.Action ?? ''} ${attrs.image}`.trim() : undefined;
  return {
    time: new Date((ev.time ?? 0) * 1000).toISOString(),
    type: String(ev.Type ?? ev.type ?? '?'),
    action: String(ev.Action ?? ''),
    name: String(name || '?'),
    detail,
  };
}

async function pollActivity() {
  const until = Math.floor(Date.now() / 1000);
  let events;
  try {
    events = await engine('GET', `/events?since=${activitySince}&until=${until}`, undefined, {
      timeout: 25_000,
    });
  } catch {
    return;
  }
  activitySince = until;

  const list = Array.isArray(events)
    ? events
    : typeof events === 'string'
      ? events.split('\n').flatMap((line) => {
          const t = line.trim();
          if (!t) return [];
          try {
            const parsed = JSON.parse(t);
            return Array.isArray(parsed) ? parsed : [parsed];
          } catch {
            return [];
          }
        })
      : events && typeof events === 'object'
        ? [events]
        : [];

  let sawImageEvent = false;
  for (const ev of list) {
    const mapped = mapDockerEvent(ev);
    if (mapped.type === 'image' && ['pull', 'tag', 'import'].includes(mapped.action)) {
      sawImageEvent = true;
    }
    const tail = activity.at(-1);
    if (tail && tail.time === mapped.time && tail.action === mapped.action && tail.name === mapped.name) {
      continue;
    }
    activity.push(mapped);
  }
  if (activity.length > 300) activity.splice(0, activity.length - 300);
  if (sawImageEvent) {
    for (const fn of imageEventListeners) {
      try {
        fn();
      } catch {
        // Ignore listener errors
      }
    }
  }
}

export function startActivityPoller() {
  if (activityTimer) return;
  const tick = async () => {
    const active = Date.now() - lastDockerReadAt < 30_000;
    let waitMs = active ? 30_000 : 120_000;
    if (dockerSocketAvailable()) {
      try {
        await pollActivity();
      } catch {
        // Retry next interval
      }
    } else {
      waitMs = 5000;
    }
    activityTimer = setTimeout(tick, waitMs);
    activityTimer.unref?.();
  };
  activityTimer = setTimeout(tick, 0);
  activityTimer.unref?.();
}

export function getActivity(limit = 100) {
  return activity.slice(-Math.max(1, Math.min(300, Number(limit) || 100))).reverse();
}
