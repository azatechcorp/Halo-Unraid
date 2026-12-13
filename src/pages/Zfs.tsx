import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  api,
  type ZfsArcStats,
  type ZfsDataset,
  type ZfsOverviewResponse,
  type ZfsPool,
  type ZfsSnapshot,
} from '@/api';
import { useResource } from '@/hooks/useResource';
import { useQueryParam } from '@/lib/router';
import { useAuth } from '@/lib/auth';
import { ago, bytes, cn, dateTime, loadTone, pct } from '@/lib/format';
import { Card, CardHeader, PageHeader } from '@/components/ui/Card';
import { Badge, StatusBadge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Meter } from '@/components/ui/Meter';
import { Modal } from '@/components/ui/Modal';
import { Field, Segmented, Switch } from '@/components/ui/Field';
import { CardSkeleton } from '@/components/ui/Skeleton';
import { EmptyState, ErrorState } from '@/components/ui/State';
import { Ring } from '@/components/charts/Ring';
import { useToast } from '@/components/ui/Toast';
import { useConfirm } from '@/components/ui/Confirm';
import {
  ChevronDown,
  ChevronRight,
  Copy,
  Database,
  FolderOpen,
  FolderPlus,
  History,
  Layers,
  Lock,
  MemoryStick,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Square,
  Terminal,
  Trash2,
  TriangleAlert,
  Zap,
} from '@/components/icons';

function healthStatus(health: string): 'ok' | 'warn' | 'danger' {
  const h = health.toUpperCase();
  if (h === 'ONLINE') return 'ok';
  if (h === 'DEGRADED') return 'warn';
  return 'danger';
}

function filesHrefForMount(mountpoint: string | null): string | null {
  if (!mountpoint || !mountpoint.startsWith('/mnt/')) return null;
  if (mountpoint === '/mnt/user' || mountpoint.startsWith('/mnt/user/')) {
    const rel = mountpoint.slice('/mnt/user'.length).replace(/^\/+/, '');
    return `#/files?root=Shares${rel ? `&path=${encodeURIComponent(rel)}` : ''}`;
  }
  const rel = mountpoint.slice('/mnt/'.length).replace(/^\/+/, '');
  return `#/files?root=${encodeURIComponent('All storage')}${rel ? `&path=${encodeURIComponent(rel)}` : ''}`;
}

function formatRecordsize(b: number): string {
  if (!b) return '—';
  if (b >= 1024 * 1024) return `${Math.round(b / (1024 * 1024))}M`;
  if (b >= 1024) return `${Math.round(b / 1024)}K`;
  return `${b}B`;
}

const COMPRESSION_OPTIONS = ['lz4', 'zstd', 'zstd-fast', 'on', 'off', 'gzip', 'lzjb', 'zle'];
const RECORDSIZE_OPTIONS = ['4K', '8K', '16K', '32K', '64K', '128K', '256K', '512K', '1M'];

export function ZfsPage() {
  const { can } = useAuth();
  const operator = can('operator');
  const admin = can('admin');
  const toast = useToast();
  const confirm = useConfirm();

  const [poolParam, setPoolParam] = useQueryParam('pool');
  const [refreshMode, setRefreshMode] = useState<'manual' | '60s'>('manual');
  const [syncing, setSyncing] = useState(false);

  const fetcher = useCallback(() => api.zfsOverview(false), []);
  const { data, error, mutate, refresh } = useResource<ZfsOverviewResponse>('zfs', fetcher, {
    interval: refreshMode === '60s' ? 60_000 : 0,
  });

  const [search, setSearch] = useState('');
  const [showExcluded, setShowExcluded] = useState(false);
  const [expandedVdevs, setExpandedVdevs] = useState<Set<string>>(() => new Set());
  const [busyPool, setBusyPool] = useState<string | null>(null);

  // Modals
  const [snapListTarget, setSnapListTarget] = useState<ZfsDataset | null>(null);
  const [quickSnapDataset, setQuickSnapDataset] = useState<string | null>(null);
  const [createParent, setCreateParent] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [editTarget, setEditTarget] = useState<ZfsDataset | null>(null);
  const [destroyTarget, setDestroyTarget] = useState<ZfsDataset | null>(null);

  const forceRefresh = useCallback(async () => {
    setSyncing(true);
    try {
      const fresh = await api.zfsOverview(true);
      mutate(fresh);
    } catch (e) {
      toast.error('ZFS refresh failed', (e as Error).message);
    } finally {
      setSyncing(false);
    }
  }, [mutate, toast]);

  const toggleVdevs = (pool: string) =>
    setExpandedVdevs((prev) => {
      const next = new Set(prev);
      if (next.has(pool)) next.delete(pool);
      else next.add(pool);
      return next;
    });

  const runPoolAction = async (
    pool: ZfsPool,
    action: 'scrub' | 'scrub-pause' | 'scrub-stop' | 'trim' | 'trim-stop',
  ) => {
    setBusyPool(`${pool.name}:${action}`);
    try {
      await toast.promise(api.zfsPoolAction(pool.name, action), {
        loading: `Running ${action} on ${pool.name}…`,
        success: (r) => r.message,
        error: `Could not ${action} ${pool.name}`,
      });
      await forceRefresh();
    } catch {
      // Toast shown
    } finally {
      setBusyPool(null);
    }
  };

  const pools = data?.pools ?? [];
  const allDatasets = data?.datasets ?? [];
  const allSnapshots = data?.snapshots ?? [];

  const activePool = poolParam && pools.some((p) => p.name === poolParam) ? poolParam : 'all';

  const excludedCount = useMemo(
    () =>
      allDatasets.filter(
        (d) => d.excluded && (activePool === 'all' || d.pool === activePool),
      ).length,
    [allDatasets, activePool],
  );

  const visibleDatasets = useMemo(() => {
    const q = search.trim().toLowerCase();
    return allDatasets.filter((d) => {
      if (activePool !== 'all' && d.pool !== activePool) return false;
      if (!showExcluded && d.excluded) return false;
      if (q && !d.name.toLowerCase().includes(q) && !(d.mountpoint ?? '').toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [allDatasets, activePool, showExcluded, search]);

  const snapshotsForDataset = useMemo(() => {
    if (!snapListTarget) return [];
    return allSnapshots.filter((s) => s.dataset === snapListTarget.name);
  }, [allSnapshots, snapListTarget]);

  if (error && !data) return <ErrorState error={error} onRetry={refresh} />;
  if (!data) {
    return (
      <div className="space-y-4">
        <CardSkeleton lines={4} />
        <CardSkeleton lines={8} />
      </div>
    );
  }

  const visibleTotalCount = allDatasets.filter((d) => !d.excluded).length;

  return (
    <>
      <PageHeader
        title="ZFS Master"
        description={
          data.mode === 'ssh' || data.mode === 'ssh-cached'
            ? `${pools.length} ${pools.length === 1 ? 'pool' : 'pools'} · ${visibleTotalCount} datasets · ${allSnapshots.length} snapshots${
                data.fetchedAt ? ` · synced ${ago(data.fetchedAt)}` : ''
              }`
            : pools.length > 0
              ? `${pools.length} ${pools.length === 1 ? 'pool' : 'pools'} detected via kernel /proc`
              : 'ZFS pools, ARC cache, datasets, snapshots, scrub & trim management'
        }
        badge={
          data.pluginConfig.installed ? <Badge tone="info">ZFS Master cfg synced</Badge> : undefined
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {data.sshConfigured && (
              <>
                <Segmented
                  label="Auto refresh"
                  value={refreshMode}
                  onChange={setRefreshMode}
                  options={[
                    { value: 'manual', label: 'Manual' },
                    { value: '60s', label: '60s' },
                  ]}
                />
                <Button
                  icon={<RefreshCw className={cn(syncing && 'animate-spin')} />}
                  loading={syncing}
                  onClick={() => void forceRefresh()}
                >
                  Refresh
                </Button>
                {admin && pools.length > 0 && (
                  <Button
                    variant="primary"
                    icon={<Plus />}
                    onClick={() => {
                      setCreateParent(activePool !== 'all' ? activePool : pools[0].name);
                      setCreateOpen(true);
                    }}
                  >
                    New dataset
                  </Button>
                )}
              </>
            )}
          </div>
        }
      />

      {!data.sshConfigured && (
        <div className="glass mb-5 flex flex-col gap-3 border-info/35 p-4 sm:flex-row sm:items-center">
          <span
            className="grid size-10 flex-none place-items-center rounded-xl bg-info/15 text-info"
            aria-hidden
          >
            <Terminal className="size-5" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="font-medium">Connect Host SSH for full ZFS Master management</p>
            <p className="text-sm text-muted">
              Live ARC statistics and pool status are read directly from{' '}
              <code className="font-mono text-xs">/host/proc</code>. Save your Unraid SSH
              credentials in <strong>Tools → SSH Terminal</strong> to browse datasets, create/roll
              back snapshots, inspect vdevs, and run scrubs or trims.
            </p>
          </div>
          <a href="#/tools?tab=ssh" className="btn btn-primary btn-sm flex-none">
            Open SSH Terminal
          </a>
        </div>
      )}

      {data.error && (
        <div
          role="alert"
          className="glass mb-5 flex flex-col gap-3 border-warn/40 p-4 sm:flex-row sm:items-center"
        >
          <TriangleAlert className="size-5 flex-none text-warn" aria-hidden />
          <p className="flex-1 text-sm text-muted">
            Could not refresh live ZFS data over SSH: {data.error}
          </p>
          <Button size="sm" icon={<RefreshCw />} loading={syncing} onClick={() => void forceRefresh()}>
            Retry
          </Button>
        </div>
      )}

      {/* Top row: ARC + Pools */}
      <div className="stagger grid grid-cols-1 gap-4 xl:grid-cols-12">
        {data.arc && <ArcDetailCard arc={data.arc} />}

        <div className={cn('space-y-4', data.arc ? 'xl:col-span-8' : 'xl:col-span-12')}>
          {pools.length === 0 ? (
            <EmptyState
              icon={<Layers />}
              title="No ZFS pools found"
              body={
                data.zfsInstalled
                  ? 'ZFS is present on this host, but no pools are currently imported.'
                  : 'No ZFS pools or kernel ARC stats were detected on this Unraid server.'
              }
            />
          ) : (
            <div className={cn('grid grid-cols-1 gap-4', pools.length > 1 && 'md:grid-cols-2')}>
              {pools.map((pl) => {
                const totalErr = pl.readErrors + pl.writeErrors + pl.cksumErrors;
                const scrubbing =
                  pl.scan?.state === 'scrubbing' || pl.scan?.state === 'resilvering';
                const paused = pl.scan?.state === 'paused';
                const capTone = loadTone(pl.capPct);
                const vdevsOpen = expandedVdevs.has(pl.name);

                return (
                  <Card
                    key={pl.name}
                    className={cn(
                      'flex flex-col',
                      pl.health !== 'ONLINE' &&
                        (pl.health === 'DEGRADED' ? 'border-warn/45' : 'border-danger/50'),
                    )}
                    aria-labelledby={`pool-${pl.name}`}
                  >
                    <CardHeader
                      level={2}
                      id={`pool-${pl.name}`}
                      icon={<Database />}
                      eyebrow="ZFS Pool"
                      title={pl.name}
                      actions={
                        <StatusBadge
                          status={healthStatus(pl.health)}
                          label={pl.health}
                          live={scrubbing}
                        />
                      }
                    />

                    {pl.sizeBytes > 0 && (
                      <div>
                        <div className="mb-1.5 flex items-baseline justify-between text-xs tabular">
                          <span className="text-muted">
                            {bytes(pl.allocBytes, 1)} used of {bytes(pl.sizeBytes, 1)}
                          </span>
                          <span className="font-semibold text-ink">{pct(pl.capPct)}</span>
                        </div>
                        <Meter
                          value={pl.capPct}
                          tone={capTone === 'ok' ? undefined : (capTone as 'warn' | 'danger')}
                          label={`${pl.name} capacity`}
                        />
                      </div>
                    )}

                    <dl className="mt-3 grid grid-cols-3 gap-2 text-xs">
                      <div className="rounded-xl border border-line bg-surface-2 px-2.5 py-2">
                        <dt className="text-[10px] uppercase tracking-wider text-subtle">Free</dt>
                        <dd className="mt-0.5 font-semibold tabular">
                          {pl.sizeBytes > 0 ? bytes(pl.freeBytes, 1) : '—'}
                        </dd>
                      </div>
                      <div className="rounded-xl border border-line bg-surface-2 px-2.5 py-2">
                        <dt className="text-[10px] uppercase tracking-wider text-subtle">Frag</dt>
                        <dd className="mt-0.5 font-semibold tabular">
                          {pl.fragPct !== null ? `${pl.fragPct}%` : '—'}
                        </dd>
                      </div>
                      <div className="rounded-xl border border-line bg-surface-2 px-2.5 py-2">
                        <dt className="text-[10px] uppercase tracking-wider text-subtle">Errors</dt>
                        <dd
                          className={cn(
                            'mt-0.5 font-semibold tabular',
                            totalErr > 0 ? 'text-danger' : 'text-ok',
                          )}
                        >
                          {totalErr === 0 ? '0' : `${pl.readErrors}/${pl.writeErrors}/${pl.cksumErrors}`}
                        </dd>
                      </div>
                    </dl>

                    {pl.scan && (
                      <div className="mt-3 rounded-xl border border-line bg-surface-2 px-3 py-2 text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium text-muted">
                            {scrubbing
                              ? pl.scan.state === 'resilvering'
                                ? 'Resilvering'
                                : 'Scrub in progress'
                              : paused
                                ? 'Scrub paused'
                                : 'Last scan'}
                          </span>
                          {pl.scan.progressPct !== null && (
                            <span className="font-semibold tabular text-accent">
                              {pl.scan.progressPct.toFixed(1)}%
                            </span>
                          )}
                        </div>
                        {scrubbing && (
                          <Meter
                            className="mt-1.5"
                            value={pl.scan.progressPct ?? 50}
                            striped
                            label={`${pl.name} scan progress`}
                          />
                        )}
                        <p className="mt-1 line-clamp-2 text-[11px] text-subtle" title={pl.scan.raw}>
                          {pl.scan.raw}
                        </p>
                      </div>
                    )}

                    {pl.status && (
                      <p
                        className={cn(
                          'mt-2.5 rounded-xl border px-3 py-2 text-xs text-muted',
                          /features are not enabled on the pool/i.test(pl.status)
                            ? 'border-line bg-surface-2 text-subtle'
                            : 'border-warn/35 bg-warn/5',
                        )}
                      >
                        {pl.status}
                      </p>
                    )}

                    <div className="mt-auto flex flex-wrap items-center gap-1.5 pt-3.5">
                      {data.sshConfigured && operator && (
                        <>
                          {scrubbing ? (
                            <>
                              <Button
                                size="sm"
                                icon={<Pause />}
                                loading={busyPool === `${pl.name}:scrub-pause`}
                                disabled={Boolean(busyPool)}
                                onClick={() => void runPoolAction(pl, 'scrub-pause')}
                              >
                                Pause
                              </Button>
                              <Button
                                size="sm"
                                variant="danger"
                                icon={<Square />}
                                loading={busyPool === `${pl.name}:scrub-stop`}
                                disabled={Boolean(busyPool)}
                                onClick={() => void runPoolAction(pl, 'scrub-stop')}
                              >
                                Stop
                              </Button>
                            </>
                          ) : (
                            <>
                              <Button
                                size="sm"
                                icon={paused ? <Play /> : <ShieldCheck />}
                                loading={busyPool === `${pl.name}:scrub`}
                                disabled={Boolean(busyPool)}
                                onClick={() => void runPoolAction(pl, 'scrub')}
                              >
                                {paused ? 'Resume scrub' : 'Scrub'}
                              </Button>
                              <Button
                                size="sm"
                                icon={<Zap />}
                                loading={busyPool === `${pl.name}:trim`}
                                disabled={Boolean(busyPool)}
                                onClick={() => void runPoolAction(pl, 'trim')}
                              >
                                Trim
                              </Button>
                            </>
                          )}
                        </>
                      )}
                      {pl.vdevs.length > 0 && (
                        <Button
                          size="sm"
                          variant="ghost"
                          className="ml-auto"
                          icon={vdevsOpen ? <ChevronDown /> : <ChevronRight />}
                          aria-expanded={vdevsOpen}
                          onClick={() => toggleVdevs(pl.name)}
                        >
                          Topology ({pl.vdevs.filter((v) => !v.isGroup).length})
                        </Button>
                      )}
                    </div>

                    {vdevsOpen && pl.vdevs.length > 0 && (
                      <div
                        className="mt-3 overflow-x-auto rounded-xl border border-line bg-bg/70 p-2.5"
                        tabIndex={0}
                        role="region"
                        aria-label={`Vdev topology for pool ${pl.name}`}
                      >
                        <table className="w-full text-xs">
                          <caption className="sr-only">Vdev topology for pool {pl.name}</caption>
                          <thead>
                            <tr className="border-b border-line text-left text-[10px] uppercase tracking-wider text-subtle">
                              <th scope="col" className="pb-1.5 pr-3">
                                Device
                              </th>
                              <th scope="col" className="pb-1.5 pr-3">
                                State
                              </th>
                              <th scope="col" className="pb-1.5 pr-2 text-right" title="Read errors">
                                <span aria-hidden="true">R</span>
                                <span className="sr-only">Read errors</span>
                              </th>
                              <th scope="col" className="pb-1.5 pr-2 text-right" title="Write errors">
                                <span aria-hidden="true">W</span>
                                <span className="sr-only">Write errors</span>
                              </th>
                              <th scope="col" className="pb-1.5 text-right" title="Checksum errors">
                                <span aria-hidden="true">C</span>
                                <span className="sr-only">Checksum errors</span>
                              </th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-line/40 font-mono">
                            {pl.vdevs.map((v, idx) => (
                              <tr key={`${v.name}-${idx}`}>
                                <td
                                  className={cn(
                                    'py-1.5 pr-3 whitespace-nowrap',
                                    v.isGroup ? 'font-semibold text-ink' : 'text-muted',
                                  )}
                                  style={{ paddingLeft: `${v.depth * 14}px` }}
                                >
                                  {v.name}
                                  {v.note && (
                                    <span className="ml-2 font-sans text-[10px] text-accent">
                                      {v.note}
                                    </span>
                                  )}
                                </td>
                                <td className="py-1.5 pr-3">
                                  {v.state && (
                                    <span
                                      className={cn(
                                        'text-[11px] font-medium',
                                        v.state === 'ONLINE'
                                          ? 'text-ok'
                                          : v.state === 'DEGRADED'
                                            ? 'text-warn'
                                            : 'text-danger',
                                      )}
                                    >
                                      {v.state}
                                    </span>
                                  )}
                                </td>
                                <td
                                  className={cn(
                                    'py-1.5 pr-2 text-right tabular',
                                    v.read > 0 ? 'font-semibold text-danger' : 'text-subtle',
                                  )}
                                >
                                  {v.state ? v.read : ''}
                                </td>
                                <td
                                  className={cn(
                                    'py-1.5 pr-2 text-right tabular',
                                    v.write > 0 ? 'font-semibold text-danger' : 'text-subtle',
                                  )}
                                >
                                  {v.state ? v.write : ''}
                                </td>
                                <td
                                  className={cn(
                                    'py-1.5 text-right tabular',
                                    v.cksum > 0 ? 'font-semibold text-danger' : 'text-subtle',
                                  )}
                                >
                                  {v.state ? v.cksum : ''}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </Card>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Datasets & Snapshots Tree */}
      {data.sshConfigured && pools.length > 0 && (
        <section className="mt-6" aria-labelledby="zfs-ds-h">
          <div className="section-head">
            <h2 id="zfs-ds-h">Datasets &amp; Snapshots</h2>
            <span className="section-meta tabular">
              {visibleDatasets.length} shown
              {excludedCount > 0 && !showExcluded ? ` · ${excludedCount} hidden` : ''}
            </span>
          </div>

          <Card>
            <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center">
              {pools.length > 1 && (
                <Segmented
                  label="Filter by pool"
                  value={activePool}
                  onChange={(v) => setPoolParam(v === 'all' ? '' : v)}
                  options={[
                    { value: 'all', label: 'All pools' },
                    ...pools.map((p) => ({ value: p.name, label: p.name })),
                  ]}
                />
              )}
              <search aria-label="Filter ZFS datasets" className="relative min-w-[200px] flex-1 sm:max-w-xs">
                <Search
                  className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-subtle"
                  aria-hidden
                />
                <input
                  id="zfs-dataset-filter"
                  name="datasetFilter"
                  type="search"
                  className="input !h-9 !pl-9 text-sm"
                  placeholder="Filter datasets or mountpoints…"
                  aria-label="Filter datasets"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </search>
              {excludedCount > 0 && (
                <div className="sm:ml-auto">
                  <Switch
                    checked={showExcluded}
                    onChange={setShowExcluded}
                    label={`Show hidden / Docker (${excludedCount})`}
                  />
                </div>
              )}
            </div>

            {visibleDatasets.length === 0 ? (
              <p className="rounded-xl border border-dashed border-line p-6 text-center text-sm text-subtle">
                No datasets match the current filter.
              </p>
            ) : (
              <div
                className="-mx-5 overflow-x-auto"
                tabIndex={0}
                role="region"
                aria-label="ZFS datasets and volumes"
              >
                <table className="w-full min-w-[780px] text-sm">
                  <caption className="sr-only">ZFS datasets and volumes</caption>
                  <thead>
                    <tr className="border-y border-line bg-surface-2/60 text-left text-[11px] uppercase tracking-wider text-subtle">
                      <th scope="col" className="py-2.5 pl-5 pr-3">
                        Dataset
                      </th>
                      <th scope="col" className="px-3 py-2.5 text-right">
                        Used
                      </th>
                      <th scope="col" className="px-3 py-2.5 text-right">
                        Available
                      </th>
                      <th scope="col" className="px-3 py-2.5 text-right">
                        Refer
                      </th>
                      <th scope="col" className="px-3 py-2.5">
                        Compression
                      </th>
                      <th scope="col" className="px-3 py-2.5 text-right">
                        Quota
                      </th>
                      <th scope="col" className="px-3 py-2.5">
                        Snapshots
                      </th>
                      <th scope="col" className="py-2.5 pl-3 pr-5 text-right">
                        Actions
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line/60">
                    {visibleDatasets.map((ds) => {
                      const filesHref = filesHrefForMount(ds.mountpoint);
                      const isRoot = ds.depth === 0;
                      const leafName = isRoot ? ds.name : ds.name.split('/').pop() ?? ds.name;
                      return (
                        <tr
                          key={ds.name}
                          className={cn(
                            'transition hover:bg-surface-2/60',
                            ds.excluded && 'bg-surface-2/30',
                          )}
                        >
                          <td className="py-2.5 pl-5 pr-3">
                            <div
                              className="flex items-start gap-2"
                              style={{ paddingLeft: `${Math.min(ds.depth, 5) * 18}px` }}
                            >
                              {isRoot ? (
                                <Database
                                  className="mt-0.5 size-4 flex-none text-accent"
                                  aria-hidden
                                />
                              ) : (
                                <Layers
                                  className="mt-0.5 size-3.5 flex-none text-subtle"
                                  aria-hidden
                                />
                              )}
                              <div className="min-w-0">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span
                                    className={cn(
                                      'font-mono text-[13px]',
                                      isRoot ? 'font-semibold text-ink' : 'font-medium text-ink',
                                    )}
                                    title={ds.name}
                                  >
                                    {leafName}
                                  </span>
                                  {ds.type === 'volume' && <Badge tone="info">ZVOL</Badge>}
                                  {ds.readonly && <Badge>RO</Badge>}
                                  {ds.encryption && (
                                    <Badge
                                      tone={ds.keystatus === 'unavailable' ? 'warn' : 'ok'}
                                      icon={<Lock />}
                                    >
                                      {ds.keystatus === 'unavailable' ? 'Locked' : 'Encrypted'}
                                    </Badge>
                                  )}
                                  {ds.excluded && <Badge>Hidden</Badge>}
                                </div>
                                {ds.mountpoint && ds.mountpoint !== 'none' && ds.mountpoint !== 'legacy' && (
                                  <p className="mt-0.5 truncate font-mono text-[11px] text-subtle">
                                    {filesHref ? (
                                      <a
                                        href={filesHref}
                                        className="inline-flex items-center gap-1 hover:text-accent hover:underline"
                                      >
                                        <FolderOpen className="size-3" aria-hidden />
                                        {ds.mountpoint}
                                      </a>
                                    ) : (
                                      ds.mountpoint
                                    )}
                                  </p>
                                )}
                              </div>
                            </div>
                          </td>
                          <td className="px-3 py-2.5 text-right tabular text-ink">
                            {bytes(ds.usedBytes, 1)}
                          </td>
                          <td className="px-3 py-2.5 text-right tabular text-muted">
                            {bytes(ds.availBytes, 1)}
                          </td>
                          <td className="px-3 py-2.5 text-right tabular text-subtle">
                            {bytes(ds.referBytes, 1)}
                          </td>
                          <td className="px-3 py-2.5 whitespace-nowrap text-xs tabular text-muted">
                            <span className="font-medium text-ink">
                              {ds.compressRatio.toFixed(2)}×
                            </span>{' '}
                            <span className="text-subtle">· {ds.compression}</span>
                          </td>
                          <td className="px-3 py-2.5 text-right text-xs tabular text-muted">
                            {ds.quotaBytes > 0 ? bytes(ds.quotaBytes, 1) : '—'}
                          </td>
                          <td className="px-3 py-2.5">
                            <button
                              type="button"
                              onClick={() => setSnapListTarget(ds)}
                              className={cn(
                                'inline-flex min-h-6 items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs tabular transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent',
                                ds.snapshotCount > 0
                                  ? 'border-accent/35 bg-accent/10 font-medium text-accent hover:bg-accent/20'
                                  : 'border-line bg-surface-2 text-subtle hover:border-line-strong hover:text-ink',
                              )}
                              aria-label={`Manage ${ds.snapshotCount} snapshots for ${ds.name}`}
                            >
                              <History className="size-3" aria-hidden />
                              {ds.snapshotCount}
                            </button>
                          </td>
                          <td className="py-2.5 pl-3 pr-5">
                            <div className="flex items-center justify-end gap-1">
                              {operator && (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  iconOnly
                                  icon={<History />}
                                  title={`Take snapshot of ${ds.name}`}
                                  onClick={() => setQuickSnapDataset(ds.name)}
                                >
                                  Take snapshot of {ds.name}
                                </Button>
                              )}
                              {admin && ds.type === 'filesystem' && (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  iconOnly
                                  icon={<FolderPlus />}
                                  title={`Create child dataset under ${ds.name}`}
                                  onClick={() => {
                                    setCreateParent(ds.name);
                                    setCreateOpen(true);
                                  }}
                                >
                                  Create child dataset under {ds.name}
                                </Button>
                              )}
                              {admin && (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  iconOnly
                                  icon={<Pencil />}
                                  title={`Edit properties for ${ds.name}`}
                                  onClick={() => setEditTarget(ds)}
                                >
                                  Edit {ds.name} properties
                                </Button>
                              )}
                              {admin && !isRoot && (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  iconOnly
                                  icon={<Trash2 />}
                                  title={`Destroy dataset ${ds.name}`}
                                  onClick={() => setDestroyTarget(ds)}
                                >
                                  Destroy {ds.name}
                                </Button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </section>
      )}

      {/* Quick Take Snapshot Modal */}
      <TakeSnapshotModal
        dataset={quickSnapDataset}
        onClose={() => setQuickSnapDataset(null)}
        onDone={forceRefresh}
      />

      {/* Snapshots Manager Modal */}
      <SnapshotsModal
        dataset={snapListTarget}
        snapshots={snapshotsForDataset}
        operator={operator}
        admin={admin}
        onClose={() => setSnapListTarget(null)}
        onTakeSnapshot={() => {
          if (snapListTarget) setQuickSnapDataset(snapListTarget.name);
        }}
        onChanged={forceRefresh}
        confirm={confirm}
      />

      {/* Create Dataset Modal */}
      <CreateDatasetModal
        open={createOpen}
        parent={createParent}
        pools={pools.map((p) => p.name)}
        onClose={() => setCreateOpen(false)}
        onCreated={forceRefresh}
      />

      {/* Edit Dataset Properties Modal */}
      <EditDatasetModal
        dataset={editTarget}
        onClose={() => setEditTarget(null)}
        onSaved={forceRefresh}
      />

      {/* Destroy Dataset Modal */}
      <DestroyDatasetModal
        dataset={destroyTarget}
        onClose={() => setDestroyTarget(null)}
        onDestroyed={forceRefresh}
      />
    </>
  );
}

/* ----------------------------------------------------------- ARC Detail Card */
function ArcDetailCard({ arc }: { arc: ZfsArcStats }) {
  const maxRef = arc.maxBytes || arc.targetBytes || 1;
  const sizePct = Math.min(100, (arc.sizeBytes / maxRef) * 100);
  const demandTotal = arc.demandHits + arc.demandMisses;
  const demandHitPct = demandTotal > 0 ? (arc.demandHits / demandTotal) * 100 : 0;
  const prefetchTotal = arc.prefetchHits + arc.prefetchMisses;
  const prefetchHitPct = prefetchTotal > 0 ? (arc.prefetchHits / prefetchTotal) * 100 : 0;

  return (
    <Card hover className="flex flex-col xl:col-span-4" aria-labelledby="zfs-page-arc">
      <CardHeader
        level={2}
        id="zfs-page-arc"
        icon={<MemoryStick />}
        eyebrow="ZFS ARC Cache"
        title={`${bytes(arc.sizeBytes, 1, false)} active`}
        actions={
          <Badge tone={arc.hitRatioPct >= 85 ? 'ok' : arc.hitRatioPct >= 65 ? 'info' : 'warn'}>
            <span className="tabular">{arc.hitRatioPct.toFixed(1)}% hit</span>
          </Badge>
        }
      />
      <div className="flex items-center gap-4">
        <Ring
          value={arc.hitRatioPct}
          size={96}
          stroke={8}
          warn={65}
          danger={40}
          invert
          label="ARC hit ratio"
        >
          <div>
            <span className="metric !text-[24px]">
              {Math.round(arc.hitRatioPct)}
              <small>%</small>
            </span>
            <span className="block text-[9px] uppercase tracking-wider text-subtle">Hit ratio</span>
          </div>
        </Ring>
        <div className="min-w-0 flex-1 space-y-2.5">
          <div>
            <div className="mb-1 flex justify-between text-xs tabular">
              <span className="text-muted">Size / Max</span>
              <span className="font-medium">
                {bytes(arc.sizeBytes, 1, false)} / {bytes(maxRef, 1, false)}
              </span>
            </div>
            <Meter
              value={sizePct}
              tone={sizePct >= 95 ? 'warn' : undefined}
              label="ZFS ARC memory usage"
            />
          </div>
          <div className="grid grid-cols-2 gap-2 text-xs">
            <div className="rounded-lg border border-line bg-surface-2 px-2 py-1.5">
              <span className="block text-[10px] uppercase text-subtle">MFU / MRU</span>
              <span className="font-medium tabular">
                {bytes(arc.mfuBytes, 0, false)} / {bytes(arc.mruBytes, 0, false)}
              </span>
            </div>
            <div className="rounded-lg border border-line bg-surface-2 px-2 py-1.5">
              <span className="block text-[10px] uppercase text-subtle">Demand hit</span>
              <span className="font-medium tabular">{demandHitPct.toFixed(1)}%</span>
            </div>
          </div>
        </div>
      </div>

      <dl className="mt-auto grid grid-cols-2 gap-2 pt-4 text-xs">
        <div className="rounded-xl border border-line bg-surface-2 px-2.5 py-2">
          <dt className="text-[10px] uppercase tracking-wider text-subtle">Target / Min</dt>
          <dd className="mt-0.5 font-medium tabular">
            {bytes(arc.targetBytes, 1, false)} / {bytes(arc.minBytes, 1, false)}
          </dd>
        </div>
        <div className="rounded-xl border border-line bg-surface-2 px-2.5 py-2">
          <dt className="text-[10px] uppercase tracking-wider text-subtle">
            {arc.l2SizeBytes > 0 ? 'L2ARC' : 'Prefetch hit'}
          </dt>
          <dd className="mt-0.5 font-medium tabular">
            {arc.l2SizeBytes > 0
              ? `${bytes(arc.l2SizeBytes, 1, false)} (${arc.l2HitRatioPct.toFixed(1)}%)`
              : `${prefetchHitPct.toFixed(1)}%`}
          </dd>
        </div>
      </dl>
    </Card>
  );
}

/* ----------------------------------------------------------- Modals */
function TakeSnapshotModal({
  dataset,
  onClose,
  onDone,
}: {
  dataset: string | null;
  onClose: () => void;
  onDone: () => Promise<void>;
}) {
  const toast = useToast();
  const [name, setName] = useState('');
  const [recursive, setRecursive] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!dataset) return;
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    setName(
      `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`,
    );
    setRecursive(false);
  }, [dataset]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!dataset) return;
    setBusy(true);
    try {
      const res = await toast.promise(
        api.zfsCreateSnapshot({ dataset, name: name.trim() || undefined, recursive }),
        {
          loading: `Creating snapshot on ${dataset}…`,
          success: (r) => `Created ${r.fullName}`,
          error: 'Could not create snapshot',
        },
      );
      if (res.ok) {
        onClose();
        await onDone();
      }
    } catch {
      // Toast shown
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={Boolean(dataset)}
      onClose={onClose}
      icon={<History />}
      title="Take ZFS snapshot"
      description={dataset ? `Dataset: ${dataset}` : undefined}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="zfs-snap-form" loading={busy}>
            Create snapshot
          </Button>
        </>
      }
    >
      <form id="zfs-snap-form" onSubmit={submit} className="space-y-4">
        <Field
          label="Snapshot name"
          hint={`Full name: ${dataset ?? ''}@${name.trim() || '<auto>'}`}
        >
          <input
            className="input font-mono text-sm"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="2026-12-12_15-00-00"
            spellCheck={false}
            autoFocus
          />
        </Field>
        <div className="rounded-xl border border-line bg-surface-2 p-3">
          <Switch
            checked={recursive}
            onChange={setRecursive}
            label="Recursive (-r)"
            description="Also snapshot all child datasets with the same snapshot name."
          />
        </div>
      </form>
    </Modal>
  );
}

function SnapshotsModal({
  dataset,
  snapshots,
  operator,
  admin,
  onClose,
  onTakeSnapshot,
  onChanged,
  confirm,
}: {
  dataset: ZfsDataset | null;
  snapshots: ZfsSnapshot[];
  operator: boolean;
  admin: boolean;
  onClose: () => void;
  onTakeSnapshot: () => void;
  onChanged: () => Promise<void>;
  confirm: ReturnType<typeof useConfirm>;
}) {
  const toast = useToast();
  const [q, setQ] = useState('');
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [cloneSnap, setCloneSnap] = useState<ZfsSnapshot | null>(null);
  const [cloneTarget, setCloneTarget] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setQ('');
    setSelected(new Set());
    setCloneSnap(null);
    setCloneTarget('');
  }, [dataset?.name]);

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return needle ? snapshots.filter((s) => s.name.toLowerCase().includes(needle)) : snapshots;
  }, [snapshots, q]);

  const toggleSelect = (full: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(full)) next.delete(full);
      else next.add(full);
      return next;
    });

  const destroyOne = async (s: ZfsSnapshot) => {
    const ok = await confirm({
      title: `Destroy snapshot ${s.name}?`,
      body: `Permanently deletes ${s.fullName} (${bytes(s.usedBytes, 1)} unique data).`,
      confirmText: 'Destroy snapshot',
      tone: 'danger',
      icon: <Trash2 />,
    });
    if (!ok) return;
    setBusy(true);
    try {
      await toast.promise(api.zfsDestroySnapshot(s.fullName), {
        loading: `Destroying ${s.name}…`,
        success: `Destroyed ${s.name}`,
        error: 'Could not destroy snapshot',
      });
      await onChanged();
    } catch {
      // Toast shown
    } finally {
      setBusy(false);
    }
  };

  const destroySelected = async () => {
    const list = [...selected];
    if (list.length === 0) return;
    const ok = await confirm({
      title: `Destroy ${list.length} selected snapshots?`,
      body: 'This permanently deletes the selected snapshots and cannot be undone.',
      confirmText: `Destroy ${list.length} snapshots`,
      tone: 'danger',
      icon: <Trash2 />,
    });
    if (!ok) return;
    setBusy(true);
    try {
      await toast.promise(api.zfsDestroySnapshotsBatch(list), {
        loading: `Destroying ${list.length} snapshots…`,
        success: `Destroyed ${list.length} snapshots`,
        error: 'Batch destroy failed',
      });
      setSelected(new Set());
      await onChanged();
    } catch {
      // Toast shown
    } finally {
      setBusy(false);
    }
  };

  const rollback = async (s: ZfsSnapshot, isLatest: boolean) => {
    const ok = await confirm({
      title: `Roll back ${s.dataset}?`,
      body: isLatest
        ? `Reverts ${s.dataset} to snapshot ${s.name}. All changes written after this snapshot will be permanently lost.`
        : `Reverts ${s.dataset} to ${s.name} using -r, destroying all newer snapshots and changes after it.`,
      confirmText: 'Roll back',
      tone: 'danger',
      typeToConfirm: s.name,
      icon: <RotateCcw />,
    });
    if (!ok) return;
    setBusy(true);
    try {
      await toast.promise(api.zfsRollbackSnapshot(s.fullName, !isLatest), {
        loading: `Rolling back to ${s.name}…`,
        success: `Rolled back ${s.dataset} to ${s.name}`,
        error: 'Rollback failed',
      });
      await onChanged();
    } catch {
      // Toast shown
    } finally {
      setBusy(false);
    }
  };

  const doClone = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cloneSnap || !cloneTarget.trim()) return;
    setBusy(true);
    try {
      await toast.promise(api.zfsCloneSnapshot(cloneSnap.fullName, cloneTarget.trim()), {
        loading: `Cloning ${cloneSnap.name}…`,
        success: `Cloned to ${cloneTarget.trim()}`,
        error: 'Clone failed',
      });
      setCloneSnap(null);
      setCloneTarget('');
      await onChanged();
    } catch {
      // Toast shown
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={Boolean(dataset)}
      onClose={onClose}
      size="xl"
      icon={<History />}
      title={dataset ? `Snapshots · ${dataset.name}` : 'Snapshots'}
      description={
        dataset
          ? `${snapshots.length} ${snapshots.length === 1 ? 'snapshot' : 'snapshots'} · ${bytes(dataset.snapshotsUsedBytes, 1)} used by snapshots`
          : undefined
      }
      footer={
        <>
          {admin && selected.size > 0 && (
            <Button
              variant="danger"
              icon={<Trash2 />}
              loading={busy}
              onClick={() => void destroySelected()}
            >
              Destroy selected ({selected.size})
            </Button>
          )}
          <div className="flex-1" />
          {operator && (
            <Button icon={<Plus />} onClick={onTakeSnapshot}>
              Take snapshot
            </Button>
          )}
          <Button onClick={onClose}>Close</Button>
        </>
      }
    >
      <div className="space-y-4">
        {cloneSnap && (
          <form
            onSubmit={doClone}
            className="flex flex-col gap-2 rounded-xl border border-accent/40 bg-accent/5 p-3 sm:flex-row sm:items-end"
          >
            <div className="min-w-0 flex-1">
              <Field
                label={`Clone ${cloneSnap.name} to new dataset`}
                hint="Must be a new dataset path in the same pool (e.g. pool/restored)."
              >
                <input
                  className="input font-mono text-xs"
                  value={cloneTarget}
                  onChange={(e) => setCloneTarget(e.target.value)}
                  placeholder={`${cloneSnap.dataset}-clone`}
                  autoFocus
                  required
                />
              </Field>
            </div>
            <div className="flex gap-2">
              <Button size="sm" onClick={() => setCloneSnap(null)}>
                Cancel
              </Button>
              <Button size="sm" variant="primary" type="submit" loading={busy}>
                Clone
              </Button>
            </div>
          </form>
        )}

        {snapshots.length > 0 && (
          <div className="relative">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-subtle"
              aria-hidden
            />
            <input
              id="zfs-snapshot-filter"
              name="snapshotFilter"
              type="search"
              className="input !h-9 !pl-9 text-sm"
              placeholder="Filter snapshots…"
              aria-label="Filter snapshots"
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
          </div>
        )}

        {filtered.length === 0 ? (
          <p className="rounded-xl border border-dashed border-line p-6 text-center text-sm text-subtle">
            {snapshots.length === 0
              ? 'No snapshots yet for this dataset.'
              : 'No snapshots match your filter.'}
          </p>
        ) : (
          <div
            className="overflow-x-auto rounded-xl border border-line"
            tabIndex={0}
            role="region"
            aria-label={`Snapshots for ${dataset?.name ?? 'dataset'}`}
          >
            <table className="w-full text-sm">
              <caption className="sr-only">Snapshots for {dataset?.name}</caption>
              <thead>
                <tr className="border-b border-line bg-surface-2/70 text-left text-[11px] uppercase tracking-wider text-subtle">
                  {admin && (
                    <th scope="col" className="w-10 py-2 pl-3">
                      <label className="inline-grid size-6 cursor-pointer place-items-center">
                        <input
                          id="zfs-snap-select-all"
                          name="selectAllSnapshots"
                          type="checkbox"
                          className="size-4 accent-[var(--accent)]"
                          aria-label="Select all visible snapshots"
                          checked={filtered.length > 0 && filtered.every((s) => selected.has(s.fullName))}
                          onChange={(e) => {
                            if (e.target.checked) {
                              setSelected(new Set(filtered.map((s) => s.fullName)));
                            } else {
                              setSelected(new Set());
                            }
                          }}
                        />
                      </label>
                    </th>
                  )}
                  <th scope="col" className="px-3 py-2">
                    Snapshot
                  </th>
                  <th scope="col" className="px-3 py-2">
                    Created
                  </th>
                  <th scope="col" className="px-3 py-2 text-right">
                    Used
                  </th>
                  <th scope="col" className="px-3 py-2 text-right">
                    Refer
                  </th>
                  {admin && (
                    <th scope="col" className="py-2 pl-3 pr-3 text-right">
                      Actions
                    </th>
                  )}
                </tr>
              </thead>
              <tbody className="divide-y divide-line/50">
                {filtered.map((s, idx) => (
                  <tr key={s.fullName} className="hover:bg-surface-2/50">
                    {admin && (
                      <td className="py-2 pl-3">
                        <label className="inline-grid size-6 cursor-pointer place-items-center">
                          <input
                            id={`zfs-snap-${idx}`}
                            name={`snapshot-${idx}`}
                            type="checkbox"
                            className="size-4 accent-[var(--accent)]"
                            aria-label={`Select snapshot ${s.name}`}
                            checked={selected.has(s.fullName)}
                            onChange={() => toggleSelect(s.fullName)}
                          />
                        </label>
                      </td>
                    )}
                    <td className="px-3 py-2 font-mono text-xs font-medium text-ink">
                      {s.name}
                      {idx === 0 && !q && (
                        <Badge tone="ok" className="ml-2">
                          Latest
                        </Badge>
                      )}
                    </td>
                    <td className="px-3 py-2 text-xs text-muted whitespace-nowrap">
                      {s.createdAt ? dateTime(s.createdAt) : '—'}
                    </td>
                    <td className="px-3 py-2 text-right text-xs tabular text-ink">
                      {bytes(s.usedBytes, 1)}
                    </td>
                    <td className="px-3 py-2 text-right text-xs tabular text-subtle">
                      {bytes(s.referBytes, 1)}
                    </td>
                    {admin && (
                      <td className="py-2 pl-3 pr-3">
                        <div className="flex items-center justify-end gap-1">
                          <Button
                            size="sm"
                            variant="ghost"
                            iconOnly
                            icon={<Copy />}
                            title={`Clone ${s.name}`}
                            disabled={busy}
                            onClick={() => {
                              setCloneSnap(s);
                              setCloneTarget(`${s.dataset}-clone`);
                            }}
                          >
                            Clone {s.name}
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            iconOnly
                            icon={<RotateCcw />}
                            title={`Roll back to ${s.name}`}
                            disabled={busy}
                            onClick={() => void rollback(s, snapshots[0]?.fullName === s.fullName)}
                          >
                            Roll back to {s.name}
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            iconOnly
                            icon={<Trash2 />}
                            title={`Destroy ${s.name}`}
                            disabled={busy}
                            onClick={() => void destroyOne(s)}
                          >
                            Destroy {s.name}
                          </Button>
                        </div>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </Modal>
  );
}

function CreateDatasetModal({
  open,
  parent,
  pools,
  onClose,
  onCreated,
}: {
  open: boolean;
  parent: string | null;
  pools: string[];
  onClose: () => void;
  onCreated: () => Promise<void>;
}) {
  const toast = useToast();
  const [baseParent, setBaseParent] = useState('');
  const [childName, setChildName] = useState('');
  const [compression, setCompression] = useState('lz4');
  const [quota, setQuota] = useState('');
  const [recordsize, setRecordsize] = useState('');
  const [atime, setAtime] = useState<'on' | 'off'>('off');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setBaseParent(parent || pools[0] || '');
    setChildName('');
    setCompression('lz4');
    setQuota('');
    setRecordsize('');
    setAtime('off');
  }, [open, parent, pools]);

  const fullName = baseParent && childName.trim() ? `${baseParent}/${childName.trim()}` : '';

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!fullName) return;
    setBusy(true);
    try {
      await toast.promise(
        api.zfsCreateDataset({
          name: fullName,
          compression,
          quota: quota.trim() || undefined,
          recordsize: recordsize || undefined,
          atime,
          createParents: true,
        }),
        {
          loading: `Creating ${fullName}…`,
          success: `Created dataset ${fullName}`,
          error: 'Could not create dataset',
        },
      );
      onClose();
      await onCreated();
    } catch {
      // Toast shown
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      icon={<FolderPlus />}
      title="Create ZFS dataset"
      description={baseParent ? `Parent: ${baseParent}` : undefined}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            type="submit"
            form="zfs-create-ds"
            loading={busy}
            disabled={!childName.trim()}
          >
            Create dataset
          </Button>
        </>
      }
    >
      <form id="zfs-create-ds" onSubmit={submit} className="space-y-4">
        <Field label="Parent pool or dataset">
          <input
            className="input font-mono text-sm"
            value={baseParent}
            onChange={(e) => setBaseParent(e.target.value)}
            required
          />
        </Field>
        <Field label="Dataset name" hint={fullName ? `Will create: ${fullName}` : undefined}>
          <input
            className="input font-mono text-sm"
            value={childName}
            onChange={(e) => setChildName(e.target.value)}
            placeholder="appdata/immich"
            spellCheck={false}
            autoFocus
            required
          />
        </Field>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Compression">
            <select
              className="input"
              value={compression}
              onChange={(e) => setCompression(e.target.value)}
            >
              {COMPRESSION_OPTIONS.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Record size" optional>
            <select
              className="input"
              value={recordsize}
              onChange={(e) => setRecordsize(e.target.value)}
            >
              <option value="">Default (128K)</option>
              {RECORDSIZE_OPTIONS.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          </Field>
        </div>
        <Field label="Quota" optional hint='Leave blank for none, or enter e.g. "500G" or "2T".'>
          <input
            className="input font-mono text-sm"
            value={quota}
            onChange={(e) => setQuota(e.target.value)}
            placeholder="none"
          />
        </Field>
        <div className="rounded-xl border border-line bg-surface-2 p-3">
          <Switch
            checked={atime === 'off'}
            onChange={(v) => setAtime(v ? 'off' : 'on')}
            label="Disable atime (recommended)"
            description="Avoids writing access timestamps on every file read, reducing SSD wear and I/O."
          />
        </div>
      </form>
    </Modal>
  );
}

function EditDatasetModal({
  dataset,
  onClose,
  onSaved,
}: {
  dataset: ZfsDataset | null;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const toast = useToast();
  const [compression, setCompression] = useState('lz4');
  const [quota, setQuota] = useState('none');
  const [recordsize, setRecordsize] = useState('128K');
  const [readonly, setReadonly] = useState(false);
  const [atime, setAtime] = useState(true);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!dataset) return;
    setCompression(COMPRESSION_OPTIONS.includes(dataset.compression) ? dataset.compression : 'lz4');
    setQuota(dataset.quotaBytes > 0 ? `${Math.round(dataset.quotaBytes / 2 ** 30)}G` : 'none');
    const rs = formatRecordsize(dataset.recordsizeBytes);
    setRecordsize(RECORDSIZE_OPTIONS.includes(rs) ? rs : '128K');
    setReadonly(dataset.readonly);
    setAtime(dataset.atime);
  }, [dataset]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!dataset) return;
    setBusy(true);
    try {
      await toast.promise(
        api.zfsUpdateDataset({
          name: dataset.name,
          compression,
          quota: quota.trim() || 'none',
          ...(dataset.type === 'filesystem'
            ? { recordsize, atime: atime ? 'on' : 'off' }
            : {}),
          readonly: readonly ? 'on' : 'off',
        }),
        {
          loading: `Updating ${dataset.name}…`,
          success: `Updated ${dataset.name}`,
          error: 'Could not update properties',
        },
      );
      onClose();
      await onSaved();
    } catch {
      // Toast shown
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={Boolean(dataset)}
      onClose={onClose}
      icon={<Pencil />}
      title={dataset ? `Properties · ${dataset.name}` : 'Dataset properties'}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="zfs-edit-ds" loading={busy}>
            Save properties
          </Button>
        </>
      }
    >
      <form id="zfs-edit-ds" onSubmit={submit} className="space-y-4">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Compression">
            <select
              className="input"
              value={compression}
              onChange={(e) => setCompression(e.target.value)}
            >
              {COMPRESSION_OPTIONS.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </Field>
          {dataset?.type === 'filesystem' && (
            <Field label="Record size">
              <select
                className="input"
                value={recordsize}
                onChange={(e) => setRecordsize(e.target.value)}
              >
                {RECORDSIZE_OPTIONS.map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </select>
            </Field>
          )}
        </div>
        <Field label="Quota" hint='Use "none" to remove the quota, or a size like 500G / 2T.'>
          <input
            className="input font-mono text-sm"
            value={quota}
            onChange={(e) => setQuota(e.target.value)}
            placeholder="none"
          />
        </Field>
        <div className="space-y-2.5 rounded-xl border border-line bg-surface-2 p-3">
          {dataset?.type === 'filesystem' && (
            <Switch
              checked={!atime}
              onChange={(v) => setAtime(!v)}
              label="Disable atime"
              description="Skip updating file access timestamps on reads."
            />
          )}
          <Switch
            checked={readonly}
            onChange={setReadonly}
            label="Read-only"
            description="Prevent all writes to this dataset."
          />
        </div>
      </form>
    </Modal>
  );
}

function DestroyDatasetModal({
  dataset,
  onClose,
  onDestroyed,
}: {
  dataset: ZfsDataset | null;
  onClose: () => void;
  onDestroyed: () => Promise<void>;
}) {
  const toast = useToast();
  const [typed, setTyped] = useState('');
  const [recursive, setRecursive] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setTyped('');
    setRecursive(false);
  }, [dataset?.name]);

  const blocked = !dataset || typed !== dataset.name;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (blocked || !dataset) return;
    setBusy(true);
    try {
      await toast.promise(api.zfsDestroyDataset(dataset.name, recursive), {
        loading: `Destroying ${dataset.name}…`,
        success: `Destroyed ${dataset.name}`,
        error: 'Could not destroy dataset',
      });
      onClose();
      await onDestroyed();
    } catch {
      // Toast shown
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={Boolean(dataset)}
      onClose={onClose}
      icon={<Trash2 className="!text-danger" />}
      title={dataset ? `Destroy ${dataset.name}?` : 'Destroy dataset'}
      description="All data stored in this dataset will be permanently erased. There is no undo."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="danger-solid"
            type="submit"
            form="zfs-destroy-ds"
            disabled={blocked}
            loading={busy}
          >
            Destroy dataset
          </Button>
        </>
      }
    >
      {dataset && (
        <form id="zfs-destroy-ds" onSubmit={submit} className="space-y-4">
          <div className="rounded-xl border border-line bg-surface-2 p-3">
            <Switch
              checked={recursive}
              onChange={setRecursive}
              label="Recursive destroy (-r)"
              description="Also destroy all child datasets and snapshots beneath this dataset."
            />
          </div>
          <div>
            <label className="field-label" htmlFor="zfs-destroy-confirm">
              Type{' '}
              <code className="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[13px] text-danger">
                {dataset.name}
              </code>{' '}
              to confirm
            </label>
            <input
              id="zfs-destroy-confirm"
              className="input font-mono text-sm"
              autoComplete="off"
              spellCheck={false}
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              autoFocus
            />
          </div>
        </form>
      )}
    </Modal>
  );
}
