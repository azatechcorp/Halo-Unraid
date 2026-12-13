// Kernel-direct Unraid host telemetry (/proc, /sys, NVML, DRM, PCI, apcupsd)
// with adaptive background sampling and Unraid GraphQL API fallback.
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { config, p } from './config.mjs';
import { Ring, exists, num, parseIni, readText } from './util.mjs';
import { query } from './unraid.mjs';
import { dockerSocketAvailable, engine } from './docker.mjs';

const HISTORY_LEN = 90;

const state = {
  cpuPrev: null,
  cpu: { usage: 0, user: 0, system: 0, iowait: 0, perThread: [] },
  cpuPowerPrev: null,
  cpuPowerW: null,
  cpuHist: new Ring(HISTORY_LEN),
  memHist: new Ring(HISTORY_LEN),
  netPrev: new Map(),
  net: new Map(),
  netHist: new Map(),
  diskPrev: null,
  diskIo: null,
  diskReadHist: new Ring(HISTORY_LEN),
  diskWriteHist: new Ring(HISTORY_LEN),
  gpus: [],
  gpuHist: new Map(),
  gpuAt: 0,
  gpuError: null,
  nvBackoffUntil: 0,
  ups: null,
  upsAt: 0,
  upsError: null,
  mem: null,
  load: [],
  bootMs: 0,
  uptimeAt: 0,
  lastSampleAt: 0,
  lastAccessAt: 0,
  lastDetailAt: 0,
};

const cache = {
  staticInfo: null,
  staticAt: 0,
  cpuStatic: null,
  freqAt: 0,
  freqMhz: null,
  sensorsAt: 0,
  sensors: [],
  sensorsInflight: null,
  cpuTempAt: 0,
  cpuTempVal: null,
  pciAt: 0,
  pciGpus: [],
  drmAt: 0,
  drmGpus: [],
  drmInflight: null,
  hasDrm: true,
  nicMeta: new Map(),
};

/* --------------------------------------------------------------------- CPU */
function parseProcStat(text) {
  const rows = [];
  for (const line of text.split('\n')) {
    const match = line.match(/^cpu(\d*)\s+(.*)$/);
    if (!match) continue;
    const cols = match[2].trim().split(/\s+/).map(Number);
    const user = (cols[0] || 0) + (cols[1] || 0);
    const system = (cols[2] || 0) + (cols[5] || 0) + (cols[6] || 0) + (cols[7] || 0);
    const iowait = cols[4] || 0;
    const idle = (cols[3] || 0) + iowait;
    const total = cols.slice(0, 8).reduce((acc, v) => acc + (v || 0), 0);
    rows.push({ id: match[1] === '' ? 'all' : Number(match[1]), user, system, iowait, idle, total });
  }
  return rows;
}

const clampPct = (delta, totalDelta) =>
  totalDelta > 0 ? Math.max(0, Math.min(100, (delta / totalDelta) * 100)) : 0;

function busyPct(prev, cur) {
  const dt = cur.total - prev.total;
  return dt > 0 ? Math.max(0, Math.min(100, (1 - (cur.idle - prev.idle) / dt) * 100)) : 0;
}

/* ----------------------------------------------------------------- Network */
const VIRTUAL_IF_RE =
  /^(lo|veth|docker|virbr|vnet|tunl|shim-|vhost|tap|sit|ip6tnl|gre|erspan|ifb|dummy|nlmon|bond-slave|br-[0-9a-f]{12}$)/;

export function parseNetDev(text) {
  const out = new Map();
  for (const line of String(text ?? '').split('\n').slice(2)) {
    const match = line.match(/^\s*([^:]+):\s*(.*)$/);
    if (!match) continue;
    const name = match[1].trim();
    if (VIRTUAL_IF_RE.test(name)) continue;
    const cols = match[2].trim().split(/\s+/).map(Number);
    out.set(name, {
      rx: cols[0] || 0,
      tx: cols[8] || 0,
      rxErrors: cols[2] || 0,
      txErrors: cols[10] || 0,
      rxDropped: cols[3] || 0,
      txDropped: cols[11] || 0,
    });
  }
  return out;
}

/* ---------------------------------------------------------------- Disk I/O */
const WHOLE_DISK_RE = /^(sd[a-z]+|hd[a-z]+|vd[a-z]+|xvd[a-z]+|nvme\d+n\d+|mmcblk\d+)$/;

export function parseDiskStats(text) {
  const out = new Map();
  for (const line of String(text ?? '').split('\n')) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 13) continue;
    const name = cols[2];
    if (!WHOLE_DISK_RE.test(name)) continue;
    out.set(name, {
      readBytes: num(cols[5]) * 512,
      writeBytes: num(cols[9]) * 512,
      ioTicks: num(cols[12]),
    });
  }
  return out;
}

/* ------------------------------------------------------------------ Memory */
async function readMem() {
  const [memText, arcText] = await Promise.all([
    readText(p.proc('meminfo')),
    readText(p.proc('spl', 'kstat', 'zfs', 'arcstats')),
  ]);
  if (!memText) return null;
  const kv = {};
  for (const line of memText.split('\n')) {
    const match = line.match(/^(\w+):\s+(\d+)/);
    if (match) kv[match[1]] = Number(match[2]) * 1024;
  }
  const total = kv.MemTotal ?? 0;
  const available = kv.MemAvailable ?? (kv.MemFree ?? 0) + (kv.Cached ?? 0) + (kv.SReclaimable ?? 0);
  let zfsArc = 0;
  let zfsArcMin = 0;
  if (arcText) {
    const sizeMatch = arcText.match(/^size\s+\d+\s+(\d+)/m);
    const minMatch = arcText.match(/^c_min\s+\d+\s+(\d+)/m);
    if (sizeMatch) zfsArc = Number(sizeMatch[1]);
    if (minMatch) zfsArcMin = Number(minMatch[1]);
  }
  // Linux MemAvailable does not treat ZFS ARC above c_min as reclaimable; subtract wired-only portion cleanly
  // while keeping used >= 0 so ZFS hosts report realistic memory pressure alongside explicit zfsArc bytes.
  const reclaimableArc = zfsArc > zfsArcMin ? zfsArc - zfsArcMin : 0;
  const effectiveAvailable = Math.min(total, available + reclaimableArc);
  const rawUsed = Math.max(0, total - available);
  return {
    total,
    used: rawUsed,
    effectiveUsed: Math.max(0, total - effectiveAvailable),
    available,
    free: kv.MemFree ?? 0,
    buffers: kv.Buffers ?? 0,
    cached: (kv.Cached ?? 0) + (kv.Buffers ?? 0),
    reclaimable: kv.SReclaimable ?? 0,
    zfsArc,
    swapTotal: kv.SwapTotal ?? 0,
    swapUsed: Math.max(0, (kv.SwapTotal ?? 0) - (kv.SwapFree ?? 0)),
  };
}

/* ----------------------------------------------------------------- Sensors */
async function listDir(dir) {
  try {
    return await fs.readdir(dir);
  } catch {
    return [];
  }
}

const readTrimmed = async (file) => (await readText(file))?.trim() ?? null;

let hwmonTopo = { at: 0, base: '', items: [], cpuTempItem: null };

async function discoverHwmon() {
  const base = p.sys('class', 'hwmon');
  const hwmons = await listDir(base);
  const groups = await Promise.all(
    hwmons.map(async (hw) => {
      const dir = `${base}/${hw}`;
      const [chipRaw, files] = await Promise.all([readTrimmed(`${dir}/name`), listDir(dir)]);
      const chip = chipRaw ?? hw;
      const rows = await Promise.all(
        files.map(async (file) => {
          let m;
          if ((m = file.match(/^temp(\d+)_input$/))) {
            const [labelRaw, critRaw, maxRaw] = await Promise.all([
              readTrimmed(`${dir}/temp${m[1]}_label`),
              readTrimmed(`${dir}/temp${m[1]}_crit`),
              readTrimmed(`${dir}/temp${m[1]}_max`),
            ]);
            const crit = num(critRaw, 0) / 1000 || num(maxRaw, 0) / 1000;
            const max = crit > 20 && crit < 150 ? crit : chip.includes('nvme') ? 80 : 95;
            return {
              id: `${hw}-t${m[1]}`,
              hwmon: hw,
              chip,
              label: labelRaw ?? `temp${m[1]}`,
              path: `${dir}/${file}`,
              unit: '°C',
              max,
            };
          }
          if ((m = file.match(/^fan(\d+)_input$/))) {
            const [labelRaw, maxRaw] = await Promise.all([
              readTrimmed(`${dir}/fan${m[1]}_label`),
              readTrimmed(`${dir}/fan${m[1]}_max`),
            ]);
            return {
              id: `${hw}-f${m[1]}`,
              hwmon: hw,
              chip,
              label: labelRaw ?? `Fan ${m[1]}`,
              path: `${dir}/${file}`,
              unit: 'RPM',
              max: num(maxRaw, 0),
            };
          }
          if ((m = file.match(/^power(\d+)_(average|input)$/))) {
            const [labelRaw, capRaw] = await Promise.all([
              readTrimmed(`${dir}/power${m[1]}_label`),
              readTrimmed(`${dir}/power${m[1]}_cap`),
            ]);
            return {
              id: `${hw}-p${m[1]}`,
              hwmon: hw,
              chip,
              label: labelRaw ?? `${chip} power`,
              path: `${dir}/${file}`,
              unit: 'W',
              max: num(capRaw, 0) / 1e6,
            };
          }
          return null;
        }),
      );
      return rows.filter(Boolean);
    }),
  );

  const items = groups.flat();
  const cpuTempItem =
    items.find(
      (s) =>
        s.unit === '°C' &&
        /k10temp|zenpower|coretemp|cpu_thermal/i.test(s.chip) &&
        /tctl|tdie|package|cpu/i.test(s.label),
    ) ??
    items.find((s) => s.unit === '°C' && /k10temp|zenpower|coretemp/i.test(s.chip)) ??
    null;

  hwmonTopo = { at: Date.now(), base, items, cpuTempItem };
  return hwmonTopo;
}

export async function readSensors() {
  const base = p.sys('class', 'hwmon');
  const topo =
    hwmonTopo.base === base && Date.now() - hwmonTopo.at < 5 * 60_000
      ? hwmonTopo
      : await discoverHwmon();

  const rows = await Promise.all(
    topo.items.map(async (it) => {
      const valRaw = await readTrimmed(it.path);
      if (it.unit === '°C') {
        const v = num(valRaw, NaN) / 1000;
        if (!Number.isFinite(v) || v <= 0 || v > 150) return null;
        return {
          id: it.id,
          hwmon: it.hwmon,
          chip: it.chip,
          label: it.label,
          value: Math.round(v * 10) / 10,
          max: it.max,
          unit: '°C',
        };
      }
      if (it.unit === 'RPM') {
        const v = num(valRaw, -1);
        if (v <= 0) return null;
        const max = it.max > v ? it.max : Math.max(2000, Math.ceil((v * 1.5) / 500) * 500);
        return { id: it.id, hwmon: it.hwmon, chip: it.chip, label: it.label, value: v, max, unit: 'RPM' };
      }
      const v = num(valRaw, -1) / 1e6;
      if (v <= 0) return null;
      const max = it.max > v ? it.max : Math.max(100, Math.ceil(v * 2));
      return { id: it.id, hwmon: it.hwmon, chip: it.chip, label: it.label, value: Math.round(v), max, unit: 'W' };
    }),
  );
  return rows.filter(Boolean);
}

async function readCpuTempOnly() {
  const base = p.sys('class', 'hwmon');
  const topo =
    hwmonTopo.base === base && Date.now() - hwmonTopo.at < 5 * 60_000
      ? hwmonTopo
      : await discoverHwmon();
  if (!topo.cpuTempItem) return null;
  const v = num(await readTrimmed(topo.cpuTempItem.path), NaN) / 1000;
  return Number.isFinite(v) && v > 0 && v <= 150 ? Math.round(v * 10) / 10 : null;
}

function extractCpuTemp(sensors) {
  const match =
    sensors.find(
      (s) =>
        s.unit === '°C' &&
        /k10temp|zenpower|coretemp|cpu_thermal/i.test(s.chip) &&
        /tctl|tdie|package|cpu/i.test(s.label),
    ) ?? sensors.find((s) => s.unit === '°C' && /k10temp|zenpower|coretemp/i.test(s.chip));
  return match?.value ?? null;
}

export function extractCpuPower(sensors) {
  const cpuWatts = (sensors ?? []).filter(
    (s) => s.unit === 'W' && /k10temp|zenpower|zenergy|fam15h_power|coretemp|amd_energy/i.test(s.chip),
  );
  if (cpuWatts.length === 0) return null;
  const pkg = cpuWatts.find((s) => /package|socket|ppt|total|cpu/i.test(s.label));
  if (pkg && pkg.value > 0) return pkg.value;
  const core = cpuWatts.find((s) => /core/i.test(s.label));
  const soc = cpuWatts.find((s) => /soc/i.test(s.label));
  if (core && soc) return Math.round((core.value + soc.value) * 10) / 10;
  return cpuWatts[0].value > 0 ? cpuWatts[0].value : null;
}

/* ----------------------------------------------------------- CPU Power RAPL */
let raplTopo = { at: 0, base: '', items: [] };

async function discoverCpuEnergySources() {
  const base = p.sys('class', 'powercap');
  const now = Date.now();
  if (raplTopo.base === base && now - raplTopo.at < 5 * 60_000) return raplTopo.items;

  const items = [];
  const entries = await listDir(base);
  const topDomains = entries.filter((d) => /^intel-rapl:\d+$/.test(d)).sort();
  await Promise.all(
    topDomains.map(async (dir) => {
      const full = `${base}/${dir}`;
      const [name, ujRaw, maxRaw] = await Promise.all([
        readTrimmed(`${full}/name`),
        readTrimmed(`${full}/energy_uj`),
        readTrimmed(`${full}/max_energy_range_uj`),
      ]);
      const uj = num(ujRaw, -1);
      if (uj < 0) return;
      if (name && !/^package/i.test(name)) return;
      items.push({ id: dir, path: `${full}/energy_uj`, maxUj: num(maxRaw, 0) });
    }),
  );

  // Fallback for AMD kernels exposing amd_energy under hwmon (Esocket* cumulative microjoules).
  if (items.length === 0) {
    const hwBase = p.sys('class', 'hwmon');
    const hwmons = await listDir(hwBase);
    for (const hw of hwmons) {
      const chip = await readTrimmed(`${hwBase}/${hw}/name`);
      if (chip !== 'amd_energy') continue;
      const files = await listDir(`${hwBase}/${hw}`);
      for (const f of files) {
        const m = f.match(/^energy(\d+)_input$/);
        if (!m) continue;
        const label = (await readTrimmed(`${hwBase}/${hw}/energy${m[1]}_label`)) ?? '';
        if (!/^Esocket\d+$/i.test(label)) continue;
        const uj = num(await readTrimmed(`${hwBase}/${hw}/${f}`), -1);
        if (uj >= 0) items.push({ id: `${hw}-${f}`, path: `${hwBase}/${hw}/${f}`, maxUj: 0 });
      }
    }
  }

  raplTopo = { at: now, base, items };
  return items;
}

export function computeEnergyWatts(prevMap, curMap, dtSec) {
  if (!(dtSec > 0) || !prevMap || !curMap || prevMap.size === 0 || curMap.size === 0) return null;
  let totalUj = 0;
  let matched = 0;
  for (const [id, cur] of curMap) {
    const prev = prevMap.get(id);
    if (!prev) continue;
    let delta = cur.uj - prev.uj;
    if (delta < 0) {
      delta = cur.maxUj > prev.uj ? cur.maxUj - prev.uj + cur.uj : 0;
    }
    if (delta >= 0) {
      totalUj += delta;
      matched++;
    }
  }
  if (matched === 0) return null;
  const watts = totalUj / (dtSec * 1e6);
  if (!Number.isFinite(watts) || watts < 0 || watts > 2000) return null;
  return Math.round(watts * 10) / 10;
}

async function readCpuEnergyReadings() {
  const sources = await discoverCpuEnergySources();
  if (sources.length === 0) return null;
  const map = new Map();
  await Promise.all(
    sources.map(async (src) => {
      const uj = num(await readTrimmed(src.path), -1);
      if (uj >= 0) map.set(src.id, { uj, maxUj: src.maxUj });
    }),
  );
  return map.size > 0 ? map : null;
}

/* -------------------------------------------------------------------- GPUs */
const normalizePciBus = (b) =>
  String(b ?? '')
    .trim()
    .toLowerCase()
    .replace(/^0000([0-9a-f]{4}:)/, '$1');

export function parseNvidiaCsv(stdout) {
  return String(stdout ?? '')
    .trim()
    .split('\n')
    .filter((line) => line.includes(','))
    .map((line) => {
      const cols = line.split(',').map((s) => s.trim());
      const [index, name, util, mu, mt, temp, pw, enc, bus, pLim, clkCur, clkMax, pstate, fan] = cols;
      const isNa = (v) => !v || /^\[?(N\/A|Not Supported|Unknown Error)\]?$/i.test(v);
      const parseVal = (v) => (isNa(v) ? 0 : num(v));
      return {
        id: `nvidia-${index}`,
        index: parseVal(index),
        name,
        vendor: 'NVIDIA',
        usage: parseVal(util),
        vramUsed: parseVal(mu) * 2 ** 20,
        vramTotal: parseVal(mt) * 2 ** 20,
        temp: parseVal(temp),
        powerW: parseVal(pw),
        powerLimitW: parseVal(pLim) || undefined,
        clockMhz: parseVal(clkCur) || undefined,
        maxClockMhz: parseVal(clkMax) || undefined,
        pstate: !isNa(pstate) ? pstate : undefined,
        fanPct: !isNa(fan) ? parseVal(fan) : undefined,
        encoderSessions: parseVal(enc),
        bus: bus ?? '',
        driver: 'nvidia',
      };
    });
}

const NV_BASE_FIELDS =
  'index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,encoder.stats.sessionCount,pci.bus_id';
const NV_EXT_FIELDS = `${NV_BASE_FIELDS},power.limit,clocks.current.graphics,clocks.max.graphics,pstate,fan.speed`;
let nvExtSupported = true;
let nvInstantSupported = true;
const nvNoPowerSensorIndices = new Set();

function runNvidiaSmi(queryFields) {
  return new Promise((resolve, reject) => {
    const args = [`--query-gpu=${queryFields}`, '--format=csv,noheader,nounits'];
    const bin = config.nvidiaSmi || 'nvidia-smi';
    const isJsScript = process.platform === 'win32' && /\.[cm]?js$/i.test(bin);
    execFile(
      isJsScript ? process.execPath : bin,
      isJsScript ? [bin, ...args] : args,
      { timeout: 4000 },
      (err, stdout, stderr) => {
        if (err) return reject(Object.assign(err, { stdout, stderr }));
        resolve(stdout ?? '');
      },
    );
  });
}

async function readNvidia() {
  let stdout = '';
  try {
    stdout = await runNvidiaSmi(nvExtSupported ? NV_EXT_FIELDS : NV_BASE_FIELDS);
  } catch (err) {
    let lastErr = err;
    if (
      nvExtSupported &&
      /not a valid field|invalid/i.test(`${err.stderr ?? ''} ${err.stdout ?? ''} ${err.message ?? ''}`)
    ) {
      nvExtSupported = false;
      try {
        stdout = await runNvidiaSmi(NV_BASE_FIELDS);
      } catch (retryErr) {
        lastErr = retryErr;
      }
    }
    if (!stdout) {
      const wantNvidia = Boolean(process.env.NVIDIA_VISIBLE_DEVICES) && process.env.NVIDIA_VISIBLE_DEVICES !== 'void';
      const detail = (lastErr.stderr?.trim() || lastErr.stdout?.trim() || lastErr.message || 'nvidia-smi failed').slice(
        0,
        200,
      );
      if (lastErr.code === 'ENOENT') {
        state.gpuError = wantNvidia
          ? 'nvidia-smi not found in container — add --runtime=nvidia to Extra Parameters (or runtime: nvidia in Compose) and verify the Nvidia Driver plugin is installed'
          : null;
        state.nvBackoffUntil = Date.now() + 10 * 60_000;
      } else {
        state.gpuError = detail;
        if (/no devices were found|couldn't communicate with the nvidia driver/i.test(detail)) {
          state.nvBackoffUntil = Date.now() + 10 * 60_000;
        }
      }
      return [];
    }
  }

  if (!stdout.trim()) {
    state.gpuError = null;
    return [];
  }
  state.gpuError = null;
  const gpus = parseNvidiaCsv(stdout);

  // Only probe power.draw.instant for cards that have not already been identified as lacking a power sensor.
  if (nvInstantSupported && gpus.some((g) => g.powerW === 0 && !nvNoPowerSensorIndices.has(g.index))) {
    try {
      const extra = await runNvidiaSmi('index,power.draw.instant,enforced.power.limit');
      for (const line of extra.trim().split('\n')) {
        if (!line.includes(',')) continue;
        const [idxStr, pInst, pEnf] = line.split(',').map((s) => s.trim());
        const gpu = gpus.find((x) => String(x.index) === idxStr);
        if (!gpu) continue;
        const pw = /^\[?N\/A/i.test(pInst ?? '') ? 0 : num(pInst);
        const pl = /^\[?N\/A/i.test(pEnf ?? '') ? 0 : num(pEnf);
        if (pw > 0) {
          gpu.powerW = pw;
        } else if (gpu.powerW === 0) {
          nvNoPowerSensorIndices.add(gpu.index);
        }
        if (!gpu.powerLimitW && pl > 0) gpu.powerLimitW = pl;
      }
    } catch {
      nvInstantSupported = false;
    }
  }
  return gpus;
}

const attachGpuHistory = (gpu) => ({
  ...gpu,
  history: state.gpuHist.get(gpu.id)?.values ?? [],
});

/* Intel i915 has no gpu_busy_percent. Its debugfs i915_engine_info carries a cumulative
   per-engine "Runtime: <ms>" (the same counters DRM fdinfo aggregates), so load is derived from
   deltas: each engine class (rcs/bcs/vcs/vecs/ccs) is averaged over its instances, like
   intel_gpu_top, and the busiest class is reported. */
const intelPrev = new Map();
const INTEL_MAX_SAMPLE_GAP_MS = 60_000;

export function parseI915EngineRuntimes(text) {
  const out = new Map();
  let engine = null;
  for (const line of String(text ?? '').split('\n')) {
    const name = line.match(/^([a-z]+\d+)\s*$/);
    if (name) {
      engine = name[1];
      continue;
    }
    const rt = engine && line.match(/^\s+Runtime:\s*(\d+)\s*ms\b/);
    if (rt) {
      out.set(engine, Number(rt[1]));
      engine = null;
    }
  }
  return out.size > 0 ? out : null;
}

export function intelEngineBusyPct(prev, cur) {
  if (!prev?.engines || !cur?.engines) return null;
  const dt = cur.t - prev.t;
  if (!(dt >= 1000) || dt > INTEL_MAX_SAMPLE_GAP_MS) return null;
  const classes = new Map();
  for (const [engine, ms] of cur.engines) {
    const before = prev.engines.get(engine);
    if (before === undefined) continue;
    const delta = ms - before;
    if (delta < 0) return null; // counters reset (driver reload)
    const cls = engine.replace(/\d+$/, '');
    const c = classes.get(cls) ?? { sum: 0, n: 0 };
    c.sum += delta;
    c.n += 1;
    classes.set(cls, c);
  }
  if (classes.size === 0) return null;
  let busiest = 0;
  for (const { sum, n } of classes.values()) busiest = Math.max(busiest, sum / (dt * n));
  return Math.max(0, Math.min(100, busiest * 100));
}

// i915 debugfs i915_gem_objects: "local0:" block holds TTM size (pages), usage (bytes)
// and a drm_buddy summary "chunk_size: 4KiB, total: 4048MiB, free: 4030MiB".
export function parseI915GemObjects(text) {
  const lines = String(text ?? '').split('\n');
  const start = lines.findIndex((l) => /^local0:/.test(l));
  if (start < 0) return null;
  const block = [];
  for (let i = start; i < lines.length; i++) {
    if (i > start && /^(system-ttm|stolen-[a-z0-9-]+|local\d+|reserved):/.test(lines[i])) break;
    block.push(lines[i]);
  }
  const text0 = block.join('\n');
  const unit = { KiB: 2 ** 10, MiB: 2 ** 20, GiB: 2 ** 30 };
  const buddy = text0.match(/\btotal:\s*(\d+)\s*(KiB|MiB|GiB),\s*free:\s*(\d+)\s*(KiB|MiB|GiB)/);
  const usage = text0.match(/^\s*usage:\s*(\d+)\s*$/m);
  const pages = text0.match(/^\s*size:\s*(\d+)\s*$/m);
  const vramTotal = buddy ? Number(buddy[1]) * unit[buddy[2]] : pages ? Number(pages[1]) * 4096 : 0;
  const vramUsed = usage
    ? Number(usage[1])
    : buddy
      ? vramTotal - Number(buddy[3]) * unit[buddy[4]]
      : 0;
  if (!(vramTotal > 0) || !(vramUsed >= 0) || vramUsed > vramTotal) return null;
  return { vramTotal, vramUsed };
}

async function readIntelExtras(card, dev, bus, cardHwmons) {
  const hw = cardHwmons[0] ? `${dev}/hwmon/${cardHwmons[0]}` : null;
  const debugDir = p.sys('kernel', 'debug', 'dri');
  // debugfs is per PCI address on newer kernels and per DRM minor on older ones.
  const dbg = async (file) =>
    (bus ? await readText(`${debugDir}/${bus}/${file}`) : null) ??
    (await readText(`${debugDir}/${card.replace(/^card/, '')}/${file}`));
  const [energy, pMax, engineInfo, gemObjects] = await Promise.all([
    hw ? readTrimmed(`${hw}/energy1_input`) : null,
    hw ? readTrimmed(`${hw}/power1_max`) : null,
    dbg('i915_engine_info'),
    dbg('i915_gem_objects'),
  ]);
  const cur = {
    t: Date.now(),
    engines: parseI915EngineRuntimes(engineInfo),
    energyUj: energy !== null ? num(energy, NaN) : NaN,
  };
  // Counters are only sampled while someone is watching; after a long gap the delta would be
  // a stale average rather than live load, so start a fresh baseline instead.
  const last = intelPrev.get(card);
  const gap = last ? cur.t - last.t : Infinity;
  const prev = last && gap >= 1000 && gap <= INTEL_MAX_SAMPLE_GAP_MS ? last : null;
  if (!last || gap >= 1000) intelPrev.set(card, cur);
  // i915/xe hwmon expose only a cumulative energy counter (µJ), no power*_input.
  const energyMap = (x) => (Number.isFinite(x?.energyUj) ? new Map([['gpu', { uj: x.energyUj }]]) : null);
  const watts = prev ? computeEnergyWatts(energyMap(prev), energyMap(cur), (cur.t - prev.t) / 1000) : null;
  const limit = num(pMax, 0) / 1e6;
  return {
    busy: intelEngineBusyPct(prev, cur),
    powerW: watts,
    powerLimitW: limit > 0 ? limit : undefined,
    vram: parseI915GemObjects(gemObjects),
  };
}

async function mapBatched(items, batchSize, fn) {
  const out = new Array(items.length);
  for (let i = 0; i < items.length; i += batchSize) {
    const chunk = await Promise.all(items.slice(i, i + batchSize).map((item, j) => fn(item, i + j)));
    for (let j = 0; j < chunk.length; j++) out[i + j] = chunk[j];
  }
  return out;
}

/* Per-process GPU clients. The DRM debugfs "clients" file (readable with Halo's existing /sys
   mount) names every process holding the device open. Per-process engine time and memory come
   from the standard DRM fdinfo keys (drm-engine-*, drm-resident-*), which the kernel only exposes
   to a container granted CAP_SYS_PTRACE; without it the list is shown without load figures. */
const drmProcPrev = new Map();
const MAX_GPU_PROCESSES = 8;

// Supports 7-col (Linux 6.1/6.6: ... uid magic), 8-col (Linux 6.12: ... magic name),
// and 9-col (Linux 6.16+: ... magic name id) formats of debugfs dri/<dev>/clients.
export function parseDrmClients(text) {
  const lines = String(text ?? '').split('\n');
  const hasId = /\bid\s*$/.test(lines[0] ?? '');
  const out = [];
  for (const line of lines.slice(1)) {
    const m = hasId
      ? line.match(/^\s*(.+?)\s+(\d+)\s+(\d+)\s+([yn])\s+([yn])\s+(\d+)\s+(\d+)(?:\s+(.*?))?\s+(\d+)\s*$/)
      : line.match(/^\s*(.+?)\s+(\d+)\s+(\d+)\s+([yn])\s+([yn])\s+(\d+)\s+(\d+)(?:\s+(.*))?\s*$/);
    if (m) out.push({ command: m[1].trim(), pid: Number(m[2]), clientId: hasId ? m[9] : null });
  }
  return out;
}

const MEM_UNITS = { '': 1, B: 1, KiB: 2 ** 10, MiB: 2 ** 20, GiB: 2 ** 30 };

export function parseDrmFdinfo(text) {
  const kv = new Map();
  for (const line of String(text ?? '').split('\n')) {
    const m = line.match(/^(drm-[\w-]+):\s*(.*?)\s*$/);
    if (m) kv.set(m[1], m[2]);
  }
  if (!kv.has('drm-client-id')) return null;
  const engines = new Map();
  const capacity = new Map();
  let residentBytes = 0;
  let hasResident = false;
  let fallbackMemBytes = 0;
  for (const [key, val] of kv) {
    let m;
    if ((m = key.match(/^drm-engine-capacity-(.+)$/))) capacity.set(m[1], Number(val) || 1);
    else if ((m = key.match(/^drm-engine-(.+)$/)) && /^\d+\s*ns$/.test(val)) engines.set(m[1], Number.parseInt(val, 10));
    else if (/^drm-resident-(local|vram)\d*$/.test(key)) {
      const mm = val.match(/^(\d+)\s*(B|KiB|MiB|GiB)?$/);
      if (mm) {
        hasResident = true;
        residentBytes += Number(mm[1]) * MEM_UNITS[mm[2] ?? ''];
      }
    } else if (/^drm-memory-(local|vram)\d*$/.test(key)) {
      const mm = val.match(/^(\d+)\s*(B|KiB|MiB|GiB)?$/);
      if (mm) fallbackMemBytes += Number(mm[1]) * MEM_UNITS[mm[2] ?? ''];
    }
  }
  return {
    clientId: kv.get('drm-client-id'),
    pdev: kv.get('drm-pdev') ?? '',
    engines,
    capacity,
    residentBytes: hasResident ? residentBytes : fallbackMemBytes,
  };
}

// Busy % per engine class between two samples of one process: Δns / (Δt × instances).
export function drmProcessBusy(prev, cur) {
  if (!prev || !cur) return null;
  const dtNs = (cur.t - prev.t) * 1e6;
  if (!(dtNs >= 1e9) || dtNs > INTEL_MAX_SAMPLE_GAP_MS * 1e6) return null;
  const engines = {};
  let busiest = 0;
  let matched = 0;
  for (const [name, ns] of cur.engines) {
    const before = prev.engines.get(name);
    if (before === undefined || ns < before) continue;
    const pct = Math.max(0, Math.min(100, ((ns - before) / (dtNs * (cur.capacity.get(name) ?? 1))) * 100));
    engines[name] = Math.round(pct * 10) / 10;
    busiest = Math.max(busiest, pct);
    matched += 1;
  }
  if (matched === 0) return null;
  return { usage: Math.round(busiest * 10) / 10, engines };
}

let containerNames = { at: 0, map: new Map() };
async function containerNameFor(id) {
  if (!id || !dockerSocketAvailable()) return null;
  const age = Date.now() - containerNames.at;
  if (age > 30_000 || (!containerNames.map.has(id) && age > 5_000)) {
    try {
      const list = await engine('GET', '/containers/json', undefined, { timeout: 3000 });
      containerNames = {
        at: Date.now(),
        map: new Map((list ?? []).map((c) => [c.Id, String(c.Names?.[0] ?? '').replace(/^\//, '')])),
      };
    } catch {
      containerNames.at = Date.now();
    }
  }
  return containerNames.map.get(id) || id.slice(0, 12);
}

// Sum fdinfo over a process's DRM fds for this device, de-duplicating dup()ed fds by client id.
async function readProcessFdinfo(pid, bus) {
  const fdDir = p.proc(String(pid), 'fd');
  let fds;
  try {
    fds = await fs.readdir(fdDir);
  } catch {
    return null; // other processes' fds need CAP_SYS_PTRACE
  }
  if (fds.length === 0) return { clientIds: new Set(), engines: new Map(), capacity: new Map(), residentBytes: 0 };
  let denied = false;
  let resolved = 0;
  const drmFds = [];
  // Batch readlinks and bail early on EACCES/EPERM (root can list another user's fd dir
  // without CAP_SYS_PTRACE, but cannot resolve its links).
  const BATCH = 64;
  for (let i = 0; i < fds.length; i += BATCH) {
    const chunk = await Promise.all(
      fds.slice(i, i + BATCH).map(async (fd) => {
        try {
          return [fd, await fs.readlink(`${fdDir}/${fd}`)];
        } catch (err) {
          if (err?.code === 'EACCES' || err?.code === 'EPERM') denied = true;
          return null;
        }
      }),
    );
    for (const item of chunk) {
      if (!item) continue;
      resolved += 1;
      if (item[1].startsWith('/dev/dri/')) drmFds.push(item[0]);
    }
    if (denied && resolved === 0) return null;
  }
  if (resolved === 0) return null;
  const infos = await mapBatched(drmFds, 16, (fd) => readText(p.proc(String(pid), 'fdinfo', fd)));
  const agg = { clientIds: new Set(), engines: new Map(), capacity: new Map(), residentBytes: 0 };
  for (const info of infos.map(parseDrmFdinfo)) {
    if (!info || agg.clientIds.has(info.clientId)) continue;
    if (bus && info.pdev && normalizePciBus(info.pdev) !== normalizePciBus(bus)) continue;
    agg.clientIds.add(info.clientId);
    for (const [k, v] of info.engines) agg.engines.set(k, (agg.engines.get(k) ?? 0) + v);
    for (const [k, v] of info.capacity) agg.capacity.set(k, v);
    agg.residentBytes += info.residentBytes;
  }
  return agg;
}

// Inside Halo's PID namespace the debugfs client list reports tgid 0, so client processes are
// located by command name (comm), which any container can read from the host /proc.
let commIndex = { at: 0, byComm: new Map() };
async function pidsForCommands(commands, force = false) {
  const age = Date.now() - commIndex.at;
  const stale = age > 30_000;
  if (stale || ((force || [...commands].some((c) => !commIndex.byComm.has(c))) && age > 5_000)) {
    const pids = (await listDir(config.hostProc)).filter((d) => /^\d+$/.test(d));
    const comms = await mapBatched(pids, 64, (pid) => readTrimmed(p.proc(pid, 'comm')));
    const byComm = new Map();
    pids.forEach((pid, i) => {
      if (comms[i] === null) return;
      if (!byComm.has(comms[i])) byComm.set(comms[i], []);
      byComm.get(comms[i]).push(Number(pid));
    });
    commIndex = { at: Date.now(), byComm };
  }
  return [...commands].flatMap((c) => commIndex.byComm.get(c) ?? []);
}

// "0::/docker/<id>" on the host, "0::/../<id>" when read from inside another container's cgroup
// namespace, "docker-<id>.scope" under systemd.
export const containerOf = (cgroup) => String(cgroup ?? '').match(/\/(?:docker-)?([0-9a-f]{64})(?:\.scope)?\s*$/m)?.[1] ?? null;

// Match probed host processes against DRM clients, emitting detailed rows for processes whose
// fdinfo matched this device and names-only fallback rows for any remaining unmatched clients.
export function reconcileDrmProcesses(clients, alive) {
  const hasClientIds = clients.some((c) => c.clientId !== null);
  const knownClientIds = new Set(clients.map((c) => c.clientId).filter((id) => id !== null));
  const matchedClientIds = new Set();
  const matchedByComm = new Map();
  const detailed = [];

  for (const x of alive) {
    if (!x.fdinfo || x.fdinfo.clientIds.size === 0) continue;
    if (hasClientIds) {
      const hits = [...x.fdinfo.clientIds].filter((id) => knownClientIds.has(id));
      if (hits.length === 0) continue;
      for (const id of hits) matchedClientIds.add(id);
    } else {
      matchedByComm.set(x.comm, (matchedByComm.get(x.comm) ?? 0) + x.fdinfo.clientIds.size);
    }
    detailed.push(x);
  }

  const remainingByComm = new Map();
  if (hasClientIds) {
    for (const c of clients) {
      if (c.clientId !== null && matchedClientIds.has(c.clientId)) continue;
      remainingByComm.set(c.command, (remainingByComm.get(c.command) ?? 0) + 1);
    }
  } else {
    for (const c of clients) {
      remainingByComm.set(c.command, (remainingByComm.get(c.command) ?? 0) + 1);
    }
    for (const [comm, matched] of matchedByComm) {
      const left = (remainingByComm.get(comm) ?? 0) - matched;
      if (left > 0) remainingByComm.set(comm, left);
      else remainingByComm.delete(comm);
    }
  }

  const fallback = [];
  for (const [command, count] of remainingByComm) {
    // Only attribute container from processes whose fdinfo was unreadable; processes with
    // readable fdinfo that did not match above are known not to hold this GPU.
    const unreadable = alive.filter((x) => x.comm === command && x.fdinfo === null);
    const ids = new Set(unreadable.map((x) => x.containerId));
    const only = ids.size === 1 ? [...ids][0] : null;
    fallback.push({ name: command, clients: count, containerId: only });
  }
  return { detailed, fallback };
}

async function readDrmProcesses(card, bus) {
  const debugDir = p.sys('kernel', 'debug', 'dri');
  const text =
    (bus ? await readText(`${debugDir}/${bus}/clients`) : null) ??
    (await readText(`${debugDir}/${card.replace(/^card/, '')}/clients`));
  if (text === null) return undefined; // debugfs not visible: feature unavailable
  const clients = parseDrmClients(text);
  if (clients.length === 0) {
    for (const key of drmProcPrev.keys()) if (key.startsWith(`${card}:`)) drmProcPrev.delete(key);
    return [];
  }
  const directPids = clients.filter((c) => c.pid > 0).map((c) => c.pid);
  const missingPidCommands = new Set(clients.filter((c) => c.pid <= 0).map((c) => c.command));
  const scannedPids = missingPidCommands.size > 0 ? await pidsForCommands(missingPidCommands) : [];
  let candidates = [...new Set([...directPids, ...scannedPids])];

  const probe = async (pids) =>
    (
      await mapBatched(pids, 16, async (pid) => {
        const [comm, cgroup, fdinfo] = await Promise.all([
          readTrimmed(p.proc(String(pid), 'comm')),
          readText(p.proc(String(pid), 'cgroup')),
          readProcessFdinfo(pid, bus),
        ]);
        return comm === null ? null : { pid, comm, containerId: containerOf(cgroup), fdinfo };
      })
    ).filter(Boolean);

  let alive = await probe(candidates);
  // If a cached command's PIDs all exited (e.g. restarted ffmpeg), refresh commIndex once.
  if (missingPidCommands.size > 0 && [...missingPidCommands].some((cmd) => !alive.some((x) => x.comm === cmd))) {
    const refreshed = await pidsForCommands(missingPidCommands, true);
    const extra = refreshed.filter((pid) => !candidates.includes(pid));
    if (extra.length > 0) {
      candidates = [...candidates, ...extra];
      alive = [...alive, ...(await probe(extra))];
    }
  }

  const now = Date.now();
  const { detailed, fallback } = reconcileDrmProcesses(clients, alive);
  const rows = [];

  for (const x of detailed) {
    const key = `${card}:${x.pid}`;
    const cur = { t: now, ...x.fdinfo };
    const busy = drmProcessBusy(drmProcPrev.get(key), cur);
    drmProcPrev.set(key, cur);
    rows.push({
      pid: x.pid,
      name: x.comm,
      container: await containerNameFor(x.containerId),
      usage: busy?.usage,
      engines: busy?.engines,
      vramBytes: cur.residentBytes > 0 ? cur.residentBytes : undefined,
    });
  }
  for (const f of fallback) {
    rows.push({
      name: f.name,
      clients: f.clients,
      container: f.containerId ? await containerNameFor(f.containerId) : null,
    });
  }
  const activeKeys = new Set(detailed.map((x) => `${card}:${x.pid}`));
  for (const key of drmProcPrev.keys()) {
    if (key.startsWith(`${card}:`) && !activeKeys.has(key)) drmProcPrev.delete(key);
  }
  return rows
    .sort((a, b) => (b.usage ?? -1) - (a.usage ?? -1) || (b.vramBytes ?? 0) - (a.vramBytes ?? 0) || a.name.localeCompare(b.name))
    .slice(0, MAX_GPU_PROCESSES);
}

async function readAmdIntelGpus(sensors) {
  const out = [];
  const cards = (await listDir(p.sys('class', 'drm'))).sort();
  for (const card of cards) {
    if (!/^card\d+$/.test(card)) continue;
    const dev = p.sys('class', 'drm', card, 'device');
    const vendor = (await readTrimmed(`${dev}/vendor`))?.toLowerCase();
    if (!vendor || vendor === '0x10de') continue;

    // Read the actual GT frequency (0 while in RC6) before anything else: reading the
    // requested-frequency files briefly wakes an idle Intel GT and would skew it.
    const [actFreqA, actFreqB, actFreqC] = await Promise.all([
      readTrimmed(p.sys('class', 'drm', card, 'gt_act_freq_mhz')),
      readTrimmed(p.sys('class', 'drm', card, 'gt', 'gt0', 'rps_act_freq_mhz')),
      readTrimmed(`${dev}/tile0/gt0/freq0/act_freq`),
    ]);
    const actFreqRaw = actFreqA ?? actFreqB ?? actFreqC;

    const [
      busy,
      vuRaw,
      vtRaw,
      curFreqA,
      maxFreqA,
      curFreqB,
      maxFreqB,
      curFreqC,
      maxFreqC,
      link,
      drvLink,
      cardHwmons,
    ] = await Promise.all([
      readTrimmed(`${dev}/gpu_busy_percent`),
      readTrimmed(`${dev}/mem_info_vram_used`),
      readTrimmed(`${dev}/mem_info_vram_total`),
      actFreqRaw === null ? readTrimmed(p.sys('class', 'drm', card, 'gt_cur_freq_mhz')) : null,
      readTrimmed(p.sys('class', 'drm', card, 'gt_max_freq_mhz')),
      actFreqRaw === null ? readTrimmed(p.sys('class', 'drm', card, 'gt', 'gt0', 'rps_cur_freq_mhz')) : null,
      readTrimmed(p.sys('class', 'drm', card, 'gt', 'gt0', 'rps_RP0_freq_mhz')),
      actFreqRaw === null ? readTrimmed(`${dev}/tile0/gt0/freq0/cur_freq`) : null,
      readTrimmed(`${dev}/tile0/gt0/freq0/rp0_freq`),
      fs.readlink(dev).catch(() => null),
      fs.readlink(`${dev}/driver`).catch(() => null),
      listDir(`${dev}/hwmon`),
    ]);

    const curFreqRaw = actFreqRaw ?? curFreqA ?? curFreqB ?? curFreqC;
    const maxFreqRaw = maxFreqA ?? maxFreqB ?? maxFreqC;
    const clockMhz = curFreqRaw !== null ? num(curFreqRaw, 0) : undefined;
    const maxClockMhz = maxFreqRaw !== null ? num(maxFreqRaw, 0) : 0;
    if (busy === null && clockMhz === undefined && !maxClockMhz) continue;

    const bus = link ? path.basename(link) : '';
    const driver = drvLink ? path.basename(drvLink) : '';
    const isAmd = vendor === '0x1002';
    const isIntel = vendor === '0x8086';

    // Match sensors scoped to this specific PCI device's hwmon directory first;
    // never fall back to CPU coretemp for Intel integrated graphics.
    const hwSet = new Set(cardHwmons);
    const chipPattern = isAmd ? /^amdgpu$/i : isIntel ? /^(i915|xe)$/i : /gpu/i;
    const tempSensor =
      (hwSet.size > 0 ? sensors.find((s) => hwSet.has(s.hwmon) && s.unit === '°C') : null) ??
      sensors.find((s) => chipPattern.test(s.chip) && s.unit === '°C');
    const powerSensor =
      (hwSet.size > 0 ? sensors.find((s) => hwSet.has(s.hwmon) && s.unit === 'W') : null) ??
      sensors.find((s) => chipPattern.test(s.chip) && s.unit === 'W');

    const intel = isIntel ? await readIntelExtras(card, dev, bus, cardHwmons) : null;
    const busyPct = busy !== null ? num(busy) : intel?.busy ?? null;
    const usage = busyPct !== null ? Math.round(busyPct * 10) / 10 : 0;
    if (busyPct !== null) {
      if (!state.gpuHist.has(card)) state.gpuHist.set(card, new Ring(HISTORY_LEN));
      state.gpuHist.get(card).push(usage);
    }

    out.push({
      id: card,
      index: out.length,
      name: isAmd ? 'AMD Radeon GPU' : isIntel ? 'Intel Graphics' : 'GPU',
      vendor: isAmd ? 'AMD' : isIntel ? 'Intel' : '',
      usage,
      hasUsage: busyPct !== null,
      clockMhz,
      maxClockMhz: maxClockMhz || undefined,
      vramUsed: num(vuRaw) || intel?.vram?.vramUsed || 0,
      vramTotal: num(vtRaw) || intel?.vram?.vramTotal || 0,
      temp: tempSensor?.value ?? 0,
      powerW: powerSensor?.value ?? intel?.powerW ?? 0,
      powerLimitW: intel?.powerLimitW ?? (powerSensor?.max || undefined),
      encoderSessions: 0,
      bus,
      driver,
      processes: await readDrmProcesses(card, bus),
    });
  }
  return out;
}

const PCI_DISPLAY_CLASS_RE = /^0x03(00|02)([0-9a-f]{2})?$/i;
const PCI_VENDORS = { '0x10de': 'NVIDIA', '0x1002': 'AMD', '0x8086': 'Intel' };

export function parsePciDisplay(entries) {
  return (entries ?? [])
    .filter((e) => PCI_DISPLAY_CLASS_RE.test(String(e.class ?? '').trim()) && PCI_VENDORS[String(e.vendor ?? '').toLowerCase()])
    .map((e, idx) => {
      const vendor = PCI_VENDORS[String(e.vendor).toLowerCase()];
      const driver = e.driver ?? '';
      return {
        id: `pci-${e.dir}`,
        index: idx,
        name: e.model || `${vendor} GPU`,
        vendor,
        usage: 0,
        vramUsed: 0,
        vramTotal: 0,
        temp: 0,
        powerW: 0,
        encoderSessions: 0,
        bus: e.dir,
        driver,
        probe: driver === 'vfio-pci' ? 'vfio' : 'pci',
      };
    });
}

let pciTopo = { at: 0, base: '', slots: [] };

async function readPciGpus() {
  const base = p.sys('bus', 'pci', 'devices');
  const now = Date.now();
  if (pciTopo.base !== base || now - pciTopo.at > 10 * 60_000) {
    const dirs = await listDir(base);
    const slots = [];
    const BATCH = 32;
    for (let i = 0; i < dirs.length; i += BATCH) {
      const batch = await Promise.all(
        dirs.slice(i, i + BATCH).map(async (dir) => {
          const [vendor, cls] = await Promise.all([
            readTrimmed(`${base}/${dir}/vendor`),
            readTrimmed(`${base}/${dir}/class`),
          ]);
          if (!vendor || !cls || !PCI_DISPLAY_CLASS_RE.test(cls.trim()) || !PCI_VENDORS[vendor.toLowerCase()]) {
            return null;
          }
          let model = null;
          if (vendor.toLowerCase() === '0x10de') {
            const info =
              (await readTrimmed(p.proc('driver', 'nvidia', 'gpus', dir, 'information'))) ??
              (await readTrimmed(p.proc('driver', 'nvidia', 'gpus', `0000${dir}`, 'information')));
            model = info?.match(/^Model:\s*(.+)$/m)?.[1]?.trim() ?? null;
          }
          return { dir, vendor, class: cls, model };
        }),
      );
      for (const item of batch) if (item) slots.push(item);
    }
    pciTopo = { at: now, base, slots };
  }

  const entries = await Promise.all(
    pciTopo.slots.map(async (slot) => {
      const drvLink = await fs.readlink(`${base}/${slot.dir}/driver`).catch(() => null);
      return { ...slot, driver: drvLink ? path.basename(drvLink) : '' };
    }),
  );
  return parsePciDisplay(entries);
}

export function mergeGpus(...groups) {
  const merged = [];
  const seenBuses = new Set();
  for (const list of groups) {
    for (const gpu of list ?? []) {
      const bus = normalizePciBus(gpu.bus);
      if (bus && seenBuses.has(bus)) continue;
      if (bus) seenBuses.add(bus);
      merged.push({ ...gpu, index: merged.length });
    }
  }
  return merged;
}

/* --------------------------------------------------------------------- UPS */
function parseHostPort(target, defaultPort = 3551) {
  const raw = String(target ?? '').trim();
  const v6 = raw.match(/^\[([^\]]+)\](?::(\d+))?$/);
  if (v6) return { host: v6[1], port: Number(v6[2] || defaultPort) };
  const lastColon = raw.lastIndexOf(':');
  if (lastColon > 0 && raw.indexOf(':') === lastColon) {
    return { host: raw.slice(0, lastColon), port: Number(raw.slice(lastColon + 1) || defaultPort) };
  }
  return { host: raw, port: defaultPort };
}

export function readApcupsd(target) {
  const { host, port } = parseHostPort(target, 3551);
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      fn(val);
    };

    const sock = net.connect({ host, port, timeout: 3000 });
    const chunks = [];
    let totalBytes = 0;

    sock.on('connect', () => {
      const cmd = Buffer.from('status', 'utf8');
      const header = Buffer.alloc(2);
      header.writeUInt16BE(cmd.length);
      sock.write(Buffer.concat([header, cmd]));
    });

    sock.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > 256 * 1024) {
        sock.destroy();
        return finish(reject, new Error(`apcupsd at ${target}: response too large`));
      }
      chunks.push(chunk);
      const buf = Buffer.concat(chunks);
      const lines = [];
      let offset = 0;
      while (offset + 2 <= buf.length) {
        const len = buf.readUInt16BE(offset);
        if (len === 0) {
          sock.end();
          const kv = Object.fromEntries(
            lines.map((line) => {
              const idx = line.indexOf(':');
              return idx >= 0
                ? [line.slice(0, idx).trim(), line.slice(idx + 1).trim()]
                : [line.trim(), ''];
            }),
          );
          return finish(resolve, {
            model: kv.MODEL || kv.UPSNAME || 'UPS',
            status: kv.STATUS || 'UNKNOWN',
            onBattery: /ONBATT/i.test(kv.STATUS ?? ''),
            load: num(parseFloat(kv.LOADPCT)),
            charge: num(parseFloat(kv.BCHARGE)),
            runtimeMin: num(parseFloat(kv.TIMELEFT)),
            nominalW: num(parseFloat(kv.NOMPOWER)),
          });
        }
        if (offset + 2 + len > buf.length) break;
        lines.push(buf.subarray(offset + 2, offset + 2 + len).toString('utf8'));
        offset += 2 + len;
      }
    });

    sock.on('timeout', () => {
      sock.destroy();
      finish(reject, new Error(`apcupsd at ${target} timed out`));
    });
    sock.on('error', (err) => {
      finish(reject, new Error(`apcupsd at ${target}: ${err.message}`));
    });
    sock.on('close', () => {
      finish(reject, new Error(`apcupsd at ${target}: connection closed before status completed`));
    });
  });
}

/* --------------------------------------------------------- Background Loop */
async function sample() {
  const now = Date.now();
  const active = now - state.lastAccessAt < 25_000;
  const detailActive = now - state.lastDetailAt < 25_000;
  if (!active && state.lastSampleAt && now - state.lastSampleAt < 20_000) return;
  state.lastSampleAt = now;

  const needUptime = !state.bootMs || now - state.uptimeAt > 60_000;
  const [statText, mem, net1Text, diskText, loadText, upText, cpuEnergy] = await Promise.all([
    readText(p.proc('stat')),
    readMem(),
    readText(p.proc('1', 'net', 'dev')),
    readText(p.proc('diskstats')),
    readText(p.proc('loadavg')),
    needUptime ? readText(p.proc('uptime')) : Promise.resolve(null),
    readCpuEnergyReadings(),
  ]);

  if (cpuEnergy) {
    if (state.cpuPowerPrev && now > state.cpuPowerPrev.at) {
      const watts = computeEnergyWatts(
        state.cpuPowerPrev.readings,
        cpuEnergy,
        (now - state.cpuPowerPrev.at) / 1000,
      );
      if (watts !== null) state.cpuPowerW = watts;
    }
    state.cpuPowerPrev = { at: now, readings: cpuEnergy };
  }

  if (loadText) state.load = loadText.trim().split(/\s+/).slice(0, 3).map(Number);
  if (upText) {
    const upSec = num(upText.trim().split(/\s+/)[0], -1);
    if (upSec >= 0) {
      state.bootMs = now - upSec * 1000;
      state.uptimeAt = now;
    }
  }

  if (statText) {
    const rows = parseProcStat(statText);
    if (state.cpuPrev) {
      const prevMap = new Map(state.cpuPrev.map((r) => [r.id, r]));
      const all = rows.find((r) => r.id === 'all');
      const allPrev = prevMap.get('all');
      if (all && allPrev) {
        const dt = all.total - allPrev.total;
        state.cpu.usage = busyPct(allPrev, all);
        state.cpu.user = clampPct(all.user - allPrev.user, dt);
        state.cpu.system = clampPct(all.system - allPrev.system, dt);
        state.cpu.iowait = clampPct(all.iowait - allPrev.iowait, dt);
      } else {
        state.cpu.usage = 0;
        state.cpu.user = 0;
        state.cpu.system = 0;
        state.cpu.iowait = 0;
      }
      state.cpu.perThread = rows
        .filter((r) => r.id !== 'all')
        .sort((a, b) => a.id - b.id)
        .map((r) => (prevMap.get(r.id) ? busyPct(prevMap.get(r.id), r) : 0));
      state.cpuHist.push(state.cpu.usage);
    }
    state.cpuPrev = rows;
  }

  if (mem) {
    state.mem = mem;
    if (mem.total > 0) state.memHist.push((mem.used / mem.total) * 100);
  }

  const netText = net1Text ?? (await readText(p.proc('net', 'dev')));
  if (netText) {
    const curNet = parseNetDev(netText);
    // Prune disappeared interfaces so hot-removed bridges/NICs do not linger forever
    for (const existing of [...state.netPrev.keys()]) {
      if (!curNet.has(existing)) {
        state.netPrev.delete(existing);
        state.net.delete(existing);
        state.netHist.delete(existing);
        cache.nicMeta.delete(existing);
      }
    }
    for (const [name, counters] of curNet) {
      const prev = state.netPrev.get(name);
      if (prev) {
        const dt = Math.max(0.05, (now - prev.at) / 1000);
        const rx = Math.max(0, (counters.rx - prev.rx) / dt);
        const tx = Math.max(0, (counters.tx - prev.tx) / dt);
        state.net.set(name, {
          rx,
          tx,
          rxTotal: counters.rx,
          txTotal: counters.tx,
          rxErrors: counters.rxErrors,
          txErrors: counters.txErrors,
          rxDropped: counters.rxDropped,
          txDropped: counters.txDropped,
        });
        if (!state.netHist.has(name)) {
          state.netHist.set(name, { rx: new Ring(HISTORY_LEN), tx: new Ring(HISTORY_LEN) });
        }
        state.netHist.get(name).rx.push(rx);
        state.netHist.get(name).tx.push(tx);
      }
      state.netPrev.set(name, { ...counters, at: now });
    }
  }

  if (diskText) {
    const curDisks = parseDiskStats(diskText);
    if (state.diskPrev && curDisks.size > 0) {
      const dt = Math.max(0.05, (now - state.diskPrev.at) / 1000);
      let readBps = 0;
      let writeBps = 0;
      const devices = [];
      for (const [name, counters] of curDisks) {
        const prev = state.diskPrev.map.get(name);
        if (!prev) continue;
        const r = Math.max(0, (counters.readBytes - prev.readBytes) / dt);
        const w = Math.max(0, (counters.writeBytes - prev.writeBytes) / dt);
        const busy = Math.max(0, Math.min(100, (Math.max(0, counters.ioTicks - prev.ioTicks) / (dt * 1000)) * 100));
        readBps += r;
        writeBps += w;
        devices.push({ name, readBps: Math.round(r), writeBps: Math.round(w), busyPct: Math.round(busy) });
      }
      devices.sort(
        (a, b) => b.readBps + b.writeBps - (a.readBps + a.writeBps) || b.busyPct - a.busyPct || a.name.localeCompare(b.name),
      );
      state.diskIo = { readBps: Math.round(readBps), writeBps: Math.round(writeBps), devices: devices.slice(0, 8) };
      state.diskReadHist.push(readBps);
      state.diskWriteHist.push(writeBps);
    }
    state.diskPrev = { at: now, map: curDisks };
  }

  if (now >= state.nvBackoffUntil && (!state.gpuAt || detailActive) && now - state.gpuAt > config.gpuSampleMs) {
    state.gpuAt = now;
    state.gpus = await readNvidia();
    for (const gpu of state.gpus) {
      if (!state.gpuHist.has(gpu.id)) state.gpuHist.set(gpu.id, new Ring(HISTORY_LEN));
      state.gpuHist.get(gpu.id).push(gpu.usage);
    }
  }

  if (config.apcupsd && (!state.upsAt || detailActive) && now - state.upsAt > 20_000) {
    state.upsAt = now;
    try {
      state.ups = await readApcupsd(config.apcupsd);
      state.upsError = null;
    } catch (err) {
      state.ups = null;
      state.upsError = err.message;
    }
  }
}

let samplerTimer = null;
let sampling = false;

export function touchHostActivity(detail = true) {
  const now = Date.now();
  const wasIdle = now - state.lastAccessAt >= 25_000;
  state.lastAccessAt = now;
  if (detail) state.lastDetailAt = now;
  if (wasIdle && samplerTimer && !sampling) {
    sampling = true;
    void sample()
      .catch(() => {})
      .finally(() => {
        sampling = false;
      });
  }
}

export function startSampler() {
  if (samplerTimer) return;
  const tick = () => {
    if (sampling) return;
    sampling = true;
    void sample()
      .catch(() => {})
      .finally(() => {
        sampling = false;
      });
  };
  tick();
  samplerTimer = setInterval(tick, config.sampleMs);
  samplerTimer.unref?.();
}

async function readCpuInfo() {
  const now = Date.now();
  if (!cache.cpuStatic) {
    const text = (await readText(p.proc('cpuinfo'))) ?? '';
    const model =
      text.match(/^model name\s*:\s*(.+)$/m)?.[1]?.trim() ??
      text.match(/^Model\s*:\s*(.+)$/m)?.[1]?.trim() ??
      'CPU';
    const threads = (text.match(/^processor\s*:/gm) ?? []).length || 1;
    const cores = new Set();
    let pkg = '0';
    for (const line of text.split('\n')) {
      let m;
      if ((m = line.match(/^physical id\s*:\s*(\d+)/))) pkg = m[1];
      if ((m = line.match(/^core id\s*:\s*(\d+)/))) cores.add(`${pkg}:${m[1]}`);
    }
    cache.cpuStatic = { model: model.replace(/\s+/g, ' '), threads, cores: cores.size || threads };
  }
  if (now - cache.freqAt > 10_000) {
    cache.freqAt = now;
    const khz = num(await readTrimmed(p.sys('devices', 'system', 'cpu', 'cpu0', 'cpufreq', 'scaling_cur_freq')), 0);
    if (khz > 0) {
      cache.freqMhz = Math.round(khz / 1000);
    } else {
      const text = (await readText(p.proc('cpuinfo'))) ?? '';
      const freqs = [];
      for (const m of text.matchAll(/^cpu MHz\s*:\s*([\d.]+)/gm)) {
        const f = Number(m[1]);
        if (f > 0) freqs.push(f);
      }
      cache.freqMhz = freqs.length > 0 ? Math.round(freqs.reduce((a, b) => a + b, 0) / freqs.length) : null;
    }
  }
  return { ...cache.cpuStatic, freqMhz: cache.freqMhz };
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]', '0.0.0.0']);

export function resolveHostIp(unraidUrl = config.unraidUrl, fallbackIp = null) {
  let apiHost = '';
  if (unraidUrl) {
    try {
      apiHost = new URL(String(unraidUrl).trim()).hostname.trim();
    } catch {
      // Ignore malformed UNRAID_URL
    }
  }
  const fb = typeof fallbackIp === 'string' ? fallbackIp.trim() : '';
  if (apiHost && !LOOPBACK_HOSTS.has(apiHost.toLowerCase())) return apiHost;
  if (fb && !LOOPBACK_HOSTS.has(fb.toLowerCase())) return fb;
  return apiHost || fb || null;
}

async function readStaticHostInfo() {
  const now = Date.now();
  if (cache.staticInfo && now - cache.staticAt < 60_000) return cache.staticInfo;
  const [hostname, kernel, vendor, board, varIni, netCfgText, verFile] = await Promise.all([
    readTrimmed(p.proc('sys', 'kernel', 'hostname')),
    readTrimmed(p.proc('sys', 'kernel', 'osrelease')),
    readTrimmed(p.sys('class', 'dmi', 'id', 'board_vendor')),
    readTrimmed(p.sys('class', 'dmi', 'id', 'board_name')),
    readText(p.emhttp('var.ini')),
    readText(p.boot('network.cfg')),
    readText(config.unraidVersionFile),
  ]);
  const vars = parseIni(varIni ?? '');
  const netVars = parseIni(netCfgText ?? '');
  const version = vars.version ?? verFile?.match(/version="?([^"\n]+)/)?.[1] ?? null;
  const fallbackIp = vars.IPADDR || netVars.IPADDR || null;
  cache.staticInfo = {
    hostname: (vars.NAME || hostname) ?? 'unRAID',
    hostIp: resolveHostIp(config.unraidUrl, fallbackIp),
    version: version ? `unRAID ${version}` : 'unRAID',
    kernel: kernel ? `Linux ${kernel}` : '',
    motherboard: [vendor, board].filter(Boolean).join(' ') || null,
  };
  cache.staticAt = now;
  return cache.staticInfo;
}

export const hostAvailable = () => exists(p.proc('stat'));

export async function getSystem(opts = {}) {
  if (!hostAvailable()) return getSystemFromApi();
  const detail = opts.detail !== false;
  if (!opts.background) touchHostActivity(detail);
  const now = Date.now();

  const [ci, info, mem] = await Promise.all([
    readCpuInfo(),
    readStaticHostInfo(),
    state.mem ? Promise.resolve(state.mem) : readMem(),
  ]);

  if (detail && (now - cache.sensorsAt > 10_000 || !cache.sensorsAt)) {
    cache.sensorsInflight ??= readSensors()
      .then((s) => {
        cache.sensors = s;
        cache.cpuTempVal = extractCpuTemp(s);
        cache.sensorsAt = cache.cpuTempAt = Date.now();
      })
      .finally(() => {
        cache.sensorsInflight = null;
      });
    await cache.sensorsInflight;
  } else if (!detail && now - cache.cpuTempAt > 8000) {
    cache.cpuTempVal = await readCpuTempOnly();
    cache.cpuTempAt = Date.now();
  }

  const sensors = cache.sensors;
  const network = [];
  for (const [name, counters] of state.net) {
    let nm = cache.nicMeta.get(name);
    if (!nm || now - nm.at > 30_000) {
      const [operstate, speedRaw] = await Promise.all([
        readTrimmed(p.sys('class', 'net', name, 'operstate')),
        readTrimmed(p.sys('class', 'net', name, 'speed')),
      ]);
      let speed = num(speedRaw, 0);
      if (speed <= 0 && /^br/.test(name)) {
        const slaves = await fs.readdir(p.sys('class', 'net', name, 'brif')).catch(() => []);
        for (const sl of slaves) {
          const s = num(await readTrimmed(p.sys('class', 'net', sl, 'speed')), 0);
          if (s > speed) speed = s;
        }
      }
      nm = {
        at: now,
        up: operstate ? operstate === 'up' || operstate === 'unknown' : true,
        speedMbps: speed > 0 ? speed : 0,
      };
      cache.nicMeta.set(name, nm);
    }
    const hist = state.netHist.get(name);
    network.push({
      name,
      up: nm.up,
      speedMbps: nm.speedMbps,
      rx: counters.rx,
      tx: counters.tx,
      rxTotal: counters.rxTotal ?? 0,
      txTotal: counters.txTotal ?? 0,
      rxErrors: counters.rxErrors ?? 0,
      txErrors: counters.txErrors ?? 0,
      rxDropped: counters.rxDropped ?? 0,
      txDropped: counters.txDropped ?? 0,
      rxHistory: hist?.rx.values ?? [],
      txHistory: hist?.tx.values ?? [],
    });
  }
  network.sort(
    (a, b) =>
      Number(b.up) - Number(a.up) ||
      (/^(bond|br)/.test(b.name) ? 1 : 0) - (/^(bond|br)/.test(a.name) ? 1 : 0) ||
      b.rx + b.tx - (a.rx + a.tx),
  );

  const drmTtl = cache.hasDrm ? 12_000 : 10 * 60_000;
  const needDrm = detail && (!cache.drmAt || now - cache.drmAt > drmTtl);
  const needPci = detail && (!cache.pciAt || now - cache.pciAt > 30_000);
  if (needDrm && !cache.drmInflight) {
    cache.drmInflight = readAmdIntelGpus(sensors)
      .then((g) => {
        cache.drmAt = Date.now();
        cache.drmGpus = g;
        cache.hasDrm = g.length > 0;
        return g;
      })
      .finally(() => {
        cache.drmInflight = null;
      });
  }
  const [drmGpus, pciGpus] = await Promise.all([
    detail && cache.drmInflight ? cache.drmInflight : Promise.resolve(cache.drmGpus),
    needPci
      ? readPciGpus().then((g) => {
          cache.pciAt = now;
          cache.pciGpus = g;
          return g;
        })
      : Promise.resolve(cache.pciGpus),
  ]);

  const gpus = mergeGpus(state.gpus, drmGpus, pciGpus).map(attachGpuHistory);

  let uptimeSec = state.bootMs ? Math.max(0, Math.floor((now - state.bootMs) / 1000)) : 0;
  if (!state.bootMs) {
    const upRaw = await readTrimmed(p.proc('uptime'));
    uptimeSec = Math.floor(num(upRaw?.split(/\s+/)[0]));
    if (uptimeSec > 0) {
      state.bootMs = now - uptimeSec * 1000;
      state.uptimeAt = now;
    }
  }

  let load = state.load;
  if (!load.length) {
    const la = await readTrimmed(p.proc('loadavg'));
    if (la) load = state.load = la.split(/\s+/).slice(0, 3).map(Number);
  }

  const safeMem = mem ?? {
    total: 0,
    used: 0,
    available: 0,
    free: 0,
    buffers: 0,
    cached: 0,
    reclaimable: 0,
    zfsArc: 0,
    swapTotal: 0,
    swapUsed: 0,
  };

  return {
    source: 'host',
    sampleSec: Math.max(1, Math.round(config.sampleMs / 1000)),
    hostname: info.hostname,
    hostIp: info.hostIp,
    version: info.version,
    kernel: info.kernel,
    uptime: uptimeSec,
    load,
    motherboard: info.motherboard,
    cpu: {
      ...ci,
      usage: state.cpu.usage,
      user: state.cpu.user,
      system: state.cpu.system,
      iowait: state.cpu.iowait,
      perThread: state.cpu.perThread,
      temp: cache.cpuTempVal ?? extractCpuTemp(sensors),
      powerW: state.cpuPowerW ?? extractCpuPower(sensors),
      history: state.cpuHist.values,
    },
    memory: { ...safeMem, history: state.memHist.values },
    diskIo: state.diskIo
      ? {
          ...state.diskIo,
          readHistory: state.diskReadHist.values,
          writeHistory: state.diskWriteHist.values,
        }
      : null,
    gpus,
    gpuError: state.gpuError,
    network,
    sensors,
    ups: state.ups,
    upsError: state.upsError,
  };
}

const apiHist = { cpu: new Ring(HISTORY_LEN), mem: new Ring(HISTORY_LEN) };

async function getSystemFromApi() {
  const d = await query('system', {
    info: {
      os: { hostname: 1, kernel: 1, release: 1, uptime: 1 },
      cpu: { manufacturer: 1, brand: 1, cores: 1, threads: 1 },
      baseboard: { manufacturer: 1, model: 1 },
      versions: { core: { unraid: 1 }, unraid: 1 },
    },
    metrics: {
      cpu: { percentTotal: 1, cpus: { percentTotal: 1 } },
      memory: { total: 1, used: 1, available: 1, percentTotal: 1 },
    },
  });

  const info = d.info ?? {};
  const metrics = d.metrics ?? {};
  const usage = num(metrics.cpu?.percentTotal);
  apiHist.cpu.push(usage);

  const total = num(metrics.memory?.total);
  const used = num(metrics.memory?.used) || Math.max(0, total - num(metrics.memory?.available));
  if (total > 0) apiHist.mem.push((used / total) * 100);

  const upRaw = info.os?.uptime;
  const uptime =
    typeof upRaw === 'number'
      ? upRaw
      : upRaw
        ? Math.max(0, Math.round((Date.now() - new Date(upRaw).getTime()) / 1000))
        : 0;

  return {
    source: 'api',
    sampleSec: 2,
    hostname: info.os?.hostname ?? 'unRAID',
    hostIp: resolveHostIp(config.unraidUrl),
    version: `unRAID ${info.versions?.core?.unraid ?? info.versions?.unraid ?? info.os?.release ?? ''}`.trim(),
    kernel: info.os?.kernel ? `Linux ${info.os.kernel}` : '',
    uptime,
    load: [],
    motherboard: info.baseboard
      ? `${info.baseboard.manufacturer ?? ''} ${info.baseboard.model ?? ''}`.trim() || null
      : null,
    cpu: {
      model: `${info.cpu?.manufacturer ?? ''} ${info.cpu?.brand ?? ''}`.trim() || 'CPU',
      cores: num(info.cpu?.cores),
      threads: num(info.cpu?.threads),
      freqMhz: null,
      usage,
      user: 0,
      system: 0,
      iowait: 0,
      perThread: (metrics.cpu?.cpus ?? []).map((c) => num(c.percentTotal)),
      temp: null,
      powerW: null,
      history: apiHist.cpu.values,
    },
    memory: {
      total,
      used,
      available: Math.max(0, total - used),
      free: Math.max(0, total - used),
      buffers: 0,
      cached: 0,
      reclaimable: 0,
      zfsArc: 0,
      swapTotal: 0,
      swapUsed: 0,
      history: apiHist.mem.values,
    },
    diskIo: null,
    gpus: state.gpus.map(attachGpuHistory),
    gpuError: state.gpuError,
    network: [],
    sensors: [],
    ups: state.ups,
    upsError: state.upsError,
  };
}
