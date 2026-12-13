import { memo, useMemo, useState, type ReactNode } from 'react';
import type { Sensor, SystemInfo } from '@/api';
import { bytes, cn, rate, tempTone } from '@/lib/format';
import { Card, CardHeader } from '@/components/ui/Card';
import { Badge, StatusBadge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Skeleton } from '@/components/ui/Skeleton';
import { Meter } from '@/components/ui/Meter';
import { Segmented } from '@/components/ui/Field';
import { Ring } from '@/components/charts/Ring';
import { Sparkline } from '@/components/charts/Sparkline';
import { AreaChart } from '@/components/charts/AreaChart';
import {
  Activity,
  ArrowDownToLine,
  ArrowUpFromLine,
  BatteryCharging,
  CircleAlert,
  Cpu,
  Fan,
  HardDrive,
  LayoutGrid,
  MemoryStick,
  Microchip,
  Thermometer,
  Zap,
} from '@/components/icons';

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

const avgOf = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const maxOf = (xs: number[]) => (xs.length ? Math.max(...xs) : 0);
const freqLabel = (mhz?: number | null) =>
  !mhz ? null : mhz >= 1000 ? `${(mhz / 1000).toFixed(2)} GHz` : `${Math.round(mhz)} MHz`;
const fmtPct = (v: number) => `${Math.round(v)}%`;
const fmtRate = (v: number) => rate(v);
const fmtW = (w: number) => (w >= 100 ? `${Math.round(w)} W` : `${w.toFixed(1)} W`);

const ENGINE_LABELS: Record<string, string> = {
  render: '3D',
  gfx: '3D',
  copy: 'Copy',
  video: 'Video',
  'video-enhance': 'VideoEnhance',
  compute: 'Compute',
  dec: 'Decode',
  enc: 'Encode',
};
const busiestEngine = (engines?: Record<string, number>) => {
  const top = Object.entries(engines ?? {}).sort((a, b) => b[1] - a[1])[0];
  return top && top[1] >= 0.5 ? ENGINE_LABELS[top[0]] ?? top[0] : null;
};

function threadFill(v: number) {
  if (v >= 90) {
    return `color-mix(in oklab, var(--danger) ${Math.round(45 + ((v - 90) / 10) * 50)}%, var(--surface-2))`;
  }
  if (v >= 70) {
    return `color-mix(in oklab, var(--warn) ${Math.round(35 + ((v - 70) / 20) * 45)}%, var(--surface-2))`;
  }
  return `rgb(var(--accent-rgb) / ${(0.07 + (v / 100) * 0.78).toFixed(2)})`;
}

function threadBarColor(v: number) {
  return v >= 90 ? 'var(--danger)' : v >= 70 ? 'var(--warn)' : 'var(--accent)';
}

type SensorFilter = 'all' | '°C' | 'RPM' | 'W';

const StackedBar = memo(function StackedBar({
  segments,
  label,
}: {
  segments: { pct: number; color: string }[];
  label: string;
}) {
  const layers: { end: number; color: string }[] = [];
  let sum = 0;
  for (const seg of segments) {
    const clamped = Math.max(0, Math.min(100 - sum, seg.pct));
    sum += clamped;
    if (clamped > 0.05) layers.push({ end: sum, color: seg.color });
  }
  return (
    <div
      className="relative h-2 overflow-hidden rounded-full bg-surface-2 ring-1 ring-line"
      role="img"
      aria-label={label}
    >
      {layers.toReversed().map((l, i) => (
        <span
          key={i}
          className="absolute inset-0 origin-left transition-transform duration-700"
          style={{ transform: `scaleX(${l.end / 100})`, background: l.color }}
        />
      ))}
    </div>
  );
});

const CpuCard = memo(function CpuCard({
  sys: s,
  error,
  sampleSec,
}: {
  sys?: SystemInfo;
  error?: Error;
  sampleSec: number;
}) {
  const freq = freqLabel(s?.cpu.freqMhz);
  const peakThreadIdx = s?.cpu.perThread.length
    ? s.cpu.perThread.reduce((best, v, i, arr) => (v > arr[best] ? i : best), 0)
    : -1;
  const peakThreadVal = peakThreadIdx >= 0 && s ? s.cpu.perThread[peakThreadIdx] : 0;
  const cpuUser = s?.cpu.user ?? 0;
  const cpuSys = s?.cpu.system ?? 0;
  const cpuIo = s?.cpu.iowait ?? 0;
  const hasBreakdown =
    s?.source === 'host' && (cpuUser + cpuSys + cpuIo > 0 || s.cpu.history.length > 0);
  const cpuSeries = useMemo(
    () => (s ? [{ name: 'CPU', data: s.cpu.history, color: 'var(--accent)' }] : []),
    [s],
  );
  const splitSegments = useMemo(
    () => [
      { pct: cpuUser, color: 'var(--accent)' },
      { pct: cpuSys, color: 'var(--accent-2)' },
      { pct: cpuIo, color: 'var(--warn)' },
    ],
    [cpuUser, cpuSys, cpuIo],
  );

  return (
    <Card hover className="flex flex-col xl:col-span-6 [contain:layout_style]" aria-labelledby="k-cpu">
      <CardHeader
        level={3}
        id="k-cpu"
        icon={<Cpu />}
        eyebrow="Processor"
        title={<span title={s?.cpu.model}>{s?.cpu.model ?? 'CPU'}</span>}
        actions={
          s && (
            <div className="flex flex-wrap items-center gap-1.5">
              {s.cpu.powerW != null && s.cpu.powerW > 0 && (
                <Badge>
                  <Zap aria-hidden />
                  <span className="tabular">
                    {s.cpu.powerW >= 10 ? `${Math.round(s.cpu.powerW)} W` : `${s.cpu.powerW.toFixed(1)} W`}
                  </span>
                </Badge>
              )}
              {freq && (
                <Badge>
                  <span className="tabular">{freq}</span>
                </Badge>
              )}
              {s.cpu.temp !== null && (
                <Badge
                  tone={
                    tempTone(s.cpu.temp, 75, 88) === 'danger'
                      ? 'danger'
                      : tempTone(s.cpu.temp, 75, 88) === 'warn'
                        ? 'warn'
                        : 'ok'
                  }
                >
                  <Thermometer aria-hidden />
                  <span className="tabular">{Math.round(s.cpu.temp)}°C</span>
                </Badge>
              )}
            </div>
          )
        }
      />
      {error && !s ? (
        <CardError error={error} />
      ) : !s ? (
        <Skeleton className="h-52" />
      ) : (
        <div className="flex h-full flex-col">
          <div className="grid grid-cols-1 items-center gap-4 sm:grid-cols-[auto_1fr]">
            <div className="flex justify-center sm:justify-start">
              <Ring value={s.cpu.usage} size={106} stroke={9} label="CPU load">
                <div>
                  <span className="metric !text-[28px]">
                    {Math.round(s.cpu.usage)}
                    <small>%</small>
                  </span>
                  <span className="mt-0.5 block text-[10px] uppercase tracking-wider text-subtle">
                    Load
                  </span>
                </div>
              </Ring>
            </div>
            <div className="min-w-0 space-y-3">
              <div className="grid grid-cols-3 gap-2">
                <MiniTile
                  label={s.load.length ? 'Load avg' : 'Topology'}
                  value={s.load.length ? s.load[0].toFixed(2) : `${s.cpu.cores}c / ${s.cpu.threads}t`}
                  sub={
                    s.load.length
                      ? `${s.load[1]?.toFixed(2) ?? '—'} · ${s.load[2]?.toFixed(2) ?? '—'}`
                      : 'cores / threads'
                  }
                />
                <MiniTile
                  label="Peak"
                  value={peakThreadIdx >= 0 ? `${Math.round(peakThreadVal)}%` : '—'}
                  sub={peakThreadIdx >= 0 ? `CPU #${peakThreadIdx}` : `${s.cpu.threads} threads`}
                  tone={peakThreadVal >= 90 ? 'danger' : peakThreadVal >= 75 ? 'warn' : undefined}
                />
                <MiniTile
                  label={hasBreakdown ? 'I/O wait' : 'Threads'}
                  value={hasBreakdown ? `${cpuIo.toFixed(1)}%` : String(s.cpu.threads)}
                  sub={hasBreakdown ? `Sys ${cpuSys.toFixed(1)}%` : `${s.cpu.cores} cores`}
                  tone={
                    hasBreakdown && cpuIo >= 25
                      ? 'danger'
                      : hasBreakdown && cpuIo >= 10
                        ? 'warn'
                        : undefined
                  }
                />
              </div>
              {hasBreakdown && (
                <div>
                  <StackedBar
                    segments={splitSegments}
                    label={`CPU split: User ${cpuUser.toFixed(1)}%, System ${cpuSys.toFixed(1)}%, I/O wait ${cpuIo.toFixed(1)}%`}
                  />
                  <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-subtle tabular">
                    <span className="inline-flex items-center gap-1.5">
                      <span className="size-2 rounded-full bg-accent" aria-hidden />
                      User {cpuUser.toFixed(1)}%
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                      <span className="size-2 rounded-full bg-accent-2" aria-hidden />
                      System {cpuSys.toFixed(1)}%
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                      <span className="size-2 rounded-full bg-warn" aria-hidden />
                      I/O wait {cpuIo.toFixed(1)}%
                    </span>
                  </div>
                </div>
              )}
            </div>
          </div>

          <div className="mt-auto pt-4">
            <div className="border-t border-line pt-3.5">
              <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px] text-subtle tabular">
                <span>
                  CPU history · last {Math.max(1, Math.round((s.cpu.history.length * sampleSec) / 60))} min
                </span>
                {s.cpu.history.length > 0 && (
                  <span>
                    Avg {Math.round(avgOf(s.cpu.history))}% · Peak {Math.round(maxOf(s.cpu.history))}%
                  </span>
                )}
              </div>
              {s.cpu.history.length < 2 ? (
                <div className="grid h-[104px] place-items-center rounded-xl border border-dashed border-line text-xs text-subtle">
                  Collecting samples…
                </div>
              ) : (
                <AreaChart
                  label="CPU load history"
                  max={100}
                  height={104}
                  padL={38}
                  secondsPerPoint={sampleSec}
                  legend={false}
                  format={fmtPct}
                  series={cpuSeries}
                />
              )}
            </div>
          </div>
        </div>
      )}
    </Card>
  );
});

const MemoryCard = memo(function MemoryCard({
  sys: s,
  error,
  sampleSec,
}: {
  sys?: SystemInfo;
  error?: Error;
  sampleSec: number;
}) {
  const memPct = s && s.memory.total ? (s.memory.used / s.memory.total) * 100 : 0;
  const swapPct = s && s.memory.swapTotal ? (s.memory.swapUsed / s.memory.swapTotal) * 100 : 0;
  const memTotal = s?.memory.total || 1;
  const memUsed = s?.memory.used ?? 0;
  const memArc = s?.memory.zfsArc ?? 0;
  const memCache = Math.max(0, (s?.memory.cached ?? 0) - memArc);
  const memAvail = s?.memory.available ?? Math.max(0, memTotal - memUsed);
  const segUsedPct = Math.min(100, (memUsed / memTotal) * 100);
  const segArcPct = Math.min(Math.max(0, 100 - segUsedPct), (memArc / memTotal) * 100);
  const segCachePct = Math.min(
    Math.max(0, 100 - segUsedPct - segArcPct),
    (memCache / memTotal) * 100,
  );
  const memSeries = useMemo(
    () => (s ? [{ name: 'Memory', data: s.memory.history, color: 'var(--accent-2)' }] : []),
    [s],
  );
  const memSegments = useMemo(
    () => [
      { pct: segUsedPct, color: 'var(--accent)' },
      { pct: segArcPct > 0.2 ? segArcPct : 0, color: 'var(--info)' },
      { pct: segCachePct > 0.2 ? segCachePct : 0, color: 'var(--accent-2)' },
    ],
    [segUsedPct, segArcPct, segCachePct],
  );

  return (
    <Card hover className="flex flex-col xl:col-span-6 [contain:layout_style]" aria-labelledby="k-mem">
      <CardHeader
        level={3}
        id="k-mem"
        icon={<MemoryStick />}
        eyebrow="Memory"
        title={s ? `${bytes(s.memory.total, 0, false)} installed` : 'Memory'}
        actions={
          s && (
            <div className="flex flex-wrap items-center gap-1.5">
              {s.memory.zfsArc > 0 && (
                <Badge tone="info">
                  <span className="tabular">ARC {bytes(s.memory.zfsArc, 1, false)}</span>
                </Badge>
              )}
              {s.memory.swapTotal > 0 && (
                <Badge tone={swapPct >= 75 ? 'warn' : undefined}>
                  <span className="tabular">
                    Swap {s.memory.swapUsed > 0 ? `${Math.round(swapPct)}%` : '0%'}
                  </span>
                </Badge>
              )}
            </div>
          )
        }
      />
      {error && !s ? (
        <CardError error={error} />
      ) : !s ? (
        <Skeleton className="h-52" />
      ) : (
        <div className="flex h-full flex-col">
          <div className="grid grid-cols-1 items-center gap-4 sm:grid-cols-[auto_1fr]">
            <div className="flex justify-center sm:justify-start">
              <Ring value={memPct} size={106} stroke={9} label="Memory used">
                <div>
                  <span className="metric !text-[28px]">
                    {Math.round(memPct)}
                    <small>%</small>
                  </span>
                  <span className="mt-0.5 block text-[10px] tabular text-subtle">
                    {bytes(s.memory.used, 1, false)}
                  </span>
                </div>
              </Ring>
            </div>
            <div className="min-w-0 space-y-3">
              <div className="grid grid-cols-3 gap-2">
                <MiniTile
                  label="Used"
                  value={bytes(s.memory.used, 1, false)}
                  sub={`${Math.round(memPct)}% active`}
                />
                <MiniTile
                  label={s.memory.zfsArc > 0 ? 'ZFS ARC' : 'Cache'}
                  value={bytes(s.memory.zfsArc || s.memory.cached, 1, false)}
                  sub={
                    s.memory.zfsArc > 0
                      ? `Cache ${bytes(memCache, 1, false)}`
                      : 'buffers + page'
                  }
                />
                <MiniTile
                  label="Available"
                  value={bytes(memAvail, 1, false)}
                  sub={
                    s.memory.swapTotal > 0
                      ? `Swap ${bytes(s.memory.swapUsed, 1, false)}`
                      : 'ready to use'
                  }
                />
              </div>
              <div>
                <StackedBar
                  segments={memSegments}
                  label={`Memory allocation: ${Math.round(segUsedPct)}% active used, ${bytes(memAvail, 1, false)} available`}
                />
                <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-subtle tabular">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="size-2 rounded-full bg-accent" aria-hidden />
                    Active {bytes(memUsed, 1, false)}
                  </span>
                  {s.memory.zfsArc > 0 && (
                    <span className="inline-flex items-center gap-1.5">
                      <span className="size-2 rounded-full bg-info" aria-hidden />
                      ZFS ARC {bytes(s.memory.zfsArc, 1, false)}
                    </span>
                  )}
                  {memCache > 0 && (
                    <span className="inline-flex items-center gap-1.5">
                      <span className="size-2 rounded-full bg-accent-2" aria-hidden />
                      Cache {bytes(memCache, 1, false)}
                    </span>
                  )}
                  <span className="inline-flex items-center gap-1.5">
                    <span
                      className="size-2 rounded-full border border-line-strong bg-surface-2"
                      aria-hidden
                    />
                    Free {bytes(Math.max(0, memTotal - memUsed), 1, false)}
                  </span>
                </div>
              </div>
            </div>
          </div>

          <div className="mt-auto pt-4">
            <div className="border-t border-line pt-3.5">
              <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px] text-subtle tabular">
                <span>
                  Memory history · last{' '}
                  {Math.max(1, Math.round((s.memory.history.length * sampleSec) / 60))} min
                </span>
                {s.memory.history.length > 0 && (
                  <span>
                    Avg {Math.round(avgOf(s.memory.history))}% · Peak{' '}
                    {Math.round(maxOf(s.memory.history))}%
                  </span>
                )}
              </div>
              {s.memory.history.length < 2 ? (
                <div className="grid h-[104px] place-items-center rounded-xl border border-dashed border-line text-xs text-subtle">
                  Collecting samples…
                </div>
              ) : (
                <AreaChart
                  label="Memory used history"
                  max={100}
                  height={104}
                  padL={38}
                  secondsPerPoint={sampleSec}
                  legend={false}
                  format={fmtPct}
                  series={memSeries}
                />
              )}
            </div>
          </div>
        </div>
      )}
    </Card>
  );
});

const NetworkCard = memo(function NetworkCard({
  sys: s,
  error,
  sampleSec,
  hasDiskIo,
}: {
  sys?: SystemInfo;
  error?: Error;
  sampleSec: number;
  hasDiskIo: boolean;
}) {
  const [iface, setIface] = useState('');
  const net = s?.network.find((n) => n.name === iface) ?? s?.network[0];
  const netSeries = useMemo(
    () =>
      net
        ? [
            { name: 'Download', data: net.rxHistory, color: 'var(--series-1)' },
            { name: 'Upload', data: net.txHistory, color: 'var(--series-2)' },
          ]
        : [],
    [net],
  );

  return (
    <Card
      className={cn(
        'flex flex-col [contain:layout_style]',
        hasDiskIo ? 'xl:col-span-6' : 'xl:col-span-12',
      )}
      aria-labelledby="net-h"
    >
      <CardHeader
        level={3}
        id="net-h"
        icon={<Activity />}
        eyebrow="Network"
        title={
          net
            ? `${net.name}${
                net.speedMbps
                  ? ` · ${
                      net.speedMbps >= 1000
                        ? `${net.speedMbps / 1000} GbE`
                        : `${net.speedMbps} Mb/s`
                    }`
                  : ''
              }`
            : 'Network'
        }
        actions={
          s && (
            <div className="flex items-center gap-2">
              {net && (net.rxErrors ?? 0) + (net.txErrors ?? 0) > 0 && (
                <span
                  title={`Link errors since boot — RX: ${(net.rxErrors ?? 0).toLocaleString()}, TX: ${(net.txErrors ?? 0).toLocaleString()}`}
                >
                  <Badge tone="warn">
                    {((net.rxErrors ?? 0) + (net.txErrors ?? 0)).toLocaleString()} err
                  </Badge>
                </span>
              )}
              {s.network.length > 1 && (
                <Segmented
                  label="Interface"
                  value={net?.name ?? ''}
                  onChange={setIface}
                  options={s.network.slice(0, 4).map((n) => ({ value: n.name, label: n.name }))}
                />
              )}
            </div>
          )
        }
      />
      {error && !s ? (
        <CardError error={error} />
      ) : !s ? (
        <Skeleton className="h-44" />
      ) : !net ? (
        <Empty>Network rates need the host /proc mount.</Empty>
      ) : !net.up ? (
        <div className="grid h-40 place-items-center text-sm text-muted">
          {net.name} is down — no link detected.
        </div>
      ) : (
        <div className="flex flex-1 flex-col">
          <div className="mb-3 grid grid-cols-2 gap-3">
            <div className="rounded-xl border border-line bg-surface-2 px-3 py-2.5">
              <p className="flex items-center gap-1.5 text-xs text-muted">
                <ArrowDownToLine
                  className="size-3.5"
                  style={{ color: 'var(--series-1)' }}
                  aria-hidden
                />
                Download
              </p>
              <p className="metric mt-1 !text-xl whitespace-nowrap">{rate(net.rx)}</p>
              <p className="mt-1 truncate text-[11px] tabular text-subtle">
                Peak {rate(maxOf(net.rxHistory))}
                {net.rxTotal ? ` · ${bytes(net.rxTotal, 1)} total` : ''}
              </p>
            </div>
            <div className="rounded-xl border border-line bg-surface-2 px-3 py-2.5">
              <p className="flex items-center gap-1.5 text-xs text-muted">
                <ArrowUpFromLine
                  className="size-3.5"
                  style={{ color: 'var(--series-2)' }}
                  aria-hidden
                />
                Upload
              </p>
              <p className="metric mt-1 !text-xl whitespace-nowrap">{rate(net.tx)}</p>
              <p className="mt-1 truncate text-[11px] tabular text-subtle">
                Peak {rate(maxOf(net.txHistory))}
                {net.txTotal ? ` · ${bytes(net.txTotal, 1)} total` : ''}
              </p>
            </div>
          </div>
          <div className="mt-auto">
            {net.rxHistory.length < 2 ? (
              <Empty>Collecting samples…</Empty>
            ) : (
              <AreaChart
                label={`${net.name} throughput`}
                format={fmtRate}
                minMax={1000}
                height={140}
                secondsPerPoint={sampleSec}
                legend={false}
                series={netSeries}
              />
            )}
          </div>
        </div>
      )}
    </Card>
  );
});

const DiskIoCard = memo(function DiskIoCard({
  diskIo,
  sampleSec,
}: {
  diskIo: NonNullable<SystemInfo['diskIo']>;
  sampleSec: number;
}) {
  const activeDiskCount = diskIo.devices.filter(
    (d) => d.readBps + d.writeBps > 1024 || d.busyPct > 0,
  ).length;
  const ioSeries = useMemo(
    () => [
      { name: 'Read', data: diskIo.readHistory, color: 'var(--series-1)' },
      { name: 'Write', data: diskIo.writeHistory, color: 'var(--series-2)' },
    ],
    [diskIo.readHistory, diskIo.writeHistory],
  );

  return (
    <Card className="flex flex-col xl:col-span-6 [contain:layout_style]" aria-labelledby="dio-h">
      <CardHeader
        level={3}
        id="dio-h"
        icon={<HardDrive />}
        eyebrow="Storage I/O"
        title="Disk throughput"
        actions={
          <Badge tone={activeDiskCount > 0 ? 'accent' : undefined}>
            {activeDiskCount > 0 ? `${activeDiskCount} active` : 'Idle'}
          </Badge>
        }
      />
      <div className="mb-3 grid grid-cols-2 gap-3">
        <div className="rounded-xl border border-line bg-surface-2 px-3 py-2.5">
          <p className="flex items-center gap-1.5 text-xs text-muted">
            <span className="size-2 rounded-full" style={{ background: 'var(--series-1)' }} aria-hidden />
            Read
          </p>
          <p className="metric mt-1 !text-xl whitespace-nowrap">{rate(diskIo.readBps)}</p>
          <p className="mt-1 text-[11px] tabular text-subtle">Peak {rate(maxOf(diskIo.readHistory))}</p>
        </div>
        <div className="rounded-xl border border-line bg-surface-2 px-3 py-2.5">
          <p className="flex items-center gap-1.5 text-xs text-muted">
            <span className="size-2 rounded-full" style={{ background: 'var(--series-2)' }} aria-hidden />
            Write
          </p>
          <p className="metric mt-1 !text-xl whitespace-nowrap">{rate(diskIo.writeBps)}</p>
          <p className="mt-1 text-[11px] tabular text-subtle">
            Peak {rate(maxOf(diskIo.writeHistory))}
          </p>
        </div>
      </div>
      {diskIo.readHistory.length < 2 ? (
        <Empty>Collecting samples…</Empty>
      ) : (
        <AreaChart
          label="Disk I/O throughput"
          format={fmtRate}
          minMax={1000}
          height={106}
          secondsPerPoint={sampleSec}
          legend={false}
          series={ioSeries}
        />
      )}
      {diskIo.devices.length > 0 && (
        <ul className="mt-auto space-y-1.5 border-t border-line pt-3">
          {diskIo.devices.slice(0, 3).map((d) => {
            const total = d.readBps + d.writeBps;
            return (
              <li key={d.name} className="flex items-center gap-2.5 text-xs">
                <span className="w-16 flex-none truncate font-mono text-muted">{d.name}</span>
                <div className="flex-1">
                  <Meter
                    value={d.busyPct}
                    label={`${d.name} busy`}
                    tone={d.busyPct >= 85 ? 'warn' : undefined}
                  />
                </div>
                <span className="w-24 flex-none text-right tabular text-subtle">
                  {total > 0 ? rate(total) : 'idle'}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
});

const ThreadsCard = memo(function ThreadsCard({ sys: s }: { sys?: SystemInfo }) {
  const [threadView, setThreadView] = useState<'grid' | 'bars'>('grid');
  const [hoveredThread, setHoveredThread] = useState<number | null>(null);
  const perThread = s?.cpu.perThread ?? [];
  const peakThreadIdx = perThread.length
    ? perThread.reduce((best, v, i, arr) => (v > arr[best] ? i : best), 0)
    : -1;
  const peakThreadVal = peakThreadIdx >= 0 ? perThread[peakThreadIdx] : 0;

  return (
    <Card className="flex h-full flex-col xl:col-span-4 [contain:layout_style]" aria-labelledby="thr-h">
      <CardHeader
        level={3}
        id="thr-h"
        icon={<Cpu />}
        eyebrow="Per-thread load"
        title={s ? `${perThread.length || s.cpu.threads} threads` : 'Threads'}
        actions={
          s &&
          perThread.length > 0 && (
            <Segmented
              label="Thread view"
              value={threadView}
              onChange={setThreadView}
              options={[
                { value: 'grid', label: 'Grid', icon: <LayoutGrid /> },
                { value: 'bars', label: 'Bars', icon: <Activity /> },
              ]}
            />
          )
        }
      />
      {!s ? (
        <Skeleton className="h-44" />
      ) : !perThread.length ? (
        <Empty>Collecting samples…</Empty>
      ) : (
        <div className="flex flex-1 flex-col">
          <div className="mb-3 flex items-center justify-between gap-2 rounded-xl border border-line bg-surface-2 px-3 py-1.5 text-xs tabular">
            {hoveredThread !== null && hoveredThread < perThread.length ? (
              <>
                <span className="font-medium text-ink">CPU #{hoveredThread}</span>
                <span
                  className={cn(
                    'font-semibold',
                    perThread[hoveredThread] >= 90
                      ? 'text-danger'
                      : perThread[hoveredThread] >= 70
                        ? 'text-warn'
                        : 'text-accent',
                  )}
                >
                  {Math.round(perThread[hoveredThread])}%
                </span>
              </>
            ) : (
              <>
                <span className="text-muted">Avg {Math.round(avgOf(perThread))}%</span>
                <span className="text-subtle">
                  Peak {Math.round(peakThreadVal)}% (CPU #{peakThreadIdx})
                </span>
              </>
            )}
          </div>

          {threadView === 'grid' ? (
            <div
              className={cn(
                'grid flex-1 auto-rows-fr gap-2',
                perThread.length > 32
                  ? 'grid-cols-6 sm:grid-cols-8 xl:grid-cols-12'
                  : perThread.length > 24
                    ? 'grid-cols-4 sm:grid-cols-8'
                    : perThread.length > 16
                      ? 'grid-cols-4 sm:grid-cols-6'
                      : 'grid-cols-4',
              )}
              role="img"
              tabIndex={0}
              aria-label={`Per-thread load: average ${Math.round(s.cpu.usage)}%, busiest ${Math.round(peakThreadVal)}%`}
              onKeyDown={(e) => {
                if (!perThread.length) return;
                if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
                  e.preventDefault();
                  setHoveredThread((i) => (i === null ? 0 : (i + 1) % perThread.length));
                } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
                  e.preventDefault();
                  setHoveredThread((i) =>
                    i === null ? perThread.length - 1 : (i - 1 + perThread.length) % perThread.length,
                  );
                } else if (e.key === 'Home') {
                  e.preventDefault();
                  setHoveredThread(0);
                } else if (e.key === 'End') {
                  e.preventDefault();
                  setHoveredThread(perThread.length - 1);
                } else if (e.key === 'Escape') {
                  setHoveredThread(null);
                }
              }}
              onBlur={() => setHoveredThread(null)}
            >
              {perThread.map((v, i) => (
                <div
                  key={i}
                  onMouseEnter={() => setHoveredThread(i)}
                  onMouseLeave={() => setHoveredThread(null)}
                  title={`CPU ${i}: ${Math.round(v)}%`}
                  className={cn(
                    'relative flex min-h-12 flex-col items-center justify-center rounded-xl border px-1 py-1.5 transition-colors duration-500',
                    hoveredThread === i ? 'border-accent' : 'border-line',
                  )}
                  style={{ background: threadFill(v) }}
                >
                  <span
                    className={cn(
                      'font-medium leading-none tabular text-subtle',
                      perThread.length <= 16 ? 'text-[10px]' : 'text-[10px] text-ink/85',
                    )}
                  >
                    {perThread.length <= 16 ? `CPU ${i}` : i}
                  </span>
                  {perThread.length <= 24 && (
                    <span
                      className={cn(
                        'mt-1 font-semibold leading-none tabular text-ink',
                        perThread.length <= 16 ? 'text-xs' : 'text-[10px]',
                      )}
                    >
                      {Math.round(v)}%
                    </span>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <div
              className="flex min-h-48 flex-1 items-end gap-1 rounded-xl border border-line bg-surface-2 px-2 pb-2 pt-3"
              role="img"
              tabIndex={0}
              aria-label={`Per-thread equalizer: average ${Math.round(s.cpu.usage)}%, busiest ${Math.round(peakThreadVal)}%`}
              onKeyDown={(e) => {
                if (!perThread.length) return;
                if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
                  e.preventDefault();
                  setHoveredThread((i) => (i === null ? 0 : (i + 1) % perThread.length));
                } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
                  e.preventDefault();
                  setHoveredThread((i) =>
                    i === null ? perThread.length - 1 : (i - 1 + perThread.length) % perThread.length,
                  );
                } else if (e.key === 'Home') {
                  e.preventDefault();
                  setHoveredThread(0);
                } else if (e.key === 'End') {
                  e.preventDefault();
                  setHoveredThread(perThread.length - 1);
                } else if (e.key === 'Escape') {
                  setHoveredThread(null);
                }
              }}
              onBlur={() => setHoveredThread(null)}
            >
              {perThread.map((v, i) => (
                <div
                  key={i}
                  onMouseEnter={() => setHoveredThread(i)}
                  onMouseLeave={() => setHoveredThread(null)}
                  title={`CPU ${i}: ${Math.round(v)}%`}
                  className="relative h-full min-w-0 flex-1"
                >
                  <div
                    className="h-full w-full origin-bottom rounded-t-sm transition-[transform,background-color] duration-500"
                    style={{
                      transform: `scaleY(${Math.max(4, Math.min(100, v)) / 100})`,
                      background: threadBarColor(v),
                      opacity: hoveredThread === null || hoveredThread === i ? 1 : 0.45,
                    }}
                  />
                </div>
              ))}
            </div>
          )}

          <span className="sr-only" aria-live="polite" aria-atomic="true">
            {hoveredThread !== null && perThread[hoveredThread] !== undefined
              ? `CPU ${hoveredThread}: ${Math.round(perThread[hoveredThread])}%`
              : ''}
          </span>
          <div className="flex items-center gap-2 pt-3 text-[11px] text-subtle" aria-hidden>
            <span>0%</span>
            <span
              className="h-1.5 flex-1 rounded-full"
              style={{
                background:
                  'linear-gradient(90deg, rgb(var(--accent-rgb) / 0.12), var(--accent) 65%, var(--warn) 82%, var(--danger))',
              }}
            />
            <span>100%</span>
          </div>
        </div>
      )}
    </Card>
  );
});

const SensorsCard = memo(function SensorsCard({
  sensors,
  hottestDisk,
  loaded,
}: {
  sensors?: Sensor[];
  hottestDisk?: number | null;
  loaded: boolean;
}) {
  const [sensorFilter, setSensorFilter] = useState<SensorFilter>('all');
  const [showAllSensors, setShowAllSensors] = useState(false);

  const { allSensors, sensorCounts, filteredSensors } = useMemo(() => {
    const all: Sensor[] = sensors ? [...sensors] : [];
    if (loaded && hottestDisk !== null && hottestDisk !== undefined) {
      all.push({
        id: 'disk-hottest',
        chip: 'disks',
        label: 'Hottest disk',
        value: hottestDisk,
        max: 60,
        unit: '°C',
      });
    }
    const temps: Sensor[] = [];
    const fans: Sensor[] = [];
    const watts: Sensor[] = [];
    for (const x of all) {
      if (x.unit === '°C') temps.push(x);
      else if (x.unit === 'RPM') fans.push(x);
      else if (x.unit === 'W') watts.push(x);
    }
    const counts = { '°C': temps.length, RPM: fans.length, W: watts.length };
    const filtered =
      sensorFilter === 'all'
        ? [...temps, ...fans, ...watts]
        : sensorFilter === '°C'
          ? temps
          : sensorFilter === 'RPM'
            ? fans
            : watts;
    return { allSensors: all, sensorCounts: counts, filteredSensors: filtered };
  }, [sensors, hottestDisk, loaded, sensorFilter]);

  const visibleSensors = showAllSensors ? filteredSensors : filteredSensors.slice(0, 6);

  return (
    <Card className="flex h-full flex-col xl:col-span-4 [contain:layout_style]" aria-labelledby="sens-h">
      <CardHeader
        level={3}
        id="sens-h"
        icon={<Thermometer />}
        eyebrow="Sensors"
        title="Temperatures & fans"
        actions={
          allSensors.length > 0 && (
            <div className="flex items-center gap-1">
              {(['all', '°C', 'RPM', 'W'] as const)
                .filter((k) => k === 'all' || sensorCounts[k] > 0)
                .map((k) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => {
                      setSensorFilter(k);
                      setShowAllSensors(false);
                    }}
                    aria-pressed={sensorFilter === k}
                    className={cn(
                      'rounded-lg px-2 py-1 text-[11px] font-medium transition',
                      sensorFilter === k
                        ? 'bg-accent/15 text-accent ring-1 ring-accent/35'
                        : 'text-subtle hover:bg-surface-2 hover:text-ink',
                    )}
                  >
                    {k === 'all' ? 'All' : k === '°C' ? 'Temp' : k === 'RPM' ? 'Fans' : 'Power'}
                  </button>
                ))}
            </div>
          )
        }
      />
      {!loaded ? (
        <div className="space-y-3.5">
          {Array.from({ length: 5 }, (_, i) => (
            <Skeleton key={i} className="h-6" />
          ))}
        </div>
      ) : !allSensors.length ? (
        <Empty>
          No hardware sensors found. Mount the host’s /sys at /host/sys (and load your board’s
          sensor driver in unRAID, e.g. via the Dynamix System Temperature plugin).
        </Empty>
      ) : (
        <div className="flex flex-1 flex-col">
          <ul
            className={cn(
              'space-y-2.5',
              showAllSensors && 'max-h-[300px] overflow-y-auto pr-1',
            )}
          >
            {visibleSensors.map((x) => {
              const ratio = (x.value / Math.max(1, x.max)) * 100;
              const tone =
                x.unit === '°C' ? (ratio > 90 ? 'danger' : ratio > 75 ? 'warn' : undefined) : undefined;
              const Icon = x.unit === 'RPM' ? Fan : x.unit === 'W' ? Zap : Thermometer;
              return (
                <li key={x.id}>
                  <div className="mb-1 flex items-center gap-2 text-sm">
                    <Icon
                      className={cn(
                        'size-3.5 flex-none text-subtle',
                        x.unit === 'RPM' && 'animate-[spin_2s_linear_infinite]',
                      )}
                      aria-hidden
                    />
                    <span className="truncate text-muted" title={`${x.chip} · ${x.label}`}>
                      {x.label}
                    </span>
                    <span className="hidden truncate text-[11px] text-subtle sm:inline">
                      {x.chip}
                    </span>
                    <span className={cn('ml-auto flex-none font-medium tabular', tone && `text-${tone}`)}>
                      {x.unit === '°C' ? `${x.value}°C` : `${x.value} ${x.unit}`}
                    </span>
                  </div>
                  <Meter
                    value={x.value}
                    max={x.max}
                    tone={tone}
                    label={`${x.label} ${x.value}${x.unit}`}
                  />
                </li>
              );
            })}
          </ul>
          {filteredSensors.length > 6 && (
            <div className="mt-auto pt-3 text-center">
              <Button
                size="sm"
                variant="ghost"
                aria-expanded={showAllSensors}
                onClick={() => setShowAllSensors((v) => !v)}
              >
                {showAllSensors ? 'Show fewer' : `Show all ${filteredSensors.length} sensors`}
              </Button>
            </div>
          )}
        </div>
      )}
    </Card>
  );
});

const GpuUpsColumn = memo(function GpuUpsColumn({ sys: s }: { sys?: SystemInfo }) {
  return (
    <div className="flex h-full flex-col gap-4 md:col-span-2 xl:col-span-4">
      <Card className="flex flex-1 flex-col" aria-labelledby="gpu-h">
        <CardHeader
          level={3}
          id="gpu-h"
          icon={<Microchip />}
          eyebrow={s && s.gpus.length > 1 ? `${s.gpus.length} GPUs` : 'GPU'}
          title={s?.gpus.length === 1 ? s.gpus[0].name : s?.gpus.length ? 'Graphics' : 'GPU'}
          actions={
            s?.gpus.length === 1 && s.gpus[0].encoderSessions > 0 ? (
              <Badge tone="accent">{s.gpus[0].encoderSessions} encode</Badge>
            ) : undefined
          }
        />
        {!s ? (
          <Skeleton className="h-28" />
        ) : !s.gpus.length ? (
          <div className="space-y-2">
            <Empty>
              No GPU visible. For NVIDIA add <code className="font-mono">--runtime=nvidia</code> to
              Extra Parameters (or <code className="font-mono">runtime: nvidia</code> in Compose)
              with <code className="font-mono">NVIDIA_VISIBLE_DEVICES=all</code>. Intel/AMD and VM
              passthrough GPUs show up automatically when{' '}
              <code className="font-mono">/host/sys</code> is mounted.
            </Empty>
            {s.gpuError && <p className="text-xs text-warn">{s.gpuError}</p>}
          </div>
        ) : (
          <div className="flex flex-1 flex-col">
            <ul className="flex flex-1 flex-col gap-3">
              {s.gpus.map((g) => {
                const vramPct = g.vramTotal ? (g.vramUsed / g.vramTotal) * 100 : 0;
                const powerPct = g.powerLimitW && g.powerW > 0 ? (g.powerW / g.powerLimitW) * 100 : 0;
                const tTone = g.temp ? tempTone(g.temp, 78, 87) : undefined;

                return (
                  <li key={g.id} className="flex flex-col rounded-xl border border-line bg-surface-2 p-3">
                    <div className="mb-2 space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        {s.gpus.length > 1 ? (
                          <p className="min-w-0 flex-1 truncate text-sm font-medium" title={g.name}>
                            {g.name}
                          </p>
                        ) : (
                          <span className="font-mono text-[11px] text-subtle">
                            {g.bus.replace(/^0000(?:0000)?:/, '')}
                          </span>
                        )}
                        <div className="flex flex-none items-center gap-1.5 text-xs tabular">
                          {g.temp > 0 && (
                            <span className={cn('font-medium', tTone && tTone !== 'ok' && `text-${tTone}`)}>
                              {Math.round(g.temp)}°C
                            </span>
                          )}
                          {g.powerW > 0 && <span className="text-subtle">· {fmtW(g.powerW)}</span>}
                        </div>
                      </div>
                      {(s.gpus.length > 1
                        ? g.bus || g.probe === 'vfio' || g.encoderSessions > 0
                        : g.probe === 'vfio') && (
                        <div className="flex flex-wrap items-center gap-1.5">
                          {s.gpus.length > 1 && g.bus && (
                            <span className="font-mono text-[11px] text-subtle">
                              {g.bus.replace(/^0000(?:0000)?:/, '')}
                            </span>
                          )}
                          {g.probe === 'vfio' && <Badge tone="info">VM passthrough</Badge>}
                          {s.gpus.length > 1 && g.encoderSessions > 0 && (
                            <Badge tone="accent">{g.encoderSessions} encode</Badge>
                          )}
                        </div>
                      )}
                    </div>

                    {g.probe === 'vfio' ? (
                      <p className="text-xs text-subtle">
                        Bound to <code className="font-mono">vfio-pci</code> — dedicated to a
                        virtual machine.
                      </p>
                    ) : g.probe === 'pci' ? (
                      <p className="text-xs text-subtle">
                        Detected on PCI bus
                        {g.driver ? ` (host driver: ${g.driver})` : ' · no active host driver'}
                      </p>
                    ) : (
                      <div className="space-y-2">
                        {g.hasUsage === false && (g.clockMhz !== undefined || g.maxClockMhz) ? (
                          <div>
                            <div className="mb-1 flex justify-between text-xs tabular">
                              <span className="text-muted">GPU clock</span>
                              <span className="font-medium text-ink">
                                {g.clockMhz ?? 0}
                                {g.maxClockMhz ? ` / ${g.maxClockMhz}` : ''} MHz
                              </span>
                            </div>
                            {g.maxClockMhz ? (
                              <Meter
                                value={g.clockMhz ?? 0}
                                max={g.maxClockMhz}
                                label={`${g.name} clock`}
                              />
                            ) : null}
                          </div>
                        ) : (
                          <div>
                            <div className="mb-1 flex justify-between text-xs tabular">
                              <span className="text-muted">Core load</span>
                              <span className="font-medium text-ink">{Math.round(g.usage)}%</span>
                            </div>
                            <Meter
                              value={g.usage}
                              tone={g.usage >= 90 ? 'warn' : undefined}
                              label={`${g.name} load`}
                            />
                          </div>
                        )}
                        {g.vramTotal > 0 && (
                          <div>
                            <div className="mb-1 flex justify-between gap-2 text-xs tabular">
                              <span className="text-muted">VRAM</span>
                              <span className="truncate font-medium text-ink">
                                {bytes(g.vramUsed, 1, false)} / {bytes(g.vramTotal, 0, false)} (
                                {Math.round(vramPct)}%)
                              </span>
                            </div>
                            <Meter
                              value={g.vramUsed}
                              max={g.vramTotal}
                              tone={vramPct >= 90 ? 'danger' : vramPct >= 75 ? 'warn' : undefined}
                              label={`${g.name} VRAM`}
                            />
                          </div>
                        )}
                        <div>
                          <div className="mb-1 flex items-center justify-between gap-2 text-xs tabular">
                            <span className="inline-flex items-center gap-1 text-muted">
                              <Zap className="size-3 text-subtle" aria-hidden />
                              Power
                            </span>
                            {g.powerW > 0 ? (
                              <span className="font-medium text-ink">
                                {fmtW(g.powerW)}
                                {g.powerLimitW ? (
                                  <span className="font-normal text-subtle">
                                    {' '}
                                    / {Math.round(g.powerLimitW)} W
                                  </span>
                                ) : null}
                              </span>
                            ) : (
                              <span
                                className="text-subtle"
                                title="This GPU does not expose a hardware board power sensor via nvidia-smi / hwmon"
                              >
                                {g.powerLimitW
                                  ? `N/A · ${Math.round(g.powerLimitW)} W TDP`
                                  : 'Not reported by card'}
                              </span>
                            )}
                          </div>
                          {g.powerW > 0 && g.powerLimitW ? (
                            <Meter
                              value={g.powerW}
                              max={g.powerLimitW}
                              tone={powerPct >= 90 ? 'warn' : undefined}
                              label={`${g.name} power`}
                            />
                          ) : null}
                        </div>
                        {(g.pstate || g.clockMhz || g.fanPct !== undefined) && (
                          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-0.5 text-[11px] tabular text-subtle">
                            {g.clockMhz ? (
                              <span>
                                Clock {g.clockMhz}
                                {g.maxClockMhz ? ` / ${g.maxClockMhz}` : ''} MHz
                              </span>
                            ) : null}
                            {g.pstate && <span>State {g.pstate}</span>}
                            {g.fanPct !== undefined && g.fanPct > 0 && (
                              <span>Fan {Math.round(g.fanPct)}%</span>
                            )}
                          </div>
                        )}
                        {g.history.length > 1 && (
                          <Sparkline
                            data={g.history}
                            max={100}
                            height={24}
                            label={`${g.name} load history`}
                            className="mt-1"
                          />
                        )}
                        {g.processes && g.processes.length > 0 && (
                          <ul
                            role="list"
                            className="space-y-1 border-t border-line pt-2 text-[11px] tabular"
                            aria-label={`${g.name} processes`}
                          >
                            {g.processes.map((proc) => {
                              const engine = busiestEngine(proc.engines);
                              const label = proc.container ? `${proc.name} · ${proc.container}` : proc.name;
                              return (
                                <li
                                  key={proc.pid !== undefined ? `pid:${proc.pid}` : `cmd:${proc.name}`}
                                  className="flex items-center justify-between gap-2"
                                >
                                  <span className="flex min-w-0 items-baseline" title={label}>
                                    <span className="min-w-0 truncate">
                                      <span className="text-ink">{proc.name}</span>
                                      {proc.container ? (
                                        <span className="text-subtle">
                                          <span aria-hidden="true"> · </span>
                                          {proc.container}
                                        </span>
                                      ) : null}
                                    </span>
                                    {proc.clients && proc.clients > 1 ? (
                                      <span className="flex-none text-subtle">&nbsp;×{proc.clients}</span>
                                    ) : null}
                                  </span>
                                  <span className="flex flex-none items-center gap-2 text-subtle">
                                    {proc.vramBytes ? <span>{bytes(proc.vramBytes, 0, false)}</span> : null}
                                    {proc.usage !== undefined ? (
                                      <span className="font-medium text-ink">
                                        {proc.usage < 1 && proc.usage > 0 ? '<1' : Math.round(proc.usage)}%
                                        {engine ? <span className="font-normal text-subtle"> {engine}</span> : null}
                                      </span>
                                    ) : null}
                                  </span>
                                </li>
                              );
                            })}
                          </ul>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
            {s.gpuError && s.gpus.some((x) => x.probe === 'pci' && x.vendor === 'NVIDIA') && (
              <p className="mt-3 text-xs text-warn">{s.gpuError}</p>
            )}
            {!s.gpuError && s.gpus.some((x) => x.probe === 'pci') && (
              <p className="mt-3 text-xs text-subtle">
                Seen on the PCI bus without live stats — for NVIDIA install the Nvidia Driver
                plugin, add <code className="font-mono">--runtime=nvidia</code> to Extra Parameters
                (or <code className="font-mono">runtime: nvidia</code> in Compose), and set{' '}
                <code className="font-mono">NVIDIA_VISIBLE_DEVICES=all</code>.
              </p>
            )}
          </div>
        )}
      </Card>

      {s?.ups && (
        <Card aria-labelledby="ups-h">
          <CardHeader
            level={3}
            id="ups-h"
            icon={<BatteryCharging />}
            eyebrow="UPS"
            title={s.ups.model}
            actions={
              <StatusBadge
                status={s.ups.onBattery ? 'warn' : 'ok'}
                label={s.ups.onBattery ? 'On battery' : 'Online'}
                live={s.ups.onBattery}
              />
            }
          />
          <div className="space-y-2.5">
            <div>
              <div className="mb-1 flex justify-between text-xs tabular">
                <span className="text-muted">Battery charge</span>
                <span className="font-medium text-ink">
                  {Math.round(s.ups.charge)}% · {Math.round(s.ups.runtimeMin)} min left
                </span>
              </div>
              <Meter
                value={s.ups.charge}
                tone={s.ups.charge <= 25 ? 'danger' : s.ups.charge <= 50 ? 'warn' : undefined}
                label="UPS battery charge"
              />
            </div>
            <div>
              <div className="mb-1 flex justify-between text-xs tabular">
                <span className="text-muted">Load</span>
                <span className="font-medium text-ink">
                  {Math.round(s.ups.load)}%
                  {s.ups.nominalW > 0
                    ? ` · ~${Math.round((s.ups.load / 100) * s.ups.nominalW)} / ${Math.round(s.ups.nominalW)} W`
                    : ''}
                </span>
              </div>
              <Meter
                value={s.ups.load}
                tone={s.ups.load >= 85 ? 'danger' : s.ups.load >= 70 ? 'warn' : undefined}
                label="UPS load"
              />
            </div>
          </div>
        </Card>
      )}
    </div>
  );
});

export const PerformanceSection = memo(function PerformanceSection({
  sys,
  error,
  hottestDisk,
}: {
  sys?: SystemInfo;
  error?: Error;
  hottestDisk?: number | null;
}) {
  const s = sys;
  const sampleSec = s?.sampleSec ?? 2;
  const freq = freqLabel(s?.cpu.freqMhz);
  const metaParts = s
    ? [`${s.cpu.cores}c / ${s.cpu.threads}t`, `${bytes(s.memory.total, 0, false)} RAM`, freq]
        .filter(Boolean)
        .join(' · ')
    : undefined;
  const hasDiskIo = Boolean(s?.diskIo);

  return (
    <section aria-labelledby="sec-performance">
      <div className="section-head">
        <h2 id="sec-performance">Performance</h2>
        {metaParts && <span className="section-meta tabular">{metaParts}</span>}
      </div>

      <div className="stagger grid grid-cols-1 gap-4 xl:grid-cols-12">
        <CpuCard sys={s} error={error} sampleSec={sampleSec} />
        <MemoryCard sys={s} error={error} sampleSec={sampleSec} />
      </div>

      <div className="stagger mt-4 grid grid-cols-1 gap-4 xl:grid-cols-12">
        <NetworkCard sys={s} error={error} sampleSec={sampleSec} hasDiskIo={hasDiskIo} />
        {hasDiskIo && s?.diskIo && <DiskIoCard diskIo={s.diskIo} sampleSec={sampleSec} />}
      </div>

      <div className="stagger mt-4 grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-12">
        <ThreadsCard sys={s} />
        <SensorsCard sensors={s?.sensors} hottestDisk={hottestDisk} loaded={Boolean(s)} />
        <GpuUpsColumn sys={s} />
      </div>
    </section>
  );
});

function MiniTile({
  label,
  value,
  sub,
  tone,
}: {
  label: string;
  value: string;
  sub?: string;
  tone?: 'warn' | 'danger';
}) {
  return (
    <div className="min-w-0 rounded-xl border border-line bg-surface-2 px-2.5 py-2">
      <p className="truncate text-[10px] uppercase tracking-wider text-subtle">{label}</p>
      <p className={cn('mt-0.5 truncate text-sm font-semibold tabular', tone && `text-${tone}`)}>
        {value}
      </p>
      {sub && <p className="truncate text-[10px] tabular text-subtle">{sub}</p>}
    </div>
  );
}
