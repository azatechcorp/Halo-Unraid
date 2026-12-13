// Central runtime configuration resolved from environment variables.
// Non-empty fallbacks ensure blank template variables (e.g. STATIC_DIR="") never resolve to process.cwd().
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const env = process.env;

const str = (v, fallback) => {
  const s = typeof v === 'string' ? v.trim() : '';
  return s || fallback;
};

const optStr = (v, fallback = '') => (v === undefined ? fallback : String(v).trim());

const bool = (v, fallback = false) => {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s) return fallback;
  return /^(1|true|yes|on)$/i.test(s);
};

const posInt = (v, fallback, min = 1) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback;
};

function parseFileRoots(raw) {
  const spec = str(raw, 'Shares=/mnt/user,All storage=/mnt');
  const out = [];
  for (const item of spec.split(',')) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) {
      const name = trimmed.slice(0, eq).trim();
      const target = trimmed.slice(eq + 1).trim();
      if (name && target) out.push({ name, path: path.resolve(target) });
    } else {
      out.push({ name: path.basename(trimmed) || trimmed, path: path.resolve(trimmed) });
    }
  }
  return out.length
    ? out
    : [
        { name: 'Shares', path: path.resolve('/mnt/user') },
        { name: 'All storage', path: path.resolve('/mnt') },
      ];
}

function parseBackupRoots(raw) {
  const spec = str(raw, '/mnt');
  const list = spec
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => path.resolve(s));
  return list.length ? list : [path.resolve('/mnt')];
}

function resolveBuildsDir(configDir) {
  const explicit = optStr(env.BUILDS_DIR);
  if (explicit) return path.resolve(explicit);
  if (process.platform !== 'win32') {
    try {
      if (fs.statSync('/builds').isDirectory()) return '/builds';
    } catch {
      // Not mounted — fall back to <CONFIG_DIR>/builds
    }
  }
  return path.join(configDir, 'builds');
}

const resolvedConfigDir = path.resolve(str(env.CONFIG_DIR, '/config'));

export const config = {
  port: posInt(env.PORT, 8080, 1),
  host: str(env.HOST, '0.0.0.0'),
  staticDir: path.resolve(str(env.STATIC_DIR, path.join(rootDir, 'dist'))),
  configDir: resolvedConfigDir,
  buildsDir: resolveBuildsDir(resolvedConfigDir),
  hostProc: str(env.HOST_PROC, '/host/proc'),
  hostSys: str(env.HOST_SYS, '/host/sys'),
  emhttpDir: str(env.EMHTTP_DIR, '/host/emhttp'),
  bootConfig: str(env.BOOT_CONFIG, '/host/boot-config'),
  syslogFile: str(env.SYSLOG_FILE, '/host/log/syslog'),
  libvirtDir: str(env.LIBVIRT_DIR, '/host/libvirt/qemu'),
  unraidVersionFile: str(env.UNRAID_VERSION_FILE, '/host/unraid-version'),
  notifyDir: str(env.NOTIFY_DIR, '/host/notifications/unread'),
  dockerSocket: str(env.DOCKER_SOCKET, '/var/run/docker.sock'),
  emhttpdSocket: str(env.EMHTTPD_SOCKET, '/var/run/emhttpd.socket'),
  unraidUrl: optStr(env.UNRAID_URL).replace(/\/+$/, ''),
  unraidApiKey: optStr(env.UNRAID_API_KEY),
  unraidTlsVerify: bool(env.UNRAID_TLS_VERIFY, false),
  apcupsd: optStr(env.APCUPSD),
  allowUnraidLogin: bool(env.HALO_UNRAID_LOGIN, true),
  seedAdminUser: optStr(env.HALO_ADMIN_USER).toLowerCase(),
  seedAdminPassword: optStr(env.HALO_ADMIN_PASSWORD),
  sessionDays: posInt(env.HALO_SESSION_DAYS, 30, 1),
  secureCookies: bool(env.HALO_SECURE_COOKIES, false),
  trustProxy: bool(env.TRUST_PROXY, false),
  trustedProxyHops: posInt(env.TRUSTED_PROXY_HOPS, 1, 1),
  fileRoots: parseFileRoots(env.FILE_ROOTS),
  fileOwner: optStr(env.FILE_OWNER, '99:100'),
  mntBase: path.resolve(str(env.MNT_BASE, '/mnt')),
  notifyIntervalMs: posInt(env.NOTIFY_INTERVAL_MS, 30_000, 1000),
  backupRoots: parseBackupRoots(env.BACKUP_ROOTS),
  appstoreFeedUrl: optStr(env.APPSTORE_FEED_URL),
  nvidiaSmi: str(env.NVIDIA_SMI_BIN, 'nvidia-smi'),
  sampleMs: posInt(env.SAMPLE_MS, 3000, 250),
  gpuSampleMs: posInt(env.GPU_SAMPLE_MS, 30_000, 5000),
};

export const p = {
  conf: (...segs) => path.join(config.configDir, ...segs),
  proc: (...segs) => path.join(config.hostProc, ...segs),
  sys: (...segs) => path.join(config.hostSys, ...segs),
  emhttp: (...segs) => path.join(config.emhttpDir, ...segs),
  boot: (...segs) => path.join(config.bootConfig, ...segs),
};
