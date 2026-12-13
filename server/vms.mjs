// Virtual machines: Unraid GraphQL API state + mutations, libvirt domain XML parser,
// and live /host/proc QEMU command-line + runtime RSS/CPU telemetry fallback.
import fs from 'node:fs/promises';
import path from 'node:path';
import { config, p } from './config.mjs';
import { HttpError, exists, num, readText } from './util.mjs';
import { gqlStatus, mutateFirst, query } from './unraid.mjs';

function decodeXml(s) {
  if (s == null) return s;
  return String(s)
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, h) => String.fromCodePoint(parseInt(h, 16)));
}

function readAttr(tag, name) {
  const m = tag?.match(new RegExp(`(?:^|[\\s<])${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`));
  return m ? decodeXml(m[1] ?? m[2] ?? '') : undefined;
}

const MEM_UNITS = {
  b: 1,
  bytes: 1,
  k: 1024,
  K: 1024,
  KiB: 1024,
  KB: 1e3,
  m: 2 ** 20,
  M: 2 ** 20,
  MiB: 2 ** 20,
  MB: 1e6,
  g: 2 ** 30,
  G: 2 ** 30,
  GiB: 2 ** 30,
  GB: 1e9,
  t: 2 ** 40,
  T: 2 ** 40,
  TiB: 2 ** 40,
  TB: 1e12,
};

export function parseDomainXml(xml) {
  const text = String(xml ?? '');
  const getTag = (re) => {
    const val = text.match(re)?.[1]?.trim();
    return val === undefined ? undefined : decodeXml(val);
  };

  const memTag =
    text.match(/<memory([^>]*)>(\d+)<\/memory>/) ??
    text.match(/<currentMemory([^>]*)>(\d+)<\/currentMemory>/);
  const unit = readAttr(memTag?.[1], 'unit') ?? 'KiB';
  const mult = MEM_UNITS[unit] ?? 1024;

  const vcpuTag = text.match(/<vcpu([^>]*)>(\d+)<\/vcpu>/);
  let vcpus = num(readAttr(vcpuTag?.[1], 'current') || vcpuTag?.[2]);
  if (!vcpus) {
    const topo = text.match(/<topology\b[^>]*>/)?.[0];
    if (topo) {
      vcpus =
        num(readAttr(topo, 'sockets'), 1) *
        num(readAttr(topo, 'dies'), 1) *
        num(readAttr(topo, 'cores'), 1) *
        num(readAttr(topo, 'threads'), 1);
    }
  }

  const tmpl = text.match(/<vmtemplate\b[^>]*>/)?.[0];
  const disks = [...text.matchAll(/<disk\b([^>]*)>([\s\S]*?)<\/disk>/g)]
    .map((m) => {
      const device = readAttr(m[1], 'device') ?? 'disk';
      if (device !== 'disk' && device !== 'cdrom') return null;
      const src = m[2].match(/<source\b[^>]*>/)?.[0];
      const tgt = m[2].match(/<target\b[^>]*>/)?.[0];
      const drv = m[2].match(/<driver\b[^>]*>/)?.[0];
      const source =
        readAttr(src, 'file') ?? readAttr(src, 'dev') ?? readAttr(src, 'volume') ?? readAttr(src, 'name') ?? '';
      return {
        device,
        source,
        target: readAttr(tgt, 'dev') ?? '',
        bus: readAttr(tgt, 'bus') ?? '',
        format: readAttr(drv, 'type') ?? '',
      };
    })
    .filter(Boolean);

  const nics = [...text.matchAll(/<interface\b[\s\S]*?<\/interface>/g)].map((m) => {
    const src = m[0].match(/<source\b[^>]*>/)?.[0];
    const mod = m[0].match(/<model\b[^>]*>/)?.[0];
    return {
      mac: readAttr(m[0].match(/<mac\b[^>]*>/)?.[0], 'address') ?? '',
      bridge: readAttr(src, 'bridge') ?? readAttr(src, 'network') ?? readAttr(src, 'dev') ?? '',
      model: readAttr(mod, 'type') ?? '',
    };
  });

  const hostdevs = [...text.matchAll(/<hostdev\b([^>]*)>([\s\S]*?)<\/hostdev>/g)];
  const passthroughDevices = hostdevs.map((m) => {
    const type = readAttr(m[1], 'type') ?? 'device';
    if (type === 'pci') {
      const addr = m[2].match(/<source[\s\S]*?<address\b[^>]*>/)?.[0] ?? m[2].match(/<address\b[^>]*>/)?.[0];
      const bus = (readAttr(addr, 'bus') ?? '').replace(/^0x/i, '');
      const slot = (readAttr(addr, 'slot') ?? '').replace(/^0x/i, '');
      const fn = (readAttr(addr, 'function') ?? '').replace(/^0x/i, '');
      return bus ? `PCI ${bus}:${slot || '00'}.${fn || '0'}` : 'PCI device';
    }
    if (type === 'usb') {
      const vend = (readAttr(m[2].match(/<vendor\b[^>]*>/)?.[0], 'id') ?? '').replace(/^0x/i, '');
      const prod = (readAttr(m[2].match(/<product\b[^>]*>/)?.[0], 'id') ?? '').replace(/^0x/i, '');
      return vend && prod ? `USB ${vend}:${prod}` : 'USB device';
    }
    return type.toUpperCase();
  });

  const gfx = text.match(/<graphics\b[^>]*>/)?.[0];
  const firmware = /<loader\b[^>]*>[^<]*ovmf|<os\b[^>]*firmware=['"]efi['"]/i.test(text)
    ? 'UEFI'
    : /<os\b/i.test(text)
      ? 'BIOS'
      : '';

  return {
    name: getTag(/<name>([^<]+)<\/name>/),
    uuid: getTag(/<uuid>([^<]+)<\/uuid>/),
    memoryBytes: num(memTag?.[2]) * mult,
    vcpus,
    os: readAttr(tmpl, 'os') ?? '',
    template: readAttr(tmpl, 'name') ?? '',
    icon: readAttr(tmpl, 'icon') ?? '',
    firmware,
    disks,
    nics,
    graphics: gfx
      ? {
          type: readAttr(gfx, 'type'),
          port: num(readAttr(gfx, 'port'), -1),
          websocket: num(readAttr(gfx, 'websocket'), -1),
        }
      : null,
    passthrough: hostdevs.length || (text.match(/<hostdev\b/g) ?? []).length,
    passthroughDevices,
    autostart: false,
  };
}

function candidateLibvirtDirs() {
  const base = config.libvirtDir;
  return [...new Set([base, path.join(base, 'qemu')])];
}

export async function inspectLibvirtDir() {
  let lastErr = null;
  for (const dir of candidateLibvirtDirs()) {
    try {
      const files = (await fs.readdir(dir)).filter((f) => f.endsWith('.xml'));
      if (files.length > 0) return { dir, exists: true, xmlCount: files.length, error: null };
    } catch (err) {
      if (err?.code && err.code !== 'ENOENT') lastErr = `${err.code}: ${err.message}`;
    }
  }
  return { dir: config.libvirtDir, exists: exists(config.libvirtDir), xmlCount: 0, error: lastErr };
}

let xmlCache = { at: 0, p: null };

async function readXmlsUncached() {
  const byName = new Map();
  const byUuid = new Map();
  const byLowerName = new Map();
  let xmlDir = null;
  let files = [];

  for (const dir of candidateLibvirtDirs()) {
    try {
      const found = (await fs.readdir(dir)).filter((f) => f.endsWith('.xml'));
      if (found.length > 0) {
        xmlDir = dir;
        files = found;
        break;
      }
    } catch {
      // Try next candidate
    }
  }
  if (!xmlDir) return { byName, byUuid, byLowerName, count: 0, dir: config.libvirtDir };

  let autostart = new Set();
  try {
    const autoFiles = await fs.readdir(path.join(xmlDir, 'autostart'));
    autostart = new Set(autoFiles.map((f) => f.replace(/\.xml$/, '')));
  } catch {
    // No autostart directory
  }

  const loaded = await Promise.all(files.map((f) => readText(path.join(xmlDir, f)).then((txt) => [f, txt])));
  for (const [f, txt] of loaded) {
    if (!txt) continue;
    const d = parseDomainXml(txt);
    if (!d.name) continue;
    d.autostart = autostart.has(d.name) || autostart.has(f.replace(/\.xml$/, ''));
    byName.set(d.name, d);
    byLowerName.set(d.name.trim().toLowerCase(), d);
    if (d.uuid) byUuid.set(d.uuid.toLowerCase(), d);
  }
  return { byName, byUuid, byLowerName, count: byName.size, dir: xmlDir };
}

function readXmls() {
  const now = Date.now();
  if (!xmlCache.p || now - xmlCache.at > 60_000) {
    const p = readXmlsUncached();
    xmlCache = { at: now, p };
    p.catch(() => {
      if (xmlCache.p === p) xmlCache = { at: 0, p: null };
    });
  }
  return xmlCache.p;
}

/* ------------------------------------------- Live QEMU /host/proc Fallback */
function parseQemuSize(raw) {
  if (raw == null) return 0;
  if (typeof raw === 'number') return raw;
  const m = String(raw).trim().match(/^(\d+(?:\.\d+)?)\s*([kmgtb]?)(?:i?b)?$/i);
  if (!m) return 0;
  const val = Number(m[1]);
  const u = m[2].toLowerCase();
  if (!u) return Math.round(val * 2 ** 20);
  return Math.round(val * ({ b: 1, k: 1024, m: 2 ** 20, g: 2 ** 30, t: 2 ** 40 }[u] ?? 1));
}

function parseQemuKv(str) {
  const out = {};
  const parts = String(str ?? '').replace(/,,/g, '\u0000').split(',');
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i].replace(/\u0000/g, ',');
    const eq = seg.indexOf('=');
    if (eq > 0) out[seg.slice(0, eq).trim()] = seg.slice(eq + 1).trim();
    else if (i === 0 && seg) out._ = seg.trim();
  }
  return out;
}

function parseQemuArgObj(val) {
  if (!val) return {};
  if (val.startsWith('{')) {
    try {
      return JSON.parse(val);
    } catch {
      // Fall back to kv
    }
  }
  return parseQemuKv(val);
}

const FIRMWARE_RE = /ovmf|_vars|pflash|swtpm|\.fd$/i;

export function parseQemuCmdline(argv) {
  if (!Array.isArray(argv) || argv.length === 0 || !/qemu-system/i.test(argv[0])) return null;
  let name = '';
  let uuid = '';
  let memoryBytes = 0;
  let vcpus = 0;
  let firmware = '';
  let graphics = null;
  const disks = [];
  const seenDisks = new Set();
  const nics = [];
  const passthroughDevices = [];

  for (let i = 1; i < argv.length; i++) {
    const flag = argv[i];
    const next = argv[i + 1];
    if (flag === '-name' && next) {
      const kv = parseQemuKv(next);
      name = kv.guest ?? kv._ ?? '';
      i++;
    } else if (flag === '-uuid' && next) {
      uuid = next.trim();
      i++;
    } else if (flag === '-m' && next) {
      const kv = parseQemuKv(next);
      memoryBytes = Math.max(memoryBytes, parseQemuSize(kv.size ?? kv._));
      i++;
    } else if (flag === '-smp' && next) {
      const kv = parseQemuKv(next);
      vcpus =
        num(kv.cpus ?? kv._) ||
        num(kv.sockets, 1) * num(kv.dies, 1) * num(kv.cores, 1) * num(kv.threads, 1);
      i++;
    } else if (flag === '-object' && next) {
      const o = parseQemuArgObj(next);
      if (/memory-backend/i.test(String(o['qom-type'] ?? o._ ?? '')) && o.size) {
        const sz = typeof o.size === 'number' ? o.size : parseQemuSize(o.size);
        memoryBytes = Math.max(memoryBytes, sz);
      }
      i++;
    } else if (flag === '-blockdev' && next) {
      const o = parseQemuArgObj(next);
      const file = o.filename ?? o.file?.filename ?? '';
      const node = String(o['node-name'] ?? '');
      if (FIRMWARE_RE.test(file) || /pflash/i.test(node)) {
        if (/ovmf/i.test(file)) firmware = 'UEFI';
      } else if (file && !seenDisks.has(file)) {
        seenDisks.add(file);
        const isCd = /\.iso$/i.test(file) || (o['read-only'] === true && /\.iso/i.test(file));
        disks.push({
          device: isCd ? 'cdrom' : 'disk',
          source: file,
          target: '',
          bus: '',
          format: String(o.driver ?? ''),
        });
      }
      i++;
    } else if (flag === '-drive' && next) {
      const kv = parseQemuKv(next);
      const file = kv.file ?? '';
      if (kv.if === 'pflash' || FIRMWARE_RE.test(file)) {
        if (/ovmf/i.test(file)) firmware = 'UEFI';
      } else if (file && !seenDisks.has(file)) {
        seenDisks.add(file);
        const isCd = kv.media === 'cdrom' || /\.iso$/i.test(file);
        disks.push({
          device: isCd ? 'cdrom' : 'disk',
          source: file,
          target: '',
          bus: kv.if ?? '',
          format: kv.format ?? '',
        });
      }
      i++;
    } else if (flag === '-device' && next) {
      const o = parseQemuArgObj(next);
      const drv = String(o.driver ?? o._ ?? '');
      if (/virtio-net|e1000|vmxnet3|rtl8139|igb/i.test(drv)) {
        nics.push({ mac: String(o.mac ?? ''), bridge: '', model: drv });
      } else if (/vfio-pci/i.test(drv)) {
        const host = String(o.host ?? '').replace(/^0000:/, '');
        passthroughDevices.push(host ? `PCI ${host}` : 'PCI device');
      } else if (/usb-host/i.test(drv)) {
        const id =
          o.vendorid && o.productid
            ? `USB ${String(o.vendorid).replace(/^0x/i, '')}:${String(o.productid).replace(/^0x/i, '')}`
            : 'USB device';
        passthroughDevices.push(id);
      }
      i++;
    } else if (flag === '-vnc' && next) {
      const kv = parseQemuKv(next);
      const disp = String(kv._ ?? '').split(':').pop();
      const port = /^\d+$/.test(disp ?? '') ? 5900 + Number(disp) : -1;
      const ws = num(kv.websocket, -1);
      graphics = { type: 'vnc', port, websocket: ws };
      i++;
    } else if (flag === '-spice' && next) {
      const kv = parseQemuKv(next);
      graphics = { type: 'spice', port: num(kv.port, -1), websocket: -1 };
      i++;
    } else if (flag === '-bios' && next) {
      if (/ovmf/i.test(next)) firmware = 'UEFI';
      i++;
    }
  }

  if (!name && !uuid) return null;
  return {
    name,
    uuid,
    memoryBytes,
    vcpus,
    firmware,
    disks,
    nics,
    graphics,
    passthrough: passthroughDevices.length,
    passthroughDevices,
  };
}

async function readVnetBridges() {
  const map = new Map();
  let ifaces = [];
  try {
    ifaces = (await fs.readdir(p.sys('class', 'net'))).filter((n) => /^vnet\d+|^tap\d+/.test(n));
  } catch {
    return map;
  }
  await Promise.all(
    ifaces.map(async (iface) => {
      try {
        const [addr, master] = await Promise.all([
          readText(p.sys('class', 'net', iface, 'address')),
          fs.readlink(p.sys('class', 'net', iface, 'master')).catch(() => null),
        ]);
        const bridge = master ? path.basename(master) : '';
        const mac = addr?.trim().toLowerCase();
        if (bridge && mac && mac.length >= 17) map.set(mac.slice(2), bridge);
      } catch {
        // Ignore transient netns disappearance
      }
    }),
  );
  return map;
}

const procCpuPrev = new Map();
const knownQemu = new Map();
let lastFullProcScan = 0;

async function inspectQemuPid(pid, parsed, vnetBridges, now) {
  for (const nic of parsed.nics) {
    if (!nic.bridge && nic.mac.length >= 17) {
      nic.bridge = vnetBridges.get(nic.mac.toLowerCase().slice(2)) ?? '';
    }
  }
  const [statusTxt, statTxt] = await Promise.all([
    readText(p.proc(pid, 'status')),
    readText(p.proc(pid, 'stat')),
  ]);
  if (!statusTxt && !statTxt) return null;
  const rssKb = num(statusTxt?.match(/^VmRSS:\s+(\d+)\s+kB/m)?.[1]);
  let cpuPct = null;
  if (statTxt) {
    const end = statTxt.lastIndexOf(')');
    if (end > 0) {
      const fields = statTxt.slice(end + 2).trim().split(/\s+/);
      const ticks = num(fields[11]) + num(fields[12]);
      const prev = procCpuPrev.get(pid);
      if (prev && now > prev.at) {
        const dtSec = (now - prev.at) / 1000;
        cpuPct = Math.max(0, Math.round(((ticks - prev.ticks) / 100 / dtSec) * 1000) / 10);
      }
      procCpuPrev.set(pid, { ticks, at: now });
    }
  }
  return { ...parsed, pid: Number(pid), rssBytes: rssKb * 1024, cpuPct };
}

async function readQemuProcs(forceScan = false) {
  const byName = new Map();
  const byUuid = new Map();
  const byLowerName = new Map();
  const now = Date.now();
  const needFullScan = forceScan || !lastFullProcScan || now - lastFullProcScan > 120_000;

  if (needFullScan) {
    let entries = [];
    try {
      entries = (await fs.readdir(config.hostProc)).filter((n) => /^\d+$/.test(n));
    } catch {
      return { byName, byUuid, byLowerName };
    }
    const foundPids = new Set();
    const BATCH = 64;
    for (let i = 0; i < entries.length; i += BATCH) {
      await Promise.all(
        entries.slice(i, i + BATCH).map(async (pid) => {
          if (knownQemu.has(pid)) {
            try {
              const raw = await fs.readFile(p.proc(pid, 'cmdline'));
              if (raw.length && raw.includes('qemu-system')) {
                foundPids.add(pid);
                return;
              }
            } catch {
              // Exited
            }
            knownQemu.delete(pid);
            return;
          }
          let raw;
          try {
            raw = await fs.readFile(p.proc(pid, 'cmdline'));
          } catch {
            return;
          }
          if (!raw.length || !raw.includes('qemu-system')) return;
          const argv = raw
            .toString('utf8')
            .split('\0')
            .filter((s) => s.length > 0);
          const parsed = parseQemuCmdline(argv);
          if (parsed) {
            knownQemu.set(pid, parsed);
            foundPids.add(pid);
          }
        }),
      );
    }
    for (const pid of knownQemu.keys()) {
      if (!foundPids.has(pid)) knownQemu.delete(pid);
    }
    lastFullProcScan = now;
  }

  if (knownQemu.size === 0) {
    procCpuPrev.clear();
    return { byName, byUuid, byLowerName };
  }

  const vnetBridges = await readVnetBridges();
  const alivePids = new Set();
  await Promise.all(
    [...knownQemu.entries()].map(async ([pid, parsed]) => {
      const rec = await inspectQemuPid(pid, parsed, vnetBridges, now);
      if (!rec) {
        knownQemu.delete(pid);
        return;
      }
      alivePids.add(pid);
      if (rec.name) {
        byName.set(rec.name, rec);
        byLowerName.set(rec.name.trim().toLowerCase(), rec);
      }
      if (rec.uuid) byUuid.set(rec.uuid.toLowerCase(), rec);
    }),
  );

  for (const pid of procCpuPrev.keys()) {
    if (!alivePids.has(pid)) procCpuPrev.delete(pid);
  }
  return { byName, byUuid, byLowerName };
}

/* --------------------------------------------------------- Composition API */
function normalizeVmState(s) {
  const v = String(s ?? '').toLowerCase();
  return v === 'running'
    ? 'running'
    : v === 'paused'
      ? 'paused'
      : v === 'pmsuspended'
        ? 'suspended'
        : v === 'crashed'
          ? 'crashed'
          : v === 'idle'
            ? 'idle'
            : v
              ? 'stopped'
              : 'unknown';
}

const normUuid = (v) => String(v ?? '').replace(/^vm:/i, '').trim().toLowerCase();

function lookupVm(mapSet, v) {
  const u1 = normUuid(v.uuid);
  const u2 = normUuid(v.id);
  return (
    (u1 && mapSet.byUuid.get(u1)) ||
    (u2 && mapSet.byUuid.get(u2)) ||
    (v.name && mapSet.byName.get(v.name)) ||
    (v.name && mapSet.byLowerName.get(v.name.trim().toLowerCase())) ||
    null
  );
}

const emptyVm = () => ({
  memoryBytes: 0,
  vcpus: 0,
  os: '',
  template: '',
  icon: '',
  firmware: '',
  disks: [],
  nics: [],
  graphics: null,
  passthrough: 0,
  passthroughDevices: [],
  autostart: false,
  hardwareSource: 'none',
  pid: null,
  rssBytes: 0,
  cpuPct: null,
});

let vmsCache = { at: 0, p: null };
let gqlVmsCache = { at: 0, list: [], error: null };

export function invalidateVmsCache() {
  vmsCache = { at: 0, p: null };
  gqlVmsCache = { at: 0, list: [], error: null };
  xmlCache = { at: 0, p: null };
  lastFullProcScan = 0;
}

async function readGqlVms() {
  if (!gqlStatus.configured) return { list: [], error: null };
  const now = Date.now();
  if (gqlVmsCache.at && now - gqlVmsCache.at < 20_000) {
    return { list: gqlVmsCache.list, error: gqlVmsCache.error };
  }
  try {
    const d = await query('vms', {
      vms: {
        domains: { id: 1, uuid: 1, name: 1, state: 1 },
        domain: { id: 1, uuid: 1, name: 1, state: 1 },
      },
    });
    const list = d.vms?.domains ?? d.vms?.domain ?? [];
    gqlVmsCache = { at: now, list, error: null };
    return { list, error: null };
  } catch (err) {
    return { list: gqlVmsCache.list, error: err.message };
  }
}

async function fetchVms() {
  const [xmls, gql] = await Promise.all([readXmls(), readGqlVms()]);
  const apiList = gql.list;
  const apiError = gql.error;

  const knownNames = new Set([...knownQemu.values()].map((q) => q.name?.trim().toLowerCase()).filter(Boolean));
  const knownUuids = new Set([...knownQemu.values()].map((q) => q.uuid?.toLowerCase()).filter(Boolean));
  const missingRunning =
    Date.now() - lastFullProcScan > 15_000 &&
    apiList.some(
      (v) =>
        normalizeVmState(v.state) === 'running' &&
        !(v.name && knownNames.has(v.name.trim().toLowerCase())) &&
        !(v.uuid && knownUuids.has(normUuid(v.uuid))) &&
        !(v.id && knownUuids.has(normUuid(v.id))),
    );

  const qemus = await readQemuProcs(missingRunning);
  const seenNames = new Set();
  const seenUuids = new Set();

  const vms = apiList.map((v) => {
    const x = lookupVm(xmls, v);
    const q = lookupVm(qemus, v);
    if (v.name) seenNames.add(v.name.trim().toLowerCase());
    if (v.uuid) seenUuids.add(normUuid(v.uuid));
    if (v.id) seenUuids.add(normUuid(v.id));
    if (x?.name) seenNames.add(x.name.trim().toLowerCase());
    if (x?.uuid) seenUuids.add(x.uuid.toLowerCase());

    const base = emptyVm();
    const merged = x
      ? {
          ...base,
          ...x,
          memoryBytes: x.memoryBytes || q?.memoryBytes || 0,
          vcpus: x.vcpus || q?.vcpus || 0,
          firmware: x.firmware || q?.firmware || '',
          disks: x.disks.length > 0 ? x.disks : q?.disks ?? [],
          nics: x.nics.length > 0 ? x.nics : q?.nics ?? [],
          graphics: x.graphics ?? q?.graphics ?? null,
          passthrough: x.passthrough || q?.passthrough || 0,
          passthroughDevices:
            x.passthroughDevices?.length > 0 ? x.passthroughDevices : q?.passthroughDevices ?? [],
          hardwareSource: 'xml',
          pid: q?.pid ?? null,
          rssBytes: q?.rssBytes ?? 0,
          cpuPct: q?.cpuPct ?? null,
        }
      : q
        ? { ...base, ...q, hardwareSource: 'qemu' }
        : base;

    return {
      ...merged,
      id: v.id ?? v.uuid ?? merged.uuid,
      uuid: v.uuid ?? merged.uuid,
      name: v.name,
      state: normalizeVmState(v.state),
      controllable: true,
    };
  });

  for (const [, x] of xmls.byName) {
    const key = x.name.trim().toLowerCase();
    const uk = x.uuid?.toLowerCase();
    if (seenNames.has(key) || (uk && seenUuids.has(uk))) continue;
    const q = lookupVm(qemus, x);
    vms.push({
      ...emptyVm(),
      ...x,
      id: x.uuid || x.name,
      state: q ? 'running' : 'unknown',
      controllable: false,
      hardwareSource: 'xml',
      pid: q?.pid ?? null,
      rssBytes: q?.rssBytes ?? 0,
      cpuPct: q?.cpuPct ?? null,
    });
  }

  return {
    vms: vms.sort((a, b) => String(a.name ?? '').localeCompare(String(b.name ?? ''))),
    apiError,
    libvirt: xmls.count > 0,
    libvirtDir: xmls.dir,
  };
}

export async function listVms() {
  const now = Date.now();
  if (!vmsCache.p || now - vmsCache.at > 4000) {
    const p = fetchVms();
    vmsCache = { at: now, p };
    p.catch(() => {
      if (vmsCache.p === p) vmsCache = { at: 0, p: null };
    });
  }
  return vmsCache.p;
}

const VM_ACTIONS = {
  start: 'start',
  stop: 'stop',
  pause: 'pause',
  resume: 'resume',
  'force-stop': 'forceStop',
  reboot: 'reboot',
  reset: 'reset',
};

export async function vmAction(id, action) {
  const gqlMethod = VM_ACTIONS[action];
  if (!gqlMethod) throw new HttpError(400, 'Unknown VM action');
  if (!gqlStatus.configured) {
    throw new HttpError(503, 'VM control needs the unRAID API (UNRAID_URL + UNRAID_API_KEY)');
  }
  if (!/^[\w:.-]+$/.test(String(id ?? ''))) throw new HttpError(400, 'Bad VM id');
  await mutateFirst(
    [
      `mutation($id: PrefixedID!) { vm { ${gqlMethod}(id: $id) } }`,
      `mutation($id: String!) { vm { ${gqlMethod}(id: $id) } }`,
      `mutation($id: ID!) { vm { ${gqlMethod}(id: $id) } }`,
      `mutation($id: PrefixedID!) { vm { ${gqlMethod}(id: $id) { __typename } } }`,
    ],
    { id },
  );
  invalidateVmsCache();
}
