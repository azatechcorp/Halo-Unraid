// Mount, socket, and API readiness checks with actionable Unraid setup instructions.
import { config, p } from './config.mjs';
import { exists } from './util.mjs';
import { gqlDiagnostics, gqlStatus, query } from './unraid.mjs';
import { dockerSocketAvailable } from './docker.mjs';
import { readApcupsd } from './host.mjs';
import { authStatus } from './auth.mjs';
import { inspectLibvirtDir } from './vms.mjs';

export async function diagnostics() {
  const checks = [];
  const add = (key, label, ok, detail, fix) => {
    checks.push({ key, label, ok, detail, fix: ok ? null : fix });
  };

  let apiDetail = 'Not configured';
  let apiOk = false;
  if (gqlStatus.configured) {
    try {
      const d = await query('ping', { online: 1, info: { os: { hostname: 1 } } });
      apiOk = true;
      apiDetail = `Connected to ${config.unraidUrl}${d.info?.os?.hostname ? ` (${d.info.os.hostname})` : ''}`;
    } catch (err) {
      apiDetail = err.message;
    }
  }
  add(
    'api',
    'unRAID API',
    apiOk,
    apiDetail,
    'Set UNRAID_URL (e.g. http://192.168.1.10) and UNRAID_API_KEY. Create the key in unRAID: Settings → Management Access → API Keys (admin role for control). On unRAID < 7.2 install the Unraid Connect plugin.',
  );

  const hasProc = exists(p.proc('stat'));
  const hasSys = exists(p.sys('class'));
  const hasEmhttp = exists(p.emhttp('disks.ini'));
  const hasBoot = exists(p.boot('parity-checks.log')) || exists(p.boot('shadow'));
  const hasSyslog = exists(config.syslogFile);
  const hasDocker = dockerSocketAvailable();
  const hasEmhttpd = exists(config.emhttpdSocket);

  add(
    'proc',
    'Host metrics (/proc)',
    hasProc,
    hasProc ? config.hostProc : `${config.hostProc} not mounted`,
    'Add path: container /host/proc → host /proc (read-only).',
  );
  add(
    'sys',
    'Sensors & NICs (/sys)',
    hasSys,
    hasSys ? config.hostSys : `${config.hostSys} not mounted`,
    'Add path: container /host/sys → host /sys (read-only).',
  );
  add(
    'emhttp',
    'Array & disks (emhttp)',
    hasEmhttp,
    hasEmhttp ? config.emhttpDir : `${config.emhttpDir}/disks.ini not found`,
    'Add path: container /host/emhttp → host /var/local/emhttp (read-only).',
  );
  add(
    'boot',
    'Parity history & root login (/boot/config)',
    hasBoot,
    hasBoot ? config.bootConfig : `${config.bootConfig} not mounted`,
    'Add path: container /host/boot-config → host /boot/config (read-only).',
  );
  add(
    'syslog',
    'System log',
    hasSyslog,
    hasSyslog ? config.syslogFile : `${config.syslogFile} not found`,
    'Add path: container /host/log → host /var/log (read-only).',
  );
  add(
    'docker',
    'Docker socket',
    hasDocker,
    hasDocker ? config.dockerSocket : 'Not mounted — using the unRAID API (no CPU/RAM stats, logs or updates)',
    'Add path: container /var/run/docker.sock → host /var/run/docker.sock.',
  );
  add(
    'emhttpd',
    'emhttpd socket (disk spin up/down)',
    hasEmhttpd,
    hasEmhttpd ? config.emhttpdSocket : 'Not mounted — spin controls hidden',
    'Add path: container /var/run/emhttpd.socket → host /var/run/emhttpd.socket.',
  );

  const lv = await inspectLibvirtDir();
  let apiHasVms = false;
  if (apiOk && lv.exists && lv.xmlCount === 0) {
    try {
      const vd = await query('vmsCheck', { vms: { domains: { id: 1 }, domain: { id: 1 } } });
      apiHasVms = (vd.vms?.domains ?? vd.vms?.domain ?? []).length > 0;
    } catch {
      // Ignore probe failures
    }
  }
  const lvOk = lv.xmlCount > 0 || (lv.exists && !lv.error && !apiHasVms);
  const lvDetail =
    lv.xmlCount > 0
      ? `${lv.dir} (${lv.xmlCount} VM ${lv.xmlCount === 1 ? 'definition' : 'definitions'})`
      : lv.error
        ? `${lv.dir} unreadable (${lv.error})`
        : lv.exists && apiHasVms
          ? `${lv.dir} is empty while unRAID has VMs — libvirt.img was likely mounted after Halo started (running VMs fall back to /proc)`
          : lv.exists
            ? `${lv.dir} (no VM definitions yet)`
            : 'Not mounted — stopped VMs show name and state only (running VMs fall back to /proc)';

  add(
    'libvirt',
    'VM details (libvirt XML)',
    lvOk,
    lvDetail,
    'Mount /etc/libvirt/qemu:/host/libvirt/qemu:ro and restart Halo after unRAID VM Manager is running.',
  );

  if (config.apcupsd) {
    let ok = false;
    let detail = '';
    try {
      const ups = await readApcupsd(config.apcupsd);
      ok = true;
      detail = `${ups.model} · ${ups.status}`;
    } catch (err) {
      detail = err.message;
    }
    add(
      'ups',
      'UPS (apcupsd)',
      ok,
      detail,
      'In unRAID: Settings → UPS Settings → enable "Network server" (NIS), then set APCUPSD=<server-ip>:3551.',
    );
  } else {
    add(
      'ups',
      'UPS (apcupsd)',
      false,
      'Not configured',
      'Optional: set APCUPSD=<server-ip>:3551 and enable the NIS network server in unRAID UPS settings.',
    );
  }

  add(
    'backups',
    'Backup roots',
    config.backupRoots.every((r) => exists(r)),
    config.backupRoots.join(', '),
    'Add path: container /mnt → host /mnt (read/write) so backups can read shares and write snapshots.',
  );

  const auth = await authStatus();
  add(
    'login',
    'Sign in with unRAID root',
    auth.unraidLogin,
    auth.unraidLogin
      ? 'Enabled'
      : auth.unraidLoginUnsupported
        ? 'Password hash format not supported — use Halo accounts'
        : 'Unavailable (mount /boot/config) — use Halo accounts',
    'Mount /boot/config read-only, or create Halo accounts under Users.',
  );

  return { checks, api: gqlDiagnostics(), dataDir: config.configDir };
}
