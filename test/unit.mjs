// Comprehensive API, parser, security, CSP, and cookie lifecycle test suite (no browser required).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import http from 'node:http';
import zlib from 'node:zlib';
import ssh2 from 'ssh2';
import { startAll } from './harness.mjs';
import { ROOT_PASSWORD, verifyZip } from './fixtures.mjs';
import { isProtectedConfigPath, num, redactDotEnv } from '../server/util.mjs';
import { config as serverConfig } from '../server/config.mjs';
import { totp } from '../server/totp.mjs';
import {
  parseNvidiaCsv,
  parsePciDisplay,
  mergeGpus,
  parseI915EngineRuntimes,
  intelEngineBusyPct,
  parseI915GemObjects,
  parseDrmClients,
  parseDrmFdinfo,
  drmProcessBusy,
  reconcileDrmProcesses,
  containerOf,
  parseDiskStats,
  parseNetDev,
  computeEnergyWatts,
  extractCpuPower,
  resolveHostIp,
} from '../server/host.mjs';
import { parseDomainXml, parseQemuCmdline } from '../server/vms.mjs';
import {
  cleanOverview,
  parseExtraParams,
  parseUnraidTemplateXml,
  normalizeCaFeed,
  caAppToTemplate,
  buildUnraidCompose,
  renderAppStoreCompose,
} from '../server/appstore.mjs';
import { parseCpuList, parsePluginXml, patchCfgText } from '../server/tools.mjs';
import { parseHealth } from '../server/docker.mjs';
import { aggregateMountStats } from '../server/files.mjs';
import {
  parseArcStats,
  parseZfsMasterConfig,
  parseZpoolList,
  parseZpoolStatus,
  parseZfsDatasets,
  parseZfsSnapshots,
  parseBatchedZfsOutput,
  validatePoolName,
  validateDatasetName,
  validateSnapshotFullName,
} from '../server/zfs.mjs';

const results = [];
const check = async (name, fn) => {
  try {
    await fn();
    results.push([name, true]);
    console.log('  ✓', name);
  } catch (e) {
    results.push([name, false]);
    console.log('  ✗', name, '\n     ', e.message);
  }
};
const assert = (cond, msg = 'Assertion failed') => {
  if (!cond) throw new Error(msg);
};

const h = await startAll({ mode: 'full', port: 18600, gqlPort: 18601, upsPort: 13900 });
const jar = {};
const call = async (who, method, p, body, extra = {}) => {
  const res = await fetch(h.base + p, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-halo': '1',
      cookie: jar[who] ?? '',
      ...(extra.headers ?? {}),
    },
    body: body === undefined ? undefined : extra.raw ? body : JSON.stringify(body),
    duplex: 'half',
  });
  const sc = res.headers.get('set-cookie');
  if (sc) jar[who] = sc.split(';')[0];
  const ct = res.headers.get('content-type') ?? '';
  const data = ct.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer());
  return { status: res.status, data, headers: res.headers };
};
const q = (o) => new URLSearchParams(o).toString();
const mnt = path.join(h.root, 'mnt');
const trySymlink = (target, link) => {
  try {
    fs.symlinkSync(target, link);
    return true;
  } catch {
    return false;
  }
};

function connectRawWs(baseUrl, wsPath, cookieHeader, triggerText, sendCmd, doneText) {
  return new Promise((resolve, reject) => {
    const wsKey = crypto.randomBytes(16).toString('base64');
    const u = new URL(baseUrl);
    const sock = net.connect({ host: u.hostname, port: Number(u.port) }, () => {
      sock.write(
        `GET ${wsPath} HTTP/1.1\r\n` +
          `Host: ${u.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          `Sec-WebSocket-Key: ${wsKey}\r\nSec-WebSocket-Version: 13\r\nCookie: ${cookieHeader}\r\n\r\n`,
      );
    });
    let raw = Buffer.alloc(0);
    let upgraded = false;
    let text = '';
    let sent = false;
    const maskFrame = (str) => {
      const payload = Buffer.from(str);
      const mask = crypto.randomBytes(4);
      const out = Buffer.alloc(6 + payload.length);
      out[0] = 0x82;
      out[1] = 0x80 | payload.length;
      mask.copy(out, 2);
      for (let i = 0; i < payload.length; i++) out[6 + i] = payload[i] ^ mask[i & 3];
      return out;
    };
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`WS timed out on ${wsPath} (got: ${JSON.stringify(text)})`));
    }, 6000);
    sock.on('data', (chunk) => {
      raw = Buffer.concat([raw, chunk]);
      if (!upgraded) {
        const sep = raw.indexOf('\r\n\r\n');
        if (sep < 0) return;
        const hdr = raw.subarray(0, sep).toString();
        if (!hdr.includes('101 Switching Protocols')) {
          clearTimeout(timer);
          sock.destroy();
          reject(new Error(`WS upgrade failed: ${hdr}`));
          return;
        }
        upgraded = true;
        raw = raw.subarray(sep + 4);
      }
      while (raw.length >= 2) {
        let len = raw[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (raw.length < 4) break;
          len = raw.readUInt16BE(2);
          off = 4;
        }
        if (raw.length < off + len) break;
        const opcode = raw[0] & 0x0f;
        if (opcode === 1 || opcode === 2) {
          text += raw.subarray(off, off + len).toString('utf8');
        }
        raw = raw.subarray(off + len);
      }
      if (text.includes(triggerText) && !sent) {
        sent = true;
        sock.write(maskFrame(sendCmd));
      }
      if (sent && text.includes(doneText)) {
        clearTimeout(timer);
        sock.destroy();
        resolve(text);
      }
    });
    sock.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

try {
  await call('root', 'POST', '/api/auth/login', { username: 'root', password: ROOT_PASSWORD });
  await call('root', 'POST', '/api/users', {
    name: 'viewer1',
    role: 'viewer',
    password: 'Viewer-Pass-123',
  });
  await call('root', 'POST', '/api/users', {
    name: 'op1',
    role: 'operator',
    password: 'Operator-Pass-1',
  });
  await call('v', 'POST', '/api/auth/login', {
    username: 'viewer1',
    password: 'Viewer-Pass-123',
  });
  await call('o', 'POST', '/api/auth/login', { username: 'op1', password: 'Operator-Pass-1' });

  console.log('\n■ GPU PCI fallback & host parsers');
  await check('pci parser keeps 6-digit & 4-digit display controllers, names them and flags vfio-pci', async () => {
    const rows = parsePciDisplay([
      {
        dir: '0000:01:00.0',
        vendor: '0x10de',
        class: '0x030000',
        model: 'NVIDIA GeForce RTX 3060',
        driver: 'nvidia',
      },
      { dir: '0000:00:02.0', vendor: '0x8086', class: '0x0300', driver: 'i915' },
      { dir: '0000:00:17.0', vendor: '0x8086', class: '0x010601' },
      { dir: '0000:02:00.0', vendor: '0x1002', class: '0x038000' },
      { dir: '0000:03:00.0', vendor: '0x10de', class: '0x030200', model: null, driver: 'vfio-pci' },
    ]);
    assert(rows.length === 3, JSON.stringify(rows.map((r) => r.id)));
    assert(
      rows[0].name === 'NVIDIA GeForce RTX 3060' &&
        rows[0].bus === '0000:01:00.0' &&
        rows[0].probe === 'pci' &&
        rows[0].driver === 'nvidia',
      JSON.stringify(rows[0]),
    );
    assert(rows[1].vendor === 'Intel' && rows[1].name === 'Intel GPU', JSON.stringify(rows[1]));
    assert(
      rows[2].name === 'NVIDIA GPU' &&
        rows[2].probe === 'vfio' &&
        rows[2].usage === 0 &&
        rows[2].vramTotal === 0,
      JSON.stringify(rows[2]),
    );
  });

  await check('mergeGpus deduplicates 8-digit nvidia-smi bus IDs against 4-digit sysfs PCI slots while keeping secondary GPUs', async () => {
    const nv = parseNvidiaCsv(
      '0, NVIDIA GeForce RTX 3060, 42, 2048, 12288, 55, 78.5, 1, 00000000:01:00.0, 170.00, 1800, 2100, P0, 45\n' +
        '1, NVIDIA T400 4GB, 0, 0, 4096, 50, [N/A], 0, 00000000:03:00.0, [N/A], 300, 1425, P8, 38\n',
    );
    assert(
      nv[0].powerW === 78.5 &&
        nv[0].powerLimitW === 170 &&
        nv[0].clockMhz === 1800 &&
        nv[0].pstate === 'P0' &&
        nv[0].fanPct === 45,
      JSON.stringify(nv[0]),
    );
    assert(
      nv[1].powerW === 0 &&
        nv[1].powerLimitW === undefined &&
        nv[1].clockMhz === 300 &&
        nv[1].pstate === 'P8',
      JSON.stringify(nv[1]),
    );
    const drm = [
      {
        id: 'card0',
        index: 0,
        name: 'Intel Graphics',
        vendor: 'Intel',
        usage: 0,
        hasUsage: false,
        clockMhz: 300,
        maxClockMhz: 1450,
        vramUsed: 0,
        vramTotal: 0,
        temp: 44,
        powerW: 0,
        encoderSessions: 0,
        bus: '0000:00:02.0',
        driver: 'i915',
      },
    ];
    const pci = parsePciDisplay([
      {
        dir: '0000:01:00.0',
        vendor: '0x10de',
        class: '0x030000',
        model: 'NVIDIA GeForce RTX 3060',
        driver: 'nvidia',
      },
      { dir: '0000:00:02.0', vendor: '0x8086', class: '0x030000', driver: 'i915' },
      { dir: '0000:08:00.0', vendor: '0x10de', class: '0x030000', model: null, driver: 'vfio-pci' },
    ]);
    const merged = mergeGpus(nv, drm, pci);
    assert(merged.length === 4, JSON.stringify(merged.map((g) => `${g.id}@${g.bus}`)));
    assert(merged[0].id === 'nvidia-0' && merged[0].usage === 42 && !merged[0].probe);
    assert(merged[1].id === 'nvidia-1' && merged[1].name === 'NVIDIA T400 4GB');
    assert(merged[2].id === 'card0' && merged[2].clockMhz === 300 && !merged[2].probe);
    assert(merged[3].id === 'pci-0000:08:00.0' && merged[3].probe === 'vfio');
  });

  await check('Intel engine runtimes parse from i915_engine_info and yield per-class busy %', async () => {
    const info = (rt) =>
      [
        'GT awake? yes [1], 12ms',
        'rcs0',
        '\tHangcheck: 0 ms ago',
        `\tRuntime: ${rt.rcs0}ms`,
        '\tForcewake: 0 domains, 0 active',
        '\t\tmax_busywait_duration_ns: 8000 [default 8000]',
        'vcs0',
        `\tRuntime: ${rt.vcs0}ms`,
        'vcs1',
        `\tRuntime: ${rt.vcs1}ms`,
        'vecs0',
        `\tRuntime: ${rt.vecs0}ms`,
        'vecs1',
        `\tRuntime: ${rt.vecs1}ms`,
      ].join('\n');
    const a = parseI915EngineRuntimes(info({ rcs0: 0, vcs0: 1000, vcs1: 50, vecs0: 2000, vecs1: 0 }));
    assert(a && a.size === 5 && a.get('vecs0') === 2000, JSON.stringify(a && [...a]));
    assert(parseI915EngineRuntimes('') === null && parseI915EngineRuntimes(null) === null, 'missing debugfs');
    const b = parseI915EngineRuntimes(info({ rcs0: 0, vcs0: 1600, vcs1: 50, vecs0: 2800, vecs1: 0 }));
    // 10 s window: vcs class (600+0)/(10000*2)=3%, vecs class (800+0)/(10000*2)=4% -> busiest 4%
    const busy = intelEngineBusyPct({ t: 0, engines: a }, { t: 10_000, engines: b });
    assert(Math.abs(busy - 4) < 1e-9, `got ${busy}`);
    assert(intelEngineBusyPct(null, { t: 10_000, engines: b }) === null, 'first sample must be unknown');
    assert(intelEngineBusyPct({ t: 0, engines: b }, { t: 10_000, engines: a }) === null, 'counter reset');
    assert(intelEngineBusyPct({ t: 0, engines: a }, { t: 200, engines: b }) === null, 'interval too short');
    assert(intelEngineBusyPct({ t: 0, engines: a }, { t: 61_000, engines: b }) === null, 'stale gap rebaselines');
    const full = parseI915EngineRuntimes(info({ rcs0: 20_000, vcs0: 1000, vcs1: 50, vecs0: 2000, vecs1: 0 }));
    assert(intelEngineBusyPct({ t: 0, engines: a }, { t: 10_000, engines: full }) === 100, 'clamps to 100');
  });

  await check('parseI915GemObjects reads Intel discrete VRAM from the debugfs local0 region', async () => {
    const sample = [
      '7 shrinkable [0 free] objects, 28672 bytes',
      'system-ttm: total:0x0000003ee3d65000 bytes',
      'local0:   use_type: 1',
      '  use_tt: 0',
      '  size: 1036288',
      '  usage: 18116608',
      'default_page_size: 64KiB',
      'visible_avail: 238MiB',
      'chunk_size: 4KiB, total: 4048MiB, free: 4030MiB, clear_free: 0MiB',
      'order-18 free:     2048 MiB, blocks: 2',
      'reserved:',
      'stolen-local: total:0x0000000001800000 bytes',
    ].join('\n');
    const v = parseI915GemObjects(sample);
    assert(v && v.vramTotal === 4048 * 2 ** 20 && v.vramUsed === 18116608, JSON.stringify(v));
    const noReserved = parseI915GemObjects(
      'local0:   use_type: 1\n  size: 1036288\n  usage: 4096\nstolen-local: total:0x1800000 bytes\n  size: 999\n  usage: 999\n',
    );
    assert(
      noReserved && noReserved.vramTotal === 1036288 * 4096 && noReserved.vramUsed === 4096,
      JSON.stringify(noReserved),
    );
    const noBuddy = parseI915GemObjects('local0:   use_type: 1\n  size: 1036288\n  usage: 4096\n');
    assert(noBuddy && noBuddy.vramTotal === 1036288 * 4096 && noBuddy.vramUsed === 4096, JSON.stringify(noBuddy));
    assert(parseI915GemObjects('system-ttm: total:0x10 bytes\n') === null, 'integrated GPU has no local0');
    assert(parseI915GemObjects('') === null && parseI915GemObjects(null) === null, 'missing debugfs');
    assert(parseI915GemObjects('local0:\n  garbage\n') === null, 'malformed');
  });

  await check('DRM client list, fdinfo and cgroup parsers attribute GPU use to processes and containers', async () => {
    const clients = parseDrmClients(
      [
        '             command  tgid dev master a   uid      magic                                                             name                   id',
        '     Plex Transcoder     0 128   n    y    99          0                                                          <unset>                 4122',
        '              ffmpeg 31337 128   n    y     0          0                                                                                  77',
      ].join('\n'),
    );
    assert(clients.length === 2, JSON.stringify(clients));
    assert(clients[0].command === 'Plex Transcoder' && clients[0].pid === 0 && clients[0].clientId === '4122');
    assert(clients[1].command === 'ffmpeg' && clients[1].pid === 31337 && clients[1].clientId === '77');
    assert(parseDrmClients('').length === 0 && parseDrmClients(null).length === 0, 'empty');

    // Older Linux kernels (Unraid 6.12 / 7.0: 7 columns; Unraid 7.1/7.2: 8 columns without id)
    const clients612 = parseDrmClients(
      [
        '             command  tgid dev master a   uid      magic                                                             name',
        '     Plex Transcoder     0 128   n    y    99          0                                                          <unset>',
        '              ffmpeg     0 128   n    y     0          0                                                         worker 42',
      ].join('\n'),
    );
    assert(
      clients612.length === 2 &&
        clients612[0].command === 'Plex Transcoder' &&
        clients612[0].clientId === null &&
        clients612[1].command === 'ffmpeg' &&
        clients612[1].clientId === null,
      JSON.stringify(clients612),
    );
    const clients66 = parseDrmClients(
      [
        '             command   pid dev master a   uid      magic',
        '     Plex Transcoder     0 128   n    y    99          0',
      ].join('\n'),
    );
    assert(
      clients66.length === 1 && clients66[0].command === 'Plex Transcoder' && clients66[0].clientId === null,
      JSON.stringify(clients66),
    );

    const fd = (video, ve) =>
      parseDrmFdinfo(
        [
          'pos:\t0',
          'drm-driver:\ti915',
          'drm-client-id:\t4122',
          'drm-pdev:\t0000:a7:00.0',
          'drm-total-system0:\t14872 KiB',
          'drm-resident-local0:\t24492 KiB',
          'drm-engine-render:\t0 ns',
          `drm-engine-video:\t${video} ns`,
          'drm-engine-capacity-video:\t2',
          `drm-engine-video-enhance:\t${ve} ns`,
          'drm-engine-capacity-video-enhance:\t2',
        ].join('\n'),
      );
    const a = fd(1_000_000_000, 2_000_000_000);
    assert(a && a.clientId === '4122' && a.pdev === '0000:a7:00.0', JSON.stringify(a));
    assert(a.residentBytes === 24492 * 1024 && a.engines.get('video') === 1e9 && a.capacity.get('video') === 2);
    assert(!a.engines.has('capacity-video'), 'capacity keys are not engines');
    assert(parseDrmFdinfo('pos:\t0\nflags:\t02\n') === null, 'non-DRM fd');

    // AMD amdgpu exposes drm-resident-vram (no digit suffix) alongside drm-memory-vram; legacy 6.1 only has drm-memory-vram
    const amdFd = parseDrmFdinfo(
      'drm-driver:\tamdgpu\ndrm-client-id:\t34\ndrm-pdev:\t0000:03:00.0\ndrm-memory-vram:\t2048 MiB\ndrm-resident-vram:\t1453 MiB\ndrm-engine-gfx:\t5000000000 ns\n',
    );
    assert(amdFd && amdFd.residentBytes === 1453 * 2 ** 20 && amdFd.engines.get('gfx') === 5e9, JSON.stringify(amdFd));
    const amdLegacy = parseDrmFdinfo(
      'drm-driver:\tamdgpu\ndrm-client-id:\t35\ndrm-pdev:\t0000:03:00.0\ndrm-memory-vram:\t512 MiB\n',
    );
    assert(amdLegacy && amdLegacy.residentBytes === 512 * 2 ** 20, JSON.stringify(amdLegacy));

    // 10 s: video +0.6 s over 2 engines = 3%, video-enhance +0.8 s over 2 = 4%
    const b = fd(1_600_000_000, 2_800_000_000);
    const busy = drmProcessBusy({ t: 0, ...a }, { t: 10_000, ...b });
    assert(busy && busy.usage === 4 && busy.engines.video === 3 && busy.engines['video-enhance'] === 4, JSON.stringify(busy));
    assert(drmProcessBusy(null, { t: 10_000, ...b }) === null, 'first sample');
    assert(drmProcessBusy({ t: 0, ...a }, { t: 61_000, ...b }) === null, 'stale gap');
    assert(
      drmProcessBusy(
        { t: 0, engines: new Map(), capacity: new Map() },
        { t: 10_000, engines: new Map(), capacity: new Map() },
      ) === null,
      'empty engine map returns null instead of 0%',
    );

    // Reconciliation: mixed root (readable fdinfo) + non-root (unreadable fdinfo) keeps both rows
    const mixed = reconcileDrmProcesses(
      [
        { command: 'ffmpeg', pid: 0, clientId: '10' },
        { command: 'Plex Transcoder', pid: 0, clientId: '20' },
      ],
      [
        { pid: 100, comm: 'ffmpeg', containerId: 'frigate-id', fdinfo: { clientIds: new Set(['10']), engines: new Map(), capacity: new Map(), residentBytes: 1024 } },
        { pid: 200, comm: 'Plex Transcoder', containerId: 'plex-id', fdinfo: null },
      ],
    );
    assert(
      mixed.detailed.length === 1 &&
        mixed.detailed[0].pid === 100 &&
        mixed.fallback.length === 1 &&
        mixed.fallback[0].name === 'Plex Transcoder' &&
        mixed.fallback[0].containerId === 'plex-id',
      JSON.stringify(mixed),
    );

    // Unrelated root process with same comm must not hide or misattribute a nobody GPU client
    const unrelatedRoot = reconcileDrmProcesses(
      [{ command: 'ffmpeg', pid: 0, clientId: '20' }],
      [
        { pid: 100, comm: 'ffmpeg', containerId: 'cpu-job', fdinfo: { clientIds: new Set(), engines: new Map(), capacity: new Map(), residentBytes: 0 } },
        { pid: 200, comm: 'ffmpeg', containerId: 'plex-id', fdinfo: null },
      ],
    );
    assert(
      unrelatedRoot.detailed.length === 0 &&
        unrelatedRoot.fallback.length === 1 &&
        unrelatedRoot.fallback[0].containerId === 'plex-id',
      JSON.stringify(unrelatedRoot),
    );

    // Pre-6.16 kernel (clientId: null) still matches readable fdinfo without duplicating fallback rows
    const legacyKernel = reconcileDrmProcesses(
      [
        { command: 'ffmpeg', pid: 0, clientId: null },
        { command: 'Plex Transcoder', pid: 0, clientId: null },
      ],
      [
        { pid: 100, comm: 'ffmpeg', containerId: 'frigate-id', fdinfo: { clientIds: new Set(['99']), engines: new Map(), capacity: new Map(), residentBytes: 2048 } },
        { pid: 200, comm: 'Plex Transcoder', containerId: 'plex-id', fdinfo: null },
      ],
    );
    assert(
      legacyKernel.detailed.length === 1 &&
        legacyKernel.detailed[0].pid === 100 &&
        legacyKernel.fallback.length === 1 &&
        legacyKernel.fallback[0].name === 'Plex Transcoder' &&
        legacyKernel.fallback[0].containerId === 'plex-id',
      JSON.stringify(legacyKernel),
    );

    const id = 'a'.repeat(64);
    assert(containerOf(`0::/docker/${id}\n`) === id, 'host view');
    assert(containerOf(`0::/../${id}\n`) === id, 'view from inside another cgroup namespace');
    assert(containerOf(`0::/system.slice/docker-${id}.scope\n`) === id, 'systemd driver');
    assert(containerOf('0::/\n') === null && containerOf(null) === null, 'host process');
  });

  console.log('\n■ VM hardware, Disk I/O & templates');
  await check('parseDomainXml handles XML entities, UEFI, macvtap, passthrough and units', async () => {
    const xml = `<domain type='kvm'>
      <name>Win &amp; Gaming</name>
      <uuid>aaaa-1111</uuid>
      <metadata><vmtemplate xmlns="unraid" name="Windows 11" icon="windows11.png" os="windowstpm"/></metadata>
      <currentMemory unit='G'>16</currentMemory>
      <vcpu placement='static' current='8'>12</vcpu>
      <os><loader readonly='yes' type='pflash'>/usr/share/qemu/ovmf-x64/OVMF_CODE-pure-efi.fd</loader></os>
      <devices>
        <disk type='file' device='disk'><driver name='qemu' type='raw'/><source file='/mnt/user/domains/win/vdisk1.img'/><target dev='hdc' bus='virtio'/></disk>
        <interface type='direct'><mac address='52:54:00:aa:bb:cc'/><source dev='eth0' mode='bridge'/><model type='virtio'/></interface>
        <hostdev mode='subsystem' type='pci'><source><address domain='0x0000' bus='0x01' slot='0x00' function='0x0'/></source></hostdev>
      </devices>
    </domain>`;
    const d = parseDomainXml(xml);
    assert(d.name === 'Win & Gaming' && d.uuid === 'aaaa-1111', JSON.stringify(d));
    assert(d.vcpus === 8 && d.memoryBytes === 16 * 2 ** 30 && d.firmware === 'UEFI');
    assert(
      d.disks.length === 1 &&
        d.nics[0].bridge === 'eth0' &&
        d.passthrough === 1 &&
        d.passthroughDevices[0] === 'PCI 01:00.0',
    );
  });

  await check('parseQemuCmdline extracts hardware from live Unraid QEMU processes', async () => {
    const qm = parseQemuCmdline([
      '/usr/local/sbin/qemu-system-x86_64',
      '-name',
      'guest=Ubuntu Media,debug-threads=on',
      '-uuid',
      '9999-aaaa',
      '-m',
      'size=8388608k',
      '-smp',
      '4,sockets=1,dies=1,cores=2,threads=2',
      '-blockdev',
      '{"driver":"file","filename":"/usr/share/qemu/ovmf-x64/OVMF_CODE-pure-efi.fd","node-name":"libvirt-pflash0-storage"}',
      '-blockdev',
      '{"driver":"file","filename":"/mnt/user/domains/Ubuntu Media/vdisk1.img","node-name":"libvirt-2-storage"}',
      '-blockdev',
      '{"driver":"file","filename":"/mnt/user/isos/ubuntu.iso","node-name":"libvirt-1-storage","read-only":true}',
      '-device',
      '{"driver":"virtio-net-pci","mac":"52:54:00:11:22:33"}',
      '-device',
      '{"driver":"vfio-pci","host":"0000:06:00.0"}',
      '-vnc',
      '0.0.0.0:1,websocket=5701',
    ]);
    assert(qm && qm.name === 'Ubuntu Media' && qm.uuid === '9999-aaaa');
    assert(qm.vcpus === 4 && qm.memoryBytes === 8388608 * 1024 && qm.firmware === 'UEFI');
    assert(
      qm.disks.length === 2 &&
        qm.disks.filter((d) => d.device === 'disk').length === 1 &&
        qm.disks.filter((d) => d.device === 'cdrom').length === 1,
    );
    assert(qm.nics.length === 1 && qm.nics[0].mac === '52:54:00:11:22:33');
    assert(qm.passthrough === 1 && qm.passthroughDevices[0] === 'PCI 06:00.0');
    assert(
      qm.graphics?.type === 'vnc' && qm.graphics?.port === 5901 && qm.graphics?.websocket === 5701,
    );
  });

  await check('parseDiskStats keeps whole block devices and ignores partitions/loop', async () => {
    const m = parseDiskStats(
      [
        '   8       0 sda 100 0 2000 50 40 0 800 20 0 70 70',
        '   8       1 sda1 100 0 2000 50 40 0 800 20 0 70 70',
        ' 259       0 nvme0n1 500 0 4096 10 200 0 1024 5 0 15 15',
        ' 259       1 nvme0n1p1 500 0 4096 10 200 0 1024 5 0 15 15',
        '   7       0 loop0 10 0 20 1 0 0 0 0 0 1 1',
      ].join('\n'),
    );
    assert(
      m.size === 2 &&
        m.has('sda') &&
        m.has('nvme0n1') &&
        !m.has('sda1') &&
        !m.has('nvme0n1p1') &&
        !m.has('loop0'),
    );
    assert(m.get('nvme0n1').readBytes === 4096 * 512 && m.get('nvme0n1').writeBytes === 1024 * 512);
  });

  await check('Unraid XML fallback parser and buildUnraidCompose map custom networks, modes, devices and ExtraParams', async () => {
    const parsed = parseUnraidTemplateXml(`<Container version="2">
      <Network>br0</Network>
      <Privileged>true</Privileged>
      <ExtraParams>--shm-size=2g</ExtraParams>
      <Config Name="WebUI" Target="8096" Default="8096" Mode="tcp" Type="Port" Display="always" Required="true">8096</Config>
      <Config Name="Media" Target="/media" Default="/mnt/user/media" Mode="ro,slave" Type="Path" Display="always" Required="false"/>
      <Config Name="GPU" Target="/dev/dri" Default="/dev/dri" Type="Device" Display="advanced" Required="false">/dev/dri</Config>
    </Container>`);
    assert(parsed.network === 'br0' && parsed.privileged === true && parsed.configs.length === 3);
    const yml = buildUnraidCompose({
      serviceName: 'jellyfin',
      repository: 'jellyfin/jellyfin:latest',
      network: 'br0',
      privileged: true,
      restart: 'always',
      webui: 'http://[IP]:[PORT:8096]/',
      icon: 'https://x.test/jf.png',
      extraParams: '--shm-size=2g',
      postArgs: '--ffmpeg /usr/bin/ffmpeg',
      entries: [
        { kind: 'port', target: '8096', value: '8097', mode: 'tcp' },
        { kind: 'path', target: '/media', value: '/mnt/user/media', mode: 'ro,slave' },
        { kind: 'path', target: '/empty', value: '', mode: 'rw' },
        { kind: 'device', target: '/dev/dri', value: '/dev/dri' },
        { kind: 'env', target: 'TZ', value: 'Europe/Zagreb' },
      ],
    });
    assert(
      yml.includes('container_name: jellyfin') &&
        yml.includes('restart: always') &&
        yml.includes('privileged: true'),
      yml,
    );
    assert(
      yml.includes('networks:\n      - br0') &&
        yml.includes('networks:\n  br0:\n    external: true'),
      yml,
    );
    assert(
      yml.includes('"/mnt/user/media:/media:ro,slave"') &&
        !yml.includes(':/empty') &&
        yml.includes('"/dev/dri:/dev/dri"'),
      yml,
    );
    assert(
      yml.includes('command: "--ffmpeg /usr/bin/ffmpeg"') &&
        yml.includes('"net.unraid.docker.webui": "http://[IP]:[PORT:8097]/"'),
      yml,
    );
  });

  await check('Unraid Appstore parser cleans BBCode, auto-fills Appdata path, maps ExtraParams and escapes $', async () => {
    assert(
      cleanOverview('[b]Hello[/b][br][url=https://a.test]Site[/url] &amp; more') ===
        'Hello\nSite & more',
    );
    const ep = parseExtraParams(
      '--shm-size=2g --gpus=all --cap-add=NET_ADMIN --user 99:100 --stop-timeout=45 --unknown-flag',
    );
    assert(
      ep.shmSize === '2g' &&
        ep.runtime === 'nvidia' &&
        ep.capAdd[0] === 'NET_ADMIN' &&
        ep.user === '99:100' &&
        ep.stopGrace === '45s' &&
        ep.unparsed[0] === '--unknown-flag',
    );
    const catalog = normalizeCaFeed({
      categories: [
        { Cat: 'AI:', Des: 'AI' },
        { Cat: 'Plugins:', Des: 'Plugins' },
      ],
      applist: [
        {
          Name: 'Immich',
          Repository: 'ghcr.io/imagegenius/immich:latest',
          Repo: "ImageGenius' Repository",
          TemplatePath: '/tmp/AppFeed/ig/immich.xml',
          CategoryList: ['AI'],
          Overview: '[b]Photos[/b]',
          Network: 'bridge',
          ExtraParams: '--shm-size=1g --gpus all',
          WebUI: 'http://[IP]:[PORT:8080]/',
          Icon: 'https://example.com/immich.png',
          Config: [
            {
              '@attributes': {
                Name: 'WebUI',
                Target: '8080',
                Default: '8080',
                Mode: 'tcp',
                Type: 'Port',
                Display: 'always',
                Required: 'true',
              },
              value: '8080',
            },
            {
              '@attributes': {
                Name: 'Appdata',
                Target: '/config',
                Default: '',
                Mode: 'rw',
                Type: 'Path',
                Display: 'advanced',
                Required: 'true',
              },
              value: '',
            },
            {
              '@attributes': {
                Name: 'Optional Media',
                Target: '/media',
                Default: '',
                Mode: 'ro',
                Type: 'Path',
                Display: 'always',
                Required: 'false',
              },
              value: '',
            },
            {
              '@attributes': {
                Name: 'Secret',
                Target: 'API_KEY',
                Default: '',
                Type: 'Variable',
                Display: 'always',
                Required: 'true',
                Mask: 'true',
              },
              value: '',
            },
          ],
        },
        { Name: 'SkipPlugin', Plugin: true, Repository: 'x/y' },
        { Name: 'SkipBlacklisted', Blacklist: true, Repository: 'x/z' },
      ],
    });
    assert(
      catalog.apps.length === 1 &&
        catalog.apps[0].author === 'ImageGenius' &&
        catalog.categories.every((c) => c.id !== 'Plugins'),
    );
    const tpl = caAppToTemplate(catalog.apps[0]);
    const appdata = tpl.entries.find((e) => e.target === '/config');
    assert(appdata?.value === '/mnt/user/appdata/immich');
    const yml = renderAppStoreCompose(tpl, {
      PORT_8080: '2283',
      PATH_CONFIG: '/mnt/cache/appdata/immich',
      PATH_MEDIA: '',
      API_KEY: 'p$ss',
    });
    assert(yml.includes('image: ghcr.io/imagegenius/immich:latest'), yml);
    assert(
      yml.includes('shm_size: "1g"') &&
        yml.includes('runtime: nvidia') &&
        yml.includes('NVIDIA_VISIBLE_DEVICES: "all"'),
      yml,
    );
    assert(
      yml.includes('"2283:8080"') &&
        yml.includes('"/mnt/cache/appdata/immich:/config"') &&
        !yml.includes(':/media'),
      yml,
    );
    assert(yml.includes('API_KEY: "p$$ss"'), yml);
    assert(
      yml.includes('"net.unraid.docker.webui": "http://[IP]:[PORT:2283]/"') &&
        yml.includes('"net.unraid.docker.icon": "https://example.com/immich.png"'),
      yml,
    );
  });

  await check('SMART disk acknowledgment clears warning at baseline, exposes raw SMART, and re-alerts if count rises', async () => {
    const rawSmart = await call('v', 'GET', '/api/disks/disk2/smart');
    assert(
      rawSmart.status === 200 && rawSmart.data.raw?.includes('Reallocated_Sector_Ct'),
      JSON.stringify(rawSmart.data),
    );
    const before = (await call('o', 'GET', '/api/array')).data.disks.find((d) => d.id === 'disk2');
    assert(before.health === 'warn' && before.smart.find((a) => a.id === 5)?.raw === 8);
    const vDeny = await call('v', 'POST', '/api/disks/disk2/ack', {});
    assert(vDeny.status === 403, `viewer cannot ack (${vDeny.status})`);
    const acked = await call('o', 'POST', '/api/disks/disk2/ack', {});
    assert(
      acked.status === 200 &&
        acked.data.health === 'ok' &&
        acked.data.smart.find((a) => a.id === 5)?.acked === true,
    );
    const after = (await call('o', 'GET', '/api/array')).data.disks.find((d) => d.id === 'disk2');
    assert(after.health === 'ok' && after.errorsAcked === true);

    const smartFile = path.join(h.root, 'emhttp/smart/disk2');
    const origSmart = fs.readFileSync(smartFile, 'utf8');
    fs.writeFileSync(smartFile, origSmart.replace('       8\n', '       9\n'));
    try {
      const risen = (await call('o', 'GET', '/api/array')).data.disks.find(
        (d) => d.id === 'disk2',
      );
      assert(risen.health === 'warn' && risen.smart.find((a) => a.id === 5)?.acked === false);
    } finally {
      fs.writeFileSync(smartFile, origSmart);
    }
    const cleared = await call('o', 'DELETE', '/api/disks/disk2/ack');
    assert(cleared.status === 200 && cleared.data.health === 'warn' && !cleared.data.acked);
  });

  console.log('\n■ File manager & scoped public share cookies');
  await check('roots list both locations with free space', async () => {
    const r = await call('v', 'GET', '/api/files/roots');
    assert(
      r.data.length === 2 &&
        r.data[0].id === 'shares' &&
        r.data[1].id === 'all-storage' &&
        r.data[0].free > 0,
    );
  });

  await check('list a folder (dirs first, hidden files hidden by default)', async () => {
    fs.writeFileSync(path.join(mnt, 'user/appdata/.hidden'), 'x');
    const r = await call('v', 'GET', `/api/files/list?${q({ root: 'shares', path: 'appdata' })}`);
    const names = r.data.entries.map((e) => e.name);
    assert(
      r.status === 200 &&
        names[0] === 'nextcloud' &&
        names.includes('plex') &&
        !names.includes('.hidden') &&
        r.data.hiddenCount === 1,
    );
    const h2 = await call(
      'v',
      'GET',
      `/api/files/list?${q({ root: 'shares', path: 'appdata', hidden: '1' })}`,
    );
    assert(h2.data.entries.some((e) => e.name === '.hidden'), 'hidden shown');
  });

  await check('path traversal is refused (.., encoded, absolute, symlink escape)', async () => {
    for (const p of ['../../etc', 'appdata/../../..', '..%2f..', '/etc/passwd', 'appdata/\0x']) {
      const r = await call('v', 'GET', `/api/files/list?${q({ root: 'shares', path: p })}`);
      assert(
        [400, 403, 404].includes(r.status) && !JSON.stringify(r.data).includes('root:'),
        `${p} → ${r.status}`,
      );
    }
    if (
      trySymlink(
        process.platform === 'win32' ? 'C:\\Windows' : '/etc',
        path.join(mnt, 'user/escape'),
      )
    ) {
      const s1 = await call('v', 'GET', `/api/files/list?${q({ root: 'shares', path: 'escape' })}`);
      const s2 = await call(
        'v',
        'GET',
        `/api/files/download?${q({ root: 'shares', path: 'escape/passwd' })}`,
      );
      assert(s1.status === 403 && s2.status === 403, `symlink: ${s1.status} ${s2.status}`);
    }
    const u = await call('root', 'GET', `/api/files/list?${q({ root: 'nope', path: '' })}`);
    assert(u.status === 404, 'unknown root');
  });

  await check('viewer can read but not write; operator can write but not delete', async () => {
    const up = await call(
      'v',
      'POST',
      `/api/files/upload?${q({ root: 'shares', path: 'appdata', name: 'x.txt' })}`,
      'hi',
      { raw: true, headers: { 'content-type': 'application/octet-stream' } },
    );
    assert(up.status === 403, `viewer upload ${up.status}`);
    const mk = await call('o', 'POST', '/api/files/mkdir', {
      root: 'shares',
      path: 'appdata',
      name: 'op-folder',
    });
    assert(
      mk.status === 200 && fs.statSync(path.join(mnt, 'user/appdata/op-folder')).isDirectory(),
    );
    const del = await call('o', 'POST', '/api/files/delete', {
      root: 'shares',
      paths: ['appdata/op-folder'],
    });
    assert(del.status === 403, `operator delete ${del.status}`);
  });

  await check('upload streams to disk, refuses overwrite unless asked, bad names rejected', async () => {
    const big = Buffer.alloc(5 * 2 ** 20, 0x61);
    const r = await call(
      'o',
      'POST',
      `/api/files/upload?${q({ root: 'shares', path: 'appdata', name: 'big file ü.bin' })}`,
      big,
      {
        raw: true,
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(big.length),
        },
      },
    );
    assert(
      r.status === 200 &&
        fs.statSync(path.join(mnt, 'user/appdata/big file ü.bin')).size === big.length,
    );
    const again = await call(
      'o',
      'POST',
      `/api/files/upload?${q({ root: 'shares', path: 'appdata', name: 'big file ü.bin' })}`,
      'small',
      { raw: true },
    );
    assert(again.status === 409);
    const ow = await call(
      'o',
      'POST',
      `/api/files/upload?${q({ root: 'shares', path: 'appdata', name: 'big file ü.bin', overwrite: '1' })}`,
      'small',
      { raw: true },
    );
    assert(
      ow.status === 200 &&
        fs.readFileSync(path.join(mnt, 'user/appdata/big file ü.bin'), 'utf8') === 'small',
    );
    for (const n of ['../evil', 'a/b', '..', '']) {
      const b = await call(
        'o',
        'POST',
        `/api/files/upload?${q({ root: 'shares', path: 'appdata', name: n })}`,
        'x',
        { raw: true },
      );
      assert(b.status === 400, `name ${JSON.stringify(n)} → ${b.status}`);
    }
    assert(
      !fs.readdirSync(path.join(mnt, 'user/appdata')).some((n) => n.startsWith('.halo-upload')),
    );
  });

  await check('download with byte ranges and safe headers', async () => {
    const r = await call(
      'v',
      'GET',
      `/api/files/download?${q({ root: 'shares', path: 'appdata/plex/library.db' })}`,
      undefined,
      { headers: { range: 'bytes=10-19' } },
    );
    assert(
      r.status === 206 &&
        r.data.length === 10 &&
        r.headers.get('content-range') === `bytes 10-19/${3 * 2 ** 20}`,
    );
    assert(
      /sandbox/.test(r.headers.get('content-security-policy') ?? '') &&
        r.headers.get('x-content-type-options') === 'nosniff',
    );
    assert(/attachment; filename="library.db"/.test(r.headers.get('content-disposition') ?? ''));
  });

  await check('folder downloads as a valid zip', async () => {
    const r = await call(
      'v',
      'GET',
      `/api/files/download?${q({ root: 'shares', path: 'appdata/nextcloud' })}`,
    );
    assert(r.status === 200 && r.headers.get('content-type') === 'application/zip');
    const zip = verifyZip(r.data);
    assert(
      zip.names.includes('nextcloud/cache/tmpfile.tmp') &&
        zip.readText('nextcloud/config.php').includes('instanceid'),
    );
  });

  await check('text preview, edit with conflict detection (admin only)', async () => {
    const t = await call(
      'v',
      'GET',
      `/api/files/text?${q({ root: 'shares', path: 'appdata/nextcloud/config.php' })}`,
    );
    assert(t.data.text.includes('instanceid'));
    const bin = await call(
      'v',
      'GET',
      `/api/files/text?${q({ root: 'shares', path: 'appdata/plex/library.db' })}`,
    );
    assert(bin.data.tooLarge || bin.data.binary);
    const op = await call('o', 'PUT', '/api/files/text', {
      root: 'shares',
      path: 'appdata/nextcloud/config.php',
      text: 'x',
      mtime: t.data.mtime,
    });
    assert(op.status === 403);
    const ok = await call('root', 'PUT', '/api/files/text', {
      root: 'shares',
      path: 'appdata/nextcloud/config.php',
      text: 'edited',
      mtime: t.data.mtime,
    });
    assert(
      ok.status === 200 &&
        fs.readFileSync(path.join(mnt, 'user/appdata/nextcloud/config.php'), 'utf8') === 'edited',
    );
    const stale = await call('root', 'PUT', '/api/files/text', {
      root: 'shares',
      path: 'appdata/nextcloud/config.php',
      text: 'stale',
      mtime: t.data.mtime,
    });
    assert(stale.status === 409);
  });

  await check('rename, copy, move across locations, guard against moving into itself', async () => {
    let r = await call('o', 'POST', '/api/files/rename', {
      root: 'shares',
      path: 'appdata/op-folder',
      newName: 'renamed',
    });
    assert(r.status === 200 && fs.existsSync(path.join(mnt, 'user/appdata/renamed')));
    r = await call('o', 'POST', '/api/files/transfer', {
      root: 'shares',
      paths: ['appdata/plex'],
      destRoot: 'shares',
      destPath: 'appdata/renamed',
      copy: true,
    });
    assert(
      r.status === 200 &&
        fs.statSync(path.join(mnt, 'user/appdata/renamed/plex/library.db')).size ===
          3 * 2 ** 20 &&
        fs.existsSync(path.join(mnt, 'user/appdata/plex')),
    );
    r = await call('o', 'POST', '/api/files/transfer', {
      root: 'shares',
      paths: ['appdata/renamed'],
      destRoot: 'all-storage',
      destPath: 'user/backups',
      copy: false,
    });
    assert(
      r.status === 200 &&
        fs.existsSync(path.join(mnt, 'user/backups/renamed/plex/library.db')) &&
        !fs.existsSync(path.join(mnt, 'user/appdata/renamed')),
    );
    r = await call('o', 'POST', '/api/files/transfer', {
      root: 'shares',
      paths: ['backups'],
      destRoot: 'shares',
      destPath: 'backups/renamed',
      copy: false,
    });
    assert(r.status === 400);
    r = await call('o', 'POST', '/api/files/transfer', {
      root: 'shares',
      paths: ['appdata/plex'],
      destRoot: 'shares',
      destPath: 'backups/renamed',
      copy: true,
    });
    assert(r.status === 409);
  });

  await check('safety: unRAID same-file aliasing, mount points, nesting, batch preflight, copy-in-place', async () => {
    let r = await call('root', 'POST', '/api/files/transfer', {
      root: 'all-storage',
      paths: ['disk1/media/movie.mkv'],
      destRoot: 'all-storage',
      destPath: 'user/media',
      copy: true,
      overwrite: true,
    });
    assert(
      r.status === 400 &&
        /same file/.test(r.data.error) &&
        fs.readFileSync(path.join(mnt, 'disk1/media/movie.mkv'), 'utf8') === 'frames',
    );
    r = await call('root', 'POST', '/api/files/transfer', {
      root: 'shares',
      paths: ['media/movie.mkv'],
      destRoot: 'all-storage',
      destPath: 'disk1/media',
      copy: false,
      overwrite: true,
    });
    assert(r.status === 400 && fs.existsSync(path.join(mnt, 'user/media/movie.mkv')));
    for (const p of ['user', 'disk1']) {
      r = await call('root', 'POST', '/api/files/delete', { root: 'all-storage', paths: [p] });
      assert(r.status === 400 && /mount/.test(r.data.error) && fs.existsSync(path.join(mnt, p)));
    }
    r = await call('root', 'POST', '/api/files/rename', {
      root: 'all-storage',
      path: 'disk1',
      newName: 'diskX',
    });
    assert(r.status === 400);
    fs.mkdirSync(path.join(mnt, 'user/nest/nest'), { recursive: true });
    fs.writeFileSync(path.join(mnt, 'user/nest/nest/keep.txt'), 'keep');
    r = await call('o', 'POST', '/api/files/transfer', {
      root: 'shares',
      paths: ['nest/nest'],
      destRoot: 'shares',
      destPath: '',
      copy: false,
      overwrite: true,
    });
    assert(
      r.status === 400 &&
        fs.readFileSync(path.join(mnt, 'user/nest/nest/keep.txt'), 'utf8') === 'keep',
    );
    fs.writeFileSync(path.join(mnt, 'user/backups/Preferences.xml'), 'other');
    r = await call('o', 'POST', '/api/files/transfer', {
      root: 'shares',
      paths: ['appdata/nextcloud/config.php', 'appdata/plex/Preferences.xml'],
      destRoot: 'shares',
      destPath: 'backups',
      copy: false,
    });
    assert(r.status === 409 && fs.existsSync(path.join(mnt, 'user/appdata/nextcloud/config.php')));
    r = await call('o', 'POST', '/api/files/transfer', {
      root: 'shares',
      paths: ['appdata/plex/Preferences.xml'],
      destRoot: 'shares',
      destPath: 'appdata/plex',
      copy: true,
    });
    r = await call('o', 'POST', '/api/files/transfer', {
      root: 'shares',
      paths: ['appdata/plex/Preferences.xml'],
      destRoot: 'shares',
      destPath: 'appdata/plex',
      copy: true,
    });
    assert(
      r.status === 200 &&
        fs.existsSync(path.join(mnt, 'user/appdata/plex/Preferences (copy).xml')) &&
        fs.existsSync(path.join(mnt, 'user/appdata/plex/Preferences (copy 2).xml')),
    );
  });

  await check('search finds files by name below a folder', async () => {
    const r = await call(
      'v',
      'GET',
      `/api/files/search?${q({ root: 'shares', path: '', q: 'library' })}`,
    );
    assert(r.data.results.length >= 2 && r.data.results.every((x) => x.name.includes('library')));
  });

  await check('admin delete removes files; top folder protected', async () => {
    let r = await call('root', 'POST', '/api/files/delete', {
      root: 'shares',
      paths: ['backups/renamed'],
    });
    assert(r.status === 200 && !fs.existsSync(path.join(mnt, 'user/backups/renamed')));
    r = await call('root', 'POST', '/api/files/delete', { root: 'shares', paths: [''] });
    assert(r.status === 400 && fs.existsSync(path.join(mnt, 'user')));
  });

  await check('file entries include owner/group/mode, owners list has unRAID defaults, and admin chmod works recursively', async () => {
    const listed = await call(
      'v',
      'GET',
      `/api/files/list?${q({ root: 'shares', path: 'appdata' })}`,
    );
    const nc = listed.data.entries.find((e) => e.name === 'nextcloud');
    assert(
      nc &&
        typeof nc.mode === 'string' &&
        /^[0-7]{3,4}$/.test(nc.mode) &&
        typeof nc.owner === 'string' &&
        typeof nc.group === 'string',
    );
    const owners = await call('o', 'GET', '/api/files/owners');
    assert(
      owners.status === 200 &&
        owners.data.users.some((u) => u.id === 99 && u.name === 'nobody') &&
        owners.data.groups.some((g) => g.id === 100 && g.name === 'users'),
    );
    const opDeny = await call('o', 'POST', '/api/files/permissions', {
      root: 'shares',
      paths: ['appdata/nextcloud'],
      mode: '0775',
    });
    assert(opDeny.status === 403);
    const badMode = await call('root', 'POST', '/api/files/permissions', {
      root: 'shares',
      paths: ['appdata/nextcloud'],
      mode: '9999',
    });
    assert(badMode.status === 400);
    const topDeny = await call('root', 'POST', '/api/files/permissions', {
      root: 'shares',
      paths: [''],
      mode: '0755',
    });
    assert(topDeny.status === 400);
    const canChownAny = process.platform === 'win32' || process.getuid?.() === 0;
    const ok = await call('root', 'POST', '/api/files/permissions', {
      root: 'shares',
      paths: ['appdata/nextcloud'],
      mode: '0755',
      fileMode: '0644',
      uid: canChownAny ? 99 : process.getuid(),
      gid: canChownAny ? 100 : process.getgid(),
      recursive: true,
    });
    assert(ok.status === 200 && ok.data.updated >= 2, `permissions: ${ok.status} ${JSON.stringify(ok.data)}`);
  });

  await check('public share links: nonce CSP, folder zip, password unlock cookie scoping + HMAC tamper guard + cap + revoke', async () => {
    const vDeny = await call('v', 'POST', '/api/files/shares', {
      root: 'shares',
      path: 'appdata/nextcloud',
    });
    assert(vDeny.status === 403);
    const topDeny = await call('o', 'POST', '/api/files/shares', { root: 'shares', path: '' });
    assert(topDeny.status === 400);

    const created = await call('o', 'POST', '/api/files/shares', {
      root: 'shares',
      path: 'appdata/nextcloud',
      expiresInHours: 24,
      note: 'Nextcloud config',
    });
    assert(created.status === 200 && created.data.id && created.data.type === 'dir');
    const tok = created.data.id;

    const htmlRes = await fetch(`${h.base}/s/${tok}`);
    const htmlCsp = htmlRes.headers.get('content-security-policy') ?? '';
    const htmlText = await htmlRes.text();
    const nonceMatch = htmlText.match(/<script\s+nonce="([^"]+)">/);
    assert(htmlRes.status === 200 && nonceMatch, 'share page carries per-request script nonce');
    assert(
      htmlCsp.includes(`'nonce-${nonceMatch[1]}'`) && !/script-src[^;]*'unsafe-inline'/.test(htmlCsp),
      `share CSP must use nonce without script-src unsafe-inline: ${htmlCsp}`,
    );

    const info = await fetch(`${h.base}/api/public/shares/${tok}`).then((r) => r.json());
    assert(info.unlocked === true && info.type === 'dir' && info.items.some((i) => i.path === 'config.php'));
    const subDl = await fetch(`${h.base}/api/public/shares/${tok}/download?sub=config.php`);
    assert(subDl.status === 200 && (await subDl.text()) === 'edited');
    const subEsc = await fetch(
      `${h.base}/api/public/shares/${tok}/download?sub=../../plex/Preferences.xml`,
    );
    assert([400, 403, 404].includes(subEsc.status));
    const zipDl = await fetch(`${h.base}/api/public/shares/${tok}/download`);
    assert(
      zipDl.status === 200 &&
        zipDl.headers.get('content-type') === 'application/zip' &&
        (await zipDl.arrayBuffer()).byteLength > 100,
    );

    // Password-protected + single-use share + strict cookie attribute & isolation audit
    const secret = await call('o', 'POST', '/api/files/shares', {
      root: 'shares',
      path: 'appdata/nextcloud/config.php',
      password: 'Open Sesame',
      maxDownloads: 1,
    });
    const otherSecret = await call('o', 'POST', '/api/files/shares', {
      root: 'shares',
      path: 'appdata/nextcloud/config.php',
      password: 'Other-Password',
    });
    const sTok = secret.data.id;
    const oTok = otherSecret.data.id;

    const locked = await fetch(`${h.base}/api/public/shares/${sTok}`).then((r) => r.json());
    assert(locked.requiresPassword === true && locked.unlocked === false);
    assert((await fetch(`${h.base}/api/public/shares/${sTok}/download`)).status === 401);

    const wrongPw = await fetch(`${h.base}/api/public/shares/${sTok}/unlock`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-halo': '1' },
      body: JSON.stringify({ password: 'wrong' }),
    });
    assert(wrongPw.status === 401);

    const rightPw = await fetch(`${h.base}/api/public/shares/${sTok}/unlock`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-halo': '1' },
      body: JSON.stringify({ password: 'Open Sesame' }),
    });
    const fullSetCookie = rightPw.headers.get('set-cookie') ?? '';
    const unlockCookie = fullSetCookie.split(';')[0] ?? '';
    const unlockedInfo = await rightPw.json();
    assert(
      rightPw.status === 200 &&
        unlockedInfo.unlocked === true &&
        unlockCookie.startsWith(`halo_sh_${sTok.slice(0, 12)}=`),
      `unlock response: ${rightPw.status} ${fullSetCookie}`,
    );
    // Scoped path, HttpOnly, SameSite=Lax, Max-Age=43200
    assert(
      fullSetCookie.includes(`Path=/api/public/shares/${sTok}`) &&
        /;\s*HttpOnly\b/i.test(fullSetCookie) &&
        /;\s*SameSite=Lax\b/i.test(fullSetCookie) &&
        /;\s*Max-Age=43200\b/i.test(fullSetCookie),
      `share cookie attributes wrong: ${fullSetCookie}`,
    );

    // Tampered HMAC signature is rejected
    const tampered = `${unlockCookie.slice(0, -3)}xxx`;
    const tamperedInfo = await fetch(`${h.base}/api/public/shares/${sTok}`, {
      headers: { cookie: tampered },
    }).then((r) => r.json());
    assert(tamperedInfo.unlocked === false, 'tampered share cookie must not unlock');

    // Cross-share isolation: share A's cookie cannot unlock share B
    const crossShare = await fetch(`${h.base}/api/public/shares/${oTok}`, {
      headers: { cookie: unlockCookie },
    }).then((r) => r.json());
    assert(crossShare.unlocked === false, 'share A cookie must not unlock share B');

    const dl1 = await fetch(`${h.base}/api/public/shares/${sTok}/download`, {
      headers: { cookie: unlockCookie },
    });
    assert(dl1.status === 200 && (await dl1.text()) === 'edited');
    const dl2 = await fetch(`${h.base}/api/public/shares/${sTok}/download`, {
      headers: { cookie: unlockCookie },
    });
    assert(dl2.status === 410, `maxDownloads=1 should block 2nd download (${dl2.status})`);

    await call('o', 'DELETE', `/api/files/shares/${tok}`);
    await call('o', 'DELETE', `/api/files/shares/${oTok}`);
    assert((await fetch(`${h.base}/api/public/shares/${tok}`)).status === 404);
  });

  console.log('\n■ Hardening, CSP & static serving');
  await check('20 simultaneous sign-ins all succeed (no state-file write race)', async () => {
    const statuses = await Promise.all(
      Array.from({ length: 20 }, () =>
        fetch(`${h.base}/api/auth/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-halo': '1' },
          body: JSON.stringify({ username: 'op1', password: 'Operator-Pass-1' }),
        }).then((r) => r.status),
      ),
    );
    assert(statuses.every((s) => s === 200), statuses.join());
    const saved = JSON.parse(fs.readFileSync(path.join(h.root, 'config/sessions.json'), 'utf8'));
    assert(Object.keys(saved).length >= 20, `sessions persisted: ${Object.keys(saved).length}`);
    assert(!fs.readdirSync(path.join(h.root, 'config')).some((n) => n.endsWith('.tmp')));
  });

  await check('malformed URLs are 400, not 500; static files can’t escape to sibling folders; missing assets 404', async () => {
    const bad = await call('root', 'GET', '/api/docker/%E0%A4%A/logs');
    assert(bad.status === 400 && bad.data.error === 'Malformed URL');
    const st = await fetch(`${h.base}/%E0%A4%A`);
    assert(st.status === 400);
    const sib = path.join(path.dirname(h.staticDir), `${path.basename(h.staticDir)}-evil`);
    fs.mkdirSync(sib, { recursive: true });
    fs.writeFileSync(path.join(sib, 'secret.txt'), 'nope');
    try {
      const esc = await fetch(`${h.base}/..%2F${path.basename(sib)}/secret.txt`);
      assert(esc.status === 403 && !(await esc.text()).includes('nope'));
    } finally {
      fs.rmSync(sib, { recursive: true, force: true });
    }
    const miss = await fetch(`${h.base}/assets/missing-abc123.js`);
    assert(miss.status === 404 && !/immutable/.test(miss.headers.get('cache-control') ?? ''));
  });

  await check('static files: brotli/gzip pre-compressed, ETag 304, deterministic SHA-256 CSP hash on index.html (no unsafe-inline in script-src)', async () => {
    const raw = (p, headers = {}) =>
      new Promise((ok, no) =>
        http
          .get(h.base + p, { headers }, (r) => {
            const chunks = [];
            r.on('data', (c) => chunks.push(c));
            r.on('end', () =>
              ok({ status: r.statusCode, headers: r.headers, body: Buffer.concat(chunks) }),
            );
          })
          .on('error', no),
      );
    const js = fs.readdirSync(path.join(h.staticDir, 'assets')).find((n) => n.endsWith('.js'));
    const file = fs.readFileSync(path.join(h.staticDir, 'assets', js));
    const br = await raw(`/assets/${js}`, { 'accept-encoding': 'gzip, deflate, br' });
    assert(
      br.status === 200 &&
        br.headers['content-encoding'] === 'br' &&
        zlib.brotliDecompressSync(br.body).equals(file),
    );
    assert(
      /immutable/.test(br.headers['cache-control']) &&
        br.headers.etag &&
        /accept-encoding/.test(br.headers.vary ?? ''),
    );
    const gz = await raw(`/assets/${js}`, { 'accept-encoding': 'gzip' });
    assert(gz.headers['content-encoding'] === 'gzip' && zlib.gunzipSync(gz.body).equals(file));
    const plain = await raw(`/assets/${js}`);
    assert(
      !plain.headers['content-encoding'] &&
        plain.body.equals(file) &&
        Number(plain.headers['content-length']) === file.length,
    );
    const again = await raw(`/assets/${js}`, {
      'if-none-match': br.headers.etag,
      'accept-encoding': 'br',
    });
    assert(again.status === 304 && again.body.length === 0);

    const page = await raw('/');
    const pageHtml = page.body.toString('utf8');
    const pageCsp = page.headers['content-security-policy'] ?? '';
    assert(page.status === 200 && page.headers['cache-control'] === 'no-cache');
    assert(/<div id="root">/.test(pageHtml));
    assert(
      !/script-src[^;]*'unsafe-inline'/.test(pageCsp) && /'sha256-[A-Za-z0-9+/=]+'/.test(pageCsp),
      `index.html CSP must authorize inline boot script by sha256 without unsafe-inline: ${pageCsp}`,
    );
    assert((await raw('/', { 'if-none-match': page.headers.etag })).status === 304);
    assert((await raw('/docker', { 'if-none-match': page.headers.etag })).status === 304);

    const logs = await raw('/api/logs?limit=60', {
      cookie: jar.root,
      'accept-encoding': 'gzip',
    });
    assert(
      logs.status === 200 &&
        logs.headers['content-encoding'] === 'gzip' &&
        Array.isArray(JSON.parse(zlib.gunzipSync(logs.body)).items),
    );
  });

  await check('zip handles files dated before 1980; text edits keep symlinks and permissions', async () => {
    const old = path.join(mnt, 'user/appdata/plex/old.nfo');
    fs.writeFileSync(old, 'vintage');
    fs.utimesSync(old, new Date(0), new Date(0));
    const z = await call(
      'v',
      'GET',
      `/api/files/download?${q({ root: 'shares', path: 'appdata/plex' })}`,
    );
    const zip = verifyZip(z.data);
    assert(z.status === 200 && zip.readText('plex/old.nfo').includes('vintage'));
    const real = path.join(mnt, 'user/appdata/real.conf');
    fs.writeFileSync(real, 'a=1\n');
    fs.chmodSync(real, 0o640);
    if (!trySymlink('real.conf', path.join(mnt, 'user/appdata/link.conf'))) return;
    const t = await call(
      'root',
      'GET',
      `/api/files/text?${q({ root: 'shares', path: 'appdata/link.conf' })}`,
    );
    const w = await call('root', 'PUT', '/api/files/text', {
      root: 'shares',
      path: 'appdata/link.conf',
      text: 'a=2\n',
      mtime: t.data.mtime,
    });
    const modeKept = process.platform === 'win32' || (fs.statSync(real).mode & 0o777) === 0o640;
    assert(
      w.status === 200 &&
        fs.lstatSync(path.join(mnt, 'user/appdata/link.conf')).isSymbolicLink() &&
        fs.readFileSync(real, 'utf8') === 'a=2\n' &&
        modeKept,
    );
  });

  await check('behind a proxy inside the container (Tailscale Serve): per-visitor throttling, Secure & Max-Age cookie attributes', async () => {
    const tryLogin = (xff, pw, proto, remember = false) =>
      fetch(`${h.base}/api/auth/login`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-halo': '1',
          'x-forwarded-for': xff,
          ...(proto ? { 'x-forwarded-proto': proto } : {}),
        },
        body: JSON.stringify({ username: 'op1', password: pw, remember }),
      });
    let last;
    for (let i = 0; i < 11; i++) last = await tryLogin('100.64.0.7', `wrong-${i}`);
    assert(last.status === 429);

    const httpsRemember = await tryLogin('100.64.0.8', 'Operator-Pass-1', 'https', true);
    const scHttps = httpsRemember.headers.get('set-cookie') ?? '';
    assert(httpsRemember.status === 200);
    assert(
      /;\s*HttpOnly\b/i.test(scHttps) &&
        /;\s*SameSite=Lax\b/i.test(scHttps) &&
        /;\s*Path=\//i.test(scHttps) &&
        /;\s*Secure\b/i.test(scHttps) &&
        /;\s*Max-Age=\d+/i.test(scHttps),
      `HTTPS remember cookie attributes: ${scHttps}`,
    );

    const httpSessionOnly = await tryLogin('100.64.0.9', 'Operator-Pass-1', undefined, false);
    const scHttp = httpSessionOnly.headers.get('set-cookie') ?? '';
    assert(
      httpSessionOnly.status === 200 &&
        !/;\s*Secure\b/i.test(scHttp) &&
        !/;\s*Max-Age=/i.test(scHttp),
      `plain HTTP session-only cookie attributes: ${scHttp}`,
    );
  });

  await check('an admin resetting someone’s password signs that person out', async () => {
    delete jar.pw;
    await call('pw', 'POST', '/api/auth/login', {
      username: 'op1',
      password: 'Operator-Pass-1',
    });
    assert((await call('pw', 'GET', '/api/system')).status === 200);
    const users = (await call('root', 'GET', '/api/users')).data;
    const op = users.find((u) => u.name === 'op1');
    await call('root', 'PUT', `/api/users/${op.id}`, {
      role: op.role,
      description: op.description,
      password: 'Operator-Pass-1',
    });
    assert((await call('pw', 'GET', '/api/system')).status === 401);
    await call('o', 'POST', '/api/auth/login', { username: 'op1', password: 'Operator-Pass-1' });
  });

  console.log('\n■ Two-factor & sessions');
  let secret = '';
  let recovery = [];
  await check('enrol: QR + secret, wrong code rejected, right code enables and returns 10 recovery codes', async () => {
    const s = await call('o', 'POST', '/api/auth/2fa/setup');
    assert(
      s.data.qrSvg.startsWith('<svg') &&
        /^otpauth:\/\/totp\/Halo%3Aop1\?secret=[A-Z2-7]{32}&issuer=Halo/.test(s.data.uri),
    );
    secret = s.data.secret.replace(/\s/g, '');
    const bad = await call('o', 'POST', '/api/auth/2fa/enable', { code: '000000' });
    assert(bad.status === 400);
    const ok = await call('o', 'POST', '/api/auth/2fa/enable', { code: totp(secret) });
    assert(ok.status === 200 && ok.data.recoveryCodes.length === 10);
    recovery = ok.data.recoveryCodes;
  });

  await check('login now needs the second step; replayed code refused; recovery code works once', async () => {
    delete jar.o2;
    const l = await call('o2', 'POST', '/api/auth/login', {
      username: 'op1',
      password: 'Operator-Pass-1',
    });
    assert(l.data.twoFactor && l.data.ticket && !jar.o2);
    assert((await call('o2', 'GET', '/api/system')).status === 401);
    const replay = await call('o2', 'POST', '/api/auth/2fa/verify', {
      ticket: l.data.ticket,
      code: totp(secret),
    });
    assert(replay.status === 401);
    const rc = await call('o2', 'POST', '/api/auth/2fa/verify', {
      ticket: l.data.ticket,
      code: recovery[0],
    });
    assert(rc.status === 200 && rc.data.usedRecovery && rc.data.recoveryLeft === 9 && jar.o2);
    delete jar.o3;
    const l2 = await call('o3', 'POST', '/api/auth/login', {
      username: 'op1',
      password: 'Operator-Pass-1',
    });
    const again = await call('o3', 'POST', '/api/auth/2fa/verify', {
      ticket: l2.data.ticket,
      code: recovery[0],
    });
    assert(again.status === 401);
  });

  await check('wrong codes: ticket dies after 5 tries', async () => {
    delete jar.o4;
    const l = await call('o4', 'POST', '/api/auth/login', {
      username: 'op1',
      password: 'Operator-Pass-1',
    });
    let last;
    for (let i = 0; i < 6; i++) {
      last = await call('o4', 'POST', '/api/auth/2fa/verify', {
        ticket: l.data.ticket,
        code: '123456',
      });
    }
    assert(last.status === 401 && /expired|password again/i.test(last.data.error));
  });

  await check('sessions: list, revoke one, revoke others', async () => {
    const mine = await call('o2', 'GET', '/api/auth/sessions');
    assert(mine.data.length >= 1 && mine.data[0].current && mine.data.every((s) => s.user === 'op1'));
    const all = await call('root', 'GET', '/api/auth/sessions?all=1');
    assert(all.data.some((s) => s.user === 'viewer1'));
    const vs = all.data.find((s) => s.user === 'viewer1');
    const rv = await call('root', 'DELETE', `/api/auth/sessions/${vs.id}`);
    assert(rv.status === 200 && (await call('v', 'GET', '/api/system')).status === 401);
    const other = await call('o2', 'POST', '/api/auth/sessions/revoke-others');
    assert(other.status === 200 && (await call('o2', 'GET', '/api/system')).status === 200);
  });

  await check('policy: admin must enrol before requiring 2FA; then unenrolled admins are gated', async () => {
    const no = await call('root', 'PUT', '/api/security', { require2faForAdmins: true });
    assert(no.status === 400);
    const s = await call('root', 'POST', '/api/auth/2fa/setup');
    const rs = s.data.secret.replace(/\s/g, '');
    await call('root', 'POST', '/api/auth/2fa/enable', { code: totp(rs) });
    const yes = await call('root', 'PUT', '/api/security', { require2faForAdmins: true });
    assert(yes.status === 200 && yes.data.require2faForAdmins);
    await call('root', 'POST', '/api/users', {
      name: 'admin2',
      role: 'admin',
      password: 'Admin-Two-Pass-1',
    });
    await call('a2', 'POST', '/api/auth/login', {
      username: 'admin2',
      password: 'Admin-Two-Pass-1',
    });
    const status = await call('a2', 'GET', '/api/auth/status');
    assert(status.data.session.mustEnrol === true);
    const blocked = await call('a2', 'GET', '/api/system');
    assert(blocked.status === 403 && blocked.data.code === '2fa_required');
    const allowed = await call('a2', 'POST', '/api/auth/2fa/setup');
    assert(allowed.status === 200);
    const resetSelf = await call(
      'root',
      'DELETE',
      `/api/users/${encodeURIComponent('unraid:root')}/2fa`,
    );
    assert(resetSelf.status === 400);
    await call('root', 'PUT', '/api/security', { require2faForAdmins: false });
  });

  await check('admin can reset a user’s 2FA; audit log records actions without leaking secrets', async () => {
    const users = (await call('root', 'GET', '/api/users')).data;
    const op = users.find((u) => u.name === 'op1');
    assert(op.twoFactor === true);
    const r = await call('root', 'DELETE', `/api/users/${op.id}/2fa`);
    assert(
      r.status === 200 &&
        !(await call('root', 'GET', '/api/users')).data.find((u) => u.name === 'op1').twoFactor,
    );
    const a = await call('root', 'GET', '/api/audit?limit=200');
    const actions = a.data.items.map((x) => x.action);
    for (const want of [
      'Upload file',
      'Delete files',
      'Move files',
      'Copy files',
      'Turn on two-factor',
      'Reset two-factor for an account',
      'Sign in (two-factor)',
      'Change security policy',
      'Edit file',
    ]) {
      assert(actions.includes(want), `audit missing ${want}`);
    }
    assert(
      !JSON.stringify(a.data).includes('Operator-Pass-1') &&
        !JSON.stringify(a.data).includes(recovery[1]),
    );
  });

  await check('prefs: dashboard layout and links validated and saved per account', async () => {
    assert((await call('o2', 'GET', '/api/system')).status === 401);
    const re = await call('o2', 'POST', '/api/auth/login', {
      username: 'op1',
      password: 'Operator-Pass-1',
    });
    assert(re.status === 200 && !re.data.twoFactor);
    const bad = await call('o2', 'PUT', '/api/me/prefs', {
      links: [{ name: 'x', url: 'javascript:alert(1)' }],
    });
    assert(bad.status === 400);
    const ok = await call('o2', 'PUT', '/api/me/prefs', {
      dashboard: { order: ['services', 'apps'], hidden: ['activity', 'bogus'] },
      links: [{ name: 'Router', url: 'http://192.168.1.1' }],
    });
    assert(
      ok.status === 200 &&
        ok.data.dashboard.order[0] === 'services' &&
        ok.data.dashboard.order.length === 6 &&
        ok.data.dashboard.hidden.join() === 'activity' &&
        ok.data.links[0].url === 'http://192.168.1.1/',
    );
    const other = await call('root', 'GET', '/api/me/prefs');
    assert(other.data.links.length === 0);
  });

  console.log('\n■ Container updates, resources & Docker Exec WS');
  const fk = h.fake;
  const ctr = (name) => fk.containers.find((c) => c.Names[0] === `/${name}`);
  const runUpdateJob = async (who, id) => {
    const start = await call(who, 'POST', `/api/docker/${id}/update`);
    if (start.status !== 200) {
      return { state: 'rejected', status: start.status, error: start.data.error };
    }
    for (let i = 0; i < 80; i++) {
      const j = (await call(who, 'GET', `/api/docker/jobs/${start.data.job}`)).data;
      if (j.state !== 'running') return j;
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error('update job never finished');
  };
  const listed = async (name) =>
    (await call('root', 'GET', '/api/docker')).data.find((c) => c.name === name);

  await check('a failed pull is reported (Docker Hub rate limit), never "up to date"; the container is untouched', async () => {
    fk.engineState.failPull =
      'toomanyrequests: You have reached your pull rate limit. You may increase the limit by authenticating and upgrading';
    const before = ctr('plex').Id;
    const j = await runUpdateJob('root', before);
    fk.engineState.failPull = null;
    assert(j.state === 'failed' && /download limit/i.test(j.error), JSON.stringify(j));
    assert(ctr('plex')?.Id === before && ctr('plex').State === 'running');
  });

  await check('update recreates with the NEW image’s defaults, keeps user settings, removes old image, clears badge', async () => {
    assert((await listed('plex')).updateAvailable === true);
    const j = await runUpdateJob('root', ctr('plex').Id);
    assert(j.state === 'done' && j.result.unchanged === false && j.result.via === 'halo');
    const p = ctr('plex');
    assert(p.State === 'running' && p.ImageID !== fk.PLEX_OLD_ID);
    assert(JSON.stringify(p.Config.Cmd) === '["/init-v2"]');
    assert(
      p.Config.Env.includes('PLEX_VERSION=2') &&
        !p.Config.Env.includes('PLEX_VERSION=1') &&
        p.Config.Env.includes('TZ=Europe/Zagreb'),
    );
    assert(
      p.Config.Labels['org.opencontainers.image.version'] === '2.0' &&
        p.Config.Labels['net.unraid.docker.webui'],
    );
    assert(
      fk.calls.some((c) => c.action === 'rmi' && c.id === fk.PLEX_OLD_ID),
      'old image removed',
    );
    assert(p.update === true && (await listed('plex')).updateAvailable === false);
    const again = await runUpdateJob('root', p.Id);
    assert(again.state === 'done' && again.result.unchanged === true);
  });

  await check('containers sharing its network (--net=container:) are rebuilt, not left offline; updating such a container works too', async () => {
    const vpnCfg = { Env: ['PATH=/usr/bin', 'VPN=1'], Cmd: ['/gluetun'], Labels: {} };
    const glImg = fk.addImage('gl-1', 'qmcgaw/gluetun:latest', 'sha256:d-gl-1', vpnCfg);
    fk.registry.set('qmcgaw/gluetun:latest', {
      digest: 'sha256:d-gl-2',
      Config: { ...vpnCfg, Cmd: ['/gluetun-entrypoint'] },
    });
    const qbImg = fk.addImage('qb-1', 'lscr.io/linuxserver/qbittorrent:latest', 'sha256:d-qb-1', {
      Env: ['PATH=/usr/bin'],
      Cmd: ['/init'],
      Labels: {},
    });
    fk.registry.set('lscr.io/linuxserver/qbittorrent:latest', {
      digest: 'sha256:d-qb-2',
      Config: { Env: ['PATH=/usr/bin', 'QB=5'], Cmd: ['/init'], Labels: {} },
    });
    const glId = 'g1'.padEnd(64, '1');
    fk.containers.push({
      Id: glId,
      Names: ['/gluetun'],
      Image: 'qmcgaw/gluetun:latest',
      ImageID: glImg,
      State: 'running',
      Status: 'Up 1 day',
      Ports: [],
      Labels: {},
      HostConfig: { NetworkMode: 'bridge', CapAdd: ['NET_ADMIN'] },
      Created: 1700003000,
      update: true,
      Config: {
        Image: 'qmcgaw/gluetun:latest',
        Hostname: glId.slice(0, 12),
        Env: ['PATH=/usr/bin', 'VPN=1', 'VPN_SERVICE_PROVIDER=mullvad'],
        Cmd: ['/gluetun'],
        Labels: {},
      },
    });
    fk.containers.push({
      Id: 'q1'.padEnd(64, '2'),
      Names: ['/qbittorrent'],
      Image: 'lscr.io/linuxserver/qbittorrent:latest',
      ImageID: qbImg,
      State: 'running',
      Status: 'Up 1 day',
      Ports: [],
      Labels: {},
      HostConfig: { NetworkMode: `container:${glId}` },
      Created: 1700003001,
      update: true,
      Config: {
        Image: 'lscr.io/linuxserver/qbittorrent:latest',
        Hostname: glId.slice(0, 12),
        Env: ['PATH=/usr/bin', 'WEBUI_PORT=8080'],
        Cmd: ['/init'],
        Labels: {},
      },
    });
    const j = await runUpdateJob('root', glId);
    assert(
      j.state === 'done' &&
        JSON.stringify(j.result.dependents) === '["qbittorrent"]' &&
        !j.result.dependentErrors?.length,
    );
    const g = ctr('gluetun');
    const qb = ctr('qbittorrent');
    assert(
      g.State === 'running' &&
        qb.State === 'running' &&
        qb.HostConfig.NetworkMode === `container:${g.Id}`,
    );
    assert(
      qb.Config.Env.includes('WEBUI_PORT=8080') &&
        g.Config.Env.includes('VPN_SERVICE_PROVIDER=mullvad') &&
        g.HostConfig.CapAdd?.[0] === 'NET_ADMIN',
    );
    const j2 = await runUpdateJob('root', qb.Id);
    assert(
      j2.state === 'done' &&
        ctr('qbittorrent').State === 'running' &&
        ctr('qbittorrent').Config.Env.includes('QB=5'),
    );
  });

  await check('one update at a time per container; viewers can’t update', async () => {
    fk.registry.set('lscr.io/linuxserver/sonarr:latest', {
      digest: 'sha256:d-son-2',
      Config: { Env: ['PATH=/usr/bin', 'HOME=/root'], Cmd: ['/init'], Labels: { build_version: 'v2' } },
    });
    const id = ctr('sonarr').Id;
    const [a, b] = await Promise.all([
      call('root', 'POST', `/api/docker/${id}/update`),
      call('root', 'POST', `/api/docker/${id}/update`),
    ]);
    assert([a.status, b.status].sort().join() === '200,409');
    for (
      let i = 0;
      i < 60 && fk.calls.filter((c) => c.action === 'create' && c.name === 'sonarr').length === 0;
      i++
    ) {
      await new Promise((r) => setTimeout(r, 100));
    }
    delete jar.vw;
    await call('vw', 'POST', '/api/auth/login', {
      username: 'viewer1',
      password: 'Viewer-Pass-123',
    });
    const v = await call('vw', 'POST', `/api/docker/${ctr('nextcloud').Id}/update`);
    assert(v.status === 403 || v.status === 401);
  });

  await check('check for updates: registry digests vs disk; private/unknown images reported, not guessed', async () => {
    fk.registry.set('lscr.io/linuxserver/nextcloud:latest', {
      digest: 'sha256:d-nc-2',
      Config: { Env: ['PATH=/usr/bin', 'HOME=/root'], Cmd: ['/init'], Labels: { build_version: 'v2' } },
    });
    const privImg = fk.addImage('priv', 'registry.example.com/me/private-app:1.0', 'sha256:d-priv', {
      Env: [],
      Cmd: ['/app'],
      Labels: {},
    });
    fk.containers.push({
      Id: 'p1'.padEnd(64, '3'),
      Names: ['/private-app'],
      Image: 'registry.example.com/me/private-app:1.0',
      ImageID: privImg,
      State: 'exited',
      Status: 'Exited (0)',
      Ports: [],
      Labels: {},
      HostConfig: { NetworkMode: 'bridge' },
      Created: 1700004000,
      update: false,
      Config: { Image: 'registry.example.com/me/private-app:1.0', Env: [], Cmd: ['/app'], Labels: {} },
    });
    const r = await call('root', 'POST', '/api/docker/check-updates');
    assert(r.status === 200 && r.data.updates.includes('nextcloud') && !r.data.updates.includes('plex'));
    assert(
      r.data.unknown.some(
        (u) => u.name === 'private-app' && /unauthorized|authentication/i.test(u.reason),
      ),
    );
    assert(r.data.unraid === 'unsupported');
  });

  await check('newer unRAID: Update uses unRAID’s own template rebuild; Check refreshes unRAID’s digests', async () => {
    fk.features.nativeUpdate = true;
    fk.features.refreshDigests = true;
    try {
      const pulls = fk.calls.filter((c) => c.action === 'pull').length;
      const j = await runUpdateJob('root', ctr('nextcloud').Id);
      assert(j.state === 'done' && j.result.via === 'unraid' && j.result.unchanged === false);
      assert(
        fk.calls.some((c) => c.kind === 'gql-docker' && c.action === 'updateContainer') &&
          fk.calls.filter((c) => c.action === 'pull').length === pulls,
      );
      assert((await listed('nextcloud')).updateAvailable === false);
      const r = await call('root', 'POST', '/api/docker/check-updates');
      assert(r.data.unraid === 'refreshed' && fk.calls.some((c) => c.action === 'refreshDockerDigests'));
    } finally {
      fk.features.nativeUpdate = false;
      fk.features.refreshDigests = false;
    }
  });

  await check('Docker Exec interactive console bridges live WebSocket TTY frames cleanly', async () => {
    const plexId = ctr('plex').Id;
    const ex = await call('root', 'POST', `/api/docker/${plexId}/exec`, { cmd: ['/bin/sh'] });
    assert(ex.status === 200 && ex.data.ticket && ex.data.execId, JSON.stringify(ex.data));
    const out = await connectRawWs(
      h.base,
      `/api/docker/exec?ticket=${encodeURIComponent(ex.data.ticket)}`,
      jar.root,
      'halo-shell$',
      'echo-ok\n',
      'echo-ok',
    );
    assert(out.includes('halo-shell$') && out.includes('echo-ok'), out);
    // Single-use ticket cannot be replayed
    let replayed = false;
    try {
      await connectRawWs(
        h.base,
        `/api/docker/exec?ticket=${encodeURIComponent(ex.data.ticket)}`,
        jar.root,
        'halo-shell$',
        'x\n',
        'x',
      );
      replayed = true;
    } catch {
      replayed = false;
    }
    assert(!replayed, 'exec WS ticket must be single-use');
  });

  console.log('\n■ Push notifications & encrypted vault');
  const got = [];
  const rx = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      got.push({ auth: req.headers.authorization, ...JSON.parse(b) });
      res.end('ok');
    });
  });
  await new Promise((r) => rx.listen(18699, '127.0.0.1', r));
  const waitFor = async (pred, ms = 8000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const m = got.find(pred);
      if (m) return m;
      await new Promise((r) => setTimeout(r, 200));
    }
    return null;
  };
  try {
    let chId;
    await check('channel validation, AES-256-GCM encrypted token on disk, masked hint, test delivery, clearToken', async () => {
      const bad = await call('root', 'POST', '/api/notify/channels', {
        type: 'webhook',
        name: 'x',
        url: 'file:///etc/passwd',
      });
      assert(bad.status === 400);
      const opDeny = await call('o2', 'POST', '/api/notify/channels', {
        type: 'webhook',
        url: 'http://127.0.0.1:18699/hook',
      });
      assert(opDeny.status === 403);
      const c = await call('root', 'POST', '/api/notify/channels', {
        type: 'webhook',
        name: 'Local hook',
        url: 'http://127.0.0.1:18699/hook',
        token: 'sekret-token-1234',
        minSeverity: 'warning',
      });
      assert(
        c.status === 200 &&
          c.data.tokenSet &&
          c.data.tokenHint === '••••1234' &&
          c.data.token === undefined,
      );
      chId = c.data.id;

      // Verify secret is encrypted at rest in notify.json (never stored in plaintext)
      const notifyDisk = fs.readFileSync(path.join(h.root, 'config/notify.json'), 'utf8');
      assert(
        !notifyDisk.includes('sekret-token-1234') && notifyDisk.includes('tokenEnc'),
        'notify.json must store encrypted tokenEnc, never plaintext token',
      );

      const t = await call('root', 'POST', `/api/notify/channels/${chId}/test`);
      const m = await waitFor((x) => x.title === 'Halo test notification');
      assert(t.status === 200 && m && m.auth === 'Bearer sekret-token-1234');

      const keep = await call('root', 'PUT', `/api/notify/channels/${chId}`, {
        type: 'webhook',
        name: 'Local hook',
        url: 'http://127.0.0.1:18699/hook',
        token: '',
      });
      assert(keep.data.tokenHint === '••••1234', 'empty token keeps saved one');

      // clearToken removes the saved token cleanly
      const cleared = await call('root', 'PUT', `/api/notify/channels/${chId}`, {
        type: 'webhook',
        name: 'Local hook',
        url: 'http://127.0.0.1:18699/hook',
        clearToken: true,
      });
      assert(cleared.status === 200 && cleared.data.tokenSet === false);
      // Restore token for remaining delivery tests
      await call('root', 'PUT', `/api/notify/channels/${chId}`, {
        type: 'webhook',
        name: 'Local hook',
        url: 'http://127.0.0.1:18699/hook',
        token: 'sekret-token-1234',
      });

      const dead = await call('root', 'POST', '/api/notify/channels', {
        type: 'webhook',
        name: 'Dead',
        url: 'http://127.0.0.1:1/x',
      });
      const dt = await call('root', 'POST', `/api/notify/channels/${dead.data.id}/test`);
      assert(dt.status === 502 && /deliver/i.test(dt.data.error));
      await call('root', 'DELETE', `/api/notify/channels/${dead.data.id}`);
    });

    await check('rules: limit validated', async () => {
      const bad = await call('root', 'PUT', '/api/notify/rules', { cpuTempLimit: 20 });
      const ok = await call('root', 'PUT', '/api/notify/rules', {
        cpuTempLimit: 90,
        backupSucceeded: true,
      });
      assert(bad.status === 400 && ok.data.cpuTempLimit === 90 && ok.data.backupSucceeded === true);
    });

    await check('container crash outside Halo alerts; a stop from Halo stays quiet', async () => {
      await new Promise((r) => setTimeout(r, 2500));
      const ctrs = (await call('root', 'GET', '/api/docker')).data;
      const plex = ctrs.find((c) => c.name === 'plex');
      const nc = ctrs.find((c) => c.name === 'nextcloud');
      const ok = await call('root', 'POST', `/api/docker/${plex.id}/stop`);
      assert(ok.status === 200);
      await new Promise((resolve, reject) => {
        const r = http.request(
          { socketPath: h.dockerSocket, path: `/containers/${nc.id}/stop`, method: 'POST' },
          (res) => {
            res.resume();
            res.on('end', resolve);
          },
        );
        r.on('error', reject);
        r.end();
      });
      const m = await waitFor((x) => /container nextcloud stopped/.test(x.title));
      assert(m && m.severity === 'warning');
      await new Promise((r) => setTimeout(r, 2000));
      assert(!got.some((x) => /container plex/.test(x.title)));
      const recent = (await call('root', 'GET', '/api/notify')).data.recent;
      assert(recent.some((x) => /nextcloud/.test(x.title) && x.delivered.includes('Local hook')));
    });

    await check('new sign-in sends an alert', async () => {
      delete jar.v2;
      await call('v2', 'POST', '/api/auth/login', {
        username: 'op1',
        password: 'Operator-Pass-1',
      });
      assert(await waitFor((x) => /sign-in/i.test(x.title) && /op1/.test(x.title + x.message)));
    });

    await check('10 failed sign-ins lock the address out and send a critical alert', async () => {
      let last;
      for (let i = 0; i < 11; i++) {
        last = await call('bad', 'POST', '/api/auth/login', {
          username: 'op1',
          password: `wrong-${i}`,
        });
      }
      assert(last.status === 429);
      const m = await waitFor((x) => /blocked/.test(x.title));
      assert(m && m.severity === 'critical');
    });
  } finally {
    rx.close();
  }

  console.log('\n■ Editable dashboard app shortcuts');
  await check('prefs save container shortcut overrides, custom link icons, ordering and validate URLs', async () => {
    const saved = await call('root', 'PUT', '/api/me/prefs', {
      links: [
        {
          id: 'rtr',
          name: 'Router',
          url: 'https://192.168.1.1',
          icon: 'https://192.168.1.1/icon.png',
        },
      ],
      appOverrides: {
        plex: {
          name: 'Plex Media',
          url: 'https://plex.home.lan',
          icon: 'https://plex.home.lan/logo.png',
        },
        sonarr: { hidden: true },
        emptyOne: {},
      },
      appOrder: ['link:rtr', 'ctr:plex'],
    });
    assert(saved.status === 200);
    assert(saved.data.links[0].icon === 'https://192.168.1.1/icon.png');
    assert(
      saved.data.appOverrides.plex.name === 'Plex Media' &&
        saved.data.appOverrides.sonarr.hidden === true &&
        !saved.data.appOverrides.emptyOne,
    );
    assert(saved.data.appOrder.join(',') === 'link:rtr,ctr:plex');

    const badJs = await call('root', 'PUT', '/api/me/prefs', {
      appOverrides: { plex: { url: 'javascript:alert(1)' } },
    });
    assert(badJs.status === 400);
    const badIcon = await call('root', 'PUT', '/api/me/prefs', {
      links: [{ id: 'x', name: 'X', url: 'https://a.test', icon: 'ftp://bad/icon.png' }],
    });
    assert(badIcon.status === 400);
  });

  console.log('\n■ Unraid Tools, Settings, Diagnostics & SSH');
  await check('pure helpers parse CPU lists, .plg XML and .cfg patches', async () => {
    assert(parseCpuList('0,2-4,7').join(',') === '0,2,3,4,7');
    const plg = parsePluginXml(
      '<!DOCTYPE PLUGIN [<!ENTITY name "demo"><!ENTITY version "1.2.3">]><PLUGIN name="&name;" version="&version;" author="Alice"/>',
      'demo.plg',
    );
    assert(plg.name === 'demo' && plg.version === '1.2.3' && plg.author === 'Alice');
    const patched = patchCfgText('A="1"\nB="2"\n', { B: '9', C: '3' });
    assert(patched.includes('A="1"') && patched.includes('B="9"') && patched.includes('C="3"'));
  });

  await check('tools overview, devices, CPU pinning, plugins and live processes return real host data', async () => {
    const ov = await call('vw', 'GET', '/api/tools/overview');
    assert(
      ov.status === 200 &&
        ov.data.identity.name === 'Tower' &&
        ov.data.identity.licenseType === 'Pro',
    );
    assert(
      ov.data.identity.flashGuidMasked.includes('•') &&
        ov.data.identity.flashGuidMasked.endsWith('9876'),
    );
    assert(
      ov.data.hardware.governor === 'ondemand' &&
        ov.data.hardware.biosVendor.includes('American Megatrends'),
    );
    assert(ov.data.flash && ov.data.flash.device === 'sda');

    const dev = await call('vw', 'GET', '/api/tools/devices');
    assert(dev.status === 200 && dev.data.usb.some((u) => u.product === 'Cruzer Fit'));

    const pin = await call('vw', 'GET', '/api/tools/cpu-pinning');
    assert(pin.status === 200 && pin.data.pairs.length === 4 && pin.data.totalThreads === 8);
    assert(pin.data.isolated.join(',') === '6,7');
    assert(pin.data.vms.some((v) => v.name === 'Windows 11' && v.vcpus.join(',') === '2,3'));

    const plgs = await call('vw', 'GET', '/api/tools/plugins');
    assert(
      plgs.status === 200 &&
        plgs.data.plugins.some(
          (p) => p.name === 'community.applications' && p.version === '2026.01.15',
        ),
    );

    const procs = await call('vw', 'GET', '/api/tools/processes');
    assert(
      procs.status === 200 &&
        procs.data.available &&
        procs.data.items.some((p) => p.pid === 101 && p.name === 'emhttpd'),
    );
  });

  await check('unRAID settings, config-file allowlist and tool actions enforce admin RBAC', async () => {
    const r1 = await call('o2', 'GET', '/api/tools/settings');
    assert(r1.status === 403, `o2 GET settings: ${r1.status}`);
    const r2 = await call('o2', 'POST', '/api/tools/action', { action: 'mover-start' });
    assert(r2.status === 403, `o2 POST action: ${r2.status}`);
    const st = await call('root', 'GET', '/api/tools/settings');
    assert(
      st.status === 200 &&
        st.data.ident.comment === 'Home Media Server' &&
        st.data.disk.spindownDelay === 30,
      `GET settings: ${st.status} ${JSON.stringify(st.data?.ident)} ${JSON.stringify(st.data?.disk)}`,
    );
    assert(
      st.data.schedules.some((s) => s.file === 'mover.cron') &&
        st.data.userScripts.some((u) => u.id === 'nightly_check'),
      `schedules/scripts: ${JSON.stringify(st.data.schedules)} / ${JSON.stringify(st.data.userScripts)}`,
    );

    const up = await call('root', 'PUT', '/api/tools/settings', {
      disk: { spindownDelay: 45, mdWriteMethod: '1' },
      ident: { comment: 'Updated NAS' },
    });
    assert(
      up.status === 200 && up.data.applied.length === 2,
      `PUT settings: ${up.status} ${JSON.stringify(up.data)}`,
    );
    assert(
      h.fake.calls.some(
        (c) => c.kind === 'emcmd' && c.cmd === 'changeDisk' && c.params.spindownDelay === '45',
      ),
      `emcmd calls: ${JSON.stringify(h.fake.calls.filter((c) => c.kind === 'emcmd'))}`,
    );
    assert(
      up.data.settings.ident.comment === 'Updated NAS',
      `updated comment: ${up.data.settings.ident.comment}`,
    );

    const badCfg = await call('root', 'PUT', '/api/tools/config-file', {
      name: 'shadow',
      content: 'nope',
    });
    assert(badCfg.status === 400, `badCfg: ${badCfg.status}`);
    const okCfg = await call('root', 'PUT', '/api/tools/config-file', {
      name: 'smb-extra.conf',
      content: '[global]\nserver min protocol = SMB3\n',
    });
    assert(
      okCfg.status === 200 &&
        fs.readFileSync(path.join(h.root, 'boot-config/smb-extra.conf'), 'utf8').includes('SMB3'),
      `okCfg: ${okCfg.status} ${JSON.stringify(okCfg.data)}`,
    );

    const mv = await call('root', 'POST', '/api/tools/action', { action: 'mover-start' });
    assert(
      mv.status === 200 && h.fake.calls.some((c) => c.kind === 'emcmd' && c.cmd === 'cmdStartMover'),
      `mover-start: ${mv.status} ${JSON.stringify(mv.data)}`,
    );
    const sp = await call('root', 'POST', '/api/tools/action', { action: 'spin-all-down' });
    assert(
      sp.status === 200 && h.fake.calls.some((c) => c.kind === 'emcmd' && c.cmd === 'cmdSpindownAll'),
      `spin-all-down: ${sp.status} ${JSON.stringify(sp.data)}`,
    );
  });

  await check('diagnostics zip anonymizes IPs/serials and flash config backup excludes secrets', async () => {
    const diag = await call('root', 'GET', '/api/tools/diagnostics-zip?anonymize=1');
    assert(diag.status === 200 && diag.headers.get('content-type').includes('zip'));
    const dz = verifyZip(diag.data);
    const diagNames = dz.names.join('|');
    const netEntry = dz.names.find((n) => n.endsWith('network.cfg'));
    const netText = netEntry ? dz.readText(netEntry) : '';
    assert(
      diagNames.includes('system/summary.txt') &&
        diagNames.includes('logs/syslog.txt') &&
        diagNames.includes('smart/disk2.txt'),
    );
    assert(
      !diagNames.includes('shadow') &&
        !diagNames.includes('Pro.key') &&
        !netText.includes('192.168.1.10') &&
        netText.includes('x.x.x.x'),
    );

    const fl = await call('root', 'GET', '/api/tools/flash-backup');
    assert(fl.status === 200 && fl.headers.get('content-type').includes('zip'));
    const fz = verifyZip(fl.data);
    const flNames = fz.names.join('|');
    assert(
      flNames.includes('ident.cfg') &&
        flNames.includes('community.applications.plg') &&
        !flNames.includes('shadow') &&
        !flNames.includes('Pro.key'),
    );
  });

  await check('Unraid SSH: RBAC, encrypted profile, test, live WebSocket PTY, saved-SSH action & host-key mismatch', async () => {
    assert((await call('o2', 'GET', '/api/tools/ssh/profile')).status === 403);
    assert(
      (await call('o2', 'POST', '/api/tools/ssh/connect', { host: '127.0.0.1', password: 'x' }))
        .status === 403,
    );

    const mkHostKey = () =>
      crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
        publicKeyEncoding: { type: 'spki', format: 'pem' },
      }).privateKey;

    const startFakeSsh = (hostKey, port = 0, acceptAll = false) =>
      new Promise((resolve) => {
        const clients = new Set();
        const srv = new ssh2.Server({ hostKeys: [hostKey] }, (client) => {
          clients.add(client);
          client.on('close', () => clients.delete(client));
          client.on('error', () => clients.delete(client));
          client.on('authentication', (ctx) => {
            if (
              acceptAll ||
              (ctx.method === 'password' &&
                ctx.username === 'root' &&
                ctx.password === 'Test-SSH-Pass!')
            ) {
              return ctx.accept();
            }
            ctx.reject(['password']);
          });
          client.on('ready', () => {
            client.on('session', (accept) => {
              const sess = accept();
              sess.on('pty', (acceptPty) => acceptPty?.());
              sess.on('window-change', () => {});
              sess.on('exec', (acceptExec, _rej, info) => {
                const ch = acceptExec();
                if (info.command.includes('fstrim')) ch.write('/mnt/cache: 12.4 GiB trimmed\n');
                else ch.write('Linux 6.12.24-Unraid x86_64\nversion="7.2.0"\n');
                ch.exit(0);
                ch.end();
              });
              sess.on('shell', (acceptShell) => {
                const ch = acceptShell();
                ch.write('root@Tower:~# ');
                ch.on('data', (d) => {
                  if (d.toString().includes('whoami')) ch.write('root\r\nroot@Tower:~# ');
                });
              });
            });
          });
        });
        srv.listen(port, '127.0.0.1', () =>
          resolve({
            srv,
            port: srv.address().port,
            close: () =>
              new Promise((done) => {
                for (const c of clients) {
                  try {
                    c.end();
                  } catch {
                    // Closed
                  }
                }
                srv.close(() => done());
              }),
          }),
        );
      });

    const hostKey1 = mkHostKey();
    const s1 = await startFakeSsh(hostKey1);
    try {
      const badPw = await call('root', 'POST', '/api/tools/ssh/test', {
        host: '127.0.0.1',
        port: s1.port,
        username: 'root',
        password: 'wrong',
      });
      assert(badPw.status === 401);

      const okTest = await call('root', 'POST', '/api/tools/ssh/test', {
        host: '127.0.0.1',
        port: s1.port,
        username: 'root',
        password: 'Test-SSH-Pass!',
      });
      assert(
        okTest.status === 200 &&
          okTest.data.ok &&
          okTest.data.fingerprint.startsWith('SHA256:') &&
          okTest.data.info.includes('Unraid'),
      );

      const prof = await call('root', 'PUT', '/api/tools/ssh/profile', {
        host: '127.0.0.1',
        port: s1.port,
        username: 'root',
        authType: 'password',
        saveCredentials: true,
        password: 'Test-SSH-Pass!',
      });
      assert(
        prof.status === 200 &&
          prof.data.hasPassword &&
          !JSON.stringify(prof.data).includes('Test-SSH-Pass!'),
      );

      const conn = await call('root', 'POST', '/api/tools/ssh/connect', { cols: 100, rows: 30 });
      assert(conn.status === 200 && conn.data.ticket && conn.data.sessionId);

      const wsOut = await connectRawWs(
        h.base,
        `/api/tools/ssh/ws?ticket=${encodeURIComponent(conn.data.ticket)}`,
        jar.root,
        'root@Tower:~#',
        'whoami\n',
        'root\r\n',
      );
      assert(wsOut.includes('root@Tower:~#') && wsOut.includes('root\r\n'));

      const trim = await call('root', 'POST', '/api/tools/action', { action: 'fstrim' });
      assert(trim.status === 200 && trim.data.output.includes('12.4 GiB trimmed'));
    } finally {
      await s1.close();
    }

    const hostKey2 = mkHostKey();
    const s2 = await startFakeSsh(hostKey2, s1.port, true);
    try {
      const mm = await call('root', 'POST', '/api/tools/ssh/test', {
        host: '127.0.0.1',
        port: s2.port,
      });
      assert(
        mm.status === 409 &&
          mm.data.code === 'host_key_mismatch' &&
          mm.data.expected &&
          mm.data.actual,
      );
      const accepted = await call('root', 'POST', '/api/tools/ssh/test', {
        host: '127.0.0.1',
        port: s2.port,
        acceptHostKey: mm.data.actual,
      });
      assert(accepted.status === 200 && accepted.data.fingerprint === mm.data.actual);
    } finally {
      await s2.close();
    }
  });

  console.log('\n■ Security & cookie lifecycle checks');
  await check('docker create & container exec require admin role and block container/image path traversal', async () => {
    const ctrs = (await call('root', 'GET', '/api/docker')).data;
    const anyId = ctrs[0]?.id;
    assert(anyId);
    assert(
      (
        await call('o2', 'POST', '/api/docker/create', {
          name: 'priv-esc',
          image: 'alpine:latest',
          privileged: true,
        })
      ).status === 403,
    );
    assert(
      (await call('o2', 'POST', `/api/docker/${anyId}/exec`, { cmd: ['/bin/sh'] })).status === 403,
    );
    assert(
      (await call('o2', 'POST', '/api/docker/exec/fakeexec/resize?w=80&h=24')).status === 403,
    );
    assert((await call('root', 'GET', '/api/docker/..%2Fimages/logs')).status === 400);
    assert((await call('root', 'POST', '/api/docker/..%2Ffoo/start')).status === 400);
    assert(
      (await call('root', 'GET', '/api/docker/images/..%2Fcontainers/history')).status === 400,
    );
    assert(
      (
        await call('root', 'POST', '/api/docker/networks', {
          name: 'bad-gw',
          subnet: '10.99.0.0/24',
          gateway: 'not-an-ip',
        })
      ).status === 400,
    );
  });

  await check('git stacks reject option/protocol injection in URL and branch', async () => {
    const bads = [
      {
        name: 'bad-branch',
        git: { url: 'https://example.com/org/repo.git', branch: '--upload-pack=id' },
      },
      { name: 'bad-ssh', git: { url: 'ssh://-oProxyCommand=id/repo' } },
      { name: 'bad-scp', git: { url: 'git@-evil:org/repo' } },
      { name: 'bad-file', git: { url: 'file:///etc/passwd' } },
    ];
    for (const b of bads) {
      const r = await call('root', 'POST', '/api/stacks', b);
      assert(r.status === 400, `${b.name} expected 400, got ${r.status}`);
    }
  });

  await check('backups reject unknown snapshot job IDs with 404 and block symlink escapes outside backupRoots', async () => {
    assert((await call('root', 'GET', '/api/backups/not-a-real-job/snapshots')).status === 404);
    assert((await call('root', 'GET', '/api/backups/..%2Fconfig/snapshots')).status === 404);
    const escLink = path.join(mnt, 'user/backups/escape-link');
    if (trySymlink(h.root, escLink)) {
      try {
        const esc = await call('root', 'POST', '/api/backups', {
          name: 'Symlink escape',
          source: escLink,
          destination: path.join(mnt, 'user/backups/dest'),
        });
        assert(esc.status === 403 || esc.status === 400);
      } finally {
        fs.rmSync(escLink, { force: true });
      }
    }
  });

  await check('public share x-share-password enforces brute-force lockout and HTTPS sets Secure cookies', async () => {
    const s = await call('root', 'POST', '/api/files/shares', {
      root: 'shares',
      path: 'appdata/nextcloud/config.php',
      password: 'Right-Password-99',
    });
    const tok = s.data.id;
    let lastStatus = 0;
    for (let i = 0; i < 11; i++) {
      const r = await fetch(`${h.base}/api/public/shares/${tok}/download`, {
        headers: { 'x-share-password': `wrong-${i}` },
      });
      lastStatus = r.status;
    }
    assert(lastStatus === 429);

    const s2 = await call('root', 'POST', '/api/files/shares', {
      root: 'shares',
      path: 'appdata/nextcloud/config.php',
      password: 'Https-Share-Pass',
    });
    const unl = await fetch(`${h.base}/api/public/shares/${s2.data.id}/unlock`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-halo': '1',
        'x-forwarded-proto': 'https',
      },
      body: JSON.stringify({ password: 'Https-Share-Pass' }),
    });
    const sc = unl.headers.get('set-cookie') ?? '';
    assert(unl.status === 200 && /;\s*Secure\b/i.test(sc));
    await call('root', 'DELETE', `/api/files/shares/${tok}`);
    await call('root', 'DELETE', `/api/files/shares/${s2.data.id}`);
  });

  await check('buildUnraidCompose neutralizes YAML injection in repository, network, restart, extraParams & env', async () => {
    const yml = buildUnraidCompose({
      serviceName: 'evilapp',
      repository: 'nginx:latest\n    privileged: true',
      network: 'bridge\n    pid: host',
      restart: 'always\n    privileged: true',
      extraParams: '--runtime=nvidia\n    privileged: true',
      entries: [
        { kind: 'env', target: 'FOO: bar\n      INJECTED', value: 'ok\n    privileged: true' },
      ],
    });
    assert(!/^\s*privileged:\s*true\s*$/m.test(yml));
    assert(!/^\s*pid:\s*host\s*$/m.test(yml));
    assert(!/^\s*INJECTED\b/m.test(yml));
    assert(/restart:\s*unless-stopped/.test(yml));
  });

  await check('WebSocket upgrades reject cross-site Origin (CSWSH) and API/HTML carry hardened headers', async () => {
    const wsCheck = (wsPath) =>
      new Promise((resolve, reject) => {
        const u = new URL(h.base);
        const sock = net.connect({ host: u.hostname, port: Number(u.port) }, () => {
          sock.write(
            `GET ${wsPath} HTTP/1.1\r\nHost: ${u.host}\r\nOrigin: https://evil.example\r\n` +
              `Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\n` +
              `Sec-WebSocket-Version: 13\r\nCookie: ${jar.root}\r\n\r\n`,
          );
        });
        let buf = '';
        sock.on('data', (c) => {
          buf += c.toString('utf8');
          if (buf.includes('\r\n')) {
            sock.destroy();
            resolve(buf.split('\r\n')[0]);
          }
        });
        sock.on('error', reject);
        setTimeout(() => {
          sock.destroy();
          reject(new Error('ws check timeout'));
        }, 3000);
      });

    assert((await wsCheck('/api/tools/ssh/ws?ticket=fake')).includes('403'));
    assert((await wsCheck('/api/docker/exec?ticket=fake')).includes('403'));

    const st = await call('root', 'GET', '/api/auth/status');
    assert(
      st.headers.get('x-content-type-options') === 'nosniff' &&
        st.headers.get('referrer-policy') === 'same-origin' &&
        st.headers.get('cross-origin-resource-policy') === 'same-origin',
    );

    const out = await fetch(`${h.base}/api/auth/logout`, {
      method: 'POST',
      headers: { 'x-halo': '1', 'x-forwarded-proto': 'https', cookie: jar.v ?? '' },
    });
    const outCookie = out.headers.get('set-cookie') ?? '';
    assert(
      /;\s*Secure\b/i.test(outCookie) &&
        /Max-Age=0/i.test(outCookie) &&
        /Expires=Thu, 01 Jan 1970 00:00:00 GMT/i.test(outCookie),
    );
  });

  await check('cookies & session lifecycle: stale clear, duplicate cookie safety, re-login revocation, disable revocation', async () => {
    const stale = await fetch(`${h.base}/api/auth/status`, {
      headers: { cookie: 'halo_session=not-a-valid-token' },
    });
    const staleClear = stale.headers.get('set-cookie') ?? '';
    assert(
      stale.status === 200 &&
        /halo_session=;\s*Path=\//i.test(staleClear) &&
        /Max-Age=0/i.test(staleClear) &&
        /Expires=Thu, 01 Jan 1970 00:00:00 GMT/i.test(staleClear),
    );

    const dup = await fetch(`${h.base}/api/auth/status`, {
      headers: { cookie: `halo_session=; halo_session=stale; ${jar.root}` },
    });
    const dupBody = await dup.json();
    assert(dup.status === 200 && dupBody.session?.name === 'root');

    const created = await call('root', 'POST', '/api/users', {
      name: 'sessuser',
      role: 'viewer',
      password: 'Sess-User-Pass-1',
    });
    const login1 = await fetch(`${h.base}/api/auth/login`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-halo': '1',
        'x-forwarded-for': '100.64.0.99',
      },
      body: JSON.stringify({ username: 'sessuser', password: 'Sess-User-Pass-1' }),
    });
    const c1 = (login1.headers.get('set-cookie') ?? '').split(';')[0];
    assert(login1.status === 200 && c1.startsWith('halo_session='));

    const login2 = await fetch(`${h.base}/api/auth/login`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-halo': '1',
        'x-forwarded-for': '100.64.0.99',
        cookie: c1,
      },
      body: JSON.stringify({ username: 'sessuser', password: 'Sess-User-Pass-1' }),
    });
    const c2 = (login2.headers.get('set-cookie') ?? '').split(';')[0];
    assert(login2.status === 200 && c2 && c2 !== c1);
    assert((await fetch(`${h.base}/api/system`, { headers: { cookie: c1 } })).status === 401);
    assert((await fetch(`${h.base}/api/system`, { headers: { cookie: c2 } })).status === 200);

    const dis = await call('root', 'PUT', `/api/users/${created.data.id}`, {
      role: 'viewer',
      disabled: true,
    });
    assert(dis.status === 200 && dis.data.disabled === true);
    assert((await fetch(`${h.base}/api/system`, { headers: { cookie: c2 } })).status === 401);
    await call('root', 'DELETE', `/api/users/${created.data.id}`);
  });

  await check('regression: num() blanks, prefs validation, real in-use image 409, stack collision safety, persistent share secret', async () => {
    assert(
      num('', 45) === 45 &&
        num('   ', 55) === 55 &&
        num(null, 45) === 45 &&
        num(undefined, 45) === 45 &&
        num(false, 45) === 45,
    );
    assert(num(0, 45) === 0 && num('0', 45) === 0 && num('42', 45) === 42);

    const badLinks = await call('root', 'PUT', '/api/me/prefs', { links: [null] });
    assert(badLinks.status === 400);
    const badProto = await call('root', 'PUT', '/api/me/prefs', {
      appOverrides: JSON.parse('{"__proto__":{"name":"pwn"},"plex":{"name":"Plex"}}'),
    });
    assert(
      badProto.status === 200 &&
        !Object.prototype.hasOwnProperty.call(badProto.data.appOverrides, '__proto__'),
    );

    const imgs = (await call('root', 'GET', '/api/docker/images')).data;
    const inUse = imgs.find((i) => i.usedBy.length > 0);
    assert(inUse, 'must find at least one in-use Docker image');
    const del = await call('root', 'DELETE', `/api/docker/images/${encodeURIComponent(inUse.id)}`);
    assert(del.status === 409, `in-use image delete must return 409 (got ${del.status})`);

    assert(fs.existsSync(path.join(h.root, 'config', '.share-secret')));

    const st1 = await call('root', 'POST', '/api/stacks', {
      name: 'keep-me',
      compose: 'services:\n  app:\n    image: alpine:latest\n',
    });
    assert(st1.status === 200);
    const collide = await call('root', 'POST', '/api/stacks', {
      name: 'keep-me',
      git: { url: 'https://example.com/org/repo.git' },
    });
    assert(collide.status === 409);
    const stillThere = await call('root', 'GET', '/api/stacks/keep-me');
    assert(stillThere.status === 200 && stillThere.data.compose.includes('alpine:latest'));
    await call('root', 'DELETE', '/api/stacks/keep-me');
  });

  console.log('\n■ CPU power, NIC error/drop separation, image prune & external compose stacks');
  await check('parseNetDev separates link errors from dropped packets and computeEnergyWatts handles RAPL wraparound', async () => {
    const netText = [
      'Inter-|   Receive                                                |  Transmit',
      ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
      '  bond0: 100000 1000 0 13150 0 0 0 0 50000 500 2 40 0 0 0 0',
      '    lo: 100 1 0 0 0 0 0 0 100 1 0 0 0 0 0 0',
    ].join('\n');
    const net = parseNetDev(netText);
    assert(net.has('bond0') && !net.has('lo'));
    const b = net.get('bond0');
    assert(
      b.rxErrors === 0 && b.txErrors === 2 && b.rxDropped === 13150 && b.txDropped === 40,
      JSON.stringify(b),
    );

    const prev = new Map([['intel-rapl:0', { uj: 99_000_000, maxUj: 100_000_000 }]]);
    const cur = new Map([['intel-rapl:0', { uj: 90_000_000, maxUj: 100_000_000 }]]);
    assert(computeEnergyWatts(prev, cur, 3) === 30.3, `got ${computeEnergyWatts(prev, cur, 3)}`);

    const prev2 = new Map([['intel-rapl:0', { uj: 10_000_000, maxUj: 100_000_000 }]]);
    const cur2 = new Map([['intel-rapl:0', { uj: 100_000_000, maxUj: 100_000_000 }]]);
    assert(computeEnergyWatts(prev2, cur2, 3) === 30, `got ${computeEnergyWatts(prev2, cur2, 3)}`);

    assert(
      extractCpuPower([
        { id: '1', chip: 'zenpower', label: 'SVI2_P_Core', value: 21.4, max: 100, unit: 'W' },
        { id: '2', chip: 'zenpower', label: 'SVI2_P_SoC', value: 8.6, max: 100, unit: 'W' },
      ]) === 30,
    );
    assert(
      extractCpuPower([
        { id: '1', chip: 'k10temp', label: 'PPT', value: 42.5, max: 142, unit: 'W' },
      ]) === 42.5,
    );
  });

  await check('POST /api/docker/images/prune removes tagged unused images while keeping in-use ones', async () => {
    const before = (await call('root', 'GET', '/api/docker/images')).data;
    const unusedTagged = before.filter((i) => i.usedBy.length === 0 && i.tags.length > 0);
    const inUseBefore = before.filter((i) => i.usedBy.length > 0);
    assert(inUseBefore.length > 0, 'need in-use images');
    if (unusedTagged.length === 0) {
      // Pull a fresh unused image via API so there is guaranteed to be a tagged unused image
      const pull = await call('root', 'POST', '/api/docker/images/pull', { ref: 'nginx:latest' });
      assert(pull.status === 200);
    }
    const pre = (await call('root', 'GET', '/api/docker/images')).data;
    const preUnused = pre.filter((i) => i.usedBy.length === 0);
    const pruned = await call('root', 'POST', '/api/docker/images/prune');
    assert(pruned.status === 200, JSON.stringify(pruned.data));
    if (preUnused.length > 0) {
      assert(
        pruned.data.deleted === preUnused.length && pruned.data.reclaimed > 0,
        `expected ${preUnused.length} deleted, got ${JSON.stringify(pruned.data)}`,
      );
    }
    const after = (await call('root', 'GET', '/api/docker/images')).data;
    assert(after.every((i) => i.usedBy.length > 0), 'unused tagged images must be pruned');
  });

  await check('external Docker Compose stacks are auto-discovered, readable only from safe mounts, controllable, and protected from delete', async () => {
    const hostComposeDir = path.join(h.root, 'mnt', 'cache', 'ext-app');
    fs.mkdirSync(hostComposeDir, { recursive: true });
    fs.writeFileSync(
      path.join(hostComposeDir, 'docker-compose.yml'),
      'services:\n  web:\n    image: nginx:latest\n',
    );
    const imgs = (await call('root', 'GET', '/api/docker/images')).data;
    const anyImage = imgs[0]?.tags[0] ?? imgs[0]?.id;
    assert(anyImage, 'need an image for external stack test');

    const createViaSocket = (name, labels) =>
      new Promise((resolve, reject) => {
        const body = JSON.stringify({ Image: anyImage, Labels: labels });
        const req = http.request(
          {
            socketPath: h.dockerSocket,
            path: `/containers/create?name=${encodeURIComponent(name)}`,
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(body),
            },
          },
          (res) => {
            let out = '';
            res.on('data', (c) => (out += c));
            res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(out || '{}') }));
          },
        );
        req.on('error', reject);
        req.end(body);
      });

    const created = await createViaSocket('ext-web-1', {
      'com.docker.compose.project': 'ext-demo',
      'com.docker.compose.service': 'web',
      'com.docker.compose.project.working_dir': '/mnt/cache/ext-app',
      'com.docker.compose.project.config_files': '/mnt/cache/ext-app/docker-compose.yml',
    });
    assert(created.status === 201, JSON.stringify(created));

    // Also test that a malicious config_files label pointing to /boot/config/shadow is NEVER read
    const evil = await createViaSocket('ext-evil-1', {
      'com.docker.compose.project': 'ext-evil',
      'com.docker.compose.project.config_files': '/boot/config/shadow',
    });
    assert(evil.status === 201, JSON.stringify(evil));

    try {
      const list = await call('root', 'GET', '/api/stacks');
      assert(list.status === 200);
      const ext = list.data.find((s) => s.id === 'ext-demo');
      assert(
        ext && ext.source?.type === 'external' && ext.readOnly === true && ext.services === 1 && ext.hasCompose === true,
        JSON.stringify(ext),
      );

      const det = await call('root', 'GET', '/api/stacks/ext-demo');
      assert(
        det.status === 200 && det.data.compose.includes('nginx:latest') && det.data.readOnly === true,
        `unexpected ext-demo detail: ${det.status} ${JSON.stringify(det.data)}`,
      );

      const evilDet = await call('root', 'GET', '/api/stacks/ext-evil');
      assert(evilDet.status === 200 && evilDet.data.compose === '', 'must never read non-compose host files');

      const delExt = await call('root', 'DELETE', '/api/stacks/ext-demo');
      assert(delExt.status === 409, `expected 409 deleting external stack, got ${delExt.status}`);

      const startJob = await call('root', 'POST', '/api/stacks/ext-demo/start');
      assert(startJob.status === 200 && startJob.data.job, `startJob failed: ${startJob.status} ${JSON.stringify(startJob.data)}`);
      let st;
      for (let i = 0; i < 20; i++) {
        st = (await call('root', 'GET', `/api/stacks/jobs/${startJob.data.job}`)).data;
        if (st.state !== 'running') break;
        await new Promise((r) => setTimeout(r, 50));
      }
      assert(st?.state === 'done', JSON.stringify(st));

      const afterStart = (await call('root', 'GET', '/api/stacks')).data.find((s) => s.id === 'ext-demo');
      assert(afterStart?.running === 1, JSON.stringify(afterStart));

      const stopJob = await call('root', 'POST', '/api/stacks/ext-demo/stop');
      assert(stopJob.status === 200 && stopJob.data.job, `stopJob failed: ${stopJob.status} ${JSON.stringify(stopJob.data)}`);
      for (let i = 0; i < 20; i++) {
        st = (await call('root', 'GET', `/api/stacks/jobs/${stopJob.data.job}`)).data;
        if (st.state !== 'running') break;
        await new Promise((r) => setTimeout(r, 50));
      }
      assert(st?.state === 'done', JSON.stringify(st));
    } finally {
      await call('root', 'DELETE', `/api/docker/${created.data.Id}?force=1`);
      await call('root', 'DELETE', `/api/docker/${evil.data.Id}?force=1`);
    }
  });

  console.log('\n■ ZFS Master parsers, validation, /proc telemetry & SSH actions');
  await check('ZFS parsers decode ARC stats, zpool status vdevs/scrubs, datasets, exclusion regex & snapshots', async () => {
    const arc = parseArcStats(
      'name type data\nhits 4 950\nmisses 4 50\nsize 4 4294967296\nc 4 8589934592\nc_min 4 1073741824\nc_max 4 17179869184\nmfu_size 4 2147483648\nmru_size 4 1073741824\nl2_size 4 536870912\nl2_hits 4 80\nl2_misses 4 20\n',
    );
    assert(arc && arc.hitRatioPct === 95 && arc.l2HitRatioPct === 80 && arc.sizeBytes === 4294967296);

    const cfg = parseZfsMasterConfig('datasets_exclusion="/docker/"\ndestructive_mode="yes"\n');
    assert(cfg.installed && cfg.exclusionPattern === '/docker/' && cfg.destructiveMode === true);

    const batched = parseBatchedZfsOutput(
      [
        '===HALO_ZPOOL_LIST===',
        'cache\t2000000000000\t900000000000\t1100000000000\t12%\t45%\t1.00x\tONLINE',
        '===HALO_ZPOOL_STATUS===',
        '  pool: cache',
        ' state: ONLINE',
        '  scan: scrub in progress since Sat Dec 12 12:00:00 2026',
        '        450G scanned, 225G issued, 42.5% done, 0 errors',
        'config:',
        '        NAME        STATE     READ WRITE CKSUM',
        '        cache       ONLINE       0     0     0',
        '          mirror-0  ONLINE       0     0     0',
        '            nvme0n1 ONLINE       0     0     1',
        '            nvme1n1 ONLINE       0     0     0',
        'errors: No known data errors',
        '===HALO_ZFS_DATASETS===',
        'cache\tfilesystem\t900000000000\t1100000000000\t96000\t/mnt/cache\t1.35x\tlz4\t0\toff\toff\t131072\toff\t-\t-',
        'cache/appdata\tfilesystem\t50000000000\t1100000000000\t40000000000\t/mnt/cache/appdata\t1.80x\tzstd\t536870912000\toff\toff\t131072\taes-256-gcm\tavailable\t-',
        'cache/docker/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\tfilesystem\t1000000\t1100000000000\t1000000\tlegacy\t1.00x\tlz4\t0\toff\toff\t131072\toff\t-\t-',
        '===HALO_ZFS_SNAPSHOTS===',
        'cache/appdata@2026-12-12_10-00-00\t5000000\t40000000000\t1797069600',
        'cache/appdata@2026-12-12_14-00-00\t1000000\t40000000000\t1797084000',
      ].join('\n'),
      '/docker/',
    );
    assert(batched.zfsInstalled && batched.pools.length === 1);
    assert(
      batched.pools[0].fragPct === 12 &&
        batched.pools[0].cksumErrors === 1 &&
        batched.pools[0].scan.state === 'scrubbing' &&
        batched.pools[0].scan.progressPct === 42.5 &&
        batched.pools[0].vdevs.length === 4,
      JSON.stringify(batched.pools[0]),
    );
    assert(batched.datasets.length === 3 && batched.datasets[2].excluded === true);
    assert(
      batched.datasets[1].snapshotCount === 2 &&
        batched.datasets[1].snapshotsUsedBytes === 6000000 &&
        batched.snapshots[0].name === '2026-12-12_14-00-00',
    );

    // Input validators reject shell injection & root pool destruction
    for (const bad of ['cache;rm -rf /', '$(id)', '../etc', 'cache@snap', '']) {
      let threw = false;
      try {
        validatePoolName(bad);
      } catch {
        threw = true;
      }
      assert(threw, `validatePoolName should reject ${bad}`);
    }
    let rootDestroyed = false;
    try {
      validateDatasetName('cache', { requireChild: true });
    } catch {
      rootDestroyed = true;
    }
    assert(rootDestroyed, 'must reject root pool as child dataset');
    assert(validateSnapshotFullName('cache/appdata@daily-1') === 'cache/appdata@daily-1');
    // Unraid VM datasets often contain spaces (e.g. cache/domains/Windows 11)
    assert(
      validateDatasetName('cache/domains/Windows 11', { requireChild: true }) === 'cache/domains/Windows 11',
    );
    assert(
      validateSnapshotFullName('cache/domains/Ubuntu- novi@pre-update') ===
        'cache/domains/Ubuntu- novi@pre-update',
    );
    for (const badSp of ['cache/ leading', 'cache/trailing /sub', 'cache/  /sub', 'cache/foo;bar']) {
      let threw = false;
      try {
        validateDatasetName(badSp);
      } catch {
        threw = true;
      }
      assert(threw, `validateDatasetName should reject "${badSp}"`);
    }
  });

  await check('ZFS API serves /proc summary without SSH and executes allowlisted SSH reads/actions with RBAC', async () => {
    const vLogin = await call(
      'v2',
      'POST',
      '/api/auth/login',
      { username: 'viewer1', password: 'Viewer-Pass-123' },
      { headers: { 'x-forwarded-for': '100.64.0.101' } },
    );
    assert(vLogin.status === 200, `viewer1 login failed: ${vLogin.status}`);

    const sum = await call('root', 'GET', '/api/zfs/summary');
    assert(
      sum.status === 200 &&
        sum.data.hasZfs === true &&
        sum.data.pools.some((p) => p.name === 'cache'),
      JSON.stringify(sum.data),
    );
    // Viewer cannot mutate ZFS
    const vScrub = await call('v2', 'POST', '/api/zfs/pools/cache/scrub');
    assert(vScrub.status === 403, `viewer scrub expected 403, got ${vScrub.status}`);
    const vSnap = await call('v2', 'POST', '/api/zfs/snapshots', { dataset: 'cache/appdata' });
    assert(vSnap.status === 403, `viewer snap expected 403, got ${vSnap.status}`);

    const ranCmds = [];
    const hostKey = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    }).privateKey;

    const sshSrv = await new Promise((resolve) => {
      const clients = new Set();
      const srv = new ssh2.Server({ hostKeys: [hostKey] }, (client) => {
        clients.add(client);
        client.on('close', () => clients.delete(client));
        client.on('error', () => clients.delete(client));
        client.on('authentication', (ctx) => ctx.accept());
        client.on('ready', () => {
          client.on('session', (accept) => {
            const sess = accept();
            sess.on('exec', (acceptExec, _rej, info) => {
              ranCmds.push(info.command);
              const ch = acceptExec();
              if (info.command.includes('===HALO_ZPOOL_LIST===')) {
                ch.write(
                  [
                    '===HALO_ZPOOL_LIST===',
                    'cache\t2000000000000\t900000000000\t1100000000000\t8%\t45%\t1.00x\tONLINE',
                    '===HALO_ZPOOL_STATUS===',
                    '  pool: cache',
                    ' state: ONLINE',
                    '  scan: scrub repaired 0B in 00:12:00 with 0 errors on Sun Dec 12 03:00:00 2026',
                    'config:',
                    '        NAME        STATE     READ WRITE CKSUM',
                    '        cache       ONLINE       0     0     0',
                    '          nvme0n1   ONLINE       0     0     0',
                    'errors: No known data errors',
                    '===HALO_ZFS_DATASETS===',
                    'cache\tfilesystem\t900000000000\t1100000000000\t96000\t/mnt/cache\t1.20x\tlz4\t0\toff\toff\t131072\toff\t-\t-',
                    'cache/appdata\tfilesystem\t50000000000\t1100000000000\t40000000000\t/mnt/cache/appdata\t1.50x\tzstd\t0\toff\toff\t131072\toff\t-\t-',
                    '===HALO_ZFS_SNAPSHOTS===',
                    'cache/appdata@snap1\t1000000\t40000000000\t1797084000',
                  ].join('\n') + '\n',
                );
              }
              ch.exit(0);
              ch.end();
            });
          });
        });
      });
      srv.listen(0, '127.0.0.1', () =>
        resolve({
          port: srv.address().port,
          close: () =>
            new Promise((done) => {
              for (const c of clients) {
                try {
                  c.end();
                } catch {
                  // Ignore
                }
              }
              srv.close(() => done());
            }),
        }),
      );
    });

    try {
      await call('root', 'PUT', '/api/tools/ssh/profile', {
        host: '127.0.0.1',
        port: sshSrv.port,
        username: 'root',
        authType: 'password',
        saveCredentials: true,
        password: 'zfs-test-password',
        clearHostKey: 'all',
      });

      const ov = await call('root', 'GET', '/api/zfs?refresh=1');
      assert(
        ov.status === 200 &&
          ov.data.mode === 'ssh' &&
          ov.data.pools[0]?.name === 'cache' &&
          ov.data.datasets.length === 2 &&
          ov.data.snapshots.length === 1,
        JSON.stringify(ov.data),
      );

      // Operator can take snapshots & scrub (including VM datasets with spaces), but cannot destroy
      assert(
        (await call('o2', 'POST', '/api/zfs/snapshots', { dataset: 'cache/appdata', name: 'op-snap' })).status === 200,
      );
      assert(
        (await call('o2', 'POST', '/api/zfs/snapshots', { dataset: 'cache/domains/Windows 11', name: 'vm-snap' })).status === 200,
      );
      assert((await call('o2', 'POST', '/api/zfs/pools/cache/scrub')).status === 200);
      assert(
        (await call('o2', 'POST', '/api/zfs/datasets/destroy', { name: 'cache/appdata' })).status === 403,
      );

      // Admin create, update, clone, rollback, destroy & reject bad inputs
      assert(
        (await call('root', 'POST', '/api/zfs/datasets', { name: 'cache/media', compression: 'zstd', quota: '500G' }))
          .status === 200,
      );
      assert(
        (await call('root', 'PUT', '/api/zfs/datasets', { name: 'cache/media', compression: 'lz4', atime: 'off' }))
          .status === 200,
      );
      assert(
        (await call('root', 'POST', '/api/zfs/snapshots/clone', { fullName: 'cache/appdata@snap1', target: 'cache/appdata-clone' }))
          .status === 200,
      );
      assert(
        (await call('root', 'POST', '/api/zfs/snapshots/rollback', { fullName: 'cache/appdata@snap1' }))
          .status === 200,
      );
      assert(
        (await call('root', 'POST', '/api/zfs/snapshots/destroy', { fullName: 'cache/appdata@snap1' }))
          .status === 200,
      );
      assert(
        (await call('root', 'POST', '/api/zfs/datasets/destroy', { name: 'cache' })).status === 400,
        'must refuse destroying root pool',
      );
      assert(
        (await call('root', 'POST', '/api/zfs/datasets/destroy', { name: 'cache/media', recursive: true }))
          .status === 200,
      );
      assert(ranCmds.some((c) => c.includes("zfs snapshot 'cache/appdata@op-snap'")));
      assert(ranCmds.some((c) => c.includes("zfs snapshot 'cache/domains/Windows 11@vm-snap'")));
      assert(ranCmds.some((c) => c.includes("zpool scrub 'cache'")));
      assert(ranCmds.some((c) => c.includes("zfs create -o compression='zstd' -o quota='500G' 'cache/media'")));
    } finally {
      await sshSrv.close();
      await call('root', 'PUT', '/api/tools/ssh/profile', {
        saveCredentials: false,
        clearCredentials: true,
        clearHostKey: 'all',
      });
    }
  });

  await check('Docker list exposes container IP, health status & deduplicated portMap, and /api/system exposes hostIp', async () => {
    assert(resolveHostIp('http://192.168.1.50', '10.0.0.5') === '192.168.1.50');
    assert(resolveHostIp('https://192.168.1.50:8443/graphql', '10.0.0.5') === '192.168.1.50');
    assert(resolveHostIp('http://127.0.0.1:4000', '192.168.1.10') === '192.168.1.10');
    assert(resolveHostIp('', '192.168.1.10') === '192.168.1.10');
    assert(resolveHostIp('http://127.0.0.1:4000', null) === '127.0.0.1');
    assert(resolveHostIp('', null) === null);

    const sys = await call('root', 'GET', '/api/system?detail=0');
    assert(sys.status === 200 && sys.data.hostIp === '192.168.1.10', JSON.stringify(sys.data.hostIp));

    assert(parseHealth('Up 5 hours (healthy)') === 'healthy');
    assert(parseHealth('Up 2 minutes (unhealthy)') === 'unhealthy');
    assert(parseHealth('Up 3 seconds (health: starting)') === 'starting');
    assert(parseHealth('Up 3 days') === null);

    const before = await call('root', 'GET', '/api/docker');
    assert(before.status === 200);
    const ncBefore = before.data.find((c) => c.name === 'nextcloud');
    assert(ncBefore, 'nextcloud container should exist');
    if (ncBefore.state !== 'running') {
      const started = await call('root', 'POST', `/api/docker/${ncBefore.id}/start`);
      assert(started.status === 200, `start nextcloud failed: ${started.status}`);
    }
    const r = await call('root', 'GET', '/api/docker');
    assert(r.status === 200);
    const nc = r.data.find((c) => c.name === 'nextcloud');
    assert(
      nc &&
        nc.ip === '172.18.0.10' &&
        nc.portMap.length === 1 &&
        nc.portMap[0].public === 8443 &&
        nc.portMap[0].private === 443,
      JSON.stringify(nc),
    );
    const plex = r.data.find((c) => c.name === 'plex');
    assert(plex && plex.ip === null && plex.health === null, JSON.stringify(plex));

    // Verify /mnt mount-container aggregation deduplicates devices and ignores parent tmpfs
    const agg = aggregateMountStats(10, [
      { dev: 10, total: 16_000_000_000, free: 14_000_000_000 }, // parent tmpfs — ignored
      { dev: 21, total: 2_000_000_000_000, free: 1_400_000_000_000 }, // /mnt/cache
      { dev: 21, total: 2_000_000_000_000, free: 1_400_000_000_000 }, // duplicate bind — deduplicated
      { dev: 22, total: 1_000_000_000_000, free: 100_000_000_000 }, // /mnt/disk1
    ]);
    assert(
      agg &&
        agg.count === 2 &&
        agg.total === 3_000_000_000_000 &&
        agg.free === 1_500_000_000_000,
      JSON.stringify(agg),
    );
    assert(aggregateMountStats(10, [{ dev: 10, total: 1000, free: 500 }]) === null);
  });

  console.log('\n■ Stack workspaces, Docker settings & Image builds');
  await call('root', 'POST', '/api/users', {
    name: 'viewer2',
    role: 'viewer',
    password: 'Viewer2-Pass-123',
  });
  await call('v2', 'POST', '/api/auth/login', {
    username: 'viewer2',
    password: 'Viewer2-Pass-123',
  });
  await check('Stack workspace supports multi-file creation, file CRUD, compose lock, and traversal defense', async () => {
    const created = await call('root', 'POST', '/api/stacks', {
      name: 'ws-demo',
      composeFile: 'compose.yaml',
      compose: 'services:\n  web:\n    image: nginx:alpine\n',
      env: 'PORT=8080\n',
      files: [{ path: 'conf/nginx.conf', content: 'server { listen 80; }\n' }],
    });
    assert(created.status === 200 && created.data.id === 'ws-demo', `create: ${JSON.stringify(created)}`);

    const list = await call('root', 'GET', '/api/stacks/ws-demo/files');
    assert(list.status === 200 && list.data.composeFile === 'compose.yaml', `list: ${JSON.stringify(list)}`);
    assert(list.data.files.some((f) => f.path === 'compose.yaml' && f.locked), `locked: ${JSON.stringify(list.data.files)}`);
    assert(list.data.files.some((f) => f.path === 'conf/nginx.conf'), `nested: ${JSON.stringify(list.data.files)}`);

    const readConf = await call('root', 'GET', `/api/stacks/ws-demo/file?${q({ path: 'conf/nginx.conf' })}`);
    assert(readConf.status === 200 && readConf.data.content.includes('listen 80'), `readConf: ${JSON.stringify(readConf)}`);

    // Viewer cannot mutate workspace files
    const vWrite = await call('v2', 'PUT', '/api/stacks/ws-demo/file', { path: 'notes.txt', content: 'hi' });
    assert(vWrite.status === 403, `viewer write: ${vWrite.status}`);

    // Path traversal & meta.json blocked
    const trav = await call('root', 'PUT', '/api/stacks/ws-demo/file', { path: '../escape.txt', content: 'x' });
    assert(trav.status === 400, `trav: ${trav.status}`);
    const metaW = await call('root', 'PUT', '/api/stacks/ws-demo/file', { path: 'meta.json', content: '{}' });
    assert(metaW.status === 400, `metaW: ${metaW.status}`);

    // Create, rename, and delete a custom workspace file
    const w1 = await call('root', 'PUT', '/api/stacks/ws-demo/file', { path: 'app.env', content: 'FOO=bar\n' });
    assert(w1.status === 200, `w1: ${JSON.stringify(w1)}`);
    const rn = await call('root', 'POST', '/api/stacks/ws-demo/rename', { oldPath: 'app.env', newPath: 'extra.env' });
    assert(rn.status === 200, `rn: ${JSON.stringify(rn)}`);
    const d1 = await call('root', 'DELETE', `/api/stacks/ws-demo/file?${q({ path: 'extra.env' })}`);
    assert(d1.status === 200, `d1: ${JSON.stringify(d1)}`);

    // Primary compose file cannot be deleted or renamed
    const dLock = await call('root', 'DELETE', `/api/stacks/ws-demo/file?${q({ path: 'compose.yaml' })}`);
    assert(dLock.status === 409, `dLock: ${JSON.stringify(dLock)}`);
    const rLock = await call('root', 'POST', '/api/stacks/ws-demo/rename', { oldPath: 'compose.yaml', newPath: 'other.yaml' });
    assert(rLock.status === 409, `rLock: ${JSON.stringify(rLock)}`);

    // Clean up
    const del = await call('root', 'DELETE', '/api/stacks/ws-demo');
    assert(del.status === 200, `del: ${JSON.stringify(del)}`);
  });

  await check('Docker settings, encrypted GitHub token, prune runner, auto-heal, and diagnostics', async () => {
    const initial = await call('root', 'GET', '/api/docker/settings');
    assert(initial.status === 200 && initial.data.prune.containers.mode === 'stopped', `init: ${JSON.stringify(initial)}`);

    // Viewer cannot save settings or access diagnostics
    const vSave = await call('v2', 'PUT', '/api/docker/settings', { general: { autoInjectEnv: true } });
    assert(vSave.status === 403, `vSave: ${vSave.status}`);
    const vDiag = await call('v2', 'GET', '/api/docker/diagnostics');
    assert(vDiag.status === 403, `vDiag: ${vDiag.status}`);

    // Save settings + GitHub token
    const saved = await call('root', 'PUT', '/api/docker/settings', {
      general: {
        baseServerUrl: 'http://192.168.1.99',
        updateCheckRegistry: 'ghcr',
        autoInjectEnv: true,
      },
      prune: {
        containers: { mode: 'older', olderThan: '48h' },
        images: { mode: 'unused' },
        volumes: { mode: 'anonymous' },
        networks: { mode: 'unused' },
        buildCache: { mode: 'unused' },
      },
      automations: {
        updateWatcher: { enabled: true, cron: '0 */4 * * *', eventDriven: true },
        scheduledPrune: { enabled: true, cron: '0 3 * * 0' },
        autoHeal: { enabled: true, cron: '*/5 * * * *', mode: 'labels', labels: ['autoheal'], cooldownMin: 10 },
        githubToken: 'ghp_testSecretToken9876',
      },
    });
    assert(saved.status === 200, `saved: ${JSON.stringify(saved)}`);
    assert(saved.data.general.baseServerUrl === 'http://192.168.1.99', `baseUrl: ${saved.data.general.baseServerUrl}`);
    assert(saved.data.general.autoInjectEnv === true, 'autoInjectEnv');
    assert(saved.data.prune.containers.mode === 'older' && saved.data.prune.containers.olderThan === '48h', 'prune older');
    assert(saved.data.automations.githubTokenSet === true && saved.data.automations.githubTokenHint === '••••9876', `tok: ${JSON.stringify(saved.data.automations)}`);
    assert(!JSON.stringify(saved.data).includes('ghp_testSecretToken9876'), 'token must never leak in API response');

    // Clear GitHub token & reset baseServerUrl so other tests stay clean
    const cleared = await call('root', 'PUT', '/api/docker/settings', {
      general: { baseServerUrl: '' },
      automations: { clearGithubToken: true },
    });
    assert(cleared.status === 200 && cleared.data.automations.githubTokenSet === false, `cleared: ${JSON.stringify(cleared)}`);

    // Docker registry CRUD, encrypted password, default registry switch, and DOCKER_CONFIG sync
    const addReg = await call('root', 'POST', '/api/docker/registries', {
      name: 'Local Harbor',
      url: 'https://registry.local:5000/',
      username: 'builder',
      password: 'RegSuperSecretPassword42',
      insecure: true,
      setAsDefault: true,
    });
    assert(addReg.status === 200, `addReg: ${JSON.stringify(addReg)}`);
    assert(addReg.data.general.defaultRegistry === 'registry.local:5000', `defReg: ${addReg.data.general.defaultRegistry}`);
    const reg = addReg.data.registries.find((r) => r.url === 'registry.local:5000');
    assert(
      reg && reg.isDefault && reg.passwordSet && reg.passwordHint === '••••rd42',
      `reg: ${JSON.stringify(addReg.data.registries)}`,
    );
    assert(
      !JSON.stringify(addReg.data).includes('RegSuperSecretPassword42'),
      'registry password must never leak in API response',
    );
    const dockerCfgFile = path.join(h.root, 'config', 'docker-config', 'config.json');
    assert(fs.existsSync(dockerCfgFile), 'docker-config/config.json should be synced');
    const dockerCfg = JSON.parse(fs.readFileSync(dockerCfgFile, 'utf8'));
    assert(
      dockerCfg.auths?.['registry.local:5000']?.auth ===
        Buffer.from('builder:RegSuperSecretPassword42').toString('base64'),
      `docker-config auth mismatch: ${JSON.stringify(dockerCfg)}`,
    );

    // Reject invalid registry host
    const badReg = await call('root', 'POST', '/api/docker/registries', { url: '--bad host' });
    assert(badReg.status === 400, `badReg: ${badReg.status}`);

    // Deleting active default registry resets defaultRegistry back to Docker Hub ('')
    const delReg = await call('root', 'DELETE', `/api/docker/registries/${reg.id}`);
    assert(
      delReg.status === 200 &&
        delReg.data.registries.length === 0 &&
        delReg.data.general.defaultRegistry === '',
      `delReg: ${JSON.stringify(delReg.data)}`,
    );

    // Run prune now against mocked Docker socket
    const pruned = await call('root', 'POST', '/api/docker/prune', {});
    assert(
      pruned.status === 200 &&
        pruned.data.containers.deleted === 1 &&
        pruned.data.buildCache.deleted === 1 &&
        pruned.data.reclaimedBytes >= 3_000_000,
      `pruned: ${JSON.stringify(pruned)}`,
    );

    // Run Auto-Heal check
    const healed = await call('root', 'POST', '/api/docker/automations/auto-heal');
    assert(healed.status === 200 && Array.isArray(healed.data.healed), `healed: ${JSON.stringify(healed)}`);

    // Runtime & Docker diagnostics
    const diag = await call('root', 'GET', '/api/docker/diagnostics');
    assert(
      diag.status === 200 &&
        diag.data.runtime.nodeVersion.startsWith('v') &&
        diag.data.memory.heapUsed > 0 &&
        diag.data.docker?.serverVersion === '27.4.1' &&
        diag.data.diskUsage?.images.count === 3,
      `diag: ${JSON.stringify(diag)}`,
    );
  });

  await check('Image builds workspaces, folder browsing, file editor, and input validation', async () => {
    const ws = await call('root', 'GET', '/api/docker/builds/workspaces');
    assert(ws.status === 200 && ws.data.defaultContext === '/builds' && ws.data.rootHasDockerfile);

    // Create a named workspace and edit its Dockerfile
    const created = await call('root', 'POST', '/api/docker/builds/workspaces', { name: 'hello-img' });
    assert(created.status === 200 && created.data.context === '/builds/hello-img');

    const browse = await call('root', 'GET', `/api/docker/builds/browse?${q({ path: '/builds' })}`);
    assert(browse.status === 200 && browse.data.dirs.some((d) => d.name === 'hello-img' && d.hasDockerfile));

    const df = await call(
      'root',
      'GET',
      `/api/docker/builds/file?${q({ context: '/builds/hello-img', path: 'Dockerfile' })}`,
    );
    assert(df.status === 200 && df.data.content.includes('FROM alpine'));

    assert(
      (
        await call('root', 'PUT', '/api/docker/builds/file', {
          context: '/builds/hello-img',
          path: '.dockerignore',
          content: 'node_modules\n.git\n',
        })
      ).status === 200,
    );

    // Validation rejects bad tags, flags, and context escapes
    assert(
      (
        await call('root', 'POST', '/api/docker/builds/start', {
          source: 'workspace',
          context: '/etc',
          tags: 'demo:latest',
        })
      ).status === 400,
    );
    assert(
      (
        await call('root', 'POST', '/api/docker/builds/start', {
          source: 'workspace',
          context: '/builds/hello-img',
          tags: '--bad-flag',
        })
      ).status === 400,
    );
    assert(
      (
        await call('root', 'POST', '/api/docker/builds/start', {
          source: 'workspace',
          context: '/builds/hello-img',
          tags: 'demo:latest',
          platforms: 'not-a-platform',
        })
      ).status === 400,
    );

    const hist = await call('root', 'GET', '/api/docker/builds/history');
    assert(hist.status === 200 && Array.isArray(hist.data));
  });

  await check('Security regressions: CONFIG_DIR guard, password cap, encrypted 2FA, session revocation', async () => {
    // CONFIG_DIR path protection helper (direct + child)
    const cfgDir = path.join(h.root, 'config');
    assert(
      (await isProtectedConfigPath(serverConfig.configDir)) === true,
      'exact CONFIG_DIR must be protected',
    );
    assert(
      (await isProtectedConfigPath(path.join(serverConfig.configDir, '.ssh-master.key'))) === true,
      'child inside CONFIG_DIR must be protected',
    );
    assert(
      (await isProtectedConfigPath(path.join(h.root, 'mnt', 'user', 'docs'))) === false,
      'unrelated mnt path must not be blocked',
    );

    // Symlink inside /mnt pointing into CONFIG_DIR must be rejected by File Manager
    fs.mkdirSync(path.join(mnt, 'user', 'docs'), { recursive: true });
    const cfgLink = path.join(mnt, 'user', 'docs', 'cfg-escape');
    if (trySymlink(cfgDir, cfgLink)) {
      try {
        const res = await call('root', 'GET', `/api/files/list?${q({ root: 'shares', path: 'docs/cfg-escape' })}`);
        assert(res.status === 400 || res.status === 403, `expected 400/403 on CONFIG_DIR symlink, got ${res.status}`);
      } finally {
        try { fs.unlinkSync(cfgLink); } catch { /* ignore */ }
      }
    }

    // Oversized password (>256 bytes) rejected cleanly & fast
    const bigPw = 'A'.repeat(300) + '1!';
    const t0 = Date.now();
    const bigRes = await call(
      'anon',
      'POST',
      '/api/auth/login',
      { username: 'root', password: bigPw },
      { headers: { 'x-forwarded-for': '100.64.0.105' } },
    );
    assert(bigRes.status === 400 || bigRes.status === 401, `oversized pw status: ${bigRes.status}`);
    assert(Date.now() - t0 < 2000, 'oversized password should be rejected without CPU hang');

    // Create dedicated test user to verify encrypted 2FA secretEnc + self-password-change session revocation
    const created = await call('root', 'POST', '/api/users', {
      name: 'secuser',
      role: 'viewer',
      password: 'SecUserPass123!',
    });
    assert(created.status === 200, `create secuser: ${JSON.stringify(created)}`);
    const secId = created.data.id;

    // Sign in on two separate sessions
    const l1 = await call(
      'sec1',
      'POST',
      '/api/auth/login',
      { username: 'secuser', password: 'SecUserPass123!' },
      { headers: { 'x-forwarded-for': '100.64.0.106' } },
    );
    assert(l1.status === 200, `sec1 login: ${JSON.stringify(l1)}`);
    const l2 = await call(
      'sec2',
      'POST',
      '/api/auth/login',
      { username: 'secuser', password: 'SecUserPass123!' },
      { headers: { 'x-forwarded-for': '100.64.0.107' } },
    );
    assert(l2.status === 200, `sec2 login: ${JSON.stringify(l2)}`);

    // Enrol 2FA and verify twofactor.json stores secretEnc (no plaintext secret)
    const setup = await call('sec1', 'POST', '/api/auth/2fa/setup');
    assert(setup.status === 200 && setup.data.secret, '2fa setup');
    const code = totp(setup.data.secret.replace(/\s/g, ''));
    const enabled = await call('sec1', 'POST', '/api/auth/2fa/enable', { code });
    assert(enabled.status === 200 && Array.isArray(enabled.data.recoveryCodes), `2fa enable: ${JSON.stringify(enabled)}`);
    const tfaJson = JSON.parse(fs.readFileSync(path.join(cfgDir, 'twofactor.json'), 'utf8'));
    const rec = Object.values(tfaJson).find((r) => r && r.secretEnc);
    assert(Boolean(rec && rec.secretEnc && !rec.secret), `twofactor.json must encrypt secrets: ${JSON.stringify(tfaJson)}`);
    // Disable 2FA using recovery code (TOTP code is replay-protected within the same 30s window)
    const dis = await call(
      'sec1',
      'POST',
      '/api/auth/2fa/disable',
      { code: enabled.data.recoveryCodes[0] },
      { headers: { 'x-forwarded-for': '100.64.0.106' } },
    );
    assert(dis.status === 200, `2fa disable: ${JSON.stringify(dis)}`);

    // Re-open sec2 and change password via sec1 -> sec2 must be revoked while sec1 survives
    const l2b = await call(
      'sec2',
      'POST',
      '/api/auth/login',
      { username: 'secuser', password: 'SecUserPass123!' },
      { headers: { 'x-forwarded-for': '100.64.0.107' } },
    );
    assert(l2b.status === 200, `sec2 relogin: ${JSON.stringify(l2b)}`);
    const chg = await call(
      'sec1',
      'POST',
      '/api/auth/password',
      {
        current: 'SecUserPass123!',
        next: 'SecUserPass456!',
      },
      { headers: { 'x-forwarded-for': '100.64.0.106' } },
    );
    assert(chg.status === 200, `change password: ${JSON.stringify(chg)}`);
    assert((await call('sec1', 'GET', '/api/auth/status')).data.session?.name === 'secuser', 'current session must remain active');
    assert((await call('sec2', 'GET', '/api/auth/status')).data.session === null, 'other session must be revoked on password change');

    // Verify viewer secret redaction across stacks, stack files, variables
    const st = await call('root', 'POST', '/api/stacks', {
      name: 'secret-check-stack',
      compose: 'services:\n  app:\n    image: alpine:latest\n',
      env: 'TZ=UTC\nDB_PASSWORD=TopSecretStackVal999\n',
    });
    assert(st.status === 200, `create stack: ${JSON.stringify(st)}`);
    const vStack = await call('sec1', 'GET', '/api/stacks/secret-check-stack');
    assert(
      vStack.status === 200 &&
        vStack.data.envRedacted === true &&
        !String(vStack.data.env ?? '').includes('TopSecretStackVal999') &&
        String(vStack.data.env ?? '').includes('DB_PASSWORD=[redacted]'),
      `viewer stack env leaked: ${JSON.stringify(vStack.data)}`,
    );
    const vEnvFile = await call('sec1', 'GET', `/api/stacks/secret-check-stack/file?${q({ path: '.env' })}`);
    assert(
      vEnvFile.status === 200 &&
        vEnvFile.data.redacted === true &&
        !String(vEnvFile.data.content ?? '').includes('TopSecretStackVal999'),
      `viewer .env file leaked: ${JSON.stringify(vEnvFile.data)}`,
    );
    const aStack = await call('root', 'GET', '/api/stacks/secret-check-stack');
    assert(
      aStack.status === 200 && String(aStack.data.env ?? '').includes('TopSecretStackVal999'),
      'admin should see unredacted .env',
    );
    await call('root', 'DELETE', '/api/stacks/secret-check-stack');

    // Variables: reserved keys blocked, viewer receives redacted values
    assert((await call('root', 'PUT', '/api/variables/LD_PRELOAD', { value: '/tmp/evil.so' })).status === 400);
    assert((await call('root', 'PUT', '/api/variables/PATH', { value: '/tmp' })).status === 400);
    assert((await call('root', 'PUT', '/api/variables/__proto__', { value: 'polluted' })).status === 400);
    assert((await call('root', 'PUT', '/api/variables/APP_SECRET_KEY', { value: 'VarSecret777' })).status === 200);
    const vVars = await call('sec1', 'GET', '/api/variables');
    assert(
      vVars.status === 200 && !JSON.stringify(vVars.data).includes('VarSecret777'),
      `viewer variables leaked secret: ${JSON.stringify(vVars.data)}`,
    );
    await call('root', 'DELETE', '/api/variables/APP_SECRET_KEY');

    // Verify redactDotEnv helper masks values while keeping keys
    const red = redactDotEnv('TZ=UTC\nAPI_TOKEN=abc123\nexport SECRET_KEY=xyz789\n');
    assert(
      !red.includes('abc123') &&
        !red.includes('xyz789') &&
        red.includes('API_TOKEN=[redacted]') &&
        red.includes('export SECRET_KEY=[redacted]'),
      `redactDotEnv unexpected: ${red}`,
    );

    // Cleanup secuser
    await call('root', 'DELETE', `/api/users/${secId}`);
  });

  await check('Security regressions: share suffix-Range count, zip headers+HEAD, dangling symlink, cron & cred isolation', async () => {
    const regFile = path.join(mnt, 'user', 'docs', 'reg-range.txt');
    fs.mkdirSync(path.dirname(regFile), { recursive: true });
    fs.writeFileSync(regFile, 'hello range security test\n');
    try {
      // Create a 1-download file share and download using suffix Range: bytes=-999999
      const shFile = await call('root', 'POST', '/api/files/shares', {
        root: 'shares',
        path: 'docs/reg-range.txt',
        maxDownloads: 1,
      });
      assert(shFile.status === 200 && shFile.data.id, `create file share: ${JSON.stringify(shFile)}`);
      const dl1 = await fetch(`${h.base}/api/public/shares/${shFile.data.id}/download`, {
        headers: { range: 'bytes=-999999' },
      });
      assert(dl1.status === 200 || dl1.status === 206, `suffix range dl1: ${dl1.status}`);
      await dl1.arrayBuffer();
      const dl2 = await fetch(`${h.base}/api/public/shares/${shFile.data.id}/download`);
      assert(dl2.status === 410, `second download after suffix-Range must hit 410 limit, got ${dl2.status}`);
      await call('root', 'DELETE', `/api/files/shares/${shFile.data.id}`);

      // Folder ZIP share emits security headers & supports HEAD
      const shDir = await call('root', 'POST', '/api/files/shares', {
        root: 'shares',
        path: 'docs',
      });
      assert(shDir.status === 200 && shDir.data.id, `create dir share: ${JSON.stringify(shDir)}`);
      const headZip = await fetch(`${h.base}/api/public/shares/${shDir.data.id}/download`, {
        method: 'HEAD',
      });
      assert(
        headZip.status === 200 &&
          headZip.headers.get('x-content-type-options') === 'nosniff' &&
          (headZip.headers.get('content-security-policy') || '').includes('sandbox') &&
          (headZip.headers.get('content-disposition') || '').includes('attachment') &&
          (await headZip.arrayBuffer()).byteLength === 0,
        `HEAD folder zip headers mismatch: ${headZip.status}`,
      );
      await call('root', 'DELETE', `/api/files/shares/${shDir.data.id}`);
    } finally {
      try { fs.unlinkSync(regFile); } catch { /* ignore */ }
    }

    // Dangling symlink write in build workspace rejected
    const outsideTarget = path.join(h.root, 'dangling-escape-out.txt');
    const danglingLink = path.join(h.root, 'config', 'builds', 'hello-img', 'escape.txt');
    if (trySymlink(outsideTarget, danglingLink)) {
      try {
        const w = await call('root', 'PUT', '/api/docker/builds/file', {
          context: '/builds/hello-img',
          path: 'escape.txt',
          content: 'pwned',
        });
        assert(w.status === 400, `dangling symlink write should be 400, got ${w.status}`);
        assert(!fs.existsSync(outsideTarget), 'outside target must never be created');
      } finally {
        try { fs.unlinkSync(danglingLink); } catch { /* ignore */ }
      }
    }

    // Invalid cron rejected by PUT /api/tools/settings
    const badCron = await call('root', 'PUT', '/api/tools/settings', {
      share: { moverSchedule: 'invalid cron; id' },
    });
    assert(badCron.status === 400, `invalid moverSchedule should be 400, got ${badCron.status}`);

    // Registry test does NOT leak saved password to an overridden attacker URL
    let capturedAuth = null;
    const trapSrv = http.createServer((req, res) => {
      capturedAuth = req.headers.authorization || null;
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end('{"errors":[]}');
    });
    await new Promise((r) => trapSrv.listen(0, '127.0.0.1', r));
    const trapPort = trapSrv.address().port;
    try {
      const addReg = await call('root', 'POST', '/api/docker/registries', {
        name: 'Saved Reg',
        url: 'registry.safe.local:5000',
        username: 'secretuser',
        password: 'SavedRegPassword999',
        insecure: true,
      });
      assert(addReg.status === 200, `addReg: ${JSON.stringify(addReg)}`);
      const regId = addReg.data.registries.find((r) => r.url === 'registry.safe.local:5000').id;
      await call('root', 'POST', '/api/docker/registries/test', {
        id: regId,
        url: `127.0.0.1:${trapPort}`,
        username: 'secretuser',
        insecure: true,
      });
      const decodedAuth = capturedAuth?.startsWith('Basic ')
        ? Buffer.from(capturedAuth.slice(6), 'base64').toString('utf8')
        : String(capturedAuth ?? '');
      assert(
        !decodedAuth.includes('SavedRegPassword999'),
        `saved registry password leaked to overridden URL: ${decodedAuth}`,
      );
      await call('root', 'DELETE', `/api/docker/registries/${regId}`);
    } finally {
      trapSrv.close();
    }
  });
} finally {
  await h.stop();
}

const bad = results.filter(([, ok]) => !ok).length;
console.log(`\n${results.length - bad}/${results.length} API checks passed`);
process.exit(bad ? 1 : 0);
