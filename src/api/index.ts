import type * as T from './types';

export * from './types';

export class ApiError extends Error {
  status: number;
  code?: string;
  expected?: string;
  actual?: string;
  host?: string;

  constructor(
    status: number,
    message: string,
    code?: string,
    extra?: { expected?: string; actual?: string; host?: string },
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    if (extra?.expected) this.expected = extra.expected;
    if (extra?.actual) this.actual = extra.actual;
    if (extra?.host) this.host = extra.host;
  }
}

export const UNAUTHORIZED = 'halo:unauthorized';
export const ENROL_REQUIRED = 'halo:enrol-required';

function adoptBootPrefetch(path: string): Promise<Response> | undefined {
  const bag = window.__haloPrefetch;
  const hit = bag?.[path];
  if (!hit) return undefined;
  delete bag[path];
  return Date.now() - hit.at < 4_000 ? hit.res : undefined;
}

async function call<R>(method: string, path: string, body?: unknown): Promise<R> {
  const prefetched = method === 'GET' ? adoptBootPrefetch(path) : undefined;
  let res: Response;
  if (prefetched) {
    try {
      const candidate = await prefetched;
      res = candidate.ok
        ? candidate
        : await fetch(path, {
            method,
            credentials: 'same-origin',
            headers: { accept: 'application/json' },
          });
    } catch {
      res = await fetch(path, {
        method,
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      });
    }
  } else {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (method !== 'GET') headers['x-halo'] = '1';
    if (body !== undefined) headers['content-type'] = 'application/json';
    res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  }

  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // Non-JSON error body
  }

  if (!res.ok) {
    if (res.status === 401 && !path.startsWith('/api/auth/')) {
      window.dispatchEvent(new Event(UNAUTHORIZED));
    }
    const errObj = data as {
      error?: string;
      code?: string;
      expected?: string;
      actual?: string;
      host?: string;
    } | null;
    if (res.status === 403 && errObj?.code === '2fa_required') {
      window.dispatchEvent(new Event(ENROL_REQUIRED));
    }
    throw new ApiError(res.status, errObj?.error ?? `${res.status} ${res.statusText}`, errObj?.code, errObj ?? undefined);
  }
  return data as R;
}

const get = <R>(p: string) => call<R>('GET', p);
const post = <R = { ok: true }>(p: string, b?: unknown) => call<R>('POST', p, b);
const put = <R>(p: string, b: unknown) => call<R>('PUT', p, b);
const patch = <R>(p: string, b: unknown) => call<R>('PATCH', p, b);
const del = <R = { ok: true }>(p: string) => call<R>('DELETE', p);

function qs(params: Record<string, string | number | boolean | undefined>): string {
  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== '') search.set(k, String(v));
  }
  const str = search.toString();
  return str ? `?${str}` : '';
}

export const api = {
  // Authentication, 2FA, Sessions & Security
  authStatus: () => get<T.AuthStatus>('/api/auth/status'),
  login: (username: string, password: string, remember: boolean) =>
    post<T.Session | { twoFactor: true; ticket: string }>('/api/auth/login', {
      username,
      password,
      remember,
    }),
  verify2fa: (ticket: string, code: string) =>
    post<T.Session & { usedRecovery: boolean; recoveryLeft: number }>('/api/auth/2fa/verify', {
      ticket,
      code,
    }),
  setup: (name: string, password: string) => post<T.Session>('/api/auth/setup', { name, password }),
  logout: () => post('/api/auth/logout'),
  changePassword: (current: string, next: string) =>
    post('/api/auth/password', { current, next }),
  twoFactor: () => get<T.TwoFactorStatus>('/api/auth/2fa'),
  twoFactorSetup: () => post<T.TwoFactorSetup>('/api/auth/2fa/setup'),
  twoFactorEnable: (code: string) =>
    post<{ recoveryCodes: string[] }>('/api/auth/2fa/enable', { code }),
  twoFactorDisable: (code: string) => post('/api/auth/2fa/disable', { code }),
  twoFactorRecovery: (code: string) =>
    post<{ recoveryCodes: string[] }>('/api/auth/2fa/recovery', { code }),
  sessions: (all = false) => get<T.SessionInfo[]>(`/api/auth/sessions${all ? '?all=1' : ''}`),
  revokeSession: (id: string) => del<{ self: boolean }>(`/api/auth/sessions/${encodeURIComponent(id)}`),
  revokeOtherSessions: () => post<{ revoked: number }>('/api/auth/sessions/revoke-others'),
  security: () => get<T.SecurityPolicy>('/api/security'),
  setSecurity: (p: Partial<T.SecurityPolicy>) => put<T.SecurityPolicy>('/api/security', p),
  audit: (q: { q?: string; user?: string; cursor?: number; limit?: number }) =>
    get<T.AuditPage>(`/api/audit${qs(q)}`),
  prefs: () => get<T.UserPrefs>('/api/me/prefs'),
  setPrefs: (p: Partial<T.UserPrefs>) => put<T.UserPrefs>('/api/me/prefs', p),

  // Push Notifications
  notify: () => get<T.NotifyState>('/api/notify'),
  setNotifyRules: (r: Partial<T.NotifyRules>) => put<T.NotifyRules>('/api/notify/rules', r),
  createChannel: (c: Record<string, unknown>) => post<T.NotifyChannel>('/api/notify/channels', c),
  updateChannel: (id: string, c: Record<string, unknown>) =>
    put<T.NotifyChannel>(`/api/notify/channels/${encodeURIComponent(id)}`, c),
  deleteChannel: (id: string) => del(`/api/notify/channels/${encodeURIComponent(id)}`),
  testChannel: (id: string) => post(`/api/notify/channels/${encodeURIComponent(id)}/test`),

  // Host, Array, Disks & Shares
  system: () => get<T.SystemInfo>('/api/system'),
  systemLite: () => get<T.SystemInfo>('/api/system?detail=0'),
  array: () => get<T.ArrayInfo>('/api/array'),
  setArrayState: (desired: 'START' | 'STOP') => post('/api/array/state', { desired }),
  parity: (action: 'start' | 'start-correct' | 'pause' | 'resume' | 'cancel') =>
    post('/api/array/parity', { action }),
  spinDisk: (id: string, up: boolean) => post(`/api/disks/${encodeURIComponent(id)}/spin`, { up }),
  ackDisk: (id: string, attrId?: number) =>
    post<T.Disk>(`/api/disks/${encodeURIComponent(id)}/ack`, attrId !== undefined ? { attrId } : {}),
  clearDiskAck: (id: string, attrId?: number) =>
    del<T.Disk>(`/api/disks/${encodeURIComponent(id)}/ack${qs({ attrId })}`),
  diskSmart: (id: string) => get<{ raw: string | null }>(`/api/disks/${encodeURIComponent(id)}/smart`),
  shares: () => get<T.Share[]>('/api/shares'),

  // ZFS Master
  zfsSummary: () => get<T.ZfsSummaryResponse>('/api/zfs/summary'),
  zfsOverview: (refresh = false) =>
    get<T.ZfsOverviewResponse>(`/api/zfs${refresh ? '?refresh=1' : ''}`),
  zfsPoolAction: (
    pool: string,
    action: 'scrub' | 'scrub-pause' | 'scrub-stop' | 'trim' | 'trim-stop',
  ) =>
    post<{ ok: true; message: string; output?: string }>(
      `/api/zfs/pools/${encodeURIComponent(pool)}/${action}`,
    ),
  zfsCreateDataset: (input: {
    name: string;
    compression?: string;
    quota?: string;
    recordsize?: string;
    mountpoint?: string;
    atime?: 'on' | 'off';
    readonly?: 'on' | 'off';
    createParents?: boolean;
  }) => post<{ ok: true; name: string }>('/api/zfs/datasets', input),
  zfsUpdateDataset: (input: {
    name: string;
    compression?: string;
    quota?: string;
    recordsize?: string;
    atime?: 'on' | 'off';
    readonly?: 'on' | 'off';
  }) => put<{ ok: true; name: string }>('/api/zfs/datasets', input),
  zfsDestroyDataset: (name: string, recursive = false) =>
    post<{ ok: true; name: string }>('/api/zfs/datasets/destroy', { name, recursive }),
  zfsCreateSnapshot: (input: { dataset: string; name?: string; recursive?: boolean }) =>
    post<{ ok: true; fullName: string; dataset: string; name: string }>('/api/zfs/snapshots', input),
  zfsDestroySnapshot: (fullName: string, recursive = false) =>
    post<{ ok: true; fullName: string }>('/api/zfs/snapshots/destroy', { fullName, recursive }),
  zfsDestroySnapshotsBatch: (names: string[]) =>
    post<{ ok: true; deleted: number }>('/api/zfs/snapshots/destroy', { names }),
  zfsRollbackSnapshot: (fullName: string, destroyRecent = false) =>
    post<{ ok: true; fullName: string }>('/api/zfs/snapshots/rollback', { fullName, destroyRecent }),
  zfsCloneSnapshot: (fullName: string, target: string) =>
    post<{ ok: true; fullName: string; target: string }>('/api/zfs/snapshots/clone', {
      fullName,
      target,
    }),

  // Docker, Resources & Exec Console
  containers: () => get<T.Container[]>('/api/docker'),
  containersWithStats: () => get<T.Container[]>('/api/docker?stats=1'),
  containerAction: (id: string, action: 'start' | 'stop' | 'restart' | 'pause' | 'unpause') =>
    post(`/api/docker/${encodeURIComponent(id)}/${action}`),
  containerUpdate: (id: string) =>
    post<{ job: string }>(`/api/docker/${encodeURIComponent(id)}/update`),
  updateJob: (job: string) => get<T.UpdateJob>(`/api/docker/jobs/${encodeURIComponent(job)}`),
  updateContainer: async (
    id: string,
    onStep?: (step: string) => void,
    opts?: { signal?: AbortSignal; maxMs?: number },
  ): Promise<T.UpdateJob> => {
    const signal = opts?.signal;
    const deadline = Date.now() + (opts?.maxMs ?? 30 * 60_000);
    const { job } = await post<{ job: string }>(`/api/docker/${encodeURIComponent(id)}/update`);
    let lastStep = '';
    let netErrors = 0;
    for (;;) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      if (Date.now() > deadline) throw new Error('Container update timed out');
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        }, 1200);
        const onAbort = () => {
          clearTimeout(t);
          reject(new DOMException('Aborted', 'AbortError'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
      });
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      let j: T.UpdateJob;
      try {
        j = await get<T.UpdateJob>(`/api/docker/jobs/${encodeURIComponent(job)}`);
        netErrors = 0;
      } catch (err) {
        if (++netErrors <= 4) continue;
        throw err;
      }
      if (j.step && j.step !== lastStep) {
        lastStep = j.step;
        onStep?.(j.step);
      }
      if (j.state === 'done') return j;
      if (j.state === 'failed') throw new Error(j.error ?? 'Container update failed');
    }
  },
  checkContainerUpdates: () => post<T.UpdateCheckResult>('/api/docker/check-updates'),
  containerLogs: (id: string, tail = 400) =>
    get<{ ts: string | null; line: string }[]>(
      `/api/docker/${encodeURIComponent(id)}/logs?tail=${tail}`,
    ),
  containerInspect: (id: string) =>
    get<T.ContainerInspect>(`/api/docker/${encodeURIComponent(id)}/inspect`),
  containerDelete: (id: string, force = false) =>
    del(`/api/docker/${encodeURIComponent(id)}${force ? '?force=1' : ''}`),
  containerCreate: (input: T.CreateContainerInput) =>
    post<{ id: string; warnings: string[] }>('/api/docker/create', input),
  containerExec: (id: string, cmd?: string[]) =>
    post<{ execId: string; ticket: string }>(`/api/docker/${encodeURIComponent(id)}/exec`, { cmd }),
  containerExecResize: (execId: string, w: number, h: number) =>
    post(`/api/docker/exec/${encodeURIComponent(execId)}/resize?w=${w}&h=${h}`),
  dockerActivity: (limit = 100) => get<T.DockerEvent[]>(`/api/docker/activity?limit=${limit}`),
  dockerSettings: () => get<T.DockerSettings>('/api/docker/settings'),
  dockerSettingsSave: (patch: T.DockerSettingsPatch) =>
    put<T.DockerSettings>('/api/docker/settings', patch),
  dockerRegistryCreate: (input: T.DockerRegistryInput) =>
    post<T.DockerSettings>('/api/docker/registries', input),
  dockerRegistryUpdate: (id: string, input: T.DockerRegistryInput) =>
    put<T.DockerSettings>(`/api/docker/registries/${encodeURIComponent(id)}`, input),
  dockerRegistryDelete: (id: string) =>
    del<T.DockerSettings>(`/api/docker/registries/${encodeURIComponent(id)}`),
  dockerRegistryTest: (input: {
    id?: string;
    url?: string;
    username?: string;
    password?: string;
    insecure?: boolean;
  }) => post<T.DockerRegistryTestResult>('/api/docker/registries/test', input),
  dockerPrune: (prune?: T.DockerPrunePolicy) =>
    post<T.DockerPruneSummary>('/api/docker/prune', prune ? { prune } : {}),
  dockerRunUpdateWatch: () =>
    post<NonNullable<T.DockerSettings['lastUpdateWatch']>>('/api/docker/automations/update-watch'),
  dockerRunAutoHeal: () =>
    post<NonNullable<T.DockerSettings['lastAutoHeal']>>('/api/docker/automations/auto-heal'),
  dockerRunVulnScan: () =>
    post<NonNullable<T.DockerSettings['lastVulnScan']>>('/api/docker/automations/vuln-scan'),
  dockerDiagnostics: () => get<T.DockerDiagnostics>('/api/docker/diagnostics'),

  // Image Builds
  buildWorkspaces: () => get<T.BuildWorkspacesResponse>('/api/docker/builds/workspaces'),
  buildCreateWorkspace: (name: string) =>
    post<{ name: string; context: string }>('/api/docker/builds/workspaces', { name }),
  buildBrowseDirs: (path = '/builds') =>
    get<T.BuildBrowseResponse>(`/api/docker/builds/browse${qs({ path })}`),
  buildFiles: (context = '/builds') =>
    get<{ context: string; files: T.WorkspaceFileEntry[] }>(
      `/api/docker/builds/files${qs({ context })}`,
    ),
  buildReadFile: (context: string, path: string) =>
    get<{ path: string; content: string; size: number }>(
      `/api/docker/builds/file${qs({ context, path })}`,
    ),
  buildWriteFile: (context: string, path: string, content: string) =>
    put<{ ok: true; path: string; size: number }>('/api/docker/builds/file', {
      context,
      path,
      content,
    }),
  buildMkdir: (context: string, path: string) =>
    post<{ ok: true; path: string }>('/api/docker/builds/mkdir', { context, path }),
  buildRenameFile: (context: string, oldPath: string, newPath: string) =>
    post<{ ok: true; path: string }>('/api/docker/builds/rename', { context, oldPath, newPath }),
  buildDeleteFile: (context: string, path: string) =>
    del(`/api/docker/builds/file${qs({ context, path })}`),
  buildStart: (input: T.ImageBuildInput) => post<{ job: string }>('/api/docker/builds/start', input),
  buildJob: (job: string) => get<T.ImageBuildJob>(`/api/docker/builds/jobs/${encodeURIComponent(job)}`),
  buildCancel: (job: string) =>
    post<{ ok: true; state: string }>(`/api/docker/builds/jobs/${encodeURIComponent(job)}/cancel`),
  buildHistory: () => get<T.ImageBuildHistoryEntry[]>('/api/docker/builds/history'),
  buildDeleteHistory: (id: string) => del(`/api/docker/builds/history/${encodeURIComponent(id)}`),

  images: () => get<T.DockerImage[]>('/api/docker/images'),
  imagePull: (ref: string) => post<{ job: string }>('/api/docker/images/pull', { ref }),
  pullImage: async (
    ref: string,
    onStep?: (step: string) => void,
    opts?: { signal?: AbortSignal; maxMs?: number },
  ): Promise<T.UpdateJob> => {
    const signal = opts?.signal;
    const deadline = Date.now() + (opts?.maxMs ?? 30 * 60_000);
    const { job } = await post<{ job: string }>('/api/docker/images/pull', { ref });
    let lastStep = '';
    for (;;) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      if (Date.now() > deadline) throw new Error('Image pull timed out');
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        }, 1000);
        const onAbort = () => {
          clearTimeout(t);
          reject(new DOMException('Aborted', 'AbortError'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
      });
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const j = await get<T.UpdateJob>(`/api/docker/jobs/${encodeURIComponent(job)}`);
      if (j.step && j.step !== lastStep) {
        lastStep = j.step;
        onStep?.(j.step);
      }
      if (j.state === 'done') return j;
      if (j.state === 'failed') throw new Error(j.error ?? 'Image pull failed');
    }
  },
  imageDelete: (id: string, force = false) =>
    del(`/api/docker/images/${encodeURIComponent(id)}${force ? '?force=1' : ''}`),
  imageHistory: (id: string) =>
    get<T.ImageHistoryLayer[]>(`/api/docker/images/${encodeURIComponent(id)}/history`),
  imagesPrune: () => post<{ deleted: number; reclaimed: number }>('/api/docker/images/prune'),

  networks: () => get<T.DockerNetwork[]>('/api/docker/networks'),
  networkCreate: (input: {
    name: string;
    driver?: string;
    subnet?: string;
    gateway?: string;
    internal?: boolean;
    parent?: string;
  }) => post<{ id: string | null }>('/api/docker/networks', input),
  networkDelete: (id: string) => del(`/api/docker/networks/${encodeURIComponent(id)}`),
  networkConnect: (id: string, container: string) =>
    post(`/api/docker/networks/${encodeURIComponent(id)}/connect`, { container }),
  networkDisconnect: (id: string, container: string) =>
    post(`/api/docker/networks/${encodeURIComponent(id)}/disconnect`, { container }),

  volumes: () => get<T.DockerVolume[]>('/api/docker/volumes'),
  volumeCreate: (input: { name: string; driver?: string }) =>
    post<{ name: string }>('/api/docker/volumes', input),
  volumeDelete: (name: string, force = false) =>
    del(`/api/docker/volumes/${encodeURIComponent(name)}${force ? '?force=1' : ''}`),
  volumesPrune: () => post<{ deleted: number; reclaimed: number }>('/api/docker/volumes/prune'),

  // Stacks, Appstore, Variables & AutoUpdate
  stacks: () => get<T.Stack[]>('/api/stacks'),
  stack: (id: string) => get<T.StackDetail>(`/api/stacks/${encodeURIComponent(id)}`),
  stackFiles: (id: string) => get<T.StackFilesResponse>(`/api/stacks/${encodeURIComponent(id)}/files`),
  stackReadFile: (id: string, path: string) =>
    get<T.StackFileContent>(`/api/stacks/${encodeURIComponent(id)}/file${qs({ path })}`),
  stackWriteFile: (id: string, path: string, content: string) =>
    put<{ ok: true; path: string; size: number }>(
      `/api/stacks/${encodeURIComponent(id)}/file`,
      { path, content },
    ),
  stackMkdir: (id: string, path: string) =>
    post<{ ok: true; path: string }>(`/api/stacks/${encodeURIComponent(id)}/mkdir`, { path }),
  stackRenameFile: (id: string, oldPath: string, newPath: string) =>
    post<{ ok: true; path: string }>(`/api/stacks/${encodeURIComponent(id)}/rename`, {
      oldPath,
      newPath,
    }),
  stackDeleteFile: (id: string, path: string) =>
    del(`/api/stacks/${encodeURIComponent(id)}/file${qs({ path })}`),
  stackCreate: (input: {
    name: string;
    compose?: string;
    composeFile?: 'docker-compose.yml' | 'compose.yaml';
    env?: string;
    files?: { path: string; content: string }[];
    templateId?: string;
    variables?: Record<string, string>;
    image?: string;
    unraidConfig?: T.UnraidDeploySpec;
    git?: { url: string; branch?: string; path?: string };
  }) => post<{ id?: string; job?: string }>('/api/stacks', input),
  stackSave: (id: string, input: { compose: string; env?: string }) =>
    put<{ id: string }>(`/api/stacks/${encodeURIComponent(id)}`, input),
  stackDelete: (id: string) => del(`/api/stacks/${encodeURIComponent(id)}`),
  stackAction: (
    id: string,
    action: 'up' | 'down' | 'restart' | 'pull' | 'sync' | 'start' | 'stop',
  ) => post<{ job: string }>(`/api/stacks/${encodeURIComponent(id)}/${action}`),
  stackJob: (job: string) => get<T.StackJob>(`/api/stacks/jobs/${encodeURIComponent(job)}`),
  waitStackJob: async (
    job: string,
    onUpdate?: (j: T.StackJob) => void,
    opts?: { signal?: AbortSignal; maxMs?: number },
  ): Promise<T.StackJob> => {
    const signal = opts?.signal;
    const deadline = Date.now() + (opts?.maxMs ?? 20 * 60_000);
    for (;;) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      if (Date.now() > deadline) throw new Error('Stack operation timed out');
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        }, 900);
        const onAbort = () => {
          clearTimeout(t);
          reject(new DOMException('Aborted', 'AbortError'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
      });
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const j = await get<T.StackJob>(`/api/stacks/jobs/${encodeURIComponent(job)}`);
      onUpdate?.(j);
      if (j.state === 'done') return j;
      if (j.state === 'failed') throw new Error(j.error ?? 'Stack operation failed');
    }
  },

  appStore: (params: {
    q?: string;
    category?: string;
    sort?: string;
    official?: boolean;
    deprecated?: boolean;
    page?: number;
    limit?: number;
  }) =>
    get<T.AppStoreResponse>(
      `/api/appstore${qs({
        q: params.q,
        category: params.category,
        sort: params.sort,
        official: params.official ? '1' : undefined,
        deprecated: params.deprecated ? '1' : undefined,
        page: params.page,
        limit: params.limit,
      })}`,
    ),
  appStoreTemplate: (id: string) =>
    get<T.AppStoreTemplate>(`/api/appstore/${encodeURIComponent(id)}`),
  appStoreSync: () => post<T.AppStoreMeta>('/api/appstore/sync'),
  appStorePreview: (spec: T.UnraidDeploySpec) =>
    post<{ compose: string }>('/api/appstore/preview', spec),

  variables: () => get<Record<string, string>>('/api/variables'),
  variableSet: (name: string, value: string) =>
    put(`/api/variables/${encodeURIComponent(name)}`, { value }),
  variableDelete: (name: string) => del(`/api/variables/${encodeURIComponent(name)}`),

  autoUpdate: () => get<T.AutoUpdateConfig>('/api/autoupdate'),
  autoUpdateSave: (patch: Partial<T.AutoUpdateConfig>) =>
    put<T.AutoUpdateConfig>('/api/autoupdate', patch),
  autoUpdateRun: () => post<{ started: boolean }>('/api/autoupdate/run'),

  // Virtual Machines
  vms: () => get<T.VmsResponse>('/api/vms'),
  vmAction: (
    id: string,
    action: 'start' | 'stop' | 'pause' | 'resume' | 'force-stop' | 'reboot' | 'reset',
  ) => post(`/api/vms/${encodeURIComponent(id)}/${action}`),

  // Users
  users: () => get<T.HaloUser[]>('/api/users'),
  createUser: (u: { name: string; role: T.Role; description?: string; password: string }) =>
    post<T.HaloUser>('/api/users', u),
  updateUser: (
    id: string,
    u: { role: T.Role; description?: string; password?: string; disabled?: boolean },
  ) => put<T.HaloUser>(`/api/users/${encodeURIComponent(id)}`, u),
  deleteUser: (id: string) => del(`/api/users/${encodeURIComponent(id)}`),
  resetUser2fa: (id: string) => del(`/api/users/${encodeURIComponent(id)}/2fa`),
  unraidUsers: () => get<T.UnraidUsersResponse>('/api/unraid-users'),

  // Backups
  backups: () => get<T.BackupJob[]>('/api/backups'),
  createBackup: (b: Partial<T.BackupJob>) => post<T.BackupJob>('/api/backups', b),
  updateBackup: (id: string, b: Partial<T.BackupJob>) =>
    put<T.BackupJob>(`/api/backups/${encodeURIComponent(id)}`, b),
  toggleBackup: (id: string, enabled: boolean) =>
    patch<T.BackupJob>(`/api/backups/${encodeURIComponent(id)}`, { enabled }),
  deleteBackup: (id: string) => del(`/api/backups/${encodeURIComponent(id)}`),
  runBackup: (id: string) => post<T.BackupJob>(`/api/backups/${encodeURIComponent(id)}/run`),
  cancelBackup: (id: string) => post(`/api/backups/${encodeURIComponent(id)}/cancel`),
  snapshots: (id: string) =>
    get<T.Snapshot[]>(`/api/backups/${encodeURIComponent(id)}/snapshots`),
  restore: (id: string, snapshot: string, inPlace: boolean) =>
    post<{ target: string; files: number }>(`/api/backups/${encodeURIComponent(id)}/restore`, {
      snapshot,
      inPlace,
    }),

  // Logs, Alerts, Events & Diagnostics
  logs: (q: { level?: string; source?: string; q?: string; cursor?: number; limit?: number }) =>
    get<T.LogsPage>(`/api/logs${qs(q)}`),
  alerts: () => get<T.Alert[]>('/api/alerts'),
  markAlerts: (ids: string[] | 'all') => post('/api/alerts/read', { ids }),
  events: (after: number) =>
    get<{
      seq: number;
      events: { seq: number; type: string; name?: string; ok?: boolean; error?: string }[];
    }>(`/api/events?after=${after}`),
  diagnostics: () => get<T.Diagnostics>('/api/diagnostics'),

  // File Manager & Share Links
  fileRoots: () => get<T.FileRoot[]>('/api/files/roots'),
  fileList: (root: string, path: string, hidden = false) =>
    get<T.DirListing>(`/api/files/list${qs({ root, path, hidden: hidden ? '1' : undefined })}`),
  fileSearch: (root: string, path: string, q: string, hidden = false) =>
    get<T.SearchResult>(
      `/api/files/search${qs({ root, path, q, hidden: hidden ? '1' : undefined })}`,
    ),
  fileText: (root: string, path: string) =>
    get<T.TextFile>(`/api/files/text${qs({ root, path })}`),
  fileSaveText: (root: string, path: string, text: string, mtime: string) =>
    put<{ mtime: string }>('/api/files/text', { root, path, text, mtime }),
  fileMkdir: (root: string, path: string, name: string) =>
    post('/api/files/mkdir', { root, path, name }),
  fileRename: (root: string, path: string, newName: string) =>
    post('/api/files/rename', { root, path, newName }),
  fileTransfer: (b: {
    root: string;
    paths: string[];
    destRoot: string;
    destPath: string;
    copy: boolean;
    overwrite?: boolean;
  }) => post<{ done: string[] }>('/api/files/transfer', b),
  fileDelete: (root: string, paths: string[]) =>
    post<{ deleted: number }>('/api/files/delete', { root, paths }),
  fileDownloadUrl: (root: string, path: string, inline = false) =>
    `/api/files/download${qs({ root, path, inline: inline ? '1' : undefined })}`,
  fileOwners: () => get<T.OwnersList>('/api/files/owners'),
  fileSetPermissions: (b: {
    root: string;
    paths: string[];
    mode?: string;
    fileMode?: string;
    uid?: number | null;
    gid?: number | null;
    recursive?: boolean;
  }) => post<{ updated: number }>('/api/files/permissions', b),
  fileShares: () => get<T.ShareLink[]>('/api/files/shares'),
  fileCreateShare: (b: {
    root: string;
    path: string;
    expiresInHours?: number | null;
    maxDownloads?: number | null;
    password?: string;
    note?: string;
  }) => post<T.ShareLink>('/api/files/shares', b),
  fileDeleteShare: (id: string) => del(`/api/files/shares/${encodeURIComponent(id)}`),

  fileUpload: (
    root: string,
    path: string,
    file: File,
    overwrite: boolean,
    onProgress: (loaded: number) => void,
    signal: AbortSignal,
  ) =>
    new Promise<{ name: string; size: number; mtime: string }>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open(
        'POST',
        `/api/files/upload${qs({ root, path, name: file.name, overwrite: overwrite ? '1' : undefined })}`,
      );
      xhr.withCredentials = true;
      xhr.setRequestHeader('x-halo', '1');
      xhr.setRequestHeader('content-type', file.type || 'application/octet-stream');
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable) onProgress(ev.loaded);
      };
      const onAbort = () => xhr.abort();
      const cleanup = () => signal.removeEventListener('abort', onAbort);
      xhr.onload = () => {
        cleanup();
        let body: { name?: string; size?: number; mtime?: string; error?: string } = {};
        try {
          body = JSON.parse(xhr.responseText);
        } catch {
          // Non-JSON response
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(body as { name: string; size: number; mtime: string });
        } else {
          if (xhr.status === 401) window.dispatchEvent(new Event(UNAUTHORIZED));
          reject(new ApiError(xhr.status, body.error ?? `${xhr.status} ${xhr.statusText}`));
        }
      };
      xhr.onerror = () => {
        cleanup();
        reject(new ApiError(0, 'Network error during upload'));
      };
      xhr.onabort = () => {
        cleanup();
        reject(new DOMException('Cancelled', 'AbortError'));
      };
      if (signal.aborted) {
        xhr.abort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      xhr.send(file);
    }),

  // Unraid Tools, Settings, Diagnostics & SSH
  toolsOverview: () => get<T.ToolsOverview>('/api/tools/overview'),
  toolsDevices: () => get<T.SystemDevicesResponse>('/api/tools/devices'),
  toolsCpuPinning: () => get<T.CpuPinningResponse>('/api/tools/cpu-pinning'),
  toolsPlugins: () => get<T.PluginsResponse>('/api/tools/plugins'),
  toolsProcesses: () => get<T.ProcessesResponse>('/api/tools/processes'),
  toolsSettings: () => get<T.UnraidSettingsResponse>('/api/tools/settings'),
  toolsUpdateSettings: (body: {
    disk?: Partial<{
      startArray: boolean;
      spindownDelay: number;
      mdWriteMethod: string;
      shutdownTimeout: number;
    }>;
    ident?: Partial<{
      comment: string;
      model: string;
      workgroup: string;
      localTld: string;
      useNtp: boolean;
      ntpServers: string[];
    }>;
    share?: Partial<{ moverLogging: boolean; moverSchedule: string }>;
  }) =>
    put<{ ok: true; applied: string[]; settings: T.UnraidSettingsResponse }>(
      '/api/tools/settings',
      body,
    ),
  toolsSaveConfigFile: (name: 'go' | 'smb-extra.conf' | 'vfio-pci.cfg', content: string) =>
    put<{ ok: true; name: string; via: string }>('/api/tools/config-file', { name, content }),
  toolsRunAction: (
    action:
      | 'mover-start'
      | 'mover-stop'
      | 'spin-all-up'
      | 'spin-all-down'
      | 'fstrim'
      | 'reboot'
      | 'shutdown'
      | 'cpu-governor'
      | 'user-script',
    extra?: { governor?: string; script?: string },
  ) =>
    post<{ ok: boolean; via: string; message: string; output?: string; code?: number }>(
      '/api/tools/action',
      { action, ...(extra ?? {}) },
    ),
  toolsDiagnosticsUrl: (anonymize = true) =>
    `/api/tools/diagnostics-zip?anonymize=${anonymize ? '1' : '0'}`,
  toolsFlashBackupUrl: () => '/api/tools/flash-backup',

  sshProfile: () => get<T.SshProfile>('/api/tools/ssh/profile'),
  sshSaveProfile: (body: {
    host?: string;
    port?: number;
    username?: string;
    authType?: 'password' | 'key';
    saveCredentials?: boolean;
    password?: string;
    privateKey?: string;
    passphrase?: string;
    clearCredentials?: boolean;
    clearHostKey?: string;
  }) => put<T.SshProfile>('/api/tools/ssh/profile', body),
  sshTest: (body: T.SshConnectInput) =>
    post<{ ok: true; host: string; port: number; username: string; fingerprint: string; info: string }>(
      '/api/tools/ssh/test',
      body,
    ),
  sshConnect: (body: T.SshConnectInput) =>
    post<T.SshConnectionTicket>('/api/tools/ssh/connect', body),
  sshResize: (sessionId: string, w: number, h: number) =>
    post(`/api/tools/ssh/${encodeURIComponent(sessionId)}/resize?w=${w}&h=${h}`),
  sshClose: (sessionId: string) => del(`/api/tools/ssh/${encodeURIComponent(sessionId)}`),
};
