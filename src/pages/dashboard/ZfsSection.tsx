import { memo, useState } from 'react';
import { api, type ZfsPoolSummary, type ZfsSummaryResponse } from '@/api';
import { ago, bytes, cn, loadTone, pct } from '@/lib/format';
import { Card, CardHeader } from '@/components/ui/Card';
import { Badge, StatusBadge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Meter } from '@/components/ui/Meter';
import { Skeleton } from '@/components/ui/Skeleton';
import { Ring } from '@/components/charts/Ring';
import { useToast } from '@/components/ui/Toast';
import {
  ChevronRight,
  CircleAlert,
  Database,
  Layers,
  MemoryStick,
  Pause,
  Play,
  RefreshCw,
  ShieldCheck,
  Square,
  Terminal,
  Zap,
} from '@/components/icons';

function healthStatus(health: string): 'ok' | 'warn' | 'danger' {
  const h = health.toUpperCase();
  if (h === 'ONLINE') return 'ok';
  if (h === 'DEGRADED') return 'warn';
  return 'danger';
}

export const ZfsSection = memo(function ZfsSection({
  summary,
  error,
  operator,
  syncing,
  onSync,
}: {
  summary?: ZfsSummaryResponse;
  error?: Error;
  operator: boolean;
  syncing: boolean;
  onSync: () => Promise<void>;
}) {
  const toast = useToast();
  const [busyPool, setBusyPool] = useState<string | null>(null);

  const runPoolAction = async (
    pool: ZfsPoolSummary,
    action: 'scrub' | 'scrub-pause' | 'scrub-stop' | 'trim',
  ) => {
    setBusyPool(`${pool.name}:${action}`);
    try {
      const res = await toast.promise(api.zfsPoolAction(pool.name, action), {
        loading: `Running ${action} on ${pool.name}…`,
        success: (r) => r.message,
        error: `Could not ${action} ${pool.name}`,
      });
      if (res.ok) await onSync();
    } catch {
      // Toast displayed
    } finally {
      setBusyPool(null);
    }
  };

  const arc = summary?.arc ?? null;
  const pools = summary?.pools ?? [];
  const arcPct = arc && arc.maxBytes > 0 ? Math.min(100, (arc.sizeBytes / arc.maxBytes) * 100) : 0;

  const metaParts: string[] = [];
  if (summary) {
    if (pools.length > 0) {
      metaParts.push(`${pools.length} ${pools.length === 1 ? 'pool' : 'pools'}`);
    }
    if (summary.mode === 'ssh-cached') {
      metaParts.push(`${summary.datasetCount} datasets`);
      metaParts.push(`${summary.snapshotCount} snapshots`);
    } else if (arc) {
      metaParts.push(`ARC ${arc.hitRatioPct.toFixed(1)}% hit`);
    }
  }

  return (
    <section aria-labelledby="sec-zfs">
      <div className="section-head">
        <h2 id="sec-zfs">ZFS Master</h2>
        {metaParts.length > 0 && <span className="section-meta tabular">{metaParts.join(' · ')}</span>}
        <div className="order-3 flex items-center gap-2">
          {summary?.sshConfigured && (
            <button
              type="button"
              onClick={() => void onSync()}
              disabled={syncing}
              className="inline-flex items-center gap-1 whitespace-nowrap text-[13px] text-subtle transition hover:text-accent disabled:opacity-50"
              title={
                summary.fetchedAt
                  ? `Last synced ${ago(summary.fetchedAt)} — click to refresh pools, datasets & snapshots`
                  : 'Sync full ZFS pool, dataset & snapshot stats on demand'
              }
            >
              <RefreshCw className={cn('size-3.5', syncing && 'animate-spin')} aria-hidden />
              {summary.mode === 'ssh-cached' ? 'Sync' : 'Load details'}
            </button>
          )}
          <a href="#/zfs" className="inline-flex items-center gap-0.5">
            Manage ZFS
            <ChevronRight className="size-3.5" aria-hidden />
          </a>
        </div>
      </div>

      {error && !summary ? (
        <Card>
          <p
            className="flex items-start gap-2 rounded-xl border border-danger/30 bg-danger/5 p-3 text-sm text-muted"
            role="alert"
          >
            <CircleAlert className="mt-0.5 size-4 flex-none text-danger" aria-hidden />
            {error.message}
          </p>
        </Card>
      ) : !summary ? (
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
          <Skeleton className="h-44" />
          <Skeleton className="h-44 xl:col-span-2" />
        </div>
      ) : !summary.hasZfs ? (
        <Card>
          <div className="flex flex-col items-start gap-3 sm:flex-row sm:items-center">
            <Layers className="size-5 flex-none text-subtle" aria-hidden />
            <p className="flex-1 text-sm text-muted">
              No ZFS pools or ARC statistics detected on this host. If you don’t use ZFS, you can
              hide this section in <strong>Customize</strong>.
            </p>
            <a href="#/zfs" className="btn btn-sm">
              Open ZFS
            </a>
          </div>
        </Card>
      ) : (
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
          <Card hover aria-labelledby="zfs-arc-h" className="flex flex-col">
            <CardHeader
              level={3}
              id="zfs-arc-h"
              icon={<MemoryStick />}
              eyebrow="ZFS ARC Cache"
              title={arc ? `${bytes(arc.sizeBytes, 1, false)} active` : 'ARC Cache'}
              actions={
                arc && (
                  <Badge tone={arc.hitRatioPct >= 85 ? 'ok' : arc.hitRatioPct >= 65 ? 'info' : 'warn'}>
                    <span className="tabular">{arc.hitRatioPct.toFixed(1)}% hit</span>
                  </Badge>
                )
              }
            />
            {!arc ? (
              <p className="rounded-xl border border-dashed border-line p-4 text-sm text-subtle">
                ARC metrics appear when <code className="font-mono">/host/proc</code> is mounted on
                a ZFS host.
              </p>
            ) : (
              <div className="flex flex-1 flex-col">
                <div className="flex items-center gap-4">
                  <Ring
                    value={arc.hitRatioPct}
                    size={86}
                    stroke={8}
                    warn={65}
                    danger={40}
                    invert
                    label="ZFS ARC hit ratio"
                  >
                    <div>
                      <span className="metric !text-[22px]">
                        {Math.round(arc.hitRatioPct)}
                        <small>%</small>
                      </span>
                      <span className="block text-[9px] uppercase tracking-wider text-subtle">
                        Hit
                      </span>
                    </div>
                  </Ring>
                  <div className="min-w-0 flex-1 space-y-2">
                    <div>
                      <div className="mb-1 flex justify-between text-xs tabular">
                        <span className="text-muted">ARC size</span>
                        <span className="font-medium">
                          {bytes(arc.sizeBytes, 1, false)} / {bytes(arc.maxBytes || arc.targetBytes, 1, false)}
                        </span>
                      </div>
                      <Meter
                        value={arcPct}
                        tone={arcPct >= 95 ? 'warn' : undefined}
                        label="ARC memory usage"
                      />
                    </div>
                    <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] tabular text-subtle">
                      <span>MFU {bytes(arc.mfuBytes, 1, false)}</span>
                      <span>MRU {bytes(arc.mruBytes, 1, false)}</span>
                      {arc.l2SizeBytes > 0 && (
                        <span>
                          L2ARC {bytes(arc.l2SizeBytes, 1, false)} ({arc.l2HitRatioPct.toFixed(0)}%)
                        </span>
                      )}
                    </div>
                  </div>
                </div>
                <p className="mt-auto pt-3 text-[11px] text-subtle">
                  Live kernel stats from <code className="font-mono">/proc</code> · zero disk
                  spin-up
                </p>
              </div>
            )}
          </Card>

          <Card className="flex flex-col xl:col-span-2" aria-labelledby="zfs-pools-h">
            <CardHeader
              level={3}
              id="zfs-pools-h"
              icon={<Layers />}
              eyebrow="ZFS Pools"
              title={
                pools.length
                  ? `${pools.length} ${pools.length === 1 ? 'pool' : 'pools'}`
                  : 'Pools'
              }
              actions={
                <div className="flex items-center gap-2">
                  {summary.fetchedAt && (
                    <span className="hidden text-[11px] text-subtle sm:inline">
                      Synced {ago(summary.fetchedAt)}
                    </span>
                  )}
                  <a href="#/zfs" className="btn btn-sm">
                    Datasets &amp; snapshots
                  </a>
                </div>
              }
            />
            {pools.length === 0 ? (
              <p className="rounded-xl border border-dashed border-line p-4 text-sm text-subtle">
                ZFS kernel module is loaded, but no imported pools were detected.
              </p>
            ) : (
              <ul className={cn('grid grid-cols-1 gap-3', pools.length > 1 && 'md:grid-cols-2')}>
                {pools.map((pl) => {
                  const totalErr = pl.readErrors + pl.writeErrors + pl.cksumErrors;
                  const scrubbing = pl.scan?.state === 'scrubbing' || pl.scan?.state === 'resilvering';
                  const paused = pl.scan?.state === 'paused';
                  const capTone = loadTone(pl.capPct);

                  return (
                    <li
                      key={pl.name}
                      className={cn(
                        'flex flex-col rounded-xl border bg-surface-2 p-3.5',
                        pl.health !== 'ONLINE' || totalErr > 0
                          ? pl.health === 'DEGRADED'
                            ? 'border-warn/45'
                            : 'border-danger/50'
                          : 'border-line',
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <a
                          href={`#/zfs?pool=${encodeURIComponent(pl.name)}`}
                          className="flex min-w-0 items-center gap-2 text-sm font-semibold hover:text-accent"
                        >
                          <Database className="size-4 flex-none text-accent" aria-hidden />
                          <span className="truncate">{pl.name}</span>
                        </a>
                        <StatusBadge
                          status={healthStatus(pl.health)}
                          label={pl.health}
                          live={scrubbing}
                        />
                      </div>

                      {pl.sizeBytes > 0 ? (
                        <div className="mt-2.5">
                          <div className="mb-1 flex justify-between text-xs tabular">
                            <span className="text-muted">
                              {bytes(pl.allocBytes, 1)} / {bytes(pl.sizeBytes, 1)}
                            </span>
                            <span className="font-medium">{pct(pl.capPct)}</span>
                          </div>
                          <Meter
                            value={pl.capPct}
                            tone={capTone === 'ok' ? undefined : (capTone as 'warn' | 'danger')}
                            label={`${pl.name} capacity`}
                          />
                          <p className="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px] tabular text-subtle">
                            <span>{bytes(pl.freeBytes, 1)} free</span>
                            <span className="flex flex-wrap items-center gap-2">
                              {pl.fragPct !== null && <span>{pl.fragPct}% frag</span>}
                              {pl.dedup > 1.01 && <span>{pl.dedup.toFixed(2)}× dedup</span>}
                              {totalErr > 0 && (
                                <span className="font-medium text-danger">{totalErr} err</span>
                              )}
                            </span>
                          </p>
                        </div>
                      ) : (
                        <p className="mt-2 text-xs text-subtle">
                          Click <strong>Load details</strong> to inspect capacity &amp; datasets.
                        </p>
                      )}

                      {scrubbing && pl.scan && (
                        <div className="mt-2.5">
                          <div className="mb-1 flex justify-between text-[11px] tabular">
                            <span className="text-accent">
                              {pl.scan.state === 'resilvering' ? 'Resilvering' : 'Scrubbing'}…
                            </span>
                            {pl.scan.progressPct !== null && (
                              <span>{pl.scan.progressPct.toFixed(1)}%</span>
                            )}
                          </div>
                          <Meter
                            value={pl.scan.progressPct ?? 50}
                            striped
                            label={`${pl.name} ${pl.scan.state}`}
                          />
                        </div>
                      )}

                      <div className="mt-auto flex flex-wrap items-center justify-between gap-2 pt-3">
                        <span className="text-[11px] tabular text-subtle">
                          {summary.mode === 'ssh-cached'
                            ? `${pl.datasetCount} datasets · ${pl.snapshotCount} snaps`
                            : pl.scan?.lastDate
                              ? `Scrubbed ${pl.scan.lastDate}`
                              : 'Kernel status'}
                        </span>
                        {summary.sshConfigured && operator && (
                          <div className="flex items-center gap-1">
                            {scrubbing ? (
                              <>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  icon={<Pause />}
                                  loading={busyPool === `${pl.name}:scrub-pause`}
                                  disabled={Boolean(busyPool)}
                                  onClick={() => void runPoolAction(pl, 'scrub-pause')}
                                >
                                  Pause
                                </Button>
                                <Button
                                  size="sm"
                                  variant="ghost"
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
                                  variant="ghost"
                                  icon={paused ? <Play /> : <ShieldCheck />}
                                  loading={busyPool === `${pl.name}:scrub`}
                                  disabled={Boolean(busyPool)}
                                  onClick={() => void runPoolAction(pl, 'scrub')}
                                >
                                  {paused ? 'Resume' : 'Scrub'}
                                </Button>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  icon={<Zap />}
                                  loading={busyPool === `${pl.name}:trim`}
                                  disabled={Boolean(busyPool)}
                                  onClick={() => void runPoolAction(pl, 'trim')}
                                >
                                  Trim
                                </Button>
                              </>
                            )}
                          </div>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}

            {!summary.sshConfigured && (
              <p className="mt-3 flex flex-wrap items-center gap-2 text-xs text-subtle">
                <Terminal className="size-3.5 text-accent" aria-hidden />
                <span>
                  Save SSH credentials in{' '}
                  <a href="#/tools?tab=ssh" className="font-medium text-accent hover:underline">
                    Tools → SSH Terminal
                  </a>{' '}
                  for full ZFS Master datasets, snapshots, scrubs &amp; trims.
                </span>
              </p>
            )}
          </Card>
        </div>
      )}
    </section>
  );
});
