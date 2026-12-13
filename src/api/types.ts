export type Role = 'viewer' | 'operator' | 'admin';

export interface Session {
  name: string;
  role: Role;
  source: 'halo' | 'unraid';
  since: string;
  twoFactor: boolean;
  mustEnrol?: boolean;
}

export interface AuthStatus {
  needsSetup: boolean;
  unraidLogin: boolean;
  unraidLoginUnsupported?: boolean;
  session: Session | null;
}

export interface TwoFactorStatus {
  enabled: boolean;
  enabledAt: string | null;
  recoveryLeft: number;
  required: boolean;
}

export interface TwoFactorSetup {
  secret: string;
  uri: string;
  qrSvg: string;
}

export interface SessionInfo {
  id: string;
  user: string;
  source: 'halo' | 'unraid';
  created: string;
  lastSeen: string;
  expires: string;
  ip: string;
  ua: string;
  current: boolean;
}

export interface SecurityPolicy {
  require2faForAdmins: boolean;
  rootTwoFactor: boolean;
}

export interface AuditEntry {
  ts: string;
  user: string | null;
  ip: string;
  action: string;
  ok: boolean;
  error?: string;
  detail?: Record<string, unknown>;
}

export interface AuditPage {
  items: AuditEntry[];
  nextCursor: number | null;
  total: number;
}

export interface CustomLink {
  id: string;
  name: string;
  url: string;
  icon?: string;
}

export interface AppShortcutOverride {
  name?: string;
  url?: string;
  icon?: string;
  hidden?: boolean;
}

export type DashboardSectionId = 'apps' | 'performance' | 'services' | 'storage' | 'zfs' | 'activity';

export interface UserPrefs {
  dashboard: { order: DashboardSectionId[]; hidden: DashboardSectionId[] };
  links: CustomLink[];
  appOverrides?: Record<string, AppShortcutOverride>;
  appOrder?: string[];
}

export type ChannelType = 'ntfy' | 'discord' | 'gotify' | 'telegram' | 'webhook';

export interface NotifyChannel {
  id: string;
  type: ChannelType;
  name: string;
  enabled: boolean;
  minSeverity: 'info' | 'warning' | 'critical';
  server?: string;
  topic?: string;
  url?: string;
  chatId?: string;
  tokenSet: boolean;
  tokenHint: string;
  lastOkAt?: string;
  lastError?: string | null;
  lastErrorAt?: string;
}

export interface NotifyRules {
  unraidNotifications: boolean;
  diskHealth: boolean;
  diskTemp: boolean;
  arrayStopped: boolean;
  parityFinished: boolean;
  backupFailed: boolean;
  backupSucceeded: boolean;
  containerStopped: boolean;
  vmCrashed: boolean;
  cpuTemp: boolean;
  cpuTempLimit: number;
  upsOnBattery: boolean;
  newSignIn: boolean;
  securityChanges: boolean;
  autoUpdate: boolean;
}

export interface NotifyDelivery {
  ts: string;
  title: string;
  message: string;
  severity: 'info' | 'warning' | 'critical';
  delivered: string[];
  failed: string[];
}

export interface NotifyState {
  channels: NotifyChannel[];
  rules: NotifyRules;
  recent: NotifyDelivery[];
}

/** A process holding a DRM GPU open. Load/VRAM only when Halo can read its fdinfo. */
export interface GpuProcess {
  pid?: number;
  name: string;
  container?: string | null;
  /** Number of DRM clients sharing this name when processes cannot be told apart. */
  clients?: number;
  usage?: number;
  engines?: Record<string, number>;
  vramBytes?: number;
}

export interface GpuMetrics {
  id: string;
  index: number;
  name: string;
  vendor?: 'NVIDIA' | 'AMD' | 'Intel' | '';
  usage: number;
  hasUsage?: boolean;
  clockMhz?: number;
  maxClockMhz?: number;
  vramUsed: number;
  vramTotal: number;
  temp: number;
  powerW: number;
  powerLimitW?: number;
  pstate?: string;
  fanPct?: number;
  encoderSessions: number;
  bus: string;
  driver?: string;
  probe?: 'pci' | 'vfio';
  /** Undefined when the source is unavailable; empty when nothing uses the GPU. */
  processes?: GpuProcess[];
  history: number[];
}

export interface NicMetrics {
  name: string;
  up: boolean;
  speedMbps: number;
  rx: number;
  tx: number;
  rxTotal: number;
  txTotal: number;
  rxErrors: number;
  txErrors: number;
  rxDropped?: number;
  txDropped?: number;
  rxHistory: number[];
  txHistory: number[];
}

export interface Sensor {
  id: string;
  chip: string;
  label: string;
  value: number;
  max: number;
  unit: '°C' | 'RPM' | 'W';
}

export interface UpsInfo {
  model: string;
  status: string;
  onBattery: boolean;
  load: number;
  charge: number;
  runtimeMin: number;
  nominalW: number;
}

export interface DiskIoDevice {
  name: string;
  readBps: number;
  writeBps: number;
  busyPct: number;
}

export interface DiskIoInfo {
  readBps: number;
  writeBps: number;
  devices: DiskIoDevice[];
  readHistory: number[];
  writeHistory: number[];
}

export interface SystemInfo {
  source: 'host' | 'api';
  sampleSec: number;
  hostname: string;
  hostIp?: string | null;
  version: string;
  kernel: string;
  uptime: number;
  load: number[];
  motherboard: string | null;
  cpu: {
    model: string;
    cores: number;
    threads: number;
    freqMhz: number | null;
    usage: number;
    user: number;
    system: number;
    iowait: number;
    perThread: number[];
    temp: number | null;
    powerW?: number | null;
    history: number[];
  };
  memory: {
    total: number;
    used: number;
    effectiveUsed?: number;
    available: number;
    free: number;
    buffers: number;
    cached: number;
    reclaimable: number;
    zfsArc: number;
    swapTotal: number;
    swapUsed: number;
    history: number[];
  };
  diskIo: DiskIoInfo | null;
  gpus: GpuMetrics[];
  gpuError?: string | null;
  network: NicMetrics[];
  sensors: Sensor[];
  ups: UpsInfo | null;
  upsError: string | null;
}

export type DiskRole = 'parity' | 'data' | 'cache' | 'flash';
export type DiskStatus = 'active' | 'standby' | 'disabled' | 'missing' | 'emulated';

export interface SmartAttr {
  id: number;
  name: string;
  value: number;
  worst: number;
  thresh: number;
  raw: number;
  critical: boolean;
  acked?: boolean;
  ackedRaw?: number;
}

export interface DiskAck {
  at: string;
  by: string;
  errors?: number;
  attrs: Record<string, number>;
}

export interface Disk {
  id: string;
  name: string;
  role: DiskRole;
  device: string;
  model: string;
  serial: string;
  sizeBytes: number;
  usedBytes: number;
  fsSizeBytes: number;
  fs: string;
  kind: 'HDD' | 'SSD' | 'NVMe' | 'USB';
  temp: number | null;
  status: DiskStatus;
  rawStatus: string;
  health: 'ok' | 'warn' | 'danger';
  reads: number;
  writes: number;
  errors: number;
  errorsAcked?: boolean;
  acked?: DiskAck | null;
  powerOnHours: number;
  smart: SmartAttr[];
  smartInfo: Record<string, string>;
  tempHistory: number[];
  warnTemp: number;
  critTemp: number;
}

export interface ParityRun {
  date: string;
  durationSec: number;
  speedMBs: number;
  errors: number;
  action?: string;
  result: string;
}

export interface ParityState {
  running: boolean;
  paused: boolean;
  correcting: boolean;
  action: string;
  progress: number;
  speedMBs: number;
  etaSec: number;
  errors: number;
  lastCheck: { date: string; durationSec: number; errors: number; speedMBs: number } | null;
  history: ParityRun[];
  lastExit: string | null;
}

export interface ArrayInfo {
  source: 'emhttp' | 'api';
  state: string;
  fsState: string;
  totalBytes: number;
  usedBytes: number;
  protected: boolean;
  parity: ParityState;
  disks: Disk[];
  canSpin: boolean;
}

export interface Share {
  name: string;
  comment: string;
  cache: string;
  pool: string;
  sizeBytes: number;
  usedBytes: number;
  freeBytes: number;
}

export interface ZfsArcStats {
  sizeBytes: number;
  targetBytes: number;
  minBytes: number;
  maxBytes: number;
  mfuBytes: number;
  mruBytes: number;
  hits: number;
  misses: number;
  hitRatioPct: number;
  demandHits: number;
  demandMisses: number;
  prefetchHits: number;
  prefetchMisses: number;
  l2SizeBytes: number;
  l2Hits: number;
  l2Misses: number;
  l2HitRatioPct: number;
}

export interface ZfsPluginConfig {
  installed: boolean;
  exclusionPattern: string;
  snapshotPattern: string;
  destructiveMode: boolean;
}

export interface ZfsVdev {
  name: string;
  state: string;
  read: number;
  write: number;
  cksum: number;
  note: string;
  depth: number;
  isGroup: boolean;
}

export interface ZfsScanInfo {
  raw: string;
  state: 'idle' | 'scrubbing' | 'resilvering' | 'paused' | 'canceled' | 'completed';
  progressPct: number | null;
  errors: number;
  lastDate: string | null;
  repaired: string | null;
}

export interface ZfsPoolSummary {
  name: string;
  sizeBytes: number;
  allocBytes: number;
  freeBytes: number;
  fragPct: number | null;
  capPct: number;
  dedup: number;
  health: string;
  readErrors: number;
  writeErrors: number;
  cksumErrors: number;
  scan: ZfsScanInfo | null;
  datasetCount: number;
  snapshotCount: number;
}

export interface ZfsPool extends ZfsPoolSummary {
  status: string | null;
  action: string | null;
  errors: string;
  vdevs: ZfsVdev[];
}

export interface ZfsDataset {
  name: string;
  pool: string;
  parent: string | null;
  depth: number;
  type: 'filesystem' | 'volume';
  usedBytes: number;
  availBytes: number;
  referBytes: number;
  mountpoint: string | null;
  compressRatio: number;
  compression: string;
  quotaBytes: number;
  readonly: boolean;
  atime: boolean;
  recordsizeBytes: number;
  encryption: string | null;
  keystatus: string | null;
  origin: string | null;
  snapshotCount: number;
  snapshotsUsedBytes: number;
  excluded: boolean;
}

export interface ZfsSnapshot {
  fullName: string;
  dataset: string;
  name: string;
  usedBytes: number;
  referBytes: number;
  createdAt: string | null;
}

export interface ZfsSummaryResponse {
  mode: 'proc' | 'ssh-cached';
  sshConfigured: boolean;
  hasZfs: boolean;
  fetchedAt: string | null;
  arc: ZfsArcStats | null;
  pools: ZfsPoolSummary[];
  datasetCount: number;
  snapshotCount: number;
  pluginInstalled: boolean;
}

export interface ZfsOverviewResponse {
  mode: 'proc' | 'ssh' | 'ssh-cached';
  sshConfigured: boolean;
  zfsInstalled: boolean;
  fetchedAt: string | null;
  error: string | null;
  arc: ZfsArcStats | null;
  pools: ZfsPool[];
  datasets: ZfsDataset[];
  snapshots: ZfsSnapshot[];
  pluginConfig: ZfsPluginConfig;
}

export interface Container {
  id: string;
  name: string;
  image: string;
  tag: string;
  state: 'running' | 'exited' | 'paused' | 'restarting' | 'created' | 'dead';
  health?: 'healthy' | 'unhealthy' | 'starting' | null;
  status: string;
  autoStart: boolean | null;
  updateAvailable: boolean;
  labels?: Record<string, string>;
  cpu: number;
  memBytes: number;
  memLimit: number;
  network: string;
  ip?: string | null;
  ports: string[];
  portMap: { private: number; public: number; type?: string }[];
  webUi: string | null;
  icon: string | null;
  managed: string | null;
  createdAt: string;
  cpuHistory: number[];
}

export interface UpdateJob {
  state: 'running' | 'done' | 'failed';
  step: string;
  result: {
    unchanged: boolean;
    via: 'unraid' | 'halo';
    id?: string;
    dependents?: string[];
    dependentErrors?: string[];
  } | null;
  error: string | null;
}

export interface UpdateCheckResult {
  updates: string[];
  total: number;
  unknown: { name: string; reason: string }[];
  unraid: string;
}

export interface Vm {
  id: string;
  uuid: string;
  name: string;
  state: 'running' | 'stopped' | 'paused' | 'suspended' | 'crashed' | 'idle' | 'unknown';
  controllable: boolean;
  autostart: boolean;
  vcpus: number;
  memoryBytes: number;
  os: string;
  template: string;
  icon: string;
  firmware: string;
  disks: { device?: string; source: string; target: string; bus: string; format: string }[];
  nics: { mac: string; bridge: string; model: string }[];
  graphics: { type?: string; port: number; websocket: number } | null;
  passthrough: number;
  passthroughDevices: string[];
  hardwareSource: 'xml' | 'qemu' | 'none';
  pid: number | null;
  rssBytes: number;
  cpuPct: number | null;
}

export interface VmsResponse {
  vms: Vm[];
  apiError: string | null;
  libvirt: boolean;
  libvirtDir?: string;
}

export interface HaloUser {
  id: string;
  name: string;
  role: Role;
  description: string;
  createdAt: string;
  lastLogin: string | null;
  disabled: boolean;
  source: 'halo';
  twoFactor: boolean;
}

export interface UnraidUsersResponse {
  available: boolean;
  users: { name: string; description: string; idx: number }[];
  access: Record<string, Record<string, string>>;
}

export interface BackupRun {
  at: string;
  status: 'success' | 'failed' | 'cancelled';
  durationSec: number;
  sizeBytes: number;
  copiedBytes?: number;
  snapshot?: string;
  error?: string;
}

export interface BackupJob {
  id: string;
  name: string;
  source: string;
  destination: string;
  schedule: string;
  scheduleLabel: string;
  nextRun: string | null;
  retention: number;
  exclude: string[];
  enabled: boolean;
  status: 'idle' | 'running' | 'success' | 'failed';
  progress: number;
  speedMBs: number;
  currentFile: string | null;
  lastRun: string | null;
  lastSizeBytes: number;
  lastError: string | null;
  history: BackupRun[];
}

export interface Snapshot {
  name: string;
  createdAt?: string;
  files?: number;
  bytes?: number;
  copiedBytes?: number;
  copied?: number;
  linked?: number;
  durationSec?: number;
}

export type LogLevel = 'info' | 'warn' | 'error' | 'debug';

export interface LogEntry {
  id: string;
  ts: string;
  source: string;
  level: LogLevel;
  message: string;
}

export interface LogsPage {
  items: LogEntry[];
  nextCursor: number | null;
  total: number;
  sources: string[];
}

export interface Alert {
  id: string;
  ts: string;
  severity: 'info' | 'warning' | 'alert';
  title: string;
  detail: string;
  source: string;
  read: boolean;
  link: string | null;
}

export interface DiagnosticCheck {
  key: string;
  label: string;
  ok: boolean;
  detail: string;
  fix: string | null;
}

export interface Diagnostics {
  checks: DiagnosticCheck[];
  api: {
    configured: boolean;
    ok: boolean | null;
    lastError: string | null;
    lastOkAt: string | null;
    pruned: Record<string, string[]>;
  };
  dataDir: string;
}

export type FileKind = 'folder' | 'image' | 'video' | 'audio' | 'pdf' | 'archive' | 'text' | 'file';

export interface FileRoot {
  id: string;
  name: string;
  path: string;
  available: boolean;
  total: number;
  free: number;
}

export interface FileEntry {
  name: string;
  type: 'dir' | 'file';
  kind: FileKind;
  size: number | null;
  mtime: string;
  mode: string;
  uid: number;
  gid: number;
  owner: string;
  group: string;
  link: string | null;
}

export interface OwnersList {
  users: { id: number; name: string }[];
  groups: { id: number; name: string }[];
}

export interface ShareLink {
  id: string;
  root: string;
  path: string;
  name: string;
  type: 'dir' | 'file';
  size: number | null;
  createdAt: string;
  createdBy: string | null;
  expiresAt: string | null;
  maxDownloads: number | null;
  downloads: number;
  note: string | null;
  hasPassword: boolean;
  expired: boolean;
  exhausted: boolean;
  active: boolean;
}

export interface DirListing {
  root: string;
  path: string;
  entries: FileEntry[];
  truncated: boolean;
  hiddenCount: number;
}

export interface TextFile {
  text?: string;
  binary?: boolean;
  tooLarge?: boolean;
  size: number;
  mtime: string;
}

export interface SearchHit {
  name: string;
  path: string;
  type: 'dir' | 'file';
  kind: FileKind;
  size: number | null;
  mtime: string | null;
}

export interface SearchResult {
  results: SearchHit[];
  scanned: number;
  timedOut: boolean;
  capped: boolean;
}

/* ---------------- Docker Resources, Stacks, Appstore, AutoUpdate ---------- */
export interface ContainerInspect {
  id: string;
  name: string;
  image?: string;
  status?: string;
  created?: string;
  startedAt?: string;
  finishedAt?: string;
  env: string[];
  envRedacted?: boolean;
  cmd?: string[] | null;
  entrypoint?: string[] | null;
  workingDir?: string;
  user?: string;
  labels: Record<string, string>;
  binds: string[];
  restartPolicy?: string;
  networkMode?: string;
  privileged: boolean;
  memory?: number;
  cpus?: number;
  ports: { ip?: string; hostPort?: string; containerPort: string }[];
  networks: { name: string; ip?: string }[];
  logDriver?: string;
}

export interface CreateContainerInput {
  name?: string;
  image: string;
  cmd?: string[];
  env?: { key: string; value: string }[];
  ports?: { host?: string; container: string; proto?: 'tcp' | 'udp' }[];
  binds?: string[];
  network?: string;
  restart?: 'no' | 'always' | 'unless-stopped' | 'on-failure';
  privileged?: boolean;
  start?: boolean;
}

export interface DockerImage {
  id: string;
  tags: string[];
  size: number;
  created: string | null;
  usedBy: string[];
}

export interface ImageHistoryLayer {
  id: string;
  created: number;
  author: string;
  size: number;
  comment: string;
  tags: string[];
}

export interface DockerNetwork {
  id: string;
  name: string;
  driver: string;
  scope: string;
  internal: boolean;
  created: string | null;
  subnet?: string;
  gateway?: string;
  labels: Record<string, string>;
  containers: { id?: string; name: string; ipv4?: string; state?: string }[];
}

export interface DockerVolume {
  name: string;
  driver: string;
  scope: string;
  mountpoint: string;
  labels: Record<string, string>;
  created: string | null;
  usedBy: string[];
}

export interface DockerEvent {
  time: string;
  type: string;
  action: string;
  name: string;
  detail?: string;
}

export interface StackSource {
  type: 'local' | 'git' | 'external';
  url?: string;
  branch?: string | null;
  path?: string | null;
  configFiles?: string | null;
}

export interface Stack {
  id: string;
  name: string;
  source: StackSource;
  templateId: string | null;
  templateName?: string | null;
  templateIcon?: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  hasCompose: boolean;
  hasEnv: boolean;
  readOnly: boolean;
  lastAction: { action: string; state: 'done' | 'failed'; at: string; error: string | null } | null;
  services: number;
  running: number;
  containers: { id: string; name: string; state: string }[];
}

export interface StackDetail {
  id: string;
  name: string;
  source: StackSource;
  templateId: string | null;
  composeFile?: string;
  compose: string;
  env?: string;
  envRedacted?: boolean;
  readOnly: boolean;
}

export interface WorkspaceFileEntry {
  path: string;
  name: string;
  type: 'file' | 'dir';
  size: number;
  locked: boolean;
}

export interface StackFilesResponse {
  id: string;
  readOnly: boolean;
  composeFile: string;
  files: WorkspaceFileEntry[];
}

export interface StackFileContent {
  path: string;
  content: string;
  redacted?: boolean;
  size: number;
  locked: boolean;
  readOnly: boolean;
}

export interface StackJob {
  state: 'running' | 'done' | 'failed';
  action: string;
  output: string[];
  error: string | null;
  result?: { id: string };
}

export type UnraidConfigKind = 'port' | 'path' | 'env' | 'device' | 'label';

export interface UnraidConfigEntry {
  id: string;
  kind: UnraidConfigKind;
  name: string;
  target: string;
  value: string;
  default: string;
  mode: string;
  description: string;
  display: string;
  advanced: boolean;
  required: boolean;
  secret: boolean;
  multiline: boolean;
}

export interface TemplateVar {
  name: string;
  label: string;
  default?: string;
  required?: boolean;
  secret?: boolean;
  hint?: string;
  kind?: UnraidConfigKind;
  target?: string;
  mode?: string;
  advanced?: boolean;
}

export interface AppStoreCard {
  id: string;
  name: string;
  repository: string;
  author: string;
  icon: string;
  category: string;
  categoryLabel: string;
  categories: string[];
  description: string;
  official: boolean;
  beta: boolean;
  deprecated: boolean;
  downloads: number;
  stars: number;
  trending: number;
  firstSeen: number;
  lastUpdate: number;
}

export interface AppStoreCategory {
  id: string;
  label: string;
  count: number;
}

export interface AppStoreMeta {
  caCount: number;
  lastUpdated: string | null;
  syncedAt: string | null;
  stale: boolean;
  error: string | null;
}

export interface AppStoreResponse {
  items: AppStoreCard[];
  total: number;
  page: number;
  pages: number;
  limit: number;
  categories: AppStoreCategory[];
  meta: AppStoreMeta;
}

export interface AppStoreTemplate extends AppStoreCard {
  subcategories: string[];
  overview: string;
  webui: string;
  project: string;
  support: string;
  registry: string;
  readme: string;
  templateUrl: string;
  requires: string;
  caComment: string;
  network: string;
  privileged: boolean;
  extraParams: string;
  postArgs: string;
  serviceName: string;
  restart: string;
  branches: { tag: string; description: string }[];
  entries: UnraidConfigEntry[];
  variables: TemplateVar[];
  compose: string;
}

export interface UnraidDeploySpec {
  serviceName?: string;
  templateName?: string;
  repository: string;
  network?: string;
  privileged?: boolean;
  restart?: string;
  webui?: string;
  icon?: string;
  extraParams?: string;
  postArgs?: string;
  entries: {
    kind: UnraidConfigKind;
    name?: string;
    target: string;
    value: string;
    mode?: string;
    required?: boolean;
    default?: string;
  }[];
}

export interface AutoUpdateResult {
  id: string;
  name: string;
  ok: boolean;
  unchanged?: boolean;
  error?: string;
}

export interface AutoUpdateConfig {
  enabled: boolean;
  cron: string;
  cronDescription: string;
  mode: 'all' | 'labels' | 'list';
  labels: string[];
  names: string[];
  running: boolean;
  next: string | null;
  lastRun: {
    at: string;
    trigger: string;
    results: AutoUpdateResult[];
  } | null;
}

/* --------------- Docker Settings, Prune, Automations & Diagnostics ------- */
export type ContainerPruneMode = 'none' | 'stopped' | 'older';
export type ImagePruneMode = 'none' | 'dangling' | 'unused' | 'older';
export type VolumePruneMode = 'none' | 'anonymous' | 'all';
export type NetworkPruneMode = 'none' | 'unused' | 'older';
export type BuildCachePruneMode = 'none' | 'unused' | 'all' | 'older';
export type UpdateRegistryMode = 'auto' | 'dockerhub' | 'ghcr' | 'default';

export interface DockerRegistry {
  id: string;
  name: string;
  url: string;
  username: string;
  passwordSet: boolean;
  passwordHint: string;
  insecure: boolean;
  isDefault: boolean;
}

export interface DockerRegistryInput {
  name?: string;
  url: string;
  username?: string;
  password?: string;
  clearPassword?: boolean;
  insecure?: boolean;
  setAsDefault?: boolean;
}

export interface DockerRegistryTestResult {
  ok: boolean;
  status: number;
  endpoint: string;
  authRequired: boolean;
  message: string;
}

export interface DockerPrunePolicy {
  containers: { mode: ContainerPruneMode; olderThan: string };
  images: { mode: ImagePruneMode; olderThan: string };
  volumes: { mode: VolumePruneMode };
  networks: { mode: NetworkPruneMode; olderThan: string };
  buildCache: { mode: BuildCachePruneMode; olderThan: string };
}

export interface DockerPruneSummary {
  at: string;
  trigger: string;
  reclaimedBytes: number;
  containers: { deleted: number; reclaimed: number; skipped: boolean };
  images: { deleted: number; reclaimed: number; skipped: boolean };
  volumes: { deleted: number; reclaimed: number; skipped: boolean };
  networks: { deleted: number; reclaimed: number; skipped: boolean };
  buildCache: { deleted: number; reclaimed: number; skipped: boolean };
  errors: string[];
}

export interface DockerSettings {
  general: {
    defaultRegistry: string;
    baseServerUrl: string;
    updateCheckRegistry: UpdateRegistryMode;
    autoInjectEnv: boolean;
  };
  registries: DockerRegistry[];
  prune: DockerPrunePolicy;
  automations: {
    updateWatcher: {
      enabled: boolean;
      cron: string;
      cronDescription: string;
      next: string | null;
      eventDriven: boolean;
      running: boolean;
    };
    scheduledPrune: {
      enabled: boolean;
      cron: string;
      cronDescription: string;
      next: string | null;
      running: boolean;
    };
    autoHeal: {
      enabled: boolean;
      cron: string;
      cronDescription: string;
      next: string | null;
      mode: 'all' | 'labels';
      labels: string[];
      cooldownMin: number;
      running: boolean;
    };
    vulnScan: {
      enabled: boolean;
      cron: string;
      cronDescription: string;
      next: string | null;
      running: boolean;
      trivyAvailable: boolean;
    };
    githubTokenSet: boolean;
    githubTokenHint: string;
  };
  lastPrune: DockerPruneSummary | null;
  lastUpdateWatch: {
    at: string;
    trigger: string;
    total: number;
    updates: string[];
    unknownCount: number;
  } | null;
  lastAutoHeal: {
    at: string;
    trigger: string;
    healed: string[];
    failed: { name: string; error: string }[];
  } | null;
  lastVulnScan: {
    at: string;
    trigger: string;
    scanned: number;
    results: {
      image: string;
      critical: number;
      high: number;
      medium: number;
      low: number;
      error: string | null;
    }[];
  } | null;
}

export interface DockerSettingsPatch {
  general?: Partial<DockerSettings['general']>;
  prune?: {
    containers?: Partial<DockerPrunePolicy['containers']>;
    images?: Partial<DockerPrunePolicy['images']>;
    volumes?: Partial<DockerPrunePolicy['volumes']>;
    networks?: Partial<DockerPrunePolicy['networks']>;
    buildCache?: Partial<DockerPrunePolicy['buildCache']>;
  };
  automations?: {
    updateWatcher?: Partial<{ enabled: boolean; cron: string; eventDriven: boolean }>;
    scheduledPrune?: Partial<{ enabled: boolean; cron: string }>;
    autoHeal?: Partial<{
      enabled: boolean;
      cron: string;
      mode: 'all' | 'labels';
      labels: string[];
      cooldownMin: number;
    }>;
    vulnScan?: Partial<{ enabled: boolean; cron: string }>;
    githubToken?: string;
    clearGithubToken?: boolean;
  };
}

export interface DockerDiagnostics {
  capturedAt: string;
  runtime: {
    nodeVersion: string;
    platform: string;
    cpus: number;
    pid: number;
    uptimeSec: number;
    activeResources: number;
    resourceSummary: Record<string, number>;
    dockerSocket: boolean;
  };
  memory: {
    rss: number;
    heapUsed: number;
    heapTotal: number;
    heapLimit: number;
    external: number;
    arrayBuffers: number;
    malloced: number;
    nativeContexts: number;
  };
  eventLoop: {
    meanMs: number;
    p99Ms: number;
    maxMs: number;
    samples: { at: string; meanMs: number; p99Ms: number; maxMs: number }[];
  };
  docker: {
    serverVersion: string | null;
    apiVersion: string | null;
    os: string | null;
    arch: string | null;
    storageDriver: string | null;
    cgroupDriver: string | null;
    cgroupVersion: string | null;
    containers: number;
    containersRunning: number;
    containersPaused: number;
    containersStopped: number;
    images: number;
    ncpu: number;
    memTotal: number;
  } | null;
  diskUsage: {
    images: { count: number; active: number; size: number; reclaimable: number };
    containers: { count: number; active: number; size: number; reclaimable: number };
    volumes: { count: number; active: number; size: number; reclaimable: number };
    buildCache: { count: number; active: number; size: number; reclaimable: number };
  } | null;
  logs: { ts: string; message: string }[];
}

/* ---------------------------- Image Builds ------------------------------- */
export interface BuildWorkspacesResponse {
  defaultContext: string;
  rootHasDockerfile: boolean;
  roots: { id: string; alias: string; label: string; available: boolean }[];
  workspaces: { name: string; context: string; hasDockerfile: boolean }[];
  buildxAvailable: boolean;
}

export interface BuildBrowseResponse {
  path: string;
  parent: string | null;
  root: string;
  hasDockerfile: boolean;
  dirs: { name: string; path: string; hasDockerfile: boolean }[];
}

export interface BuildKeyValue {
  key: string;
  value: string;
}

export interface ImageBuildInput {
  source: 'workspace' | 'git';
  context?: string;
  git?: { url: string; branch?: string; path?: string };
  tags: string | string[];
  load?: boolean;
  push?: boolean;
  noCache?: boolean;
  pull?: boolean;
  dockerfile?: string;
  target?: string;
  platforms?: string | string[];
  buildArgs?: BuildKeyValue[];
  labels?: BuildKeyValue[];
  network?: string;
  shmSize?: string;
  isolation?: string;
  cacheFrom?: string | string[];
  cacheTo?: string | string[];
  extraHosts?: string | string[];
  ulimits?: string | string[];
}

export interface ImageBuildJob {
  id: string;
  state: 'running' | 'done' | 'failed' | 'cancelled';
  startedAt: string;
  finishedAt: string | null;
  durationMs: number;
  tags: string[];
  output: string[];
  error: string | null;
}

export interface ImageBuildHistoryEntry {
  id: string;
  state: 'done' | 'failed' | 'cancelled';
  tags: string[];
  source: 'workspace' | 'git';
  context: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  error: string | null;
  spec: ImageBuildInput;
  output: string[];
}

/* --------------------- Unraid Tools, Settings & SSH ---------------------- */
export interface ToolsOverview {
  identity: {
    name: string;
    comment: string;
    model: string;
    version: string;
    kernel: string;
    uptime: number;
    bootMode: string;
    licenseType: string;
    registeredTo: string;
    flashGuidMasked: string;
    timezone: string;
    arrayState: string;
  };
  flash: {
    device: string;
    model: string;
    sizeBytes: number;
    fsSizeBytes: number;
    usedBytes: number;
    fs: string;
  } | null;
  hardware: {
    boardVendor: string;
    boardName: string;
    boardVersion: string;
    biosVendor: string;
    biosVersion: string;
    biosDate: string;
    sysVendor: string;
    sysProduct: string;
    cpuModel: string;
    cores: number;
    threads: number;
    virtSupported: boolean;
    iommuEnabled: boolean;
    iommuGroupCount: number;
    governor: string;
    availableGovernors: string[];
    curFreqMhz: number | null;
    minFreqMhz: number | null;
    maxFreqMhz: number | null;
    cmdline: string;
  };
  services: {
    arrayState: string;
    moverRunning: boolean;
    moverSchedule: string;
    moverScheduleLabel: string;
    dockerEnabled: boolean;
    vmEnabled: boolean;
    sshEnabled: boolean;
    sshPort: number;
    sslMode: string;
    smbEnabled: boolean;
    nfsEnabled: boolean;
  };
  capabilities: {
    hasProc: boolean;
    hasSys: boolean;
    hasEmhttp: boolean;
    hasBootConfig: boolean;
    bootConfigWritable: boolean;
    hasEmhttpd: boolean;
    hasDocker: boolean;
    hasApi: boolean;
    hasSavedSsh: boolean;
    unraidUrl: string;
  };
}

export interface PciDeviceInfo {
  address: string;
  shortAddress: string;
  iommuGroup: number | null;
  vendorId: string;
  deviceId: string;
  vendorName: string;
  classCode: string;
  className: string;
  model: string;
  driver: string;
  vfioBound: boolean;
  vfioConfigured: boolean;
}

export interface UsbDeviceInfo {
  id: string;
  bus: number;
  device: number;
  vendorId: string;
  productId: string;
  manufacturer: string;
  product: string;
  speedMbps: number;
}

export interface SystemDevicesResponse {
  iommuEnabled: boolean;
  iommuGroups: { group: number; devices: PciDeviceInfo[] }[];
  ungroupedPci: PciDeviceInfo[];
  usb: UsbDeviceInfo[];
  vfioBindRaw: string;
  hasSys: boolean;
}

export interface CpuPinningResponse {
  pairs: { physicalId: number; coreId: number; threads: number[] }[];
  totalThreads: number;
  isolated: number[];
  vms: { name: string; vcpus: number[]; emulator: number[] }[];
  containers: { name: string; state: string; cpus: number[] }[];
}

export interface UnraidPlugin {
  id: string;
  filename: string;
  name: string;
  version: string;
  author: string;
  launch: string;
  support: string;
  min: string;
  pluginUrl: string;
}

export interface PluginsResponse {
  plugins: UnraidPlugin[];
  available: boolean;
}

export interface HostProcess {
  pid: number;
  name: string;
  user: string;
  state: string;
  cpuPct: number;
  cpuSec: number;
  rssBytes: number;
  memPct: number;
  command: string;
}

export interface ProcessesResponse {
  available: boolean;
  total: number;
  items: HostProcess[];
}

export interface UnraidNetworkIf {
  name: string;
  description: string;
  up: boolean;
  speedMbps: number;
  mac: string;
  mtu: number;
  dhcp: boolean;
  ip: string;
  netmask: string;
  gateway: string;
  dns: string[];
  bonding: boolean;
  bridging: boolean;
}

export interface UnraidSettingsResponse {
  ident: {
    name: string;
    comment: string;
    model: string;
    timezone: string;
    useNtp: boolean;
    ntpServers: string[];
    workgroup: string;
    localMaster: boolean;
    localTld: string;
    useSsl: string;
    port: number;
    portSsl: number;
    useSsh: boolean;
    portSsh: number;
    useTelnet: boolean;
  };
  disk: {
    startArray: boolean;
    spindownDelay: number;
    defaultFsType: string;
    shutdownTimeout: number;
    mdWriteMethod: string;
    mdNumStripes: number;
    pollAttributes: number;
    hotTemp: number;
    critTemp: number;
    nvmeHotTemp: number;
    nvmeCritTemp: number;
  };
  share: {
    userShares: boolean;
    smbEnabled: boolean;
    nfsEnabled: boolean;
    moverLogging: boolean;
    moverSchedule: string;
    moverScheduleLabel: string;
    avahiEnabled: boolean;
    globalInclude: string;
    globalExclude: string;
  };
  docker: {
    enabled: boolean;
    imageFile: string;
    imageSizeGb: number;
    customNetworks: string;
    userNetworks: string;
    allowHostAccess: boolean;
    logRotation: boolean;
    logMaxSize: string;
    logMaxFiles: number;
  };
  vm: {
    enabled: boolean;
    imageFile: string;
    mediaDir: string;
    isoDir: string;
    bridge: string;
    acsOverride: string;
    vfioUnsafeInterrupts: boolean;
  };
  network: {
    interfaces: UnraidNetworkIf[];
    wireguard: { name: string; address: string; listenPort: string; peers: number; endpoints: string[] }[];
  };
  schedules: {
    file: string;
    source: string;
    schedule: string;
    scheduleLabel: string;
    command: string;
    description: string;
  }[];
  userScripts: {
    id: string;
    name: string;
    description: string;
    schedule: string;
    customCron: string;
    lines: number;
    preview: string;
  }[];
  configFiles: {
    name: 'go' | 'smb-extra.conf' | 'vfio-pci.cfg';
    path: string;
    description: string;
    exists: boolean;
    content: string;
  }[];
  capabilities: {
    canEditViaEmcmd: boolean;
    canEditViaSsh: boolean;
    canEditDirectly: boolean;
    unraidUrl: string;
  };
}

export interface SshProfile {
  host: string;
  port: number;
  username: string;
  authType: 'password' | 'key';
  saveCredentials: boolean;
  hasPassword: boolean;
  hasPrivateKey: boolean;
  hasPassphrase: boolean;
  trustedFingerprint: string | null;
  trustedFingerprints: Record<string, string>;
  defaultHost: string;
  activeSessions: number;
}

export interface SshConnectInput {
  host?: string;
  port?: number;
  username?: string;
  authType?: 'password' | 'key';
  password?: string;
  privateKey?: string;
  passphrase?: string;
  cols?: number;
  rows?: number;
  saveProfile?: boolean;
  saveCredentials?: boolean;
  acceptHostKey?: string;
}

export interface SshConnectionTicket {
  sessionId: string;
  ticket: string;
  host: string;
  port: number;
  username: string;
  fingerprint: string;
}
