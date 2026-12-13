import { Fragment, memo, useCallback, useMemo, useState, type ReactNode } from 'react';
import {
  AppsSection,
  CustomizeDialog,
  DEFAULT_ORDER,
  LinksDialog,
  ShortcutEditDialog,
  type ResolvedShortcut,
} from './dashboard/Apps';
import { PerformanceSection } from './dashboard/Performance';
import { ZfsSection } from './dashboard/ZfsSection';
import {
  api,
  type Alert,
  type ArrayInfo,
  type BackupJob,
  type Container,
  type DashboardSectionId,
  type Vm,
  type VmsResponse,
} from '@/api';
import { useResource } from '@/hooks/useResource';
import { useAuth } from '@/lib/auth';
import { ago, bytes, cn, duration, loadTone, pct, tempTone } from '@/lib/format';
import { safeImageUrl } from '@/lib/webui';
import { Card, CardHeader } from '@/components/ui/Card';
import { StatusBadge } from '@/components/ui/Badge';
import { Skeleton } from '@/components/ui/Skeleton';
import { Meter } from '@/components/ui/Meter';
import { Button } from '@/components/ui/Button';
import { useToast } from '@/components/ui/Toast';
import { Sparkline } from '@/components/charts/Sparkline';
import { SEVERITY_ICON } from '@/components/layout/Topbar';
import {
  Bell,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  Clock,
  Container as ContainerIcon,
  Database,
  DatabaseBackup,
  Download,
  HardDrive,
  Info,
  Monitor,
  MonitorPlay,
  Play,
  Server,
  ShieldCheck,
  SlidersHorizontal,
  TriangleAlert,
} from '@/components/icons';

function greeting(): string {
  const hour = new Date().getHours();
  if (hour < 5) return 'Up late';
  if (hour < 12) return 'Good morning';
  if (hour < 18) return 'Good afternoon';
  return 'Good evening';
}

function CardError({ error }: { error: Error }) {
  return (
    <p
      className="flex items-start gap-2 rounded-xl border border-danger/30 bg-danger/5 p-3 text-sm text-muted"
      role="alert"
    >
      <CircleAlert className="mt-0.5 size-4 flex-none text-danger" aria-hidden />
      {error.message}
    </p>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return (
    <p className="rounded-xl border border-dashed border-line p-4 text-sm text-subtle">
      {children}
    </p>
  );
}

function Section({
  title,
  href,
  linkLabel,
  meta,
  children,
}: {
  title: string;
  href?: string;
  linkLabel?: string;
  meta?: ReactNode;
  children: ReactNode;
}) {
  const id = `sec-${title.toLowerCase().replace(/\W+/g, '-')}`;
  return (
    <section aria-labelledby={id}>
      <div className="section-head">
        <h2 id={id}>{title}</h2>
        {meta && <span className="section-meta">{meta}</span>}
        {href && (
          <a href={href} className="inline-flex items-center gap-0.5">
            {linkLabel ?? 'Open'}
            <ChevronRight className="size-3.5" aria-hidden />
          </a>
        )}
      </div>
      {children}
    </section>
  );
}

const ServicesSection = memo(function ServicesSection({
  containers,
  ctrError,
  vms,
  vmError,
  operator,
  starting,
  onQuickStart,
}: {
  containers?: Container[];
  ctrError?: Error;
  vms?: VmsResponse;
  vmError?: Error;
  operator: boolean;
  starting: string | null;
  onQuickStart: (kind: 'vm' | 'ctr', id: string, name: string) => void;
}) {
  const runningCtr = useMemo(
    () => containers?.filter((c) => c.state === 'running').length ?? 0,
    [containers],
  );
  const runningVm = useMemo(
    () => vms?.vms.filter((v) => v.state === 'running').length ?? 0,
    [vms],
  );
  const topContainers = useMemo(
    () =>
      containers
        ? containers
            .toSorted(
              (x, y) => Number(y.state === 'running') - Number(x.state === 'running') || y.cpu - x.cpu,
            )
            .slice(0, 6)
        : [],
    [containers],
  );
  const topVms = useMemo(
    () =>
      vms
        ? vms.vms
            .toSorted(
              (x, y) =>
                Number(y.state === 'running') - Number(x.state === 'running') ||
                x.name.localeCompare(y.name),
            )
            .slice(0, 6)
        : [],
    [vms],
  );

  return (
    <Section
      title="Services"
      meta={`${containers ? `${runningCtr} ${runningCtr === 1 ? 'container' : 'containers'}` : '…'} · ${
        vms ? `${runningVm} ${runningVm === 1 ? 'VM' : 'VMs'}` : '…'
      } running`}
    >
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card aria-labelledby="dock-h">
          <CardHeader
            level={3}
            id="dock-h"
            icon={<ContainerIcon />}
            eyebrow="Docker"
            title={containers ? `${runningCtr} of ${containers.length} running` : 'Containers'}
            actions={
              <a href="#/docker" className="btn btn-sm">
                Manage
              </a>
            }
          />
          {ctrError && !containers ? (
            <CardError error={ctrError} />
          ) : !containers ? (
            <ListSkeleton />
          ) : containers.length === 0 ? (
            <Empty>No containers yet.</Empty>
          ) : (
            <ServiceList
              items={topContainers}
              render={(c: Container) => ({
                key: c.id,
                href: `#/docker?q=${encodeURIComponent(c.name)}`,
                name: c.name,
                icon: c.icon,
                running: c.state === 'running',
                paused: c.state === 'paused',
                sub: c.updateAvailable ? 'Update available' : c.status,
                trail:
                  c.state === 'running' ? (
                    c.cpuHistory.length > 1 ? (
                      <>
                        <span className="hidden w-20 sm:block">
                          <Sparkline
                            data={c.cpuHistory}
                            height={22}
                            label={`${c.name} CPU trend`}
                          />
                        </span>
                        <span className="w-12 text-right text-xs tabular text-muted">
                          {c.cpu.toFixed(1)}%
                        </span>
                      </>
                    ) : (
                      <span className="text-xs text-subtle">running</span>
                    )
                  ) : operator && c.state !== 'paused' ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      iconOnly
                      icon={<Play />}
                      loading={starting === c.id}
                      onClick={() => onQuickStart('ctr', c.id, c.name)}
                    >
                      Start {c.name}
                    </Button>
                  ) : (
                    <span className="text-xs capitalize text-subtle">{c.state}</span>
                  ),
              })}
            />
          )}
          {containers && containers.length > 6 && (
            <a
              href="#/docker"
              className="mt-3 block text-center text-xs font-medium text-accent hover:underline"
            >
              All {containers.length} containers
            </a>
          )}
        </Card>

        <Card aria-labelledby="vm-h">
          <CardHeader
            level={3}
            id="vm-h"
            icon={<MonitorPlay />}
            eyebrow="Virtual machines"
            title={vms ? `${runningVm} of ${vms.vms.length} running` : 'VMs'}
            actions={
              <a href="#/vms" className="btn btn-sm">
                Manage
              </a>
            }
          />
          {vmError && !vms ? (
            <CardError error={vmError} />
          ) : !vms ? (
            <ListSkeleton />
          ) : vms.vms.length === 0 ? (
            <Empty>
              {vms.apiError ??
                'No virtual machines yet. Create them in unRAID’s VM Manager and they appear here.'}
            </Empty>
          ) : (
            <ServiceList
              items={topVms}
              render={(v: Vm) => ({
                key: v.id,
                href: `#/vms?q=${encodeURIComponent(v.name)}`,
                name: v.name,
                icon: null,
                glyph: <Monitor className="size-4" />,
                running: v.state === 'running',
                paused: v.state === 'paused' || v.state === 'suspended',
                sub:
                  [
                    v.vcpus ? `${v.vcpus} vCPU` : '',
                    v.memoryBytes ? bytes(v.memoryBytes, 0, false) : '',
                    v.passthrough ? `${v.passthrough} passthrough` : '',
                  ]
                    .filter(Boolean)
                    .join(' · ') ||
                  v.template ||
                  'VM',
                trail:
                  v.state === 'stopped' && v.controllable && operator ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      iconOnly
                      icon={<Play />}
                      loading={starting === v.id}
                      onClick={() => onQuickStart('vm', v.id, v.name)}
                    >
                      Start {v.name}
                    </Button>
                  ) : (
                    <span className="text-xs capitalize text-subtle">{v.state}</span>
                  ),
              })}
            />
          )}
          {vms?.apiError && vms.vms.length > 0 && (
            <p className="mt-3 text-xs text-warn">{vms.apiError}</p>
          )}
        </Card>
      </div>
    </Section>
  );
});

const StorageSection = memo(function StorageSection({
  array: a,
  error,
}: {
  array?: ArrayInfo;
  error?: Error;
}) {
  const usedPct = a && a.totalBytes ? (a.usedBytes / a.totalBytes) * 100 : 0;
  const nonFlash = useMemo(() => a?.disks.filter((d) => d.role !== 'flash') ?? [], [a]);
  const parityCount = useMemo(() => a?.disks.filter((d) => d.role === 'parity').length ?? 0, [a]);

  return (
    <Section
      title="Storage"
      href="#/disks"
      linkLabel="Disks & health"
      meta={a ? `${nonFlash.length} devices` : undefined}
    >
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
        <Card hover aria-labelledby="k-arr">
          <CardHeader
            level={3}
            id="k-arr"
            icon={<Database />}
            eyebrow="Array"
            title={a ? `${bytes(a.totalBytes, 0)} usable` : 'Array'}
            actions={
              a && (
                <StatusBadge
                  status={a.state === 'STARTED' ? 'ok' : 'warn'}
                  label={
                    a.state === 'STARTED'
                      ? 'Started'
                      : a.state.charAt(0) + a.state.slice(1).toLowerCase()
                  }
                />
              )
            }
          />
          {error && !a ? (
            <CardError error={error} />
          ) : !a ? (
            <Skeleton className="h-28" />
          ) : a.totalBytes === 0 ? (
            <Empty>Capacity appears once the array is started.</Empty>
          ) : (
            <>
              <p className="metric">
                {pct(usedPct)}
                <small>used</small>
              </p>
              <Meter
                className="mt-3"
                value={a.usedBytes}
                max={a.totalBytes}
                tone={
                  loadTone(usedPct) === 'ok' ? undefined : (loadTone(usedPct) as 'warn' | 'danger')
                }
                label="Array capacity used"
              />
              <p className="mt-3 flex justify-between text-xs text-muted">
                <span className="tabular">{bytes(a.totalBytes - a.usedBytes)} free</span>
                <span className="inline-flex items-center gap-1">
                  <ShieldCheck
                    className={cn('size-3.5', a.protected ? 'text-ok' : 'text-warn')}
                    aria-hidden
                  />
                  {parityCount}× parity
                </span>
              </p>
              {a.parity.running && (
                <div className="mt-4">
                  <p className="mb-1.5 flex justify-between text-xs">
                    <span className="text-muted">
                      Parity check{a.parity.paused ? ' (paused)' : ''}
                    </span>
                    <span className="tabular">{pct(a.parity.progress, 1)}</span>
                  </p>
                  <Meter
                    value={a.parity.progress}
                    striped={!a.parity.paused}
                    label="Parity check progress"
                  />
                </div>
              )}
              {!a.parity.running && a.parity.lastCheck && (
                <p className="mt-2 text-xs text-subtle">
                  Last parity check {ago(a.parity.lastCheck.date)} · {a.parity.lastCheck.errors}{' '}
                  errors
                </p>
              )}
            </>
          )}
        </Card>

        <Card className="xl:col-span-2" aria-labelledby="disks-h">
          <CardHeader
            level={3}
            id="disks-h"
            icon={<HardDrive />}
            eyebrow="Devices"
            title="Disks at a glance"
            actions={
              <a href="#/array" className="btn btn-sm">
                Array
              </a>
            }
          />
          {error && !a ? (
            <CardError error={error} />
          ) : !a ? (
            <Skeleton className="h-40" />
          ) : (
            <ul className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
              {nonFlash.map((d) => (
                <li
                  key={d.id}
                  className={cn(
                    'rounded-xl border bg-surface-2 p-3',
                    d.health === 'warn'
                      ? 'border-warn/40'
                      : d.health === 'danger'
                        ? 'border-danger/50'
                        : 'border-line',
                  )}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-sm font-medium">{d.name}</span>
                    <span
                      className={cn(
                        'text-xs tabular',
                        d.temp === null
                          ? 'text-subtle'
                          : `text-${tempTone(d.temp, d.warnTemp, d.critTemp)}`,
                      )}
                    >
                      {d.temp === null ? '—' : `${d.temp}°`}
                    </span>
                  </div>
                  <p className="mb-2 truncate text-[11px] text-subtle">
                    {d.role} · {bytes(d.sizeBytes, 0)}
                  </p>
                  {d.role === 'parity' || !d.fsSizeBytes ? (
                    <div
                      className="h-2 rounded-full bg-[repeating-linear-gradient(45deg,var(--line-strong)_0_4px,transparent_4px_8px)]"
                      aria-label="No filesystem"
                      role="img"
                    />
                  ) : (
                    <Meter
                      value={d.usedBytes}
                      max={d.fsSizeBytes}
                      label={`${d.name} used`}
                      tone={d.usedBytes / d.fsSizeBytes > 0.9 ? 'warn' : undefined}
                    />
                  )}
                  <div className="mt-2">
                    {d.health !== 'ok' ? (
                      <StatusBadge
                        status={d.health}
                        label={
                          d.errors
                            ? `${d.errors} errors`
                            : d.status !== 'active' && d.status !== 'standby'
                              ? d.status
                              : 'Attention'
                        }
                      />
                    ) : (
                      <StatusBadge status={d.status} />
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    </Section>
  );
});

const ActivitySection = memo(function ActivitySection({
  backups,
  backupsError,
  alerts,
  alertsError,
}: {
  backups?: BackupJob[];
  backupsError?: Error;
  alerts?: Alert[];
  alertsError?: Error;
}) {
  const unreadAlerts = useMemo(() => alerts?.filter((x) => !x.read) ?? [], [alerts]);

  return (
    <Section title="Activity">
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card aria-labelledby="bk-h">
          <CardHeader
            level={3}
            id="bk-h"
            icon={<DatabaseBackup />}
            eyebrow="Backups"
            title={
              backups
                ? backups.length
                  ? `${backups.length} ${backups.length === 1 ? 'job' : 'jobs'}`
                  : 'No jobs yet'
                : 'Backups'
            }
            actions={
              <a href="#/backups" className="btn btn-sm">
                Manage
              </a>
            }
          />
          {backupsError && !backups ? (
            <CardError error={backupsError} />
          ) : !backups ? (
            <ListSkeleton />
          ) : backups.length === 0 ? (
            <Empty>Protect appdata and photos with a scheduled snapshot job.</Empty>
          ) : (
            <ul className="space-y-2">
              {backups.slice(0, 5).map((b) => (
                <li
                  key={b.id}
                  className="flex items-center gap-3 rounded-xl border border-line bg-surface-2 px-3 py-2.5"
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">{b.name}</p>
                    <p className="truncate text-[11px] text-subtle">
                      {b.status === 'running'
                        ? `${Math.floor(b.progress)}% · ${b.speedMBs.toFixed(1)} MB/s`
                        : `Last run ${ago(b.lastRun)}${
                            b.enabled && b.nextRun
                              ? ` · next ${ago(b.nextRun)}`
                              : b.enabled
                                ? ''
                                : ' · paused'
                          }`}
                    </p>
                    {b.status === 'running' && (
                      <Meter
                        className="mt-1.5"
                        value={b.progress}
                        striped
                        label={`${b.name} progress`}
                      />
                    )}
                  </div>
                  <StatusBadge
                    status={b.status}
                    label={b.status === 'idle' && !b.lastRun ? 'Never run' : undefined}
                  />
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card aria-labelledby="al-h">
          <CardHeader
            level={3}
            id="al-h"
            icon={<Bell />}
            eyebrow="Notifications"
            title={alerts ? `${unreadAlerts.length} unread` : 'Notifications'}
            actions={
              <a href="#/logs?tab=alerts" className="btn btn-sm">
                All
              </a>
            }
          />
          {alertsError && !alerts ? (
            <CardError error={alertsError} />
          ) : !alerts ? (
            <ListSkeleton />
          ) : unreadAlerts.length === 0 ? (
            <p className="flex items-center gap-2 text-sm text-muted">
              <CircleCheck className="size-4 text-ok" aria-hidden />
              You’re all caught up.
            </p>
          ) : (
            <ul className="space-y-2">
              {unreadAlerts.slice(0, 4).map((al) => (
                <li
                  key={al.id}
                  className="flex gap-3 rounded-xl border border-line bg-surface-2 p-3"
                >
                  <span className="mt-0.5 [&>svg]:size-4" aria-hidden>
                    {SEVERITY_ICON[al.severity]}
                  </span>
                  <div className="min-w-0">
                    <p className="text-sm font-medium">{al.title}</p>
                    <p className="line-clamp-2 text-xs text-muted">{al.detail}</p>
                    <p className="mt-1 flex items-center gap-1 text-[11px] text-subtle">
                      <Clock className="size-3" aria-hidden />
                      {ago(al.ts)}
                    </p>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    </Section>
  );
});

interface Issue {
  tone: 'danger' | 'warn' | 'info';
  text: string;
  href: string;
}

export function DashboardPage() {
  const { session, can } = useAuth();
  const operator = can('operator');
  const toast = useToast();
  const prefs = useResource('prefs', api.prefs);
  const hidden = useMemo(
    () => new Set(prefs.data?.dashboard.hidden ?? []),
    [prefs.data?.dashboard.hidden],
  );
  const servicesVisible = !hidden.has('services');
  const zfsVisible = !hidden.has('zfs');

  const sys = useResource('system', api.system, { interval: 3000, priority: 1 });
  const arr = useResource('array', api.array, { interval: 15_000 });
  const ctr = useResource(
    'containers',
    servicesVisible ? api.containersWithStats : api.containers,
    { interval: 12_000, priority: servicesVisible ? 1 : 0 },
  );
  const vms = useResource('vms', api.vms, { interval: 30_000 });
  const zfs = useResource('zfs-summary', api.zfsSummary, {
    interval: 30_000,
    enabled: zfsVisible,
  });
  const alerts = useResource('alerts', api.alerts, { interval: 45_000 });
  const backups = useResource('backups', api.backups, { interval: 30_000 });
  const [zfsSyncing, setZfsSyncing] = useState(false);

  const syncZfs = useCallback(async () => {
    setZfsSyncing(true);
    try {
      await api.zfsOverview(true);
      await zfs.refresh();
    } catch (e) {
      toast.error('Could not sync ZFS', (e as Error).message);
    } finally {
      setZfsSyncing(false);
    }
  }, [zfs, toast]);

  const [customizing, setCustomizing] = useState(false);
  const [linksOpen, setLinksOpen] = useState(false);
  const [editingTile, setEditingTile] = useState<ResolvedShortcut | null>(null);
  const openLinks = useCallback(() => setLinksOpen(true), []);
  const editTile = useCallback((item: ResolvedShortcut) => setEditingTile(item), []);
  const [starting, setStarting] = useState<string | null>(null);

  const s = sys.data;
  const a = arr.data;

  const hottestDisk = useMemo(
    () =>
      a?.disks.reduce<number | null>(
        (maxT, d) => (d.temp !== null && (maxT === null || d.temp > maxT) ? d.temp : maxT),
        null,
      ),
    [a],
  );

  const issues = useMemo<Issue[]>(() => {
    const out: Issue[] = [];
    for (const [r, label] of [
      [sys, 'System metrics'],
      [arr, 'Array status'],
    ] as const) {
      if (r.error && !r.data) out.push({ tone: 'danger', text: `${label} unavailable`, href: '#/settings' });
    }
    if (a && a.state !== 'STARTED') {
      out.push({ tone: 'warn', text: `Array is ${a.state.toLowerCase()}`, href: '#/array' });
    }
    if (a?.parity.running) {
      out.push({
        tone: 'info',
        text: `Parity check ${Math.floor(a.parity.progress)}%${a.parity.paused ? ' (paused)' : ''}`,
        href: '#/array',
      });
    }
    const sick = a?.disks.filter((d) => d.health !== 'ok') ?? [];
    if (sick.length) {
      out.push({
        tone: sick.some((d) => d.health === 'danger') ? 'danger' : 'warn',
        text:
          sick.length === 1
            ? `${sick[0].name} needs attention`
            : `${sick.length} disks need attention`,
        href: '#/disks',
      });
    }
    const failedJobs = backups.data?.filter((b) => b.status === 'failed') ?? [];
    if (failedJobs.length) {
      out.push({
        tone: 'danger',
        text:
          failedJobs.length === 1
            ? `Backup failed: ${failedJobs[0].name}`
            : `${failedJobs.length} backups failed`,
        href: '#/backups',
      });
    }
    const loud = alerts.data?.filter((x) => !x.read && x.severity !== 'info') ?? [];
    if (loud.length) {
      out.push({
        tone: loud.some((x) => x.severity === 'alert') ? 'danger' : 'warn',
        text: `${loud.length} unread ${loud.length === 1 ? 'warning' : 'warnings'}`,
        href: '#/logs?tab=alerts',
      });
    }
    const updates = ctr.data?.filter((c) => c.updateAvailable).length ?? 0;
    if (updates) {
      out.push({
        tone: 'info',
        text: `${updates} container ${updates === 1 ? 'update' : 'updates'}`,
        href: '#/docker',
      });
    }
    const sickPools = zfs.data?.pools.filter((p) => p.health !== 'ONLINE') ?? [];
    if (sickPools.length) {
      out.push({
        tone: sickPools.some((p) => p.health !== 'DEGRADED') ? 'danger' : 'warn',
        text:
          sickPools.length === 1
            ? `ZFS pool ${sickPools[0].name} is ${sickPools[0].health.toLowerCase()}`
            : `${sickPools.length} ZFS pools need attention`,
        href: '#/zfs',
      });
    }
    return out;
  }, [sys.error, sys.data, arr.error, arr.data, a, backups.data, alerts.data, ctr.data, zfs.data]);

  const needsAttention = issues.filter((i) => i.tone !== 'info').length;
  const ready = Boolean(s || sys.error) && Boolean(a || arr.error);

  const quickStart = useCallback(
    async (kind: 'vm' | 'ctr', id: string, name: string) => {
      setStarting(id);
      try {
        await toast.promise(
          kind === 'vm' ? api.vmAction(id, 'start') : api.containerAction(id, 'start'),
          {
            loading: `Starting ${name}…`,
            success: `${name} started`,
            error: `Couldn’t start ${name}`,
          },
        );
        void (kind === 'vm' ? vms.refresh() : ctr.refresh());
      } catch {
        // Error surfaced by toast.promise
      } finally {
        setStarting(null);
      }
    },
    [toast, vms.refresh, ctr.refresh],
  );

  const order = prefs.data?.dashboard.order ?? DEFAULT_ORDER;
  const visibleSections = useMemo(() => order.filter((id) => !hidden.has(id)), [order, hidden]);

  const renderSection = (id: DashboardSectionId) => {
    switch (id) {
      case 'apps':
        return (
          <AppsSection
            containers={ctr.data}
            prefs={prefs.data}
            loading={!ctr.data && !ctr.error}
            onEditLinks={openLinks}
            onEditTile={editTile}
          />
        );
      case 'performance':
        return <PerformanceSection sys={s} error={sys.error} hottestDisk={hottestDisk} />;
      case 'services':
        return (
          <ServicesSection
            containers={ctr.data}
            ctrError={ctr.error}
            vms={vms.data}
            vmError={vms.error}
            operator={operator}
            starting={starting}
            onQuickStart={quickStart}
          />
        );
      case 'storage':
        return <StorageSection array={a} error={arr.error} />;
      case 'zfs':
        return (
          <ZfsSection
            summary={zfs.data}
            error={zfs.error}
            operator={operator}
            syncing={zfsSyncing}
            onSync={syncZfs}
          />
        );
      case 'activity':
        return (
          <ActivitySection
            backups={backups.data}
            backupsError={backups.error}
            alerts={alerts.data}
            alertsError={alerts.error}
          />
        );
    }
  };

  return (
    <>
      <section className="glass relative overflow-hidden p-5 sm:p-7" aria-labelledby="hero-h">
        <div
          className="pointer-events-none absolute -right-24 -top-24 size-72 rounded-full bg-accent/20 blur-3xl"
          aria-hidden
        />
        <div
          className="pointer-events-none absolute -bottom-32 right-1/3 size-72 rounded-full bg-accent-2/10 blur-3xl"
          aria-hidden
        />
        <Button
          size="sm"
          variant="ghost"
          icon={<SlidersHorizontal />}
          className="!absolute right-3 top-3 z-10 sm:right-4 sm:top-4"
          onClick={() => setCustomizing(true)}
        >
          Customize
        </Button>
        <div className="relative flex flex-col gap-6 lg:flex-row lg:items-end lg:justify-between">
          <div className="min-w-0">
            <p className="eyebrow flex items-center gap-2">
              <span
                className={cn('dot dot-glow', sys.error ? 'text-danger' : 'text-ok')}
                aria-hidden
              />
              {sys.error ? 'Offline' : 'Live'} · {s?.hostname ?? 'unRAID'}
            </p>
            <h1
              id="hero-h"
              className="gradient-text mt-2 text-[clamp(1.65rem,2.3vw,2.25rem)] font-semibold leading-tight tracking-[-0.035em]"
            >
              {greeting()}, {session?.name ?? ''}
            </h1>
            <p className="mt-2 flex items-center gap-2 text-[15px] font-medium" aria-live="polite">
              {!ready ? (
                <span className="text-muted">Checking your server…</span>
              ) : needsAttention === 0 ? (
                <>
                  <CircleCheck className="size-5 text-ok" aria-hidden />
                  Everything looks healthy
                </>
              ) : (
                <>
                  <TriangleAlert className="size-5 text-warn" aria-hidden />
                  {needsAttention}{' '}
                  {needsAttention === 1 ? 'thing needs' : 'things need'} your attention
                </>
              )}
            </p>
            {issues.length > 0 && (
              <ul className="mt-3 flex flex-wrap gap-2" aria-label="Status details">
                {issues.map((i) => (
                  <li key={i.text}>
                    <a
                      href={i.href}
                      className={cn(
                        'badge !h-7 !px-2.5 transition hover:brightness-110',
                        i.tone === 'danger'
                          ? 'badge-danger'
                          : i.tone === 'warn'
                            ? 'badge-warn'
                            : 'badge-info',
                      )}
                    >
                      {i.tone === 'info' ? (
                        i.text.includes('update') ? (
                          <Download />
                        ) : (
                          <Info />
                        )
                      ) : (
                        <TriangleAlert />
                      )}
                      {i.text}
                    </a>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <dl className="grid flex-none grid-cols-2 gap-x-6 gap-y-3 text-sm sm:grid-cols-4 lg:text-right">
            {[
              ['Uptime', s ? duration(s.uptime, 2) : '—'],
              ['Version', s?.version.replace('unRAID ', '') || '—'],
              ['Load', s?.load.length ? s.load.slice(0, 2).map((l) => l.toFixed(2)).join(' · ') : '—'],
              ['Board', s?.motherboard ?? '—'],
            ].map(([k, v]) => (
              <div key={k} className="min-w-0">
                <dt className="eyebrow">{k}</dt>
                <dd className="mt-1 truncate font-medium tabular" title={v}>
                  {v}
                </dd>
              </div>
            ))}
          </dl>
        </div>
      </section>

      {visibleSections.map((id) => (
        <Fragment key={id}>{renderSection(id)}</Fragment>
      ))}
      {visibleSections.length === 0 && (
        <p className="mt-6 rounded-2xl border border-dashed border-line p-6 text-center text-sm text-subtle">
          All sections are hidden.{' '}
          <button
            type="button"
            className="font-medium text-accent underline"
            onClick={() => setCustomizing(true)}
          >
            Customize
          </button>{' '}
          to bring some back.
        </p>
      )}
      <p className="mt-8 flex items-center justify-center gap-2 text-xs text-subtle">
        <Server className="size-3.5" aria-hidden />
        {s ? `${s.hostname} · ${s.kernel}` : ''}
      </p>
      <CustomizeDialog
        open={customizing}
        onClose={() => setCustomizing(false)}
        prefs={prefs.data}
        onSaved={(p) => prefs.mutate(p)}
      />
      <LinksDialog
        open={linksOpen}
        onClose={() => setLinksOpen(false)}
        containers={ctr.data}
        prefs={prefs.data}
        onSaved={(p) => prefs.mutate(p)}
      />
      <ShortcutEditDialog
        item={editingTile}
        prefs={prefs.data}
        onClose={() => setEditingTile(null)}
        onSaved={(p) => prefs.mutate(p)}
      />
    </>
  );
}

interface ServiceRow {
  key: string;
  href: string;
  name: string;
  icon: string | null;
  glyph?: ReactNode;
  running: boolean;
  paused: boolean;
  sub: string;
  trail: ReactNode;
}

function ServiceRowIcon({
  icon,
  glyph,
  name,
  running,
  paused,
}: {
  icon: string | null;
  glyph?: ReactNode;
  name: string;
  running: boolean;
  paused: boolean;
}) {
  const safeIcon = safeImageUrl(icon);
  const [broken, setBroken] = useState(false);

  return (
    <span
      className="relative grid size-9 flex-none place-items-center overflow-hidden rounded-xl border border-line bg-surface-2 text-xs font-semibold text-accent"
      aria-hidden
    >
      {safeIcon && !broken ? (
        <img
          src={safeIcon}
          alt=""
          className="size-6 object-contain"
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          onError={() => setBroken(true)}
        />
      ) : (
        glyph ?? name.slice(0, 2)
      )}
      <span
        className={cn(
          'absolute bottom-0.5 right-0.5 size-2 rounded-full ring-2 ring-raised',
          running ? 'bg-ok' : paused ? 'bg-warn' : 'bg-subtle',
        )}
      />
    </span>
  );
}

function ServiceList<T>({ items, render }: { items: T[]; render: (item: T) => ServiceRow }) {
  return (
    <ul className="-mx-2 space-y-0.5">
      {items.map((it) => {
        const r = render(it);
        return (
          <li
            key={r.key}
            className="flex items-center gap-3 rounded-xl px-2 py-1.5 transition hover:bg-surface-2"
          >
            <a href={r.href} className="flex min-w-0 flex-1 items-center gap-3 rounded-lg py-0.5">
              <ServiceRowIcon
                key={r.icon ?? ''}
                icon={r.icon}
                glyph={r.glyph}
                name={r.name}
                running={r.running}
                paused={r.paused}
              />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium">{r.name}</span>
                <span className="block truncate text-[11px] text-subtle">{r.sub}</span>
              </span>
              <span className="sr-only">
                {r.running ? 'running' : r.paused ? 'paused' : 'stopped'}
              </span>
            </a>
            <span className="flex flex-none items-center gap-2">{r.trail}</span>
          </li>
        );
      })}
    </ul>
  );
}

function ListSkeleton() {
  return (
    <div className="space-y-3">
      {Array.from({ length: 4 }, (_, i) => (
        <Skeleton key={i} className="h-10" />
      ))}
    </div>
  );
}
