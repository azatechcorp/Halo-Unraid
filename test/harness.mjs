// Launches the simulated Unraid host + the real Halo backend server against an isolated temp directory.
import { spawn } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildFixtures } from './fixtures.mjs';
import { createFakeUnraid } from './fake-unraid.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
let runSeq = 0;

function ensureStaticDir(candidate, fallbackRoot) {
  if (fs.existsSync(path.join(candidate, 'index.html'))) return candidate;
  const stub = path.join(fallbackRoot, 'static-stub');
  fs.mkdirSync(path.join(stub, 'assets'), { recursive: true });
  fs.writeFileSync(
    path.join(stub, 'index.html'),
    `<!doctype html><html lang="en"><head><meta charset="utf-8"/><title>Halo</title><script>window.__haloBoot=1;</script></head><body><div id="root"></div><script type="module" src="/assets/index-stub.js"></script></body></html>\n`,
  );
  fs.writeFileSync(
    path.join(stub, 'assets', 'index-stub.js'),
    `// Halo static bundle stub for standalone API tests\nexport const version = "1.0.0";\n${'// padding '.repeat(240)}\n`,
  );
  return stub;
}

/**
 * mode "full": all host mounts + sockets + Unraid API.
 * mode "api": only the Unraid GraphQL API (no host mounts/sockets) + seeded admin.
 * mode "firstrun": no host mounts, no seeded admin (exercises first-run setup flow).
 */
export async function startAll({
  mode = 'full',
  port = 18080,
  gqlPort = 18181,
  upsPort = 13551,
  staticDir,
  keepTemp = false,
} = {}) {
  const seq = ++runSeq;
  const tag = `${mode}-${process.pid}-${seq}`;
  const root = buildFixtures(path.join(os.tmpdir(), `halo-test-${tag}`));
  const isWin = process.platform === 'win32';
  const sock = (name) =>
    isWin ? `\\\\?\\pipe\\halo-test-${tag}-${name}` : path.join(root, `${name}.sock`);

  const fake = createFakeUnraid(root);
  await fake.start({
    gqlPort,
    dockerSocket: sock('docker'),
    emhttpdSocket: sock('emhttpd'),
    upsPort,
  });

  const none = path.join(root, 'missing');
  const resolvedStatic = ensureStaticDir(staticDir ?? path.join(here, '..', 'dist'), root);

  const env = {
    ...process.env,
    PATH:
      mode === 'full'
        ? `${path.join(root, 'bin')}${path.delimiter}${process.env.PATH}`
        : process.env.PATH,
    PORT: String(port),
    HOST: '127.0.0.1',
    CONFIG_DIR: path.join(root, 'config'),
    BUILDS_DIR: path.join(root, 'config', 'builds'),
    STATIC_DIR: resolvedStatic,
    UNRAID_URL: `http://127.0.0.1:${gqlPort}`,
    UNRAID_API_KEY: 'test-key',
    SAMPLE_MS: '1000',
    HOST_PROC:
      mode === 'full' ? (fs.existsSync('/proc/stat') ? '/proc' : path.join(root, 'proc')) : none,
    HOST_SYS: mode === 'full' ? path.join(root, 'sys') : none,
    EMHTTP_DIR: mode === 'full' ? path.join(root, 'emhttp') : none,
    BOOT_CONFIG: mode === 'full' ? path.join(root, 'boot-config') : none,
    SYSLOG_FILE: mode === 'full' ? path.join(root, 'log', 'syslog') : path.join(none, 'syslog'),
    LIBVIRT_DIR: mode === 'full' ? path.join(root, 'libvirt', 'qemu') : none,
    DOCKER_SOCKET: mode === 'full' ? sock('docker') : path.join(none, 'docker.sock'),
    EMHTTPD_SOCKET: mode === 'full' ? sock('emhttpd') : path.join(none, 'e.sock'),
    APCUPSD: mode === 'full' ? `127.0.0.1:${upsPort}` : '',
    BACKUP_ROOTS: path.join(root, 'mnt'),
    FILE_ROOTS: `Shares=${path.join(root, 'mnt/user')},All storage=${path.join(root, 'mnt')}`,
    NOTIFY_INTERVAL_MS: '1000',
    FILE_OWNER: '',
    MNT_BASE: path.join(root, 'mnt'),
    HALO_ADMIN_USER: mode === 'api' ? 'admin' : '',
    HALO_ADMIN_PASSWORD: mode === 'api' ? 'Admin-Pass-123' : '',
    APPSTORE_FEED_URL:
      process.env.APPSTORE_FEED_URL ?? `http://127.0.0.1:${gqlPort}/applicationFeed.json`,
    ...(mode === 'full' && isWin
      ? { NVIDIA_SMI_BIN: path.join(root, 'bin', 'nvidia-smi.mjs') }
      : {}),
  };

  const logFile = path.join(root, 'server.log');
  const outFd = fs.openSync(logFile, 'w');
  const proc = spawn(process.execPath, [path.join(here, '..', 'server', 'index.mjs')], {
    env,
    stdio: ['ignore', outFd, outFd],
  });

  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`${base}/healthz`);
      if (res.ok) {
        ready = true;
        break;
      }
    } catch {
      // Server still booting
    }
    if (proc.exitCode !== null) {
      try {
        fs.closeSync(outFd);
      } catch {
        // Ignore
      }
      const logs = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
      await fake.stop();
      throw new Error(`Halo server exited early (${proc.exitCode}):\n${logs}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  if (!ready) {
    const logs = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
    proc.kill('SIGTERM');
    await fake.stop();
    throw new Error(`Halo server did not become healthy at ${base}/healthz:\n${logs}`);
  }

  return {
    root,
    base,
    fake,
    logFile,
    staticDir: resolvedStatic,
    dockerSocket: env.DOCKER_SOCKET,
    async stop() {
      await new Promise((resolve) => {
        if (proc.exitCode !== null) return resolve();
        const timer = setTimeout(() => {
          try {
            proc.kill('SIGKILL');
          } catch {
            // Already exited
          }
          resolve();
        }, 2500);
        proc.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
        try {
          proc.kill('SIGTERM');
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
      try {
        fs.closeSync(outFd);
      } catch {
        // Already closed
      }
      await fake.stop();
      if (!keepTemp) {
        try {
          fs.rmSync(root, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup on Windows if AV briefly holds a handle
        }
      }
    },
  };
}
