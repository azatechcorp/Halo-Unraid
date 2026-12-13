// Unraid Tools & Settings backend:
//   - Server identity, license, hardware, flash boot drive, and live service state
//   - System Devices: PCI & IOMMU groups, VFIO bindings, USB devices
//   - CPU Pinning & Isolation map (cpuinfo topology + isolcpus + libvirt XML + Docker cpuset)
//   - Unraid Settings viewer & safe editor (ident, disk, share, docker, vm, network, WireGuard, cron, user scripts, go/smb-extra/vfio)
//   - Installed Plugins (.plg XML parser) & Live Processes (/proc)
//   - Maintenance & Power actions (Mover, Spin All, SSD Trim, Reboot, Shutdown, CPU Governor, User Scripts)
//   - Anonymized Diagnostics ZIP & Secret-safe Flash Config Backup ZIP
import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';
import { config, p } from './config.mjs';
import { HttpError, exists, num, parseIni, readText } from './util.mjs';
import { buildZipBuffer } from './zip.mjs';
import { emcmd, emhttpAvailable, getArray } from './emhttp.mjs';
import { dockerSocketAvailable, engine } from './docker.mjs';
import { getSystem } from './host.mjs';
import { diagnostics as haloDiagnostics } from './diagnostics.mjs';
import { gqlStatus } from './unraid.mjs';
import { describeCron, parseCron } from './cron.mjs';
import { execSavedSsh, hasSavedSshCredentials } from './ssh.mjs';

export { buildZipBuffer };

const rd = async (file) => (await readText(file))?.trim() ?? null;
const ls = async (dir) => {
  try {
    return await fs.readdir(dir);
  } catch {
    return [];
  }
};
const KB = 1024;

/* -------------------------------------------------------- PCI Lookup Tables */
const PCI_VENDORS = {
  '0x10de': 'NVIDIA',
  '0x1002': 'AMD / ATI',
  '0x1022': 'AMD',
  '0x8086': 'Intel',
  '0x10ec': 'Realtek',
  '0x14e4': 'Broadcom',
  '0x15b3': 'Mellanox / NVIDIA',
  '0x1b4b': 'Marvell',
  '0x1b21': 'ASMedia',
  '0x144d': 'Samsung',
  '0x15b7': 'WD / SanDisk',
  '0x1344': 'Micron / Crucial',
  '0x1c5c': 'SK Hynix',
  '0x1e4b': 'MAXIO',
  '0x1987': 'Phison',
  '0x1cc1': 'ADATA',
  '0x1000': 'Broadcom / LSI',
  '0x1d6a': 'Aquantia / Marvell',
  '0x17cb': 'Qualcomm',
  '0x14c3': 'MediaTek',
  '0x197b': 'JMicron',
  '0x1106': 'VIA',
  '0x126f': 'Silicon Motion',
  '0x2646': 'Kingston',
  '0x104c': 'Texas Instruments',
  '0x1b73': 'Fresco Logic',
  '0x1912': 'Renesas',
  '0x11ab': 'Marvell',
  '0x1af4': 'Red Hat (VirtIO)',
  '0x15ad': 'VMware',
  '0x1234': 'QEMU',
  '0x1028': 'Dell',
  '0x103c': 'HP',
  '0x1043': 'ASUS',
  '0x1458': 'Gigabyte',
  '0x1462': 'MSI',
  '0x1849': 'ASRock',
};

const PCI_CLASSES = {
  '0x0001': 'VGA Device',
  '0x0100': 'SCSI Controller',
  '0x0101': 'IDE Controller',
  '0x0104': 'RAID Controller',
  '0x0106': 'SATA Controller',
  '0x0107': 'SAS Controller',
  '0x0108': 'NVMe Controller',
  '0x0200': 'Ethernet Controller',
  '0x0280': 'Wireless Network',
  '0x0300': 'VGA Graphics',
  '0x0302': '3D Graphics',
  '0x0380': 'Display Controller',
  '0x0401': 'Audio Device',
  '0x0403': 'HD Audio Controller',
  '0x0500': 'RAM Memory',
  '0x0501': 'Flash Memory',
  '0x0600': 'Host Bridge',
  '0x0601': 'ISA Bridge',
  '0x0604': 'PCI Bridge',
  '0x0680': 'Bridge Device',
  '0x0780': 'Communication Controller',
  '0x0800': 'PIC',
  '0x0805': 'SD Host Controller',
  '0x0806': 'IOMMU',
  '0x0880': 'System Peripheral',
  '0x0c03': 'USB Controller',
  '0x0c05': 'SMBus Controller',
  '0x0c80': 'Serial Bus',
  '0x0d11': 'Bluetooth',
  '0x1080': 'Encryption Controller',
  '0x1180': 'Signal Processing',
};

function pciClassLabel(cls) {
  const norm = String(cls ?? '').trim().toLowerCase();
  const key = norm.slice(0, 6);
  if (PCI_CLASSES[key]) return PCI_CLASSES[key];
  const base = norm.slice(0, 4);
  return (
    {
      '0x01': 'Storage Controller',
      '0x02': 'Network Controller',
      '0x03': 'Display Controller',
      '0x04': 'Multimedia Device',
      '0x05': 'Memory Controller',
      '0x06': 'Bridge',
      '0x07': 'Communication Controller',
      '0x08': 'System Peripheral',
      '0x0c': 'Serial Bus Controller',
      '0x0d': 'Wireless Controller',
      '0x10': 'Encryption Controller',
    }[base] ?? 'PCI Device'
  );
}

/* -------------------------------------------------------- CPU Range Parser */
export function parseCpuList(spec) {
  const out = new Set();
  for (const part of String(spec ?? '').split(',')) {
    const s = part.trim();
    if (!s) continue;
    const m = s.match(/^(\d+)(?:-(\d+))?$/);
    if (!m) continue;
    const a = Number(m[1]);
    const b = m[2] !== undefined ? Number(m[2]) : a;
    if (b >= a && b - a < 1024) {
      for (let i = a; i <= b; i++) out.add(i);
    }
  }
  return [...out].sort((a, b) => a - b);
}

/* ----------------------------------------------------------------- Helpers */
async function isBootConfigWritable() {
  if (!exists(config.bootConfig)) return false;
  try {
    await fs.access(config.bootConfig, fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

async function isMoverRunning() {
  if (!exists(p.proc('stat'))) return false;
  const pids = (await ls(p.proc())).filter((e) => /^\d+$/.test(e));
  const BATCH = 64;
  for (let i = 0; i < pids.length; i += BATCH) {
    const found = await Promise.all(
      pids.slice(i, i + BATCH).map(async (pid) => {
        const cmd = await readText(p.proc(pid, 'cmdline'));
        return Boolean(cmd && /(?:^|\/)mover(?:\0|\s|$)/.test(cmd));
      }),
    );
    if (found.some(Boolean)) return true;
  }
  return false;
}

let staticHwCache = { key: '', p: null };

function loadStaticHw() {
  const key = `${config.hostProc}|${config.hostSys}|${config.unraidVersionFile}`;
  if (!staticHwCache.p || staticHwCache.key !== key) {
    const promise = (async () => {
      const [
        cmdline,
        cpuinfo,
        verFile,
        kernel,
        hostNameProc,
        boardVendor,
        boardName,
        boardVersion,
        biosVendor,
        biosVersion,
        biosDate,
        sysVendor,
        sysProduct,
        availGovs,
        minFreq,
        maxFreq,
        iommuDirs,
      ] = await Promise.all([
        rd(p.proc('cmdline')),
        readText(p.proc('cpuinfo')),
        readText(config.unraidVersionFile),
        rd(p.proc('sys', 'kernel', 'osrelease')),
        rd(p.proc('sys', 'kernel', 'hostname')),
        rd(p.sys('class', 'dmi', 'id', 'board_vendor')),
        rd(p.sys('class', 'dmi', 'id', 'board_name')),
        rd(p.sys('class', 'dmi', 'id', 'board_version')),
        rd(p.sys('class', 'dmi', 'id', 'bios_vendor')),
        rd(p.sys('class', 'dmi', 'id', 'bios_version')),
        rd(p.sys('class', 'dmi', 'id', 'bios_date')),
        rd(p.sys('class', 'dmi', 'id', 'sys_vendor')),
        rd(p.sys('class', 'dmi', 'id', 'product_name')),
        rd(p.sys('devices', 'system', 'cpu', 'cpu0', 'cpufreq', 'scaling_available_governors')),
        rd(p.sys('devices', 'system', 'cpu', 'cpu0', 'cpufreq', 'scaling_min_freq')),
        rd(p.sys('devices', 'system', 'cpu', 'cpu0', 'cpufreq', 'scaling_max_freq')),
        ls(p.sys('kernel', 'iommu_groups')),
      ]);

      const cpuText = cpuinfo ?? '';
      const cpuModel = cpuText.match(/^model name\s*:\s*(.+)$/m)?.[1]?.trim().replace(/\s+/g, ' ') ?? '';
      const threads = (cpuText.match(/^processor\s*:/gm) ?? []).length || 0;
      const coreSet = new Set();
      let phys = '0';
      for (const line of cpuText.split('\n')) {
        let m;
        if ((m = line.match(/^physical id\s*:\s*(\d+)/))) phys = m[1];
        if ((m = line.match(/^core id\s*:\s*(\d+)/))) coreSet.add(`${phys}:${m[1]}`);
      }
      const virtSupported = /\b(vmx|svm)\b/.test(cpuText);
      const bootMode = exists(p.sys('firmware', 'efi'))
        ? 'UEFI'
        : cmdline
          ? /BOOT_IMAGE=/.test(cmdline)
            ? 'Legacy / BIOS'
            : 'Unknown'
          : 'Unknown';

      return {
        cmdline: cmdline || '',
        verFile,
        kernel,
        hostNameProc,
        bootMode,
        boardVendor: boardVendor || '',
        boardName: boardName || '',
        boardVersion: boardVersion || '',
        biosVendor: biosVendor || '',
        biosVersion: biosVersion || '',
        biosDate: biosDate || '',
        sysVendor: sysVendor || '',
        sysProduct: sysProduct || '',
        cpuModel,
        cores: coreSet.size || threads,
        threads,
        virtSupported,
        iommuEnabled: iommuDirs.length > 0,
        iommuGroupCount: iommuDirs.length,
        availableGovernors: availGovs ? availGovs.split(/\s+/).filter(Boolean) : [],
        minFreqMhz: minFreq ? Math.round(num(minFreq) / 1000) : null,
        maxFreqMhz: maxFreq ? Math.round(num(maxFreq) / 1000) : null,
      };
    })();
    staticHwCache = { key, p: promise };
  }
  return staticHwCache.p;
}

let overviewCache = { at: 0, p: null };
export function invalidateToolsOverview() {
  overviewCache = { at: 0, p: null };
}

function maskGuid(guid) {
  const s = String(guid ?? '').trim();
  if (!s || s.length < 8) return s || '—';
  const parts = s.split('-');
  if (parts.length >= 2) {
    return [...parts.slice(0, -1).map((x) => '•'.repeat(Math.min(4, x.length))), parts.at(-1)].join('-');
  }
  return '•'.repeat(Math.max(4, s.length - 4)) + s.slice(-4);
}

/* ------------------------------------------------------------- 1. Overview */
async function fetchToolsOverview() {
  const [
    hw,
    varRaw,
    identRaw,
    dockerCfgRaw,
    domainCfgRaw,
    shareCfgRaw,
    disksRaw,
    uptimeRaw,
    gov,
    curFreq,
    moverRunning,
    hasSavedSsh,
    bootWritable,
  ] = await Promise.all([
    loadStaticHw(),
    readText(p.emhttp('var.ini')),
    readText(p.boot('ident.cfg')),
    readText(p.boot('docker.cfg')),
    readText(p.boot('domain.cfg')),
    readText(p.boot('share.cfg')),
    readText(p.emhttp('disks.ini')),
    rd(p.proc('uptime')),
    rd(p.sys('devices', 'system', 'cpu', 'cpu0', 'cpufreq', 'scaling_governor')),
    rd(p.sys('devices', 'system', 'cpu', 'cpu0', 'cpufreq', 'scaling_cur_freq')),
    isMoverRunning(),
    hasSavedSshCredentials(),
    isBootConfigWritable(),
  ]);

  const v = parseIni(varRaw ?? '');
  const id = parseIni(identRaw ?? '');
  const dcfg = parseIni(dockerCfgRaw ?? '');
  const vcfg = parseIni(domainCfgRaw ?? '');
  const scfg = parseIni(shareCfgRaw ?? '');
  const disks = parseIni(disksRaw ?? '');
  const version = v.version ?? hw.verFile?.match(/version="?([^"\n]+)/)?.[1] ?? '';

  const fl = disks.flash;
  const flash = fl
    ? {
        device: fl.device || 'sda',
        model: (fl.id ?? '').replace(/_/g, ' ') || 'USB Flash',
        sizeBytes: num(fl.size) * KB,
        fsSizeBytes: num(fl.fsSize) * KB,
        usedBytes: fl.fsSize ? Math.max(0, num(fl.fsSize) - num(fl.fsFree)) * KB : 0,
        fs: fl.fsType || 'vfat',
      }
    : null;

  const moverSchedule = scfg.shareMoverSchedule || v.shareMoverSchedule || '';

  return {
    identity: {
      name: v.NAME || id.NAME || hw.hostNameProc || 'unRAID',
      comment: v.COMMENT || id.COMMENT || '',
      model: v.SYS_MODEL || id.SYS_MODEL || '',
      version: version || '—',
      kernel: hw.kernel ? `Linux ${hw.kernel}` : '—',
      uptime: Math.floor(num(uptimeRaw?.split(/\s+/)[0])),
      bootMode: hw.bootMode,
      licenseType: v.regTy || '—',
      registeredTo: v.regTo || '',
      flashGuidMasked: maskGuid(v.regGUID || v.flashGUID),
      timezone: v.timeZone || id.timeZone || '',
      arrayState: (v.mdState || 'UNKNOWN').toUpperCase(),
    },
    flash,
    hardware: {
      boardVendor: hw.boardVendor,
      boardName: hw.boardName,
      boardVersion: hw.boardVersion,
      biosVendor: hw.biosVendor,
      biosVersion: hw.biosVersion,
      biosDate: hw.biosDate,
      sysVendor: hw.sysVendor,
      sysProduct: hw.sysProduct,
      cpuModel: hw.cpuModel,
      cores: hw.cores,
      threads: hw.threads,
      virtSupported: hw.virtSupported,
      iommuEnabled: hw.iommuEnabled,
      iommuGroupCount: hw.iommuGroupCount,
      governor: gov || '',
      availableGovernors: hw.availableGovernors,
      curFreqMhz: curFreq ? Math.round(num(curFreq) / 1000) : null,
      minFreqMhz: hw.minFreqMhz,
      maxFreqMhz: hw.maxFreqMhz,
      cmdline: hw.cmdline,
    },
    services: {
      arrayState: (v.mdState || 'UNKNOWN').toUpperCase(),
      moverRunning,
      moverSchedule,
      moverScheduleLabel: moverSchedule ? describeCron(moverSchedule) : 'Not scheduled',
      dockerEnabled: (dcfg.DOCKER_ENABLED ?? v.DOCKER_ENABLED ?? '') === 'yes',
      vmEnabled: (vcfg.SERVICE ?? v.DOMAIN_ENABLED ?? '') === 'enable',
      sshEnabled: (id.USE_SSH ?? v.USE_SSH ?? 'yes') === 'yes',
      sshPort: num(id.PORTSSH ?? v.PORTSSH, 22),
      sslMode: id.USE_SSL ?? v.USE_SSL ?? 'auto',
      smbEnabled: (scfg.shareSMBEnabled ?? v.shareSMBEnabled ?? '') === 'yes',
      nfsEnabled: (scfg.shareNFSEnabled ?? v.shareNFSEnabled ?? '') === 'yes',
    },
    capabilities: {
      hasProc: exists(p.proc('stat')),
      hasSys: exists(p.sys('class')),
      hasEmhttp: emhttpAvailable(),
      hasBootConfig: exists(config.bootConfig),
      bootConfigWritable: bootWritable,
      hasEmhttpd: exists(config.emhttpdSocket),
      hasDocker: dockerSocketAvailable(),
      hasApi: gqlStatus.configured,
      hasSavedSsh,
      unraidUrl: config.unraidUrl || '',
    },
  };
}

export function getToolsOverview() {
  const now = Date.now();
  if (!overviewCache.p || now - overviewCache.at > 2500) {
    const promise = fetchToolsOverview();
    overviewCache = { at: now, p: promise };
    promise.catch(() => {
      if (overviewCache.p === promise) invalidateToolsOverview();
    });
  }
  return overviewCache.p;
}

/* ------------------------------------------------------- 2. System Devices */
export async function getSystemDevices() {
  const [vfioRaw, iommuGroupsDir, pciDirs, usbDirs] = await Promise.all([
    readText(p.boot('vfio-pci.cfg')),
    ls(p.sys('kernel', 'iommu_groups')),
    ls(p.sys('bus', 'pci', 'devices')),
    ls(p.sys('bus', 'usb', 'devices')),
  ]);

  const vfioConfigured = new Set();
  const bindLine = vfioRaw?.match(/^BIND=(.+)$/m)?.[1]?.replace(/^["']|["']$/g, '') ?? '';
  for (const token of bindLine.split(/\s+/).filter(Boolean)) {
    const addr = token.split('|')[0];
    if (addr) vfioConfigured.add(addr.toLowerCase());
  }

  const addrToGroup = new Map();
  await Promise.all(
    iommuGroupsDir.map(async (g) => {
      const gNum = Number(g);
      if (!Number.isInteger(gNum)) return;
      const devs = await ls(p.sys('kernel', 'iommu_groups', g, 'devices'));
      for (const d of devs) addrToGroup.set(d, gNum);
    }),
  );

  const pciDevices = [];
  await Promise.all(
    pciDirs.sort().map(async (addr) => {
      const dir = p.sys('bus', 'pci', 'devices', addr);
      const [vendor, device, cls, drvLink] = await Promise.all([
        rd(`${dir}/vendor`),
        rd(`${dir}/device`),
        rd(`${dir}/class`),
        fs.readlink(`${dir}/driver`).catch(() => null),
      ]);
      if (!vendor || !device) return;
      const vHex = vendor.toLowerCase();
      const dHex = device.toLowerCase();
      const driver = drvLink ? path.basename(drvLink) : '';
      let model = '';
      if (vHex === '0x10de') {
        const nv =
          (await rd(p.proc('driver', 'nvidia', 'gpus', addr, 'information'))) ??
          (await rd(p.proc('driver', 'nvidia', 'gpus', `0000${addr}`, 'information')));
        model = nv?.match(/^Model:\s*(.+)$/m)?.[1]?.trim() ?? '';
      }
      const shortAddr = addr.replace(/^0000:/i, '');
      pciDevices.push({
        address: addr,
        shortAddress: shortAddr,
        iommuGroup: addrToGroup.has(addr) ? addrToGroup.get(addr) : null,
        vendorId: vHex.replace(/^0x/, ''),
        deviceId: dHex.replace(/^0x/, ''),
        vendorName: PCI_VENDORS[vHex] ?? `Vendor ${vHex.replace(/^0x/, '')}`,
        classCode: cls ?? '',
        className: pciClassLabel(cls),
        model,
        driver,
        vfioBound: driver === 'vfio-pci',
        vfioConfigured: vfioConfigured.has(addr.toLowerCase()) || vfioConfigured.has(shortAddr.toLowerCase()),
      });
    }),
  );
  pciDevices.sort((a, b) => a.address.localeCompare(b.address));

  const groupMap = new Map();
  const ungroupedPci = [];
  for (const d of pciDevices) {
    if (d.iommuGroup === null) {
      ungroupedPci.push(d);
    } else {
      if (!groupMap.has(d.iommuGroup)) groupMap.set(d.iommuGroup, []);
      groupMap.get(d.iommuGroup).push(d);
    }
  }
  const iommuGroups = [...groupMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([group, devices]) => ({ group, devices }));

  const usb = [];
  await Promise.all(
    usbDirs
      .filter((d) => !d.includes(':'))
      .map(async (entry) => {
        const dir = p.sys('bus', 'usb', 'devices', entry);
        const [idVendor, idProduct, busnum, devnum, manufacturer, product, speed] = await Promise.all([
          rd(`${dir}/idVendor`),
          rd(`${dir}/idProduct`),
          rd(`${dir}/busnum`),
          rd(`${dir}/devnum`),
          rd(`${dir}/manufacturer`),
          rd(`${dir}/product`),
          rd(`${dir}/speed`),
        ]);
        if (!idVendor || !idProduct) return;
        usb.push({
          id: entry,
          bus: num(busnum),
          device: num(devnum),
          vendorId: idVendor,
          productId: idProduct,
          manufacturer: manufacturer || '',
          product: product || `USB Device ${idVendor}:${idProduct}`,
          speedMbps: num(speed),
        });
      }),
  );
  usb.sort((a, b) => a.bus - b.bus || a.device - b.device);

  return {
    iommuEnabled: iommuGroups.length > 0,
    iommuGroups,
    ungroupedPci,
    usb,
    vfioBindRaw: bindLine,
    hasSys: exists(p.sys('bus', 'pci', 'devices')),
  };
}

/* ---------------------------------------------------------- 3. CPU Pinning */
const decodeXmlEntities = (s) =>
  String(s ?? '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");

export async function getCpuPinning() {
  const candidateLvDirs = [...new Set([config.libvirtDir, path.join(config.libvirtDir, 'qemu')])];
  const [cpuinfo, cmdline, ...lvLists] = await Promise.all([
    readText(p.proc('cpuinfo')),
    rd(p.proc('cmdline')),
    ...candidateLvDirs.map((dir) => ls(dir).then((files) => ({ dir, files }))),
  ]);

  const coreMap = new Map();
  let curProc = null;
  let curPhys = '0';
  let curCore = null;
  const flushCore = () => {
    if (curProc === null) return;
    const key = `${curPhys}:${curCore ?? curProc}`;
    if (!coreMap.has(key)) {
      coreMap.set(key, {
        physicalId: num(curPhys),
        coreId: num(curCore ?? curProc),
        threads: [],
      });
    }
    coreMap.get(key).threads.push(curProc);
  };
  for (const line of String(cpuinfo ?? '').split('\n')) {
    if (!line.trim()) {
      flushCore();
      curProc = null;
      curPhys = '0';
      curCore = null;
      continue;
    }
    let m;
    if ((m = line.match(/^processor\s*:\s*(\d+)/))) curProc = Number(m[1]);
    else if ((m = line.match(/^physical id\s*:\s*(\d+)/))) curPhys = m[1];
    else if ((m = line.match(/^core id\s*:\s*(\d+)/))) curCore = m[1];
  }
  flushCore();

  const pairs = [...coreMap.values()]
    .map((c) => ({ ...c, threads: c.threads.sort((a, b) => a - b) }))
    .sort((a, b) => a.physicalId - b.physicalId || (a.threads[0] ?? 0) - (b.threads[0] ?? 0));
  const totalThreads = pairs.reduce((s, c) => s + c.threads.length, 0);

  const isoMatch = String(cmdline ?? '').match(/\bisolcpus=([^\s]+)/);
  const isolated = isoMatch ? parseCpuList(isoMatch[1].replace(/^[a-z_,]+,/, '')) : [];

  const vms = [];
  const activeLv = lvLists.find((x) => x.files.some((f) => f.endsWith('.xml')));
  if (activeLv) {
    for (const f of activeLv.files.filter((x) => x.endsWith('.xml'))) {
      const xml = await readText(path.join(activeLv.dir, f));
      if (!xml) continue;
      const rawName = xml.match(/<name>([^<]+)<\/name>/)?.[1]?.trim() || f.replace(/\.xml$/, '');
      const name = decodeXmlEntities(rawName);
      const vcpus = new Set();
      for (const m of xml.matchAll(/<vcpupin\b[^>]*cpuset=['"]([^'"]+)['"]/g)) {
        for (const c of parseCpuList(m[1])) vcpus.add(c);
      }
      const emuSpec = xml.match(/<emulatorpin\b[^>]*cpuset=['"]([^'"]+)['"]/)?.[1] ?? '';
      const emulator = parseCpuList(emuSpec);
      if (vcpus.size > 0 || emulator.length > 0) {
        vms.push({ name, vcpus: [...vcpus].sort((a, b) => a - b), emulator });
      }
    }
  }
  vms.sort((a, b) => a.name.localeCompare(b.name));

  const containers = [];
  if (dockerSocketAvailable()) {
    try {
      const list = await engine('GET', '/containers/json?all=1');
      await Promise.all(
        (Array.isArray(list) ? list : []).map(async (c) => {
          try {
            const info = await engine('GET', `/containers/${encodeURIComponent(c.Id)}/json`);
            const spec = info?.HostConfig?.CpusetCpus;
            if (spec) {
              const cpus = parseCpuList(spec);
              if (cpus.length > 0) {
                containers.push({
                  name: String(c.Names?.[0] ?? c.Id.slice(0, 12)).replace(/^\//, ''),
                  state: String(c.State ?? '').toLowerCase(),
                  cpus,
                });
              }
            }
          } catch {
            // Ignore transient container disappearance
          }
        }),
      );
    } catch {
      // Ignore engine failure
    }
  }
  containers.sort((a, b) => a.name.localeCompare(b.name));

  return { pairs, totalThreads, isolated, vms, containers };
}

/* ------------------------------------------------------ 4. Unraid Settings */
const EDITABLE_CONFIG_FILES = new Set(['go', 'smb-extra.conf', 'vfio-pci.cfg']);

async function readDynamixCrons() {
  const dir = p.boot('plugins', 'dynamix');
  const files = (await ls(dir)).filter((f) => f.endsWith('.cron'));
  const jobs = [];
  for (const f of files.sort()) {
    const raw = await readText(path.join(dir, f));
    if (!raw) continue;
    let comment = '';
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      if (t.startsWith('#')) {
        comment = t.replace(/^#+\s*/, '');
        continue;
      }
      const m = t.match(/^(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.+)$/);
      if (m) {
        jobs.push({
          file: f,
          source: f.replace(/\.cron$/, ''),
          schedule: m[1],
          scheduleLabel: describeCron(m[1]),
          command: m[2].trim(),
          description: comment || f.replace(/\.cron$/, ''),
        });
        comment = '';
      }
    }
  }
  return jobs;
}

async function readUserScripts() {
  const dir = p.boot('plugins', 'user.scripts', 'scripts');
  const entries = await ls(dir);
  const schedRaw = await readText(p.boot('plugins', 'user.scripts', 'schedule.json'));
  let schedules = {};
  try {
    if (schedRaw) schedules = JSON.parse(schedRaw);
  } catch {
    // Ignore malformed schedule.json
  }
  const scripts = [];
  for (const name of entries.sort()) {
    const base = path.join(dir, name);
    const scriptContent = await readText(path.join(base, 'script'));
    if (scriptContent === null) continue;
    const desc = (await readText(path.join(base, 'description')))?.trim() ?? '';
    const displayName = (await readText(path.join(base, 'name')))?.trim() || name;
    const schedKey = `/boot/config/plugins/user.scripts/scripts/${name}/script`;
    const sched = schedules[schedKey] ?? schedules[name] ?? null;
    scripts.push({
      id: name,
      name: displayName,
      description: desc,
      schedule: sched?.frequency ?? 'disabled',
      customCron: sched?.custom ?? '',
      lines: scriptContent.split(/\r?\n/).length,
      preview: scriptContent.slice(0, 600),
    });
  }
  return scripts;
}

async function readWireguardTunnels() {
  const dir = p.boot('wireguard');
  const files = (await ls(dir)).filter((f) => /^wg\d+\.conf$/i.test(f));
  const tunnels = [];
  for (const f of files.sort()) {
    const raw = await readText(path.join(dir, f));
    if (!raw) continue;
    let address = '';
    let listenPort = '';
    let peers = 0;
    const endpoints = [];
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      if (/^\[Peer\]/i.test(t)) {
        peers++;
        continue;
      }
      const kv = t.match(/^([A-Za-z]+)\s*=\s*(.+)$/);
      if (!kv) continue;
      const k = kv[1].toLowerCase();
      if (k === 'address') address = kv[2].trim();
      else if (k === 'listenport') listenPort = kv[2].trim();
      else if (k === 'endpoint') endpoints.push(kv[2].trim());
    }
    tunnels.push({ name: f.replace(/\.conf$/, ''), address, listenPort, peers, endpoints });
  }
  return tunnels;
}

export async function getUnraidSettings() {
  const [
    varRaw,
    identRaw,
    diskRaw,
    shareRaw,
    dockerRaw,
    domainRaw,
    netCfgRaw,
    netIniRaw,
    dynamixRaw,
    cmdline,
    schedules,
    userScripts,
    wireguard,
    goRaw,
    smbExtraRaw,
    vfioRaw,
    hasSavedSsh,
    bootWritable,
    netIfDirs,
  ] = await Promise.all([
    readText(p.emhttp('var.ini')),
    readText(p.boot('ident.cfg')),
    readText(p.boot('disk.cfg')),
    readText(p.boot('share.cfg')),
    readText(p.boot('docker.cfg')),
    readText(p.boot('domain.cfg')),
    readText(p.boot('network.cfg')),
    readText(p.emhttp('network.ini')),
    readText(p.boot('plugins', 'dynamix', 'dynamix.cfg')),
    rd(p.proc('cmdline')),
    readDynamixCrons(),
    readUserScripts(),
    readWireguardTunnels(),
    readText(p.boot('go')),
    readText(p.boot('smb-extra.conf')),
    readText(p.boot('vfio-pci.cfg')),
    hasSavedSshCredentials(),
    isBootConfigWritable(),
    ls(p.sys('class', 'net')),
  ]);

  const v = parseIni(varRaw ?? '');
  const id = parseIni(identRaw ?? '');
  const dk = parseIni(diskRaw ?? '');
  const sh = parseIni(shareRaw ?? '');
  const dc = parseIni(dockerRaw ?? '');
  const dm = parseIni(domainRaw ?? '');
  const nc = parseIni(netCfgRaw ?? '');
  const ni = parseIni(netIniRaw ?? '');
  const dyn = parseIni(dynamixRaw ?? '');
  const display = dyn.display ?? {};

  const ncVal = (k) => nc[k] ?? nc[`${k}[0]`] ?? nc[`${k}:0`];
  const ifNames = new Set(Object.keys(ni).filter((k) => typeof ni[k] === 'object'));
  const cfgIf = ncVal('IFNAME');
  if (ifNames.size === 0 && cfgIf) ifNames.add(cfgIf);
  for (const name of netIfDirs) {
    if (/^(eth|bond|br|wlan|enp|eno|ens)\d*/.test(name) && !/^br-[0-9a-f]{12}$/.test(name)) {
      ifNames.add(name);
    }
  }

  const interfaces = await Promise.all(
    [...ifNames].sort().map(async (name) => {
      const info = typeof ni[name] === 'object' ? ni[name] : {};
      const [operstate, speedRaw, mac, mtuRaw] = await Promise.all([
        rd(p.sys('class', 'net', name, 'operstate')),
        rd(p.sys('class', 'net', name, 'speed')),
        rd(p.sys('class', 'net', name, 'address')),
        rd(p.sys('class', 'net', name, 'mtu')),
      ]);
      const primaryName = cfgIf || (ifNames.has('br0') ? 'br0' : 'eth0');
      const isPrimary = name === primaryName;
      const mtu =
        (mtuRaw ? num(mtuRaw, 0) : 0) ||
        (info.MTU ? num(info.MTU, 0) : 0) ||
        (isPrimary && ncVal('MTU') ? num(ncVal('MTU'), 0) : 0) ||
        1500;

      return {
        name,
        description: info.DESCRIPTION ?? (isPrimary ? ncVal('DESCRIPTION') ?? '' : ''),
        up: operstate ? operstate === 'up' || operstate === 'unknown' : false,
        speedMbps: Math.max(0, num(speedRaw, 0)),
        mac: mac || '',
        mtu,
        dhcp: (info.USE_DHCP ?? (isPrimary ? ncVal('USE_DHCP') : '')) === 'yes',
        ip: info.IPADDR ?? (isPrimary ? ncVal('IPADDR') ?? '' : ''),
        netmask: info.NETMASK ?? (isPrimary ? ncVal('NETMASK') ?? '' : ''),
        gateway: info.GATEWAY ?? (isPrimary ? ncVal('GATEWAY') ?? '' : ''),
        dns: [
          info.DNS_SERVER1 ?? (isPrimary ? ncVal('DNS_SERVER1') : ''),
          info.DNS_SERVER2 ?? (isPrimary ? ncVal('DNS_SERVER2') : ''),
          info.DNS_SERVER3 ?? (isPrimary ? ncVal('DNS_SERVER3') : ''),
        ].filter(Boolean),
        bonding: (info.BONDING ?? (isPrimary ? ncVal('BONDING') : '')) === 'yes',
        bridging: (info.BRIDGING ?? (isPrimary ? ncVal('BRIDGING') : '')) === 'yes',
      };
    }),
  );

  const ntpServers = [
    id.NTP_SERVER1 ?? v.NTP_SERVER1,
    id.NTP_SERVER2 ?? v.NTP_SERVER2,
    id.NTP_SERVER3 ?? v.NTP_SERVER3,
    id.NTP_SERVER4 ?? v.NTP_SERVER4,
  ].filter(Boolean);

  return {
    ident: {
      name: id.NAME ?? v.NAME ?? '',
      comment: id.COMMENT ?? v.COMMENT ?? '',
      model: id.SYS_MODEL ?? v.SYS_MODEL ?? '',
      timezone: id.timeZone ?? v.timeZone ?? '',
      useNtp: (id.USE_NTP ?? v.USE_NTP ?? 'yes') === 'yes',
      ntpServers,
      workgroup: id.WORKGROUP ?? v.WORKGROUP ?? 'WORKGROUP',
      localMaster: (id.LOCAL_MASTER ?? v.LOCAL_MASTER ?? '') === 'yes',
      localTld: id.LOCAL_TLD ?? v.LOCAL_TLD ?? 'local',
      useSsl: id.USE_SSL ?? v.USE_SSL ?? 'auto',
      port: num(id.PORT ?? v.PORT, 80),
      portSsl: num(id.PORTSSL ?? v.PORTSSL, 443),
      useSsh: (id.USE_SSH ?? v.USE_SSH ?? 'yes') === 'yes',
      portSsh: num(id.PORTSSH ?? v.PORTSSH, 22),
      useTelnet: (id.USE_TELNET ?? v.USE_TELNET ?? 'no') === 'yes',
    },
    disk: {
      startArray: (dk.startArray ?? v.startArray ?? '') === 'yes',
      spindownDelay: num(dk.spindownDelay ?? v.spindownDelay, 0),
      defaultFsType: dk.defaultFsType ?? v.defaultFsType ?? 'xfs',
      shutdownTimeout: num(dk.shutdownTimeout ?? v.shutdownTimeout, 90),
      mdWriteMethod: dk.md_write_method ?? v.md_write_method ?? 'auto',
      mdNumStripes: num(dk.md_num_stripes ?? v.md_num_stripes, 1280),
      pollAttributes: num(dk.poll_attributes ?? v.poll_attributes, 1800),
      hotTemp: num(display.hot ?? v.hot, 45),
      critTemp: num(display.max ?? v.max, 55),
      nvmeHotTemp: num(display.nvme_hot, 60),
      nvmeCritTemp: num(display.nvme_max, 70),
    },
    share: {
      userShares: (sh.shareUser ?? v.shareUser ?? 'e') !== '-',
      smbEnabled: (sh.shareSMBEnabled ?? v.shareSMBEnabled ?? '') === 'yes',
      nfsEnabled: (sh.shareNFSEnabled ?? v.shareNFSEnabled ?? '') === 'yes',
      moverLogging: (sh.shareMoverLogging ?? v.shareMoverLogging ?? '') === 'yes',
      moverSchedule: sh.shareMoverSchedule ?? v.shareMoverSchedule ?? '',
      moverScheduleLabel:
        sh.shareMoverSchedule ?? v.shareMoverSchedule
          ? describeCron(sh.shareMoverSchedule ?? v.shareMoverSchedule)
          : 'Not set',
      avahiEnabled: (sh.shareAvahiEnabled ?? v.shareAvahiEnabled ?? '') === 'yes',
      globalInclude: sh.shareUserInclude ?? v.shareUserInclude ?? '',
      globalExclude: sh.shareUserExclude ?? v.shareUserExclude ?? '',
    },
    docker: {
      enabled: (dc.DOCKER_ENABLED ?? '') === 'yes',
      imageFile: dc.DOCKER_IMAGE_FILE ?? '',
      imageSizeGb: num(dc.DOCKER_IMAGE_SIZE, 0),
      customNetworks: dc.DOCKER_CUSTOM_NETWORKS ?? '',
      userNetworks: dc.DOCKER_USER_NETWORKS ?? '',
      allowHostAccess: (dc.DOCKER_ALLOW_ACCESS ?? '') === 'yes',
      logRotation: (dc.DOCKER_LOG_ROTATION ?? '') === 'yes',
      logMaxSize: dc.DOCKER_LOG_SIZE ?? '',
      logMaxFiles: num(dc.DOCKER_LOG_FILES, 0),
    },
    vm: {
      enabled: (dm.SERVICE ?? '') === 'enable',
      imageFile: dm.IMAGE_FILE ?? '',
      mediaDir: dm.MEDIADIR ?? '',
      isoDir: dm.ISODIR ?? '',
      bridge: dm.BRNAME ?? '',
      acsOverride: String(cmdline ?? '').match(/pcie_acs_override=([^\s]+)/)?.[1] ?? 'Disabled',
      vfioUnsafeInterrupts: /vfio_iommu_type1\.allow_unsafe_interrupts=1/.test(cmdline ?? ''),
    },
    network: { interfaces, wireguard },
    schedules,
    userScripts,
    configFiles: [
      {
        name: 'go',
        path: '/boot/config/go',
        description: 'Startup shell script executed at the end of unRAID boot',
        exists: goRaw !== null,
        content: goRaw ?? '',
      },
      {
        name: 'smb-extra.conf',
        path: '/boot/config/smb-extra.conf',
        description: 'Custom Samba (SMB) configuration appended to smb.conf',
        exists: smbExtraRaw !== null,
        content: smbExtraRaw ?? '',
      },
      {
        name: 'vfio-pci.cfg',
        path: '/boot/config/vfio-pci.cfg',
        description: 'PCI devices bound to vfio-pci at boot for VM passthrough',
        exists: vfioRaw !== null,
        content: vfioRaw ?? '',
      },
    ],
    capabilities: {
      canEditViaEmcmd: exists(config.emhttpdSocket),
      canEditViaSsh: hasSavedSsh,
      canEditDirectly: bootWritable,
      unraidUrl: config.unraidUrl || '',
    },
  };
}

export function patchCfgText(original, kvPairs) {
  const lines = original ? original.split(/\r?\n/) : [];
  const seen = new Set();
  const out = lines.map((line) => {
    const m = line.match(/^([A-Za-z0-9_]+)\s*=/);
    if (m && Object.hasOwn(kvPairs, m[1])) {
      seen.add(m[1]);
      return `${m[1]}="${kvPairs[m[1]]}"`;
    }
    return line;
  });
  for (const [k, v] of Object.entries(kvPairs)) {
    if (!seen.has(k)) out.push(`${k}="${v}"`);
  }
  return out.join('\n').replace(/\n*$/, '\n');
}

async function readBootConfigFile(relName) {
  if (!/^[a-zA-Z0-9._-]+$/.test(relName)) throw new HttpError(400, 'Invalid config file name');
  const local = await readText(p.boot(relName));
  if (local !== null) return local;
  if (!(await isBootConfigWritable()) && (await hasSavedSshCredentials())) {
    const r = await execSavedSsh(`cat '/boot/config/${relName}' 2>/dev/null || true`, { timeoutMs: 10_000 });
    return r.stdout ?? '';
  }
  return '';
}

async function writeBootConfigFile(relName, content) {
  if (!/^[a-zA-Z0-9._-]+$/.test(relName)) throw new HttpError(400, 'Invalid config file name');
  if (await isBootConfigWritable()) {
    const target = p.boot(relName);
    const tmp = `${target}.halo.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    await fs.writeFile(tmp, content, 'utf8');
    await fs.rename(tmp, target);
    return 'local';
  }
  if (await hasSavedSshCredentials()) {
    const b64 = Buffer.from(content, 'utf8').toString('base64');
    const remotePath = `/boot/config/${relName}`;
    const cmd = `base64 -d > '${remotePath}.halo.tmp' && mv '${remotePath}.halo.tmp' '${remotePath}'`;
    const r = await execSavedSsh(cmd, { timeoutMs: 15_000, stdin: b64 });
    if (r.code !== 0) throw new HttpError(502, `Could not write ${remotePath}: ${r.stderr || 'SSH error'}`);
    return 'ssh';
  }
  throw new HttpError(
    501,
    'Boot config (/boot/config) is mounted read-only. Save your SSH credentials in Tools → SSH Terminal to apply changes.',
  );
}

const cleanCfgVal = (v, max = 120) => String(v ?? '').replace(/[\r\n"`$\\]/g, '').trim().slice(0, max);

export async function updateUnraidSettings(body = {}) {
  const applied = [];

  if (body.disk && typeof body.disk === 'object') {
    const d = body.disk;
    const kv = {};
    const emParts = [];
    if (d.startArray !== undefined) {
      const val = d.startArray ? 'yes' : 'no';
      kv.startArray = val;
      emParts.push(`startArray=${val}`);
    }
    if (d.spindownDelay !== undefined) {
      const n = Number(d.spindownDelay);
      if (!Number.isInteger(n) || n < 0 || n > 1440) {
        throw new HttpError(400, 'Spin-down delay must be 0–1440 minutes');
      }
      kv.spindownDelay = String(n);
      emParts.push(`spindownDelay=${n}`);
    }
    if (d.mdWriteMethod !== undefined) {
      const m = String(d.mdWriteMethod);
      if (!['auto', '0', '1'].includes(m)) {
        throw new HttpError(400, 'Invalid write method (auto, 0, or 1)');
      }
      kv.md_write_method = m;
      emParts.push(`md_write_method=${m}`);
    }
    if (d.shutdownTimeout !== undefined) {
      const n = Number(d.shutdownTimeout);
      if (!Number.isInteger(n) || n < 15 || n > 600) {
        throw new HttpError(400, 'Shutdown timeout must be 15–600 seconds');
      }
      kv.shutdownTimeout = String(n);
      emParts.push(`shutdownTimeout=${n}`);
    }
    if (Object.keys(kv).length > 0) {
      if (exists(config.emhttpdSocket) && emParts.length > 0) {
        await emcmd(`changeDisk=Apply&${emParts.join('&')}`);
        applied.push('disk (emhttpd)');
      } else {
        const cur = await readBootConfigFile('disk.cfg');
        const via = await writeBootConfigFile('disk.cfg', patchCfgText(cur, kv));
        applied.push(`disk (${via})`);
      }
    }
  }

  if (body.ident && typeof body.ident === 'object') {
    const x = body.ident;
    const kv = {};
    if (x.comment !== undefined) kv.COMMENT = cleanCfgVal(x.comment, 100);
    if (x.model !== undefined) kv.SYS_MODEL = cleanCfgVal(x.model, 80);
    if (x.workgroup !== undefined) kv.WORKGROUP = cleanCfgVal(x.workgroup, 32) || 'WORKGROUP';
    if (x.localTld !== undefined) kv.LOCAL_TLD = cleanCfgVal(x.localTld, 40) || 'local';
    if (x.useNtp !== undefined) kv.USE_NTP = x.useNtp ? 'yes' : 'no';
    if (Array.isArray(x.ntpServers)) {
      for (let i = 0; i < 4; i++) kv[`NTP_SERVER${i + 1}`] = cleanCfgVal(x.ntpServers[i] ?? '', 80);
    }
    if (Object.keys(kv).length > 0) {
      const cur = await readBootConfigFile('ident.cfg');
      const via = await writeBootConfigFile('ident.cfg', patchCfgText(cur, kv));
      applied.push(`ident (${via})`);
    }
  }

  if (body.share && typeof body.share === 'object') {
    const s = body.share;
    const kv = {};
    if (s.moverLogging !== undefined) kv.shareMoverLogging = s.moverLogging ? 'yes' : 'no';
    if (s.moverSchedule !== undefined) {
      const sched = cleanCfgVal(s.moverSchedule, 60);
      if (sched) {
        try {
          parseCron(sched);
        } catch {
          throw new HttpError(400, 'Mover schedule must be a valid 5-field cron expression');
        }
      }
      kv.shareMoverSchedule = sched;
    }
    if (Object.keys(kv).length > 0) {
      const cur = await readBootConfigFile('share.cfg');
      const via = await writeBootConfigFile('share.cfg', patchCfgText(cur, kv));
      applied.push(`share (${via})`);
    }
  }

  if (applied.length === 0) throw new HttpError(400, 'No valid settings supplied to update');
  invalidateToolsOverview();
  return { ok: true, applied, settings: await getUnraidSettings() };
}

export async function saveConfigFile(name, content) {
  if (!EDITABLE_CONFIG_FILES.has(name)) {
    throw new HttpError(400, 'Only go, smb-extra.conf, and vfio-pci.cfg can be edited here');
  }
  const text = String(content ?? '');
  if (Buffer.byteLength(text, 'utf8') > 128 * 1024) {
    throw new HttpError(413, 'Config file too large (max 128 KB)');
  }
  if (text.includes('\0')) {
    throw new HttpError(400, 'Binary data is not allowed in config files');
  }
  const via = await writeBootConfigFile(name, text.replace(/\r\n/g, '\n'));
  invalidateToolsOverview();
  return { ok: true, name, via };
}

/* -------------------------------------------------------------- 5. Plugins */
export function parsePluginXml(xml, filename) {
  const entities = {};
  for (const m of String(xml ?? '').matchAll(/<!ENTITY\s+([A-Za-z0-9_.-]+)\s+"([^"]*)"\s*>/g)) {
    entities[m[1]] = m[2];
  }
  const resolveEnt = (s) => String(s ?? '').replace(/&([A-Za-z0-9_.-]+);/g, (_m, k) => entities[k] ?? '');
  const tag = String(xml ?? '').match(/<PLUGIN\b([^>]*)>/i)?.[1] ?? '';
  const attr = (k) => {
    const m = tag.match(new RegExp(`\\b${k}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i'));
    return m ? resolveEnt(m[1] ?? m[2] ?? '').trim() : '';
  };
  const name = attr('name') || entities.name || filename.replace(/\.plg$/i, '');
  const version = attr('version') || entities.version || '';
  const author = attr('author') || entities.author || '';
  const launch = attr('launch') || entities.launch || '';
  const support = attr('support') || entities.support || '';
  const min = attr('min') || entities.min || '';
  const pluginUrl = attr('pluginURL') || entities.pluginURL || '';
  return {
    id: filename.replace(/\.plg$/i, ''),
    filename,
    name,
    version,
    author,
    launch,
    support,
    min,
    pluginUrl,
  };
}

export async function getPlugins() {
  const dir = p.boot('plugins');
  const files = (await ls(dir)).filter((f) => f.endsWith('.plg')).sort();
  const xmls = await Promise.all(files.map((f) => readText(path.join(dir, f)).then((xml) => [f, xml])));
  const plugins = [];
  for (const [f, xml] of xmls) {
    if (xml) plugins.push(parsePluginXml(xml, f));
  }
  plugins.sort((a, b) => a.name.localeCompare(b.name));
  return { plugins, available: exists(dir) };
}

/* ------------------------------------------------------- 6. Live Processes */
let prevProcSample = { at: 0, ticks: new Map() };
let passwdCache = { at: 0, map: null };

async function loadUserMap() {
  const now = Date.now();
  if (passwdCache.map && now - passwdCache.at < 60_000) return passwdCache.map;
  const map = new Map([
    [0, 'root'],
    [99, 'nobody'],
  ]);
  for (const file of [p.boot('passwd'), '/etc/passwd']) {
    const txt = await readText(file);
    for (const line of String(txt ?? '').split('\n')) {
      const f = line.split(':');
      if (f.length >= 3 && /^\d+$/.test(f[2])) map.set(Number(f[2]), f[0]);
    }
  }
  passwdCache = { at: now, map };
  return map;
}

let procCache = { at: 0, p: null };

async function fetchProcesses() {
  if (!exists(p.proc('stat'))) return { available: false, total: 0, items: [] };
  const [entries, users, memRaw] = await Promise.all([
    ls(p.proc()),
    loadUserMap(),
    readText(p.proc('meminfo')),
  ]);
  const memTotalKb = Number(memRaw?.match(/^MemTotal:\s+(\d+)/m)?.[1] ?? 0);
  const pids = entries.filter((e) => /^\d+$/.test(e));
  const now = Date.now();
  const dtSec = prevProcSample.at ? Math.max(0.2, (now - prevProcSample.at) / 1000) : 0;
  const nextTicks = new Map();
  const items = [];

  const BATCH = 64;
  for (let i = 0; i < pids.length; i += BATCH) {
    await Promise.all(
      pids.slice(i, i + BATCH).map(async (pidStr) => {
        const [stat, status, cmdRaw] = await Promise.all([
          readText(p.proc(pidStr, 'stat')),
          readText(p.proc(pidStr, 'status')),
          readText(p.proc(pidStr, 'cmdline')),
        ]);
        if (!stat) return;
        const lp = stat.indexOf('(');
        const rp = stat.lastIndexOf(')');
        if (lp < 0 || rp < 0) return;
        const comm = stat.slice(lp + 1, rp);
        const rest = stat.slice(rp + 2).split(' ');
        const state = rest[0] || '?';
        const totalTicks = num(rest[11]) + num(rest[12]);
        const pid = Number(pidStr);
        nextTicks.set(pid, totalTicks);

        let cpuPct = 0;
        if (dtSec > 0 && prevProcSample.ticks.has(pid)) {
          const delta = Math.max(0, totalTicks - prevProcSample.ticks.get(pid));
          cpuPct = Math.round((delta / 100 / dtSec) * 1000) / 10;
        }
        const rssKb = Number(status?.match(/^VmRSS:\s+(\d+)/m)?.[1] ?? 0);
        const uid = Number(status?.match(/^Uid:\s+(\d+)/m)?.[1] ?? 0);
        const cmdline = String(cmdRaw ?? '').replace(/\0+/g, ' ').trim();
        items.push({
          pid,
          name: comm,
          user: users.get(uid) ?? String(uid),
          state,
          cpuPct,
          cpuSec: Math.round(totalTicks / 100),
          rssBytes: rssKb * 1024,
          memPct: memTotalKb > 0 ? Math.round((rssKb / memTotalKb) * 1000) / 10 : 0,
          command: (cmdline || `[${comm}]`).slice(0, 240),
        });
      }),
    );
  }
  prevProcSample = { at: now, ticks: nextTicks };
  items.sort((a, b) => b.cpuPct - a.cpuPct || b.rssBytes - a.rssBytes || a.pid - b.pid);
  return { available: true, total: items.length, items: items.slice(0, 120) };
}

export function getProcesses() {
  const now = Date.now();
  if (!procCache.p || now - procCache.at > 1500) {
    const promise = fetchProcesses();
    procCache = { at: now, p: promise };
    promise.catch(() => {
      if (procCache.p === promise) procCache = { at: 0, p: null };
    });
  }
  return procCache.p;
}

/* -------------------------------------------------- 7. Maintenance Actions */
export async function runToolAction(action, body = {}) {
  invalidateToolsOverview();
  switch (action) {
    case 'mover-start': {
      if (exists(config.emhttpdSocket)) {
        await emcmd('cmdStartMover=Move');
        return { ok: true, via: 'emhttpd', message: 'Mover started' };
      }
      const r = await execSavedSsh('/usr/local/sbin/mover start >/dev/null 2>&1 & echo started', {
        timeoutMs: 15_000,
      });
      return { ok: true, via: 'ssh', message: 'Mover started', output: r.stdout.trim() };
    }
    case 'mover-stop': {
      const r = await execSavedSsh('/usr/local/sbin/mover stop 2>&1 || true', { timeoutMs: 15_000 });
      return { ok: true, via: 'ssh', message: 'Mover stop requested', output: (r.stdout + r.stderr).trim() };
    }
    case 'spin-all-up': {
      await emcmd('cmdSpinupAll=Spin+Up');
      return { ok: true, via: 'emhttpd', message: 'Requested spin up for all array disks' };
    }
    case 'spin-all-down': {
      await emcmd('cmdSpindownAll=Spin+Down');
      return { ok: true, via: 'emhttpd', message: 'Requested spin down for all array disks' };
    }
    case 'fstrim': {
      const r = await execSavedSsh('fstrim -av 2>&1', { timeoutMs: 120_000 });
      if (r.code !== 0) {
        throw new HttpError(502, `SSD Trim failed: ${(r.stderr || r.stdout || 'unknown error').trim()}`);
      }
      return {
        ok: true,
        via: 'ssh',
        message: 'SSD Trim complete',
        output: (r.stdout + r.stderr).trim() || 'No mounted SSD filesystems reported trimmed bytes.',
      };
    }
    case 'reboot': {
      if (exists(config.emhttpdSocket)) {
        await emcmd('cmdReboot=Reboot');
        return { ok: true, via: 'emhttpd', message: 'Reboot requested' };
      }
      await execSavedSsh('{ nohup /sbin/powerdown -r || nohup /sbin/reboot; } </dev/null >/dev/null 2>&1 &', {
        timeoutMs: 10_000,
      });
      return { ok: true, via: 'ssh', message: 'Reboot requested' };
    }
    case 'shutdown': {
      if (exists(config.emhttpdSocket)) {
        await emcmd('cmdShutdown=Shutdown');
        return { ok: true, via: 'emhttpd', message: 'Shutdown requested' };
      }
      await execSavedSsh('{ nohup /sbin/powerdown || nohup /sbin/poweroff; } </dev/null >/dev/null 2>&1 &', {
        timeoutMs: 10_000,
      });
      return { ok: true, via: 'ssh', message: 'Shutdown requested' };
    }
    case 'cpu-governor': {
      const gov = String(body.governor ?? '').trim();
      if (!/^[a-z0-9_-]{1,32}$/.test(gov)) throw new HttpError(400, 'Invalid CPU governor name');
      const avail =
        (await rd(p.sys('devices', 'system', 'cpu', 'cpu0', 'cpufreq', 'scaling_available_governors')))
          ?.split(/\s+/)
          .filter(Boolean) ?? [];
      if (avail.length > 0 && !avail.includes(gov)) {
        throw new HttpError(400, `Governor “${gov}” is not available on this CPU (${avail.join(', ')})`);
      }
      const r = await execSavedSsh(
        `for f in /sys/devices/system/cpu/cpu*/cpufreq/scaling_governor; do echo '${gov}' > "$f"; done && cat /sys/devices/system/cpu/cpu0/cpufreq/scaling_governor`,
        { timeoutMs: 10_000 },
      );
      if (r.code !== 0) {
        throw new HttpError(502, `Could not set CPU governor: ${r.stderr || 'SSH error'}`);
      }
      return {
        ok: true,
        via: 'ssh',
        governor: r.stdout.trim() || gov,
        message: `CPU governor set to ${gov}`,
      };
    }
    case 'user-script': {
      const scriptId = String(body.script ?? '').trim();
      if (!scriptId || /[/\\\0]|\.\./.test(scriptId)) throw new HttpError(400, 'Invalid script name');
      const scripts = await readUserScripts();
      const found = scripts.find((s) => s.id === scriptId);
      if (!found) throw new HttpError(404, `User script “${scriptId}” not found`);
      const escaped = found.id.replace(/'/g, "'\\''");
      const r = await execSavedSsh(`bash '/boot/config/plugins/user.scripts/scripts/${escaped}/script' 2>&1`, {
        timeoutMs: 120_000,
      });
      return {
        ok: r.code === 0,
        code: r.code,
        via: 'ssh',
        message:
          r.code === 0 ? `Finished “${found.name}”` : `“${found.name}” exited with code ${r.code}`,
        output: (r.stdout + r.stderr).trim(),
      };
    }
    default:
      throw new HttpError(400, `Unknown tool action: ${action}`);
  }
}

/* --------------------------------------------------------- 8. ZIP Archives */
function anonymizeText(text, serials = []) {
  let out = String(text ?? '')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, (ip) => (ip.startsWith('127.') ? ip : 'x.x.x.x'))
    .replace(/\b(?:[0-9a-f]{2}:){5}[0-9a-f]{2}\b/gi, 'xx:xx:xx:xx:xx:xx')
    .replace(/\b(?:2[0-9a-f]{3}|f[cd][0-9a-f]{2})(?::[0-9a-f]{0,4}){2,7}\b/gi, 'xxxx:xxxx::xxxx');
  for (const s of serials) {
    if (s && s.length >= 6) out = out.split(s).join('REDACTED_SERIAL');
  }
  return out;
}

const stampSlug = () => new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 13);

export async function downloadDiagnosticsZip(res, { anonymize = true, headOnly = false } = {}) {
  const [ov, dev, plugs, hDiag, sys, arr] = await Promise.all([
    getToolsOverview(),
    getSystemDevices(),
    getPlugins(),
    haloDiagnostics().catch(() => null),
    getSystem().catch(() => null),
    getArray().catch(() => null),
  ]);
  const serials = (arr?.disks ?? []).map((d) => d.serial).filter((s) => s && s !== '—');
  const clean = (t) => (anonymize ? anonymizeText(t, serials) : String(t ?? ''));
  const hostSlug = (ov.identity.name || 'unraid').toLowerCase().replace(/[^a-z0-9-]+/g, '-');
  const rootDir = `${hostSlug}-diagnostics-${stampSlug()}`;
  const files = [];
  const add = (rel, text) => files.push({ name: `${rootDir}/${rel}`, data: text });

  add(
    'system/summary.txt',
    clean(
      [
        `Host: ${ov.identity.name}`,
        `Unraid Version: ${ov.identity.version}`,
        `Kernel: ${ov.identity.kernel}`,
        `Boot Mode: ${ov.identity.bootMode}`,
        `License: ${ov.identity.licenseType}`,
        `Motherboard: ${ov.hardware.boardVendor} ${ov.hardware.boardName} (${ov.hardware.biosVendor} ${ov.hardware.biosVersion})`,
        `CPU: ${ov.hardware.cpuModel} (${ov.hardware.cores}c/${ov.hardware.threads}t, governor=${ov.hardware.governor || 'n/a'})`,
        `IOMMU: ${ov.hardware.iommuEnabled ? `enabled (${ov.hardware.iommuGroupCount} groups)` : 'disabled'}`,
        `Cmdline: ${ov.hardware.cmdline}`,
        sys
          ? `Memory: ${Math.round(sys.memory.used / 2 ** 20)} / ${Math.round(sys.memory.total / 2 ** 20)} MiB`
          : '',
        `Generated: ${new Date().toISOString()} (anonymized=${anonymize})`,
      ]
        .filter(Boolean)
        .join('\n') + '\n',
    ),
  );

  add(
    'system/pci-iommu.txt',
    dev.iommuGroups
      .map(
        (g) =>
          `IOMMU group ${g.group}:\n` +
          g.devices
            .map(
              (d) =>
                `  [${d.vendorId}:${d.deviceId}] ${d.address} ${d.className} (${d.vendorName}${d.model ? ` ${d.model}` : ''}) driver=${d.driver || 'none'}${d.vfioBound ? ' [VFIO]' : ''}`,
            )
            .join('\n'),
      )
      .join('\n\n') +
      (dev.ungroupedPci.length > 0
        ? `\n\nUngrouped PCI:\n${dev.ungroupedPci
            .map(
              (d) =>
                `  [${d.vendorId}:${d.deviceId}] ${d.address} ${d.className} (${d.vendorName}) driver=${d.driver || 'none'}`,
            )
            .join('\n')}`
        : '') +
      '\n',
  );

  add(
    'system/usb.txt',
    dev.usb
      .map(
        (u) =>
          `Bus ${String(u.bus).padStart(3, '0')} Device ${String(u.device).padStart(3, '0')}: ID ${u.vendorId}:${u.productId} ${u.manufacturer} ${u.product} (${u.speedMbps} Mbps)`,
      )
      .join('\n') + '\n',
  );
  add(
    'system/plugins.txt',
    plugs.plugins
      .map((pl) => `${pl.name} (${pl.version || 'unknown'}) by ${pl.author || 'unknown'}`)
      .join('\n') + '\n',
  );
  if (hDiag) add('system/halo-diagnostics.json', clean(JSON.stringify(hDiag, null, 2)));

  for (const cfg of [
    'ident.cfg',
    'disk.cfg',
    'share.cfg',
    'docker.cfg',
    'domain.cfg',
    'network.cfg',
    'vfio-pci.cfg',
    'go',
    'smb-extra.conf',
    'parity-checks.log',
  ]) {
    const txt = await readText(p.boot(cfg));
    if (txt !== null) add(`config/${cfg}`, clean(txt));
  }

  const smartDir = p.emhttp('smart');
  for (const f of (await ls(smartDir)).sort()) {
    const txt = await readText(path.join(smartDir, f));
    if (txt) add(`smart/${f}.txt`, clean(txt));
  }

  try {
    const st = await fs.stat(config.syslogFile);
    const max = 512 * 1024;
    const fh = await fs.open(config.syslogFile, 'r');
    try {
      const start = Math.max(0, st.size - max);
      const want = st.size - start;
      const buf = Buffer.alloc(want);
      let totalRead = 0;
      while (totalRead < want) {
        const { bytesRead } = await fh.read(buf, totalRead, want - totalRead, start + totalRead);
        if (bytesRead <= 0) break;
        totalRead += bytesRead;
      }
      add('logs/syslog.txt', clean(buf.subarray(0, totalRead).toString('utf8')));
    } finally {
      await fh.close();
    }
  } catch {
    // Syslog not mounted
  }

  const zip = buildZipBuffer(files);
  const filename = `${rootDir}.zip`;
  res.writeHead(200, {
    'content-type': 'application/zip',
    'content-disposition': `attachment; filename="${filename}"`,
    'content-length': zip.length,
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(headOnly ? undefined : zip);
}

const FLASH_SKIP_DIRS = new Set(['ssh', 'ssl', 'wireguard']);
const FLASH_SKIP_FILE =
  /^(shadow|passwd|smbpasswd|super\.dat|.*\.key|.*\.pem|.*\.p12|.*_key|id_rsa.*|id_ed25519.*)$/i;
const FLASH_ALLOW_EXT = /\.(cfg|conf|cron|log|plg|xml|txt|json|ini|sh)$/i;

export async function downloadFlashBackupZip(res, { headOnly = false } = {}) {
  if (!exists(config.bootConfig)) {
    throw new HttpError(
      503,
      `Flash config not mounted at ${config.bootConfig}. Mount /boot/config to create a config backup.`,
    );
  }
  const ov = await getToolsOverview();
  const hostSlug = (ov.identity.name || 'unraid').toLowerCase().replace(/[^a-z0-9-]+/g, '-');
  const rootDir = `${hostSlug}-flash-config-${stampSlug()}`;
  const entries = [];
  let totalBytes = 0;
  const MAX_TOTAL = 32 * 1024 * 1024;

  const walk = async (absDir, relPrefix, depth = 0) => {
    if (depth > 4 || entries.length > 2000) return;
    let dirents;
    try {
      dirents = await fs.readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of dirents) {
      if (d.isSymbolicLink()) continue;
      const abs = path.join(absDir, d.name);
      const rel = relPrefix ? `${relPrefix}/${d.name}` : d.name;
      if (d.isDirectory()) {
        if (depth === 0 && FLASH_SKIP_DIRS.has(d.name.toLowerCase())) continue;
        await walk(abs, rel, depth + 1);
      } else if (d.isFile()) {
        if (FLASH_SKIP_FILE.test(d.name)) continue;
        if (d.name !== 'go' && !FLASH_ALLOW_EXT.test(d.name)) continue;
        try {
          const st = await fs.stat(abs);
          if (st.size > 4 * 1024 * 1024 || totalBytes + st.size > MAX_TOTAL) continue;
          const data = await fs.readFile(abs);
          totalBytes += data.length;
          entries.push({ name: `${rootDir}/${rel}`, data });
        } catch {
          // Skip unreadable file
        }
      }
    }
  };

  await walk(config.bootConfig, '');
  entries.push({
    name: `${rootDir}/README.txt`,
    data: `Halo Flash Config Backup for ${ov.identity.name}\nCreated: ${new Date().toISOString()}\nFiles: ${entries.length}\nNote: Sensitive credentials (shadow, passwd, license .key, ssh/, ssl/, wireguard/) are excluded by design.\n`,
  });

  const zip = buildZipBuffer(entries);
  const filename = `${rootDir}.zip`;
  res.writeHead(200, {
    'content-type': 'application/zip',
    'content-disposition': `attachment; filename="${filename}"`,
    'content-length': zip.length,
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(headOnly ? undefined : zip);
}
