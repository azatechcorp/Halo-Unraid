import { useEffect, useState, type ReactNode } from 'react';
import { api, type Disk } from '@/api';
import { useResource } from '@/hooks/useResource';
import { useAuth } from '@/lib/auth';
import { bytes, cn, dateTime, duration, pct, tempTone } from '@/lib/format';
import { Card, CardHeader, PageHeader } from '@/components/ui/Card';
import { Badge, StatusBadge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Meter } from '@/components/ui/Meter';
import { Switch } from '@/components/ui/Field';
import { Collapsible } from '@/components/ui/Collapsible';
import { CardSkeleton } from '@/components/ui/Skeleton';
import { ErrorState } from '@/components/ui/State';
import { useToast } from '@/components/ui/Toast';
import { useConfirm } from '@/components/ui/Confirm';
import {
  Calendar,
  Database,
  FolderOpen,
  HardDrive,
  History,
  Layers,
  Moon,
  Pause,
  Play,
  Power,
  ShieldCheck,
  Square,
  Zap,
} from '@/components/icons';

type ParityAction = 'start' | 'start-correct' | 'pause' | 'resume' | 'cancel';

export function ArrayPage() {
  const [fastPoll, setFastPoll] = useState(false);
  const {
    data: a,
    error,
    refresh,
    mutate,
  } = useResource('array', api.array, { interval: fastPoll ? 3000 : 10_000 });
  const { data: sys } = useResource('system', api.systemLite);
  const { data: shares } = useResource('shares', api.shares, { interval: 30_000 });

  useEffect(() => {
    setFastPoll(Boolean(a?.parity.running || a?.state === 'STARTING' || a?.state === 'STOPPING'));
  }, [a?.parity.running, a?.state]);

  const [busy, setBusy] = useState<string | null>(null);
  const [correct, setCorrect] = useState(false);
  const toast = useToast();
  const confirm = useConfirm();
  const { can } = useAuth();
  const admin = can('admin');

  if (error && !a) return <ErrorState error={error} onRetry={refresh} />;
  if (!a) {
    return (
      <div className="grid gap-4 lg:grid-cols-3">
        <CardSkeleton className="lg:col-span-2" lines={5} />
        <CardSkeleton lines={5} />
        <CardSkeleton className="lg:col-span-3" lines={8} />
      </div>
    );
  }

  const p = a.parity;
  const started = a.state === 'STARTED';
  const transitioning = a.state === 'STARTING' || a.state === 'STOPPING';

  const toggleArray = async () => {
    const host = sys?.hostname ?? 'unRAID';
    if (started) {
      const ok = await confirm({
        tone: 'danger',
        title: 'Stop the array?',
        confirmText: 'Stop array',
        typeToConfirm: host,
        body: (
          <>
            All Docker containers and VMs will stop, shares become unavailable, and any running
            parity check is cancelled.
          </>
        ),
      });
      if (!ok) return;
    }
    setBusy('array');
    mutate((x) => x && { ...x, state: started ? 'STOPPING' : 'STARTING' });
    try {
      await toast.promise(api.setArrayState(started ? 'STOP' : 'START'), {
        loading: started ? 'Stopping array…' : 'Starting array…',
        success: started
          ? 'Stop requested — unmounting disks'
          : 'Start requested — disks are mounting',
        error: started ? 'Couldn’t stop the array' : 'Couldn’t start the array',
      });
    } catch {
      // Toast displayed
    } finally {
      setBusy(null);
      void refresh();
    }
  };

  const parityAction = async (action: ParityAction) => {
    if (
      action === 'cancel' &&
      !(await confirm({
        title: 'Cancel parity check?',
        body: `Progress (${pct(p.progress, 1)}) will be lost. The next check starts from the beginning.`,
        confirmText: 'Cancel check',
        cancelText: 'Keep running',
        tone: 'danger',
      }))
    ) {
      return;
    }
    if (
      action === 'start-correct' &&
      !(await confirm({
        title: 'Run a correcting check?',
        body: 'Parity will be rewritten wherever it disagrees with data. Only do this if you trust the data disks — e.g. after an unclean shutdown.',
        confirmText: 'Start correcting check',
      }))
    ) {
      return;
    }
    setBusy(action);
    try {
      await api.parity(action);
      void refresh();
      toast.success(
        {
          start: 'Parity check started',
          'start-correct': 'Correcting parity check started',
          pause: 'Parity check paused',
          resume: 'Parity check resumed',
          cancel: 'Parity check cancelled',
        }[action],
      );
    } catch (e) {
      toast.error('Parity action failed', (e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const groups: { title: string; icon: ReactNode; role: Disk['role'] }[] = [
    { title: 'Parity devices', icon: <ShieldCheck />, role: 'parity' },
    { title: 'Data devices', icon: <Database />, role: 'data' },
    { title: 'Pool devices', icon: <Zap />, role: 'cache' },
    { title: 'Boot device', icon: <HardDrive />, role: 'flash' },
  ];

  const dataDiskCount = a.disks.filter((d) => d.role === 'data').length;
  const parityDiskCount = a.disks.filter((d) => d.role === 'parity').length;

  return (
    <>
      <PageHeader
        title="Array & Parity"
        description={`${dataDiskCount} data ${dataDiskCount === 1 ? 'disk' : 'disks'}${
          parityDiskCount
            ? ` protected by ${parityDiskCount} parity ${parityDiskCount === 1 ? 'drive' : 'drives'}`
            : ' · no parity'
        }`}
        badge={
          <StatusBadge
            status={started ? 'ok' : 'warn'}
            label={a.state.charAt(0) + a.state.slice(1).toLowerCase()}
            live={transitioning}
          />
        }
        actions={
          admin && (
            <Button
              variant={started ? 'danger' : 'primary'}
              icon={started ? <Square /> : <Power />}
              loading={busy === 'array' || transitioning}
              onClick={() => void toggleArray()}
            >
              {started ? 'Stop array' : 'Start array'}
            </Button>
          )
        }
      />

      <div className="stagger grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2" aria-labelledby="par-h">
          <CardHeader
            id="par-h"
            icon={<ShieldCheck />}
            eyebrow="Parity"
            title={
              p.running
                ? p.paused
                  ? 'Check paused'
                  : p.correcting
                    ? 'Correcting check in progress'
                    : 'Read-check in progress'
                : 'Parity is valid'
            }
            actions={
              p.running ? (
                <Badge tone={p.paused ? 'warn' : 'accent'} live={!p.paused}>
                  {p.paused ? 'Paused' : 'Running'}
                </Badge>
              ) : (
                <StatusBadge status="ok" label="Valid" />
              )
            }
          />

          {p.running ? (
            <div aria-live="polite">
              <div className="mb-2 flex items-baseline justify-between">
                <span className="text-4xl font-semibold tracking-tight tabular">
                  {pct(p.progress, 1)}
                </span>
                <span className="text-sm tabular text-muted">
                  {p.paused ? 'Paused' : `${duration(p.etaSec)} remaining`}
                </span>
              </div>
              <Meter value={p.progress} striped={!p.paused} label="Parity check progress" />
              <dl className="mt-4 grid grid-cols-3 gap-3 text-sm">
                <div>
                  <dt className="text-xs text-subtle">Speed</dt>
                  <dd className="font-medium tabular">{Math.round(p.speedMBs)} MB/s</dd>
                </div>
                <div>
                  <dt className="text-xs text-subtle">Errors</dt>
                  <dd className={cn('font-medium tabular', p.errors > 0 && 'text-danger')}>
                    {p.errors}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-subtle">Mode</dt>
                  <dd className="font-medium">{p.correcting ? 'Correcting' : 'Read-only'}</dd>
                </div>
              </dl>
              {admin && (
                <div className="mt-5 flex flex-wrap gap-2">
                  {p.paused ? (
                    <Button
                      icon={<Play />}
                      loading={busy === 'resume'}
                      onClick={() => void parityAction('resume')}
                    >
                      Resume
                    </Button>
                  ) : (
                    <Button
                      icon={<Pause />}
                      loading={busy === 'pause'}
                      onClick={() => void parityAction('pause')}
                    >
                      Pause
                    </Button>
                  )}
                  <Button
                    variant="danger"
                    icon={<Square />}
                    loading={busy === 'cancel'}
                    onClick={() => void parityAction('cancel')}
                  >
                    Cancel
                  </Button>
                </div>
              )}
            </div>
          ) : (
            <div>
              {p.lastCheck && (
                <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  {[
                    ['Last check', dateTime(p.lastCheck.date)],
                    ['Duration', duration(p.lastCheck.durationSec)],
                    ['Avg speed', `${p.lastCheck.speedMBs} MB/s`],
                    ['Errors', String(p.lastCheck.errors)],
                  ].map(([k, v]) => (
                    <div key={k} className="rounded-xl border border-line bg-surface-2 p-3">
                      <dt className="text-[11px] text-subtle">{k}</dt>
                      <dd className="mt-0.5 text-sm font-medium tabular">{v}</dd>
                    </div>
                  ))}
                </dl>
              )}
              <p className="mt-4 flex items-center gap-2 text-sm text-muted">
                <Calendar className="size-4" aria-hidden />
                Schedules are set in unRAID → Settings → Scheduler.
              </p>
              {admin && (
                <div className="mt-5 flex flex-col gap-4 rounded-2xl border border-line bg-surface-2 p-4 sm:flex-row sm:items-center">
                  <div className="flex-1">
                    <Switch
                      checked={correct}
                      onChange={setCorrect}
                      label="Write corrections to parity"
                      description="Leave off for routine checks (recommended)"
                    />
                  </div>
                  <Button
                    variant="primary"
                    icon={<Play />}
                    disabled={!started}
                    loading={Boolean(busy?.startsWith('start'))}
                    onClick={() => void parityAction(correct ? 'start-correct' : 'start')}
                  >
                    Start parity check
                  </Button>
                </div>
              )}
              {!started && (
                <p className="mt-2 text-xs text-warn">Start the array to run a parity check.</p>
              )}
            </div>
          )}
        </Card>

        <Card aria-labelledby="cap-h">
          <CardHeader
            id="cap-h"
            icon={<Layers />}
            eyebrow="Capacity"
            title={`${bytes(a.totalBytes, 0)} array`}
          />
          <p className="text-4xl font-semibold tracking-tight tabular">
            {bytes(Math.max(0, a.totalBytes - a.usedBytes), 1)}
          </p>
          <p className="text-sm text-muted">free of {bytes(a.totalBytes, 0)}</p>
          <div
            className="mt-4 flex h-3 gap-0.5 overflow-hidden rounded-full"
            role="img"
            aria-label="Capacity by disk"
          >
            {a.disks
              .filter((d) => d.role === 'data')
              .map((d) => (
                <div
                  key={d.id}
                  className="relative h-full overflow-hidden rounded-[3px] bg-surface-2"
                  style={{ flex: d.fsSizeBytes || d.sizeBytes || 1 }}
                  title={`${d.name}: ${pct(d.fsSizeBytes ? (d.usedBytes / d.fsSizeBytes) * 100 : 0)} used`}
                >
                  <div
                    className="h-full bg-gradient-to-r from-accent to-accent-2"
                    style={{
                      width: `${d.fsSizeBytes ? Math.min(100, (d.usedBytes / d.fsSizeBytes) * 100) : 0}%`,
                    }}
                  />
                </div>
              ))}
          </div>
          <ul className="mt-4 space-y-2 text-sm">
            {a.disks
              .filter((d) => d.role === 'data')
              .map((d) => (
                <li key={d.id} className="flex justify-between">
                  <span className="text-muted">{d.name}</span>
                  <span className="tabular">
                    {d.fsSizeBytes
                      ? `${bytes(Math.max(0, d.fsSizeBytes - d.usedBytes))} free`
                      : '—'}
                  </span>
                </li>
              ))}
          </ul>
        </Card>
      </div>

      <div className="mt-4 space-y-4">
        {groups.map((g) => {
          const list = a.disks.filter((d) => d.role === g.role);
          if (!list.length) return null;
          return (
            <Card key={g.role} className="overflow-hidden !p-0" aria-labelledby={`g-${g.role}`}>
              <div className="flex items-center gap-3 px-5 pb-3 pt-4">
                <span
                  className="grid size-8 place-items-center rounded-lg border border-line bg-surface-2 text-accent [&>svg]:size-4"
                  aria-hidden
                >
                  {g.icon}
                </span>
                <h2 id={`g-${g.role}`} className="font-semibold">
                  {g.title}
                </h2>
                <span className="text-xs text-subtle">{list.length}</span>
              </div>
              <ul className="divide-y divide-line border-t border-line">
                {list.map((d) => (
                  <DeviceRow
                    key={d.id}
                    d={d}
                    canSpin={a.canSpin && can('operator')}
                    onChange={() => void refresh()}
                  />
                ))}
              </ul>
            </Card>
          );
        })}

        {shares && shares.length > 0 && (
          <Collapsible
            icon={<FolderOpen />}
            title="User shares"
            subtitle={`${shares.length} ${shares.length === 1 ? 'share' : 'shares'} configured`}
          >
            <div className="overflow-x-auto" tabIndex={0} role="region" aria-label="Unraid user shares">
              <table className="table">
                <caption className="sr-only">Unraid user shares</caption>
                <thead>
                  <tr>
                    <th scope="col">Share</th>
                    <th scope="col">Cache policy</th>
                    <th scope="col">Used</th>
                    <th scope="col">Free</th>
                  </tr>
                </thead>
                <tbody>
                  {shares.map((s) => (
                    <tr key={s.name}>
                      <td>
                        <a
                          href={`#/files?root=shares&path=${encodeURIComponent(s.name)}`}
                          className="inline-flex min-h-6 items-center font-medium hover:text-accent"
                        >
                          {s.name}
                        </a>
                        {s.comment && <p className="text-xs text-subtle">{s.comment}</p>}
                      </td>
                      <td className="text-xs text-muted">
                        {s.cache || 'no'}
                        {s.pool ? ` (${s.pool})` : ''}
                      </td>
                      <td className="tabular">{s.usedBytes ? bytes(s.usedBytes) : '—'}</td>
                      <td className="tabular">{s.freeBytes ? bytes(s.freeBytes) : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Collapsible>
        )}

        <Collapsible
          icon={<History />}
          title="Parity check history"
          subtitle={`${p.history.length} checks recorded`}
        >
          <div
            className="overflow-x-auto"
            tabIndex={0}
            role="region"
            aria-label="Parity check history"
          >
            <table className="table">
              <caption className="sr-only">Parity check history</caption>
              <thead>
                <tr>
                  <th scope="col">Date</th>
                  <th scope="col">Duration</th>
                  <th scope="col">Speed</th>
                  <th scope="col">Errors</th>
                  <th scope="col">Result</th>
                </tr>
              </thead>
              <tbody>
                {p.history.map((h) => (
                  <tr key={h.date}>
                    <td>{dateTime(h.date)}</td>
                    <td className="tabular">{duration(h.durationSec)}</td>
                    <td className="tabular">{h.speedMBs} MB/s</td>
                    <td className={cn('tabular', h.errors > 0 && 'text-danger')}>{h.errors}</td>
                    <td>
                      <StatusBadge
                        status={
                          h.result === 'OK'
                            ? 'ok'
                            : h.result === 'Canceled'
                              ? 'warn'
                              : 'danger'
                        }
                        label={h.result}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Collapsible>
      </div>
    </>
  );
}

function DeviceRow({
  d,
  canSpin,
  onChange,
}: {
  d: Disk;
  canSpin: boolean;
  onChange: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const toast = useToast();

  const spin = async (up: boolean) => {
    setBusy(true);
    try {
      await api.spinDisk(d.id, up);
      toast.info(`${d.name}: ${up ? 'spin up' : 'spin down'} requested`);
      setTimeout(onChange, 1500);
    } catch (e) {
      toast.error('Spin command failed', (e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const used = d.fsSizeBytes ? (d.usedBytes / d.fsSizeBytes) * 100 : 0;

  return (
    <li className="grid grid-cols-[1fr_auto] items-center gap-x-4 gap-y-2 px-5 py-3 md:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_90px_minmax(0,1fr)_auto]">
      <div className="min-w-0">
        <p className="flex items-center gap-2 text-sm font-medium">
          {d.name}
          <span className="font-mono text-[11px] text-subtle">{d.device}</span>
        </p>
        <p className="truncate text-xs text-subtle">
          {d.model} · {bytes(d.sizeBytes, 0)} · {d.fs}
        </p>
      </div>
      <div className="hidden md:block">
        {d.health === 'ok' ? (
          <StatusBadge status={d.status} />
        ) : (
          <StatusBadge
            status={d.health}
            label={
              d.errors
                ? `${d.errors} errors`
                : d.rawStatus && d.rawStatus !== 'DISK_OK'
                  ? d.rawStatus.replace('DISK_', '').toLowerCase()
                  : 'Attention'
            }
          />
        )}
      </div>
      <p
        className={cn(
          'hidden text-sm tabular md:block',
          d.temp === null ? 'text-subtle' : `text-${tempTone(d.temp, d.warnTemp, d.critTemp)}`,
        )}
      >
        {d.temp === null ? '—' : `${d.temp} °C`}
      </p>
      <div className="col-span-2 md:col-span-1">
        {d.role === 'parity' || !d.fsSizeBytes ? (
          <span className="text-xs text-subtle">
            {d.role === 'parity' ? 'Parity — no filesystem' : 'Not mounted'}
          </span>
        ) : (
          <div className="flex items-center gap-3">
            <Meter
              className="flex-1"
              value={used}
              label={`${d.name} used`}
              tone={used > 90 ? 'warn' : undefined}
            />
            <span className="w-10 text-right text-xs tabular text-muted">{Math.round(used)}%</span>
          </div>
        )}
      </div>
      <div className="col-start-2 row-start-1 flex justify-end md:col-start-auto md:row-start-auto">
        {canSpin &&
          (d.kind === 'HDD' || d.kind === 'SSD') &&
          d.role !== 'flash' &&
          (d.status === 'standby' ? (
            <Button
              size="sm"
              variant="ghost"
              icon={<Play />}
              loading={busy}
              onClick={() => void spin(true)}
            >
              Spin up
            </Button>
          ) : (
            <Button
              size="sm"
              variant="ghost"
              icon={<Moon />}
              loading={busy}
              onClick={() => void spin(false)}
            >
              Spin down
            </Button>
          ))}
      </div>
    </li>
  );
}
