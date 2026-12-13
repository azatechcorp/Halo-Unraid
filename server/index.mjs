// Halo HTTP + WebSocket entry point: routes all /api/* endpoints, enforces RBAC,
// X-Halo CSRF & Sec-Fetch-Site protection, strict 2FA enrolment gating, SHA-256/nonce CSP
// (zero 'unsafe-inline' scripts), pre-compressed Brotli/Gzip static assets, and graceful shutdown.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { config } from './config.mjs';
import {
  BASE_SEC_HEADERS,
  HttpError,
  buildCsp,
  clientIp,
  flushWrites,
  log,
  num,
  readBody,
  safeDecode,
  sendJson,
  viaHttps,
  withHsts,
} from './util.mjs';
import * as auth from './auth.mjs';
import { getSystem, startSampler } from './host.mjs';
import {
  acknowledgeDisk,
  clearDiskAck,
  getArray,
  getShares,
  getUnraidUsers,
  parityCheck,
  readDiskSmartRaw,
  setArrayState,
  spinDisk,
} from './emhttp.mjs';
import {
  checkUpdates,
  containerAction,
  containerLogs,
  createContainer,
  deleteContainer,
  getActivity,
  getJob,
  inspectContainer,
  listContainers,
  onDockerMutation,
  startActivityPoller,
  startDockerSampler,
  startImagePull,
  startUpdate,
  startUpdateChecks,
} from './docker.mjs';
import * as resources from './resources.mjs';
import { createExec, handleUpgrade as handleConsoleUpgrade, resizeExec } from './console.mjs';
import * as ssh from './ssh.mjs';
import * as tools from './tools.mjs';
import * as stacks from './stacks.mjs';
import * as appstore from './appstore.mjs';
import * as autoupdate from './autoupdate.mjs';
import * as dockerSettings from './docker-settings.mjs';
import * as builds from './builds.mjs';
import * as zfs from './zfs.mjs';
import { listVms, vmAction } from './vms.mjs';
import {
  cancelBackup,
  deleteBackup,
  initBackups,
  listBackups,
  listSnapshots,
  onBackupEvent,
  restoreSnapshot,
  runJob,
  saveBackup,
  setEnabled,
} from './backups.mjs';
import { getLogs, listAlerts, markAlerts } from './logs.mjs';
import { diagnostics } from './diagnostics.mjs';
import * as files from './files.mjs';
import { audit, flushAudit, readAudit } from './audit.mjs';
import { getPrefs, setPrefs } from './prefs.mjs';
import {
  deleteChannel,
  event,
  getNotify,
  initNotify,
  saveChannel,
  setRules,
  suppress,
  testChannel,
} from './notify.mjs';

onDockerMutation(resources.invalidateUsageIndex);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

const events = [];
let eventSeq = 0;
onBackupEvent((e) => {
  events.push({ ...e, seq: ++eventSeq, at: Date.now() });
  if (events.length > 50) events.shift();
});

/* ----------------------------------------------------------------- Routing */
const routes = [];
const staticRoutes = new Map();
const routesByMethod = new Map();

function route(method, pattern, role, handler, opts = {}) {
  const keys = [];
  const re = new RegExp(
    `^${pattern.replace(/:(\w+)/g, (_m, k) => {
      keys.push(k);
      return '([^/]+)';
    })}$`,
  );
  const entry = { method, pattern, re, keys, role, handler, ...opts };
  routes.push(entry);
  if (keys.length === 0) {
    staticRoutes.set(`${method} ${pattern}`, entry);
  } else {
    let list = routesByMethod.get(method);
    if (!list) {
      list = [];
      routesByMethod.set(method, list);
    }
    list.push(entry);
  }
}

const requestMeta = (req, ip) => ({
  ip,
  ua: req.headers['user-agent'] ?? '',
  secure: viaHttps(req),
});

const applyAuthCookie = (res, result) => {
  if (result.cookie) res.setHeader('set-cookie', result.cookie);
  return result.session ?? result;
};

const notifySources = {
  system: () => getSystem({ background: true }),
  array: getArray,
  containers: () => listContainers({ background: true }),
  vms: listVms,
  alerts: listAlerts,
  backups: listBackups,
};

/* ------------------------- Auth, Security & Preferences ------------------ */
route('GET', '/api/auth/status', null, async ({ req, res, session }) => {
  if (!session && auth.hasSessionCookie(req)) {
    res.setHeader('set-cookie', auth.clearCookie(viaHttps(req)));
  }
  return { ...(await auth.authStatus()), session: session ? auth.publicSession(session) : null };
});

route(
  'POST',
  '/api/auth/login',
  null,
  async ({ body, ip, res, req }) => {
    const r = await auth.login(ip, body.username, body.password, Boolean(body.remember), requestMeta(req, ip));
    if (r.twoFactor) return { twoFactor: true, ticket: r.twoFactor.ticket };
    await auth.revokeCookieToken(req);
    event('newSignIn', {
      title: `New sign-in: ${r.session.name}`,
      message: `From ${ip} · ${String(req.headers['user-agent'] ?? '').slice(0, 80)}`,
      severity: 'warning',
    });
    return applyAuthCookie(res, r);
  },
  { label: 'Sign in' },
);

route(
  'POST',
  '/api/auth/2fa/verify',
  null,
  async ({ body, ip, res, req }) => {
    const r = await auth.verifyLoginTicket(ip, body.ticket, body.code, requestMeta(req, ip));
    await auth.revokeCookieToken(req);
    event('newSignIn', {
      title: `New sign-in: ${r.session.name}`,
      message: `From ${ip} with two-factor${r.usedRecovery ? ' (recovery code used)' : ''}`,
      severity: r.usedRecovery ? 'critical' : 'warning',
    });
    return {
      ...applyAuthCookie(res, r),
      usedRecovery: r.usedRecovery,
      recoveryLeft: r.recoveryLeft,
    };
  },
  { label: 'Sign in (two-factor)' },
);

route(
  'POST',
  '/api/auth/setup',
  null,
  async ({ body, ip, res, req }) => {
    const r = await auth.setupAdmin(ip, body, requestMeta(req, ip));
    await auth.revokeCookieToken(req);
    return applyAuthCookie(res, r);
  },
  { label: 'Create first admin' },
);

route(
  'POST',
  '/api/auth/logout',
  null,
  async ({ req, res, session }) => {
    res.setHeader('set-cookie', await auth.logout(req, viaHttps(req)));
    return { ok: true, _hadSession: Boolean(session) };
  },
  { label: 'Sign out', auditOnlyWithSession: true },
);

route(
  'POST',
  '/api/auth/password',
  'viewer',
  async ({ session, body, ip }) => {
    await auth.changeOwnPassword(session, body.current, body.next, ip);
    return { ok: true };
  },
  { label: 'Change password' },
);

route('GET', '/api/auth/2fa', 'viewer', ({ session }) => auth.twoFactorStatus(session));
route('POST', '/api/auth/2fa/setup', 'viewer', ({ session }) => auth.startEnrol(session), {
  label: 'Start two-factor setup',
});

route(
  'POST',
  '/api/auth/2fa/enable',
  'viewer',
  async ({ session, body }) => {
    const r = await auth.finishEnrol(session, body.code);
    event('securityChanges', {
      title: `Two-factor turned on: ${session.name}`,
      message: 'Other sessions for this account were signed out.',
      severity: 'warning',
    });
    return r;
  },
  { label: 'Turn on two-factor' },
);

route(
  'POST',
  '/api/auth/2fa/disable',
  'viewer',
  async ({ session, body, ip }) => {
    await auth.disableTwoFactor(session, body.code, ip);
    event('securityChanges', {
      title: `Two-factor turned off: ${session.name}`,
      message: 'If this wasn’t you, change the password now.',
      severity: 'warning',
    });
    return { ok: true };
  },
  { label: 'Turn off two-factor' },
);

route(
  'POST',
  '/api/auth/2fa/recovery',
  'viewer',
  ({ session, body, ip }) => auth.regenerateRecovery(session, body.code, ip),
  { label: 'New recovery codes' },
);

route('GET', '/api/auth/sessions', 'viewer', ({ session, url }) =>
  auth.listSessions(session, url.searchParams.get('all') === '1'),
);

route(
  'DELETE',
  '/api/auth/sessions/:id',
  'viewer',
  async ({ session, params, req, res }) => {
    const r = await auth.revokeSession(session, params.id);
    if (r.self) res.setHeader('set-cookie', auth.clearCookie(viaHttps(req)));
    return r;
  },
  { label: 'Sign out a session' },
);

route(
  'POST',
  '/api/auth/sessions/revoke-others',
  'viewer',
  ({ session }) => auth.revokeOthers(session),
  { label: 'Sign out other sessions' },
);

route('GET', '/api/security', 'admin', () => auth.getSecurity());
route(
  'PUT',
  '/api/security',
  'admin',
  async ({ session, body }) => {
    const r = await auth.setSecurity(session, body);
    event('securityChanges', {
      title: `Security policy changed by ${session.name}`,
      message: `Two-factor for admins: ${r.require2faForAdmins ? 'required' : 'optional'}`,
      severity: 'warning',
    });
    return r;
  },
  { label: 'Change security policy' },
);

route('GET', '/api/audit', 'admin', ({ url }) => readAudit(Object.fromEntries(url.searchParams)));
route('GET', '/api/me/prefs', 'viewer', ({ session }) => getPrefs(session.uid));
route('PUT', '/api/me/prefs', 'viewer', ({ session, body }) => setPrefs(session.uid, body), {
  label: 'Save preferences',
  noAudit: true,
});

/* ------------------------- System, Array & Disks ------------------------- */
let sysCache = { at: 0, detail: false, p: null };
const sysTtl = () => Math.max(800, config.sampleMs - 300);

route('GET', '/api/system', 'viewer', ({ url }) => {
  const detail = url.searchParams.get('detail') !== '0';
  const now = Date.now();
  if (!sysCache.p || now - sysCache.at > sysTtl() || (detail && !sysCache.detail)) {
    const p = getSystem({ detail });
    sysCache = { at: now, detail, p };
    p.catch(() => {
      if (sysCache.p === p) sysCache = { at: 0, detail: false, p: null };
    });
  }
  return sysCache.p;
});

route('GET', '/api/array', 'viewer', () => getArray());
route(
  'POST',
  '/api/array/state',
  'admin',
  async ({ body }) => {
    suppress('array', 10 * 60_000);
    await setArrayState(body.desired);
    return { ok: true };
  },
  { label: (_p, b) => (b.desired === 'STOP' ? 'Stop array' : 'Start array') },
);

route(
  'POST',
  '/api/array/parity',
  'admin',
  async ({ body }) => {
    await parityCheck(body.action);
    return { ok: true };
  },
  { label: (_p, b) => `Parity check: ${b.action}` },
);

route(
  'POST',
  '/api/disks/:id/spin',
  'operator',
  async ({ params, body }) => {
    await spinDisk(params.id, Boolean(body.up));
    return { ok: true };
  },
  { label: (pa, b) => `${b.up ? 'Spin up' : 'Spin down'} ${pa.id}` },
);

route(
  'POST',
  '/api/disks/:id/ack',
  'operator',
  ({ params, body, session }) =>
    acknowledgeDisk(params.id, { attrId: body.attrId, actor: session?.name }),
  { label: (pa) => `Acknowledge SMART warning on ${pa.id}` },
);

route(
  'DELETE',
  '/api/disks/:id/ack',
  'operator',
  ({ params, url }) =>
    clearDiskAck(params.id, { attrId: url.searchParams.get('attrId') ?? undefined }),
  { label: (pa) => `Clear SMART acknowledgment on ${pa.id}` },
);

route('GET', '/api/disks/:id/smart', 'viewer', async ({ params }) => ({
  raw: await readDiskSmartRaw(params.id),
}));
route('GET', '/api/shares', 'viewer', () => getShares());

/* ------------------------------- ZFS Master ------------------------------ */
route('GET', '/api/zfs/summary', 'viewer', () => zfs.getZfsSummary());
route('GET', '/api/zfs', 'viewer', ({ url }) =>
  zfs.getZfsOverview({ refresh: url.searchParams.get('refresh') === '1' }),
);
route(
  'POST',
  '/api/zfs/pools/:pool/:action',
  'operator',
  ({ params }) => zfs.poolAction(params.pool, params.action),
  { label: (pa) => `ZFS pool ${pa.action}: ${pa.pool}` },
);
route('POST', '/api/zfs/datasets', 'admin', ({ body }) => zfs.createDataset(body), {
  label: (_p, b) => `Create ZFS dataset ${b.name ?? ''}`.trim(),
});
route('PUT', '/api/zfs/datasets', 'admin', ({ body }) => zfs.updateDataset(body.name, body), {
  label: (_p, b) => `Update ZFS dataset ${b.name ?? ''}`.trim(),
});
route(
  'POST',
  '/api/zfs/datasets/destroy',
  'admin',
  ({ body }) => zfs.destroyDataset(body.name, { recursive: Boolean(body.recursive) }),
  { label: (_p, b) => `Destroy ZFS dataset ${b.name ?? ''}`.trim() },
);
route('POST', '/api/zfs/snapshots', 'operator', ({ body }) => zfs.createSnapshot(body), {
  label: (_p, b) => `Create ZFS snapshot on ${b.dataset ?? ''}`.trim(),
});
route(
  'POST',
  '/api/zfs/snapshots/destroy',
  'admin',
  ({ body }) =>
    Array.isArray(body.names)
      ? zfs.destroySnapshotsBatch(body.names)
      : zfs.destroySnapshot(body.fullName, { recursive: Boolean(body.recursive) }),
  {
    label: (_p, b) =>
      Array.isArray(b.names)
        ? `Destroy ${b.names.length} ZFS snapshots`
        : `Destroy ZFS snapshot ${b.fullName ?? ''}`.trim(),
  },
);
route(
  'POST',
  '/api/zfs/snapshots/rollback',
  'admin',
  ({ body }) =>
    zfs.rollbackSnapshot(body.fullName, { destroyRecent: Boolean(body.destroyRecent) }),
  { label: (_p, b) => `Rollback ZFS snapshot ${b.fullName ?? ''}`.trim() },
);
route(
  'POST',
  '/api/zfs/snapshots/clone',
  'admin',
  ({ body }) => zfs.cloneSnapshot(body.fullName, body.target),
  { label: (_p, b) => `Clone ZFS snapshot ${b.fullName ?? ''}`.trim() },
);

/* ---------------------- Docker, Resources & Console ---------------------- */
route('GET', '/api/docker', 'viewer', ({ url }) =>
  listContainers({ stats: url.searchParams.get('stats') === '1' }),
);
route('POST', '/api/docker/check-updates', 'operator', () => checkUpdates(), {
  label: 'Check for container updates',
});
route('GET', '/api/docker/jobs/:job', 'viewer', ({ params }) => getJob(params.job));

route('GET', '/api/docker/images', 'viewer', () => resources.listImages());
route('POST', '/api/docker/images/pull', 'operator', ({ body }) => startImagePull(body.ref), {
  label: 'Pull image',
});
route('POST', '/api/docker/images/prune', 'admin', () => resources.pruneImages(), {
  label: 'Prune images',
});
route('GET', '/api/docker/images/:id/history', 'viewer', ({ params }) =>
  resources.imageHistory(params.id),
);
route(
  'DELETE',
  '/api/docker/images/:id',
  'admin',
  async ({ params, url }) => resources.deleteImage(params.id, url.searchParams.get('force') === '1'),
  { label: 'Delete image' },
);

route('GET', '/api/docker/networks', 'viewer', () => resources.listNetworks());
route('POST', '/api/docker/networks', 'admin', ({ body }) => resources.createNetwork(body), {
  label: 'Create network',
});
route('DELETE', '/api/docker/networks/:id', 'admin', ({ params }) => resources.removeNetwork(params.id), {
  label: 'Delete network',
});
route(
  'POST',
  '/api/docker/networks/:id/connect',
  'operator',
  ({ params, body }) => resources.connectNetwork(params.id, body.container),
  { label: 'Connect network' },
);
route(
  'POST',
  '/api/docker/networks/:id/disconnect',
  'operator',
  ({ params, body }) => resources.disconnectNetwork(params.id, body.container),
  { label: 'Disconnect network' },
);

route('GET', '/api/docker/volumes', 'viewer', () => resources.listVolumes());
route('POST', '/api/docker/volumes', 'admin', ({ body }) => resources.createVolume(body), {
  label: 'Create volume',
});
route('POST', '/api/docker/volumes/prune', 'admin', () => resources.pruneVolumes(), {
  label: 'Prune volumes',
});
route(
  'DELETE',
  '/api/docker/volumes/:name',
  'admin',
  async ({ params, url }) =>
    resources.removeVolume(params.name, url.searchParams.get('force') === '1'),
  { label: 'Delete volume' },
);

route('GET', '/api/docker/activity', 'viewer', ({ url }) =>
  getActivity(url.searchParams.get('limit')),
);
route('GET', '/api/docker/settings', 'viewer', () => dockerSettings.getDockerSettings());
route('PUT', '/api/docker/settings', 'admin', ({ body }) => dockerSettings.saveDockerSettings(body), {
  label: 'Change Docker settings',
});
route(
  'POST',
  '/api/docker/registries',
  'admin',
  ({ body }) => dockerSettings.saveRegistry({ ...body, id: undefined }),
  { label: (_p, b) => `Add Docker registry ${String(b.url ?? '')}`.trim() },
);
route(
  'POST',
  '/api/docker/registries/test',
  'admin',
  ({ body }) => dockerSettings.testRegistry(body),
  { label: (_p, b) => `Test Docker registry ${String(b.url ?? '')}`.trim() },
);
route(
  'PUT',
  '/api/docker/registries/:id',
  'admin',
  ({ params, body }) => dockerSettings.saveRegistry({ ...body, id: params.id }),
  { label: (_p, b) => `Update Docker registry ${String(b.url ?? '')}`.trim() },
);
route(
  'DELETE',
  '/api/docker/registries/:id',
  'admin',
  ({ params }) => dockerSettings.deleteRegistry(params.id),
  { label: 'Remove Docker registry' },
);
route(
  'POST',
  '/api/docker/prune',
  'admin',
  ({ body }) => dockerSettings.runPrune(body?.prune ?? null, 'manual'),
  { label: 'Run Docker prune' },
);
route(
  'POST',
  '/api/docker/automations/update-watch',
  'operator',
  () => dockerSettings.runUpdateWatch('manual'),
  { label: 'Run image update watcher' },
);
route(
  'POST',
  '/api/docker/automations/auto-heal',
  'operator',
  () => dockerSettings.runAutoHeal('manual'),
  { label: 'Run Docker Auto-Heal' },
);
route(
  'POST',
  '/api/docker/automations/vuln-scan',
  'operator',
  () => dockerSettings.runVulnScan('manual'),
  { label: 'Run vulnerability scan' },
);
route('GET', '/api/docker/diagnostics', 'admin', () => dockerSettings.getDockerDiagnostics());

route('GET', '/api/docker/builds/workspaces', 'viewer', () => builds.listBuildWorkspaces());
route(
  'POST',
  '/api/docker/builds/workspaces',
  'admin',
  ({ body }) => builds.createBuildWorkspace(body.name),
  { label: (_p, b) => `Create build workspace ${String(b.name ?? '')}`.trim() },
);
route('GET', '/api/docker/builds/browse', 'viewer', ({ url }) =>
  builds.browseBuildDirs(url.searchParams.get('path') ?? '/builds'),
);
route('GET', '/api/docker/builds/files', 'viewer', ({ url }) =>
  builds.listBuildFiles(url.searchParams.get('context') ?? '/builds'),
);
route('GET', '/api/docker/builds/file', 'viewer', ({ url }) =>
  builds.readBuildFile(url.searchParams.get('context') ?? '/builds', url.searchParams.get('path')),
);
route(
  'PUT',
  '/api/docker/builds/file',
  'admin',
  ({ body }) => builds.writeBuildFile(body.context ?? '/builds', body.path, body.content),
  { label: (_p, b) => `Edit build file ${String(b.path ?? '')}`.trim() },
);
route(
  'POST',
  '/api/docker/builds/mkdir',
  'admin',
  ({ body }) => builds.mkdirBuildDir(body.context ?? '/builds', body.path),
  { label: (_p, b) => `Create build folder ${String(b.path ?? '')}`.trim() },
);
route(
  'POST',
  '/api/docker/builds/rename',
  'admin',
  ({ body }) => builds.renameBuildFile(body.context ?? '/builds', body.oldPath, body.newPath),
  { label: 'Rename build file' },
);
route(
  'DELETE',
  '/api/docker/builds/file',
  'admin',
  ({ url }) =>
    builds.deleteBuildFile(url.searchParams.get('context') ?? '/builds', url.searchParams.get('path')),
  { label: 'Delete build file' },
);
route('POST', '/api/docker/builds/start', 'admin', ({ body }) => builds.startImageBuild(body), {
  label: 'Build Docker image',
});
route('GET', '/api/docker/builds/jobs/:job', 'viewer', ({ params }) => builds.getBuildJob(params.job));
route(
  'POST',
  '/api/docker/builds/jobs/:job/cancel',
  'admin',
  ({ params }) => builds.cancelBuildJob(params.job),
  { label: 'Cancel Docker build' },
);
route('GET', '/api/docker/builds/history', 'viewer', ({ session }) =>
  builds.listBuildHistory({ includeSecrets: session.role === 'admin' }),
);
route(
  'DELETE',
  '/api/docker/builds/history/:id',
  'admin',
  ({ params }) => builds.deleteBuildHistory(params.id),
  { label: 'Delete build history entry' },
);
route('POST', '/api/docker/create', 'admin', ({ body }) => createContainer(body), {
  label: 'Create container',
});
route('GET', '/api/docker/:id/inspect', 'viewer', ({ params, session }) =>
  inspectContainer(params.id, { includeSecrets: session.role === 'admin' }),
);
route(
  'POST',
  '/api/docker/:id/exec',
  'admin',
  ({ params, body, session }) => createExec(params.id, body.cmd, session.key),
  {
    label: 'Open container console',
  },
);
route(
  'POST',
  '/api/docker/exec/:id/resize',
  'admin',
  ({ params, url }) =>
    resizeExec(params.id, num(url.searchParams.get('w'), 80), num(url.searchParams.get('h'), 24)),
  { noAudit: true },
);
route(
  'DELETE',
  '/api/docker/:id',
  'admin',
  ({ params, url }) => deleteContainer(params.id, url.searchParams.get('force') === '1'),
  { label: 'Delete container' },
);
route(
  'POST',
  '/api/docker/:id/update',
  'operator',
  ({ params }) => {
    suppress(`ctr:${params.id}`, 30 * 60_000);
    return startUpdate(params.id);
  },
  { label: 'Update container' },
);
route(
  'POST',
  '/api/docker/:id/:action',
  'operator',
  async ({ params }) => {
    suppress(`ctr:${params.id}`);
    return (await containerAction(params.id, params.action)) ?? { ok: true };
  },
  { label: (pa) => `Container ${pa.action}` },
);
route('GET', '/api/docker/:id/logs', 'viewer', ({ params, url }) =>
  containerLogs(params.id, url.searchParams.get('tail')),
);

/* ----------------------------- Virtual Machines -------------------------- */
route('GET', '/api/vms', 'viewer', () => listVms());
route(
  'POST',
  '/api/vms/:id/:action',
  'operator',
  async ({ params }) => {
    await vmAction(params.id, params.action);
    return { ok: true };
  },
  { label: (pa) => `VM ${pa.action}` },
);

/* ---------------------------------- Users -------------------------------- */
route('GET', '/api/users', 'admin', () => auth.listUsers());
route(
  'POST',
  '/api/users',
  'admin',
  ({ session, body }) => auth.saveUser(session, { ...body, id: undefined }),
  { label: 'Create account' },
);
route(
  'PUT',
  '/api/users/:id',
  'admin',
  ({ session, body, params }) => auth.saveUser(session, { ...body, id: params.id }),
  { label: 'Edit account' },
);
route(
  'DELETE',
  '/api/users/:id',
  'admin',
  async ({ session, params }) => {
    await auth.deleteUser(session, params.id);
    return { ok: true };
  },
  { label: 'Delete account' },
);
route(
  'DELETE',
  '/api/users/:id/2fa',
  'admin',
  async ({ session, params }) => {
    await auth.resetTwoFactor(session, params.id);
    event('securityChanges', {
      title: `Two-factor reset by ${session.name}`,
      message: `Account ${params.id} must set up two-factor again.`,
      severity: 'warning',
    });
    return { ok: true };
  },
  { label: 'Reset two-factor for an account' },
);
route('GET', '/api/unraid-users', 'viewer', () => getUnraidUsers());

/* ------------------------------ File Manager ----------------------------- */
route('GET', '/api/files/roots', 'viewer', () => files.listRoots());
route('GET', '/api/files/list', 'viewer', ({ url: u }) =>
  files.list(u.searchParams.get('root'), u.searchParams.get('path'), {
    hidden: u.searchParams.get('hidden') === '1',
  }),
);
route('GET', '/api/files/search', 'viewer', ({ url: u }) =>
  files.search(u.searchParams.get('root'), u.searchParams.get('path'), u.searchParams.get('q'), {
    hidden: u.searchParams.get('hidden') === '1',
  }),
);
route('GET', '/api/files/download', 'viewer', ({ req, res, url: u }) =>
  files.download(
    req,
    res,
    u.searchParams.get('root'),
    u.searchParams.get('path'),
    u.searchParams.get('inline') === '1',
  ),
);
route('GET', '/api/files/text', 'viewer', ({ url: u }) =>
  files.readTextFile(u.searchParams.get('root'), u.searchParams.get('path')),
);
route(
  'PUT',
  '/api/files/text',
  'admin',
  ({ body }) => files.writeTextFile(body.root, body.path, body.text, body.mtime),
  { label: 'Edit file' },
);
route(
  'POST',
  '/api/files/upload',
  'operator',
  ({ req, url: u }) =>
    files.upload(
      req,
      u.searchParams.get('root'),
      u.searchParams.get('path'),
      u.searchParams.get('name'),
      u.searchParams.get('overwrite') === '1',
    ),
  { raw: true, label: 'Upload file' },
);
route('POST', '/api/files/mkdir', 'operator', ({ body }) => files.mkdir(body.root, body.path, body.name), {
  label: 'New folder',
});
route(
  'POST',
  '/api/files/rename',
  'operator',
  ({ body }) => files.rename(body.root, body.path, body.newName),
  { label: 'Rename' },
);
route('POST', '/api/files/transfer', 'operator', ({ body }) => files.transfer(body), {
  label: (_p, b) => (b.copy ? 'Copy files' : 'Move files'),
});
route('POST', '/api/files/delete', 'admin', ({ body }) => files.remove(body.root, body.paths), {
  label: 'Delete files',
});
route('GET', '/api/files/owners', 'operator', () => files.listOwners());
route('POST', '/api/files/permissions', 'admin', ({ body }) => files.setPermissions(body), {
  label: 'Change file owner/permissions',
});
route('GET', '/api/files/shares', 'operator', () => files.listShareLinks());
route(
  'POST',
  '/api/files/shares',
  'operator',
  ({ body, session }) => files.createShareLink({ ...body, createdBy: session?.name }),
  { label: 'Create share link' },
);
route('DELETE', '/api/files/shares/:id', 'operator', ({ params }) => files.deleteShareLink(params.id), {
  label: 'Revoke share link',
});

route('GET', '/api/public/shares/:token', null, ({ params, req }) =>
  files.getPublicShareInfo(params.token, req),
);
route(
  'POST',
  '/api/public/shares/:token/unlock',
  null,
  ({ params, body, ip, req, res }) =>
    files.unlockPublicShare(params.token, body.password, ip, res, viaHttps(req)),
  { label: 'Unlock share link' },
);
route('GET', '/api/public/shares/:token/download', null, ({ req, res, params, url, ip }) =>
  files.downloadPublicShare(req, res, params.token, url.searchParams.get('sub'), ip),
);

/* -------------------------------- Backups -------------------------------- */
route('GET', '/api/backups', 'viewer', () => listBackups());
route('POST', '/api/backups', 'admin', ({ body }) => saveBackup({ ...body, id: undefined }), {
  label: 'Create backup job',
});
route('PUT', '/api/backups/:id', 'admin', ({ body, params }) => saveBackup({ ...body, id: params.id }), {
  label: 'Edit backup job',
});
route(
  'PATCH',
  '/api/backups/:id',
  'operator',
  ({ body, params }) => setEnabled(params.id, body.enabled),
  { label: (_p, b) => (b.enabled ? 'Resume backup schedule' : 'Pause backup schedule') },
);
route(
  'DELETE',
  '/api/backups/:id',
  'admin',
  async ({ params }) => {
    await deleteBackup(params.id);
    return { ok: true };
  },
  { label: 'Delete backup job' },
);
route('POST', '/api/backups/:id/run', 'operator', ({ params }) => runJob(params.id), {
  label: 'Run backup',
});
route(
  'POST',
  '/api/backups/:id/cancel',
  'operator',
  ({ params }) => {
    cancelBackup(params.id);
    return { ok: true };
  },
  { label: 'Cancel backup' },
);
route('GET', '/api/backups/:id/snapshots', 'viewer', ({ params }) => listSnapshots(params.id));
route(
  'POST',
  '/api/backups/:id/restore',
  'admin',
  ({ params, body }) => restoreSnapshot(params.id, body.snapshot, Boolean(body.inPlace)),
  { label: 'Restore backup' },
);

/* ------------------ Logs, Alerts, Notifications & Health ----------------- */
route('GET', '/api/logs', 'viewer', ({ url }) => getLogs(Object.fromEntries(url.searchParams)));
route('GET', '/api/alerts', 'viewer', () => listAlerts());
route(
  'POST',
  '/api/alerts/read',
  'operator',
  async ({ body }) => {
    await markAlerts(
      body.ids === 'all' ? 'all' : Array.isArray(body.ids) ? body.ids.map(String) : [],
    );
    return { ok: true };
  },
  { label: 'Mark notifications read' },
);
route('GET', '/api/events', 'viewer', ({ url }) => {
  const after = Number(url.searchParams.get('after') ?? 0);
  return { seq: eventSeq, events: events.filter((e) => e.seq > after) };
});
route('GET', '/api/notify', 'admin', () => getNotify());
route('PUT', '/api/notify/rules', 'admin', ({ body }) => setRules(body), {
  label: 'Change alert rules',
});
route('POST', '/api/notify/channels', 'admin', ({ body }) => saveChannel({ ...body, id: undefined }), {
  label: 'Add notification channel',
});
route(
  'PUT',
  '/api/notify/channels/:id',
  'admin',
  ({ body, params }) => saveChannel({ ...body, id: params.id }),
  { label: 'Edit notification channel' },
);
route(
  'DELETE',
  '/api/notify/channels/:id',
  'admin',
  async ({ params }) => {
    await deleteChannel(params.id);
    return { ok: true };
  },
  { label: 'Delete notification channel' },
);
route('POST', '/api/notify/channels/:id/test', 'admin', ({ params }) => testChannel(params.id), {
  label: 'Test notification channel',
});
route('GET', '/api/diagnostics', 'admin', () => diagnostics());
route('GET', '/healthz', null, () => ({ ok: true }));

/* ------------------------- Unraid Tools & Host SSH ----------------------- */
route('GET', '/api/tools/overview', 'viewer', () => tools.getToolsOverview());
route('GET', '/api/tools/devices', 'viewer', () => tools.getSystemDevices());
route('GET', '/api/tools/cpu-pinning', 'viewer', () => tools.getCpuPinning());
route('GET', '/api/tools/plugins', 'viewer', () => tools.getPlugins());
route('GET', '/api/tools/processes', 'viewer', () => tools.getProcesses());
route('GET', '/api/tools/settings', 'admin', () => tools.getUnraidSettings());
route('PUT', '/api/tools/settings', 'admin', ({ body }) => tools.updateUnraidSettings(body), {
  label: 'Update Unraid settings',
});
route(
  'PUT',
  '/api/tools/config-file',
  'admin',
  ({ body }) => tools.saveConfigFile(body.name, body.content),
  { label: (_p, b) => `Edit /boot/config/${b.name ?? ''}` },
);
route(
  'POST',
  '/api/tools/action',
  'admin',
  ({ body }) => tools.runToolAction(body.action, body),
  { label: (_p, b) => `Unraid tool: ${b.action ?? ''}` },
);
route('GET', '/api/tools/diagnostics-zip', 'admin', ({ req, res, url }) =>
  tools.downloadDiagnosticsZip(res, {
    anonymize: url.searchParams.get('anonymize') !== '0',
    headOnly: req.method === 'HEAD',
  }),
);
route('GET', '/api/tools/flash-backup', 'admin', ({ req, res }) =>
  tools.downloadFlashBackupZip(res, { headOnly: req.method === 'HEAD' }),
);

route('GET', '/api/tools/ssh/profile', 'admin', () => ssh.getSshProfile());
route('PUT', '/api/tools/ssh/profile', 'admin', ({ body }) => ssh.saveSshProfile(body), {
  label: 'Save SSH profile',
});
route('POST', '/api/tools/ssh/test', 'admin', ({ body }) => ssh.testSsh(body), {
  label: 'Test Unraid SSH connection',
});
route('POST', '/api/tools/ssh/connect', 'admin', ({ body, session }) => ssh.connectSsh(body, session.key), {
  label: 'Open Unraid SSH session',
});
route(
  'POST',
  '/api/tools/ssh/:id/resize',
  'admin',
  ({ params, url }) =>
    ssh.resizeSsh(params.id, num(url.searchParams.get('w'), 100), num(url.searchParams.get('h'), 30)),
  { noAudit: true },
);
route('DELETE', '/api/tools/ssh/:id', 'admin', ({ params }) => ssh.closeSsh(params.id), {
  noAudit: true,
});

/* ------------------- Stacks, Appstore, Variables, AutoUpdate ------------- */
route('GET', '/api/stacks', 'viewer', () => stacks.listStacks());
route(
  'POST',
  '/api/stacks',
  'admin',
  ({ body }) => (body.git ? stacks.cloneGitStack(body) : stacks.saveStack(body)),
  { label: (_p, b) => `Create stack ${String(b.name ?? '')}`.trim() },
);
route('GET', '/api/stacks/jobs/:job', 'viewer', ({ params }) => {
  const j = stacks.getJob(params.job);
  if (!j) throw new HttpError(404, 'Job not found (Halo may have restarted)');
  return j;
});
route('GET', '/api/stacks/:id', 'viewer', ({ params, session }) =>
  stacks.readStack(params.id, { includeSecrets: session.role === 'admin' }),
);
route('GET', '/api/stacks/:id/files', 'viewer', ({ params }) => stacks.listStackFiles(params.id));
route('GET', '/api/stacks/:id/file', 'viewer', ({ params, url, session }) =>
  stacks.readStackFile(params.id, url.searchParams.get('path'), { includeSecrets: session.role === 'admin' }),
);
route(
  'PUT',
  '/api/stacks/:id/file',
  'admin',
  ({ params, body }) => stacks.writeStackFile(params.id, body.path, body.content),
  { label: (pa, b) => `Edit stack file ${pa.id}/${String(b.path ?? '')}`.trim() },
);
route(
  'DELETE',
  '/api/stacks/:id/file',
  'admin',
  ({ params, url }) => stacks.deleteStackFile(params.id, url.searchParams.get('path')),
  { label: (pa) => `Delete stack file in ${pa.id}` },
);
route(
  'POST',
  '/api/stacks/:id/mkdir',
  'admin',
  ({ params, body }) => stacks.mkdirStackDir(params.id, body.path),
  { label: (pa, b) => `Create stack folder ${pa.id}/${String(b.path ?? '')}`.trim() },
);
route(
  'POST',
  '/api/stacks/:id/rename',
  'admin',
  ({ params, body }) => stacks.renameStackFile(params.id, body.oldPath, body.newPath),
  { label: (pa) => `Rename stack file in ${pa.id}` },
);
route(
  'PUT',
  '/api/stacks/:id',
  'admin',
  ({ params, body }) => stacks.saveStack({ ...body, name: params.id }),
  { label: (_p, b) => `Edit stack ${b.name ?? ''}`.trim() },
);
route('DELETE', '/api/stacks/:id', 'admin', ({ params }) => stacks.deleteStack(params.id), {
  label: 'Delete stack',
});
route(
  'POST',
  '/api/stacks/:id/:action',
  'operator',
  ({ params }) => stacks.stackAction(params.id, params.action),
  { label: (pa) => `Stack ${pa.action}` },
);

route('GET', '/api/appstore', 'viewer', ({ url }) =>
  appstore.queryAppStore(Object.fromEntries(url.searchParams)),
);
route(
  'POST',
  '/api/appstore/sync',
  'operator',
  async () => {
    await appstore.syncAppStore();
    const res = await appstore.queryAppStore({ limit: 1 });
    if (res.meta.error) throw new HttpError(502, res.meta.error);
    return res.meta;
  },
  { label: 'Sync Unraid Appstore feed' },
);
route(
  'POST',
  '/api/appstore/preview',
  'viewer',
  ({ body }) => ({ compose: appstore.buildUnraidCompose(body) }),
  { noAudit: true },
);
route('GET', '/api/appstore/:id', 'viewer', ({ params }) =>
  appstore.getAppStoreTemplate(params.id),
);

route('GET', '/api/variables', 'viewer', ({ session }) =>
  stacks.getVariables({ includeSecrets: session.role === 'admin' }),
);
route(
  'PUT',
  '/api/variables/:name',
  'admin',
  ({ params, body }) => stacks.setVariable(params.name, body.value),
  { label: 'Set variable' },
);
route('DELETE', '/api/variables/:name', 'admin', ({ params }) => stacks.deleteVariable(params.name), {
  label: 'Delete variable',
});

route('GET', '/api/autoupdate', 'viewer', () => autoupdate.getAutoUpdate());
route('PUT', '/api/autoupdate', 'admin', ({ body }) => autoupdate.saveAutoUpdate(body), {
  label: 'Change auto-update settings',
});
route(
  'POST',
  '/api/autoupdate/run',
  'operator',
  () => {
    if (autoupdate.isAutoUpdateRunning()) return { started: false };
    void autoupdate.runAutoUpdate('manual').catch((err) => log('autoupdate:', err.message));
    return { started: true };
  },
  { label: 'Run auto-update now' },
);

/* --------------------------------------------------------- API Dispatcher */
const AUDIT_KEYS = new Set([
  'desired',
  'action',
  'name',
  'newName',
  'paths',
  'path',
  'root',
  'destRoot',
  'destPath',
  'copy',
  'overwrite',
  'role',
  'snapshot',
  'inPlace',
  'enabled',
  'type',
  'username',
  'require2faForAdmins',
  'up',
  'mode',
  'fileMode',
  'uid',
  'gid',
  'recursive',
  'host',
  'port',
  'governor',
  'script',
  'dataset',
  'fullName',
  'target',
  'compression',
  'quota',
  'destroyRecent',
  'context',
  'tags',
  'source',
  'oldPath',
  'newPath',
]);

function pickAuditDetail(obj) {
  return Object.fromEntries(
    Object.entries(obj ?? {})
      .filter(([k, v]) => AUDIT_KEYS.has(k) && v !== undefined && v !== '')
      .map(([k, v]) => [k, Array.isArray(v) ? v.slice(0, 20) : v]),
  );
}

const MUST_ENROL_ALLOWED = new Set([
  '/api/auth/status',
  '/api/auth/logout',
  '/api/auth/2fa',
  '/api/auth/2fa/setup',
  '/api/auth/2fa/enable',
]);

async function handleApi(req, res, url) {
  const ip = clientIp(req);
  const method = req.method === 'HEAD' ? 'GET' : req.method;
  const matched =
    staticRoutes.get(`${method} ${url.pathname}`) ??
    (routesByMethod.get(method) ?? []).find((x) => x.re.test(url.pathname));

  if (!matched) {
    const anyMethod = routes.some((x) => x.re.test(url.pathname));
    throw new HttpError(anyMethod ? 405 : 404, anyMethod ? 'Method not allowed' : 'Not found');
  }

  if (method !== 'GET') {
    if (req.headers['x-halo'] !== '1') throw new HttpError(403, 'Missing X-Halo header');
    if (String(req.headers['sec-fetch-site'] ?? '').toLowerCase() === 'cross-site') {
      throw new HttpError(403, 'Cross-site request blocked');
    }
  }

  const session = auth.sessionFrom(req);
  if (matched.role) auth.require(session, matched.role);
  if (session?.mustEnrol && !MUST_ENROL_ALLOWED.has(url.pathname)) {
    throw new HttpError(403, 'Set up two-factor authentication to continue', { code: '2fa_required' });
  }

  let params = {};
  if (matched.keys.length > 0) {
    const m = url.pathname.match(matched.re);
    params = Object.fromEntries(matched.keys.map((k, i) => [k, safeDecode(m[i + 1])]));
  }

  const body = method === 'GET' || matched.raw ? {} : await readBody(req);
  const shouldAudit = method !== 'GET' && !matched.noAudit;
  const label = shouldAudit
    ? typeof matched.label === 'function'
      ? matched.label(params, body)
      : matched.label ?? `${method} ${matched.pattern}`
    : null;
  const detail = shouldAudit
    ? {
        ...pickAuditDetail(body),
        ...pickAuditDetail(Object.fromEntries(url.searchParams)),
        ...(params.id ? { id: params.id } : {}),
      }
    : null;

  try {
    const out = await matched.handler({ req, res, url, params, body, session, ip });
    const allowAudit = shouldAudit && (!matched.auditOnlyWithSession || Boolean(session));
    if (allowAudit) {
      const actorName =
        session?.name ??
        (typeof out?.name === 'string' && out.role ? out.name : null) ??
        (typeof body.username === 'string' ? body.username : null);
      void audit({
        user: actorName,
        ip,
        action: label,
        ok: true,
        ...(Object.keys(detail).length > 0 ? { detail } : {}),
      });
    }
    if (res.headersSent || res.writableEnded) return;
    const payload = out && typeof out === 'object' && '_hadSession' in out ? { ok: out.ok } : out ?? { ok: true };
    sendJson(req, res, 200, payload, withHsts(req, {}));
  } catch (err) {
    // Skip logging unauthenticated throttled/validation/not-found floods so attackers cannot rotate/wipe audit.log
    const isUnauthNoise =
      !session && err instanceof HttpError && [400, 404, 409, 429].includes(err.status);
    if (shouldAudit && !isUnauthNoise) {
      const actorName = session?.name ?? (typeof body.username === 'string' ? body.username : null);
      void audit({
        user: actorName,
        ip,
        action: label,
        ok: false,
        error: err.message,
        ...(Object.keys(detail).length > 0 ? { detail } : {}),
      });
    }
    throw err;
  }
}

/* ---------------------------------------------------------- Static Server */
const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.svg', '.json', '.webmanifest', '.txt', '.map']);
const assetCache = new Map();

const brotliAsync = (buf) =>
  new Promise((resolve, reject) =>
    zlib.brotliCompress(
      buf,
      {
        params: {
          [zlib.constants.BROTLI_PARAM_QUALITY]: 10,
          [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length,
        },
      },
      (err, out) => (err ? reject(err) : resolve(out)),
    ),
  );

const gzipAsync = (buf) =>
  new Promise((resolve, reject) =>
    zlib.gzip(buf, { level: 9 }, (err, out) => (err ? reject(err) : resolve(out))),
  );

function extractInlineScriptHashes(htmlBuf) {
  const html = htmlBuf.toString('utf8');
  const hashes = [];
  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = scriptRe.exec(html))) {
    if (/\bsrc\s*=/i.test(m[1])) continue;
    const body = m[2];
    if (!body.trim()) continue;
    const sha256 = crypto.createHash('sha256').update(body, 'utf8').digest('base64');
    hashes.push(`sha256-${sha256}`);
  }
  return hashes;
}

async function cachedAsset(file, ext) {
  const st = await fs.stat(file);
  if (st.size > 4 * 1024 * 1024) return null;
  const etag = `"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`;
  const hit = assetCache.get(file);
  if (hit?.etag === etag) return hit.ready;

  const ready = (async () => {
    const raw = await fs.readFile(file);
    const scriptHashes = ext === '.html' ? extractInlineScriptHashes(raw) : [];
    if (!COMPRESSIBLE.has(ext) || raw.length < 1024) {
      return { etag, raw, br: null, gz: null, scriptHashes };
    }
    const [br, gz] = await Promise.all([brotliAsync(raw), gzipAsync(raw)]);
    return { etag, raw, br, gz, scriptHashes };
  })();

  assetCache.set(file, { etag, ready });
  ready.catch(() => {
    if (assetCache.get(file)?.ready === ready) assetCache.delete(file);
  });
  return ready;
}

async function warmAssets(dir = config.staticDir) {
  let dirents;
  try {
    dirents = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const d of dirents) {
    const full = path.join(dir, d.name);
    if (d.isDirectory()) {
      await warmAssets(full);
    } else if (COMPRESSIBLE.has(path.extname(full))) {
      await cachedAsset(full, path.extname(full)).catch(() => {});
    }
  }
}

async function serveStatic(req, res, url) {
  let file = path.join(config.staticDir, safeDecode(url.pathname));
  if (file !== config.staticDir && !file.startsWith(config.staticDir + path.sep)) {
    res.writeHead(403, BASE_SEC_HEADERS).end();
    return;
  }

  try {
    const st = await fs.stat(file);
    if (st.isDirectory()) {
      file = path.join(file, 'index.html');
      await fs.stat(file);
    }
    const [realStatic, realFile] = await Promise.all([fs.realpath(config.staticDir), fs.realpath(file)]);
    if (realFile !== realStatic && !realFile.startsWith(realStatic + path.sep)) {
      res.writeHead(403, BASE_SEC_HEADERS).end();
      return;
    }
  } catch {
    if (url.pathname.startsWith('/assets/')) {
      res
        .writeHead(404, {
          ...BASE_SEC_HEADERS,
          'content-type': 'text/plain; charset=utf-8',
          'cache-control': 'no-store',
        })
        .end('Not found');
      return;
    }
    file = path.join(config.staticDir, 'index.html');
    try {
      await fs.stat(file);
    } catch {
      res
        .writeHead(404, { ...BASE_SEC_HEADERS, 'content-type': 'text/plain; charset=utf-8' })
        .end('Web app not built. Run npm run build.');
      return;
    }
  }

  const ext = path.extname(file);
  const immutable = url.pathname.startsWith('/assets/');
  const asset = await cachedAsset(file, ext);
  const csp = buildCsp({ extraScriptHashes: asset?.scriptHashes ?? [] });

  const headers = withHsts(req, {
    ...BASE_SEC_HEADERS,
    'content-security-policy': csp,
    'content-type': MIME[ext] ?? 'application/octet-stream',
    'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
  });

  if (!asset) {
    res.writeHead(200, headers);
    if (req.method === 'HEAD') return res.end();
    await pipeline(createReadStream(file), res).catch(() => {});
    return;
  }

  headers.etag = asset.etag;
  if (asset.br) headers.vary = 'accept-encoding';

  const inm = String(req.headers['if-none-match'] ?? '')
    .split(/\s*,\s*/)
    .filter(Boolean);
  if (inm.includes(asset.etag)) {
    res.writeHead(304, headers).end();
    return;
  }

  const accept = String(req.headers['accept-encoding'] ?? '');
  const [body, enc] =
    asset.br && /\bbr\b/.test(accept)
      ? [asset.br, 'br']
      : asset.gz && /\bgzip\b/.test(accept)
        ? [asset.gz, 'gzip']
        : [asset.raw, null];

  if (enc) headers['content-encoding'] = enc;
  headers['content-length'] = body.length;
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
}

/* ------------------------------------------------------------ HTTP Server */
const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, 'http://halo');
  } catch {
    sendJson(req, res, 400, { error: 'Malformed URL' });
    return;
  }

  try {
    const shareMatch = url.pathname.match(/^\/s\/([A-Za-z0-9_-]{12,64})$/);
    if (shareMatch && (req.method === 'GET' || req.method === 'HEAD')) {
      const nonce = crypto.randomBytes(16).toString('base64url');
      const html = files.renderPublicSharePage(shareMatch[1], nonce);
      res.writeHead(
        200,
        withHsts(req, {
          ...BASE_SEC_HEADERS,
          'content-security-policy': buildCsp({ nonce }),
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
        }),
      );
      res.end(req.method === 'HEAD' ? undefined : html);
    } else if (url.pathname.startsWith('/api/') || url.pathname === '/healthz') {
      await handleApi(req, res, url);
    } else if (req.method === 'GET' || req.method === 'HEAD') {
      await serveStatic(req, res, url);
    } else {
      throw new HttpError(405, 'Method not allowed');
    }
  } catch (err) {
    const isHttp = err instanceof HttpError;
    const status = isHttp ? err.status : 500;
    if (status >= 500 && !isHttp) {
      log('error', req.method, url.pathname, err.stack ?? err);
    }
    if (!res.headersSent) {
      sendJson(
        req,
        res,
        status,
        {
          error: isHttp ? err.message : 'Internal server error',
          ...(err.extra ?? {}),
        },
        withHsts(req, {}),
      );
    } else {
      res.destroy();
    }
  }
});

server.requestTimeout = 0;
server.headersTimeout = 30_000;

server.on('upgrade', (req, socket, head) => {
  socket.on('error', () => {});
  try {
    const u = new URL(req.url, 'http://halo');
    if (u.pathname === '/api/docker/exec') handleConsoleUpgrade(req, socket, head);
    else if (u.pathname === '/api/tools/ssh/ws') ssh.handleSshUpgrade(req, socket, head);
    else socket.destroy();
  } catch (err) {
    log('ws upgrade:', err.message);
    try {
      socket.destroy();
    } catch {
      // Ignore
    }
  }
});

process.on('unhandledRejection', (err) => log('unhandled rejection:', err?.stack ?? err));

await auth.initAuth();
await initBackups();
await stacks.initStacks();
await autoupdate.initAutoUpdate();
await dockerSettings.initDockerSettings();
await builds.initBuilds();
startSampler();
void warmAssets();
startDockerSampler();
startUpdateChecks();
startActivityPoller();
await initNotify(notifySources);

server.listen(config.port, config.host, () => {
  log(`listening on http://${config.host}:${config.port}`);
});

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  ssh.closeAllSsh();
  builds.killAllBuilds();
  stacks.killAllStackJobs();
  server.close();
  await Promise.allSettled([auth.flush(), flushAudit(), flushWrites()]);
  process.exit(0);
}

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    void shutdown();
  });
}
