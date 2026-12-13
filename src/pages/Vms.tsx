import { useState } from 'react';
import { api, type Vm } from '@/api';
import { useResource } from '@/hooks/useResource';
import { useQueryParam } from '@/lib/router';
import { useAuth } from '@/lib/auth';
import { bytes, cn } from '@/lib/format';
import { Card, PageHeader } from '@/components/ui/Card';
import { Badge, StatusBadge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { CardSkeleton } from '@/components/ui/Skeleton';
import { EmptyState, ErrorState } from '@/components/ui/State';
import { useToast } from '@/components/ui/Toast';
import { useConfirm } from '@/components/ui/Confirm';
import {
  Activity,
  Cpu,
  HardDrive,
  Info,
  MemoryStick,
  Microchip,
  Monitor,
  MonitorPlay,
  Network,
  Pause,
  Play,
  Power,
  PowerOff,
  RotateCcw,
  RotateCw,
  Search,
  TriangleAlert,
  X,
} from '@/components/icons';

type VmAction = 'start' | 'stop' | 'pause' | 'resume' | 'force-stop' | 'reboot' | 'reset';

const VERB: Record<VmAction, [string, string]> = {
  start: ['Starting', 'started'],
  stop: ['Shutting down', 'is shutting down'],
  pause: ['Pausing', 'paused'],
  resume: ['Resuming', 'resumed'],
  'force-stop': ['Forcing off', 'forced off'],
  reboot: ['Rebooting', 'is rebooting'],
  reset: ['Resetting', 'reset'],
};

const STATUS_MAP: Record<Vm['state'], string> = {
  running: 'running',
  stopped: 'exited',
  paused: 'paused',
  suspended: 'paused',
  crashed: 'danger',
  idle: 'paused',
  unknown: 'created',
};

export function VmsPage() {
  const { data, error, refresh, mutate } = useResource('vms', api.vms, { interval: 8000 });
  const [q, setQ] = useQueryParam('q');
  const [busy, setBusy] = useState<Record<string, VmAction>>({});
  const toast = useToast();
  const confirm = useConfirm();
  const { can } = useAuth();
  const operator = can('operator');

  const act = async (v: Vm, action: VmAction) => {
    if (action === 'force-stop' || action === 'reset') {
      const ok = await confirm({
        tone: 'danger',
        title: action === 'force-stop' ? `Force off ${v.name}?` : `Hard reset ${v.name}?`,
        body: 'This is like pulling the power cord: the guest OS gets no chance to save work and disks may need checking.',
        confirmText: action === 'force-stop' ? 'Force off' : 'Hard reset',
      });
      if (!ok) return;
    }
    if (action === 'stop' && v.passthrough > 0) {
      const ok = await confirm({
        title: `Shut down ${v.name}?`,
        body: 'The guest is asked to shut down (ACPI). If it ignores the request, use Force off.',
        confirmText: 'Shut down',
      });
      if (!ok) return;
    }

    setBusy((b) => ({ ...b, [v.id]: action }));
    try {
      await toast.promise(api.vmAction(v.id, action), {
        loading: `${VERB[action][0]} ${v.name}…`,
        success: `${v.name} ${VERB[action][1]}`,
        error: `Couldn’t ${action.replace('-', ' ')} ${v.name}`,
      });
      const optimistic: Partial<Record<VmAction, Vm['state']>> = {
        start: 'running',
        resume: 'running',
        pause: 'paused',
        'force-stop': 'stopped',
      };
      if (optimistic[action]) {
        mutate(
          (d) =>
            d && {
              ...d,
              vms: d.vms.map((x) => (x.id === v.id ? { ...x, state: optimistic[action]! } : x)),
            },
        );
      }
      setTimeout(() => void refresh(), 1500);
    } catch {
      // Toast displayed
    } finally {
      setBusy(({ [v.id]: _, ...rest }) => rest);
    }
  };

  if (error && !data) return <ErrorState error={error} onRetry={refresh} />;
  const list = (data?.vms ?? []).filter(
    (v) => !q || `${v.name} ${v.os} ${v.template}`.toLowerCase().includes(q.toLowerCase()),
  );
  const running = data?.vms.filter((v) => v.state === 'running').length ?? 0;

  return (
    <>
      <PageHeader
        title="Virtual machines"
        description={
          data
            ? `${running} running · ${data.vms.length - running} not running`
            : 'Loading VMs…'
        }
        actions={
          <search aria-label="Filter virtual machines" className="input-group w-64 max-w-full">
            <Search aria-hidden />
            <input
              id="vms-search"
              name="vmsSearch"
              className="input pr-9"
              type="search"
              placeholder="Search VMs…"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              aria-label="Search virtual machines"
            />
            {q && (
              <button
                type="button"
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1 text-subtle hover:text-ink"
                onClick={() => setQ('')}
              >
                <X className="size-4" />
                <span className="sr-only">Clear search</span>
              </button>
            )}
          </search>
        }
      />

      {data?.apiError && (
        <div
          role="alert"
          className="glass mb-4 flex items-start gap-3 border-warn/40 p-4 text-sm"
        >
          <TriangleAlert className="mt-0.5 size-5 flex-none text-warn" aria-hidden />
          <div>
            <p className="font-medium">VM state and controls are unavailable</p>
            <p className="text-muted">{data.apiError}</p>
          </div>
        </div>
      )}

      {data && data.vms.length > 0 && !data.libvirt && (
        <div
          role="status"
          className="glass mb-4 flex items-start gap-3 border-info/35 bg-info/5 p-4 text-sm"
        >
          <Info className="mt-0.5 size-5 flex-none text-info" aria-hidden />
          <div className="min-w-0">
            <p className="font-medium">
              Libvirt VM XML definitions aren’t visible in the container
            </p>
            <p className="mt-0.5 text-xs text-muted">
              Stopped VMs only show configured hardware (vCPU, RAM, disks, network, passthrough)
              when unRAID’s <code className="font-mono text-ink">/etc/libvirt/qemu</code> is mounted
              at <code className="font-mono text-ink">/host/libvirt/qemu:ro</code> and Halo starts
              after VM Manager has mounted <code className="font-mono text-ink">libvirt.img</code>.
              Running VMs automatically fall back to live QEMU process detection via{' '}
              <code className="font-mono text-ink">/host/proc</code>.
            </p>
          </div>
        </div>
      )}

      {!data ? (
        <div className="grid gap-4 lg:grid-cols-2 2xl:grid-cols-3">
          {Array.from({ length: 3 }, (_, i) => (
            <CardSkeleton key={i} lines={4} />
          ))}
        </div>
      ) : list.length === 0 ? (
        <div className="glass">
          <EmptyState
            icon={<MonitorPlay />}
            title={q ? 'No VMs match' : 'No virtual machines'}
            body={
              q
                ? 'Try a different search.'
                : 'Create VMs in unRAID’s VM Manager; they appear here automatically. Enable VMs under Settings → VM Manager first.'
            }
          />
        </div>
      ) : (
        <div className="stagger grid gap-4 lg:grid-cols-2 2xl:grid-cols-3">
          {list.map((v) => {
            const b = busy[v.id];
            const dis = !operator || !v.controllable || Boolean(b);
            const hasHw =
              v.hardwareSource !== 'none' &&
              (v.hardwareSource === 'xml' ||
                v.hardwareSource === 'qemu' ||
                v.vcpus > 0 ||
                v.memoryBytes > 0 ||
                v.disks.length > 0 ||
                v.nics.length > 0);
            const diskList = v.disks.filter((d) => !d.device || d.device === 'disk');
            const cdroms = v.disks.filter((d) => d.device === 'cdrom').length;
            const nicLabel = v.nics
              .map((n) => n.bridge || n.mac)
              .filter(Boolean)
              .join(', ');

            return (
              <Card
                key={v.id}
                as="article"
                aria-labelledby={`vm-${v.id}`}
                className={cn(v.state === 'crashed' && 'border-danger/50')}
              >
                <div className="flex items-start gap-4">
                  <span
                    className={cn(
                      'relative grid size-14 flex-none place-items-center rounded-2xl border bg-surface-2 [&>svg]:size-6',
                      v.state === 'running'
                        ? 'border-ok/40 text-ok'
                        : 'border-line text-accent',
                    )}
                    aria-hidden
                  >
                    <Monitor />
                    {v.state === 'running' && (
                      <span className="absolute -right-1 -top-1 size-3 rounded-full bg-ok ring-2 ring-raised" />
                    )}
                  </span>
                  <div className="min-w-0 flex-1">
                    <h2 id={`vm-${v.id}`} className="truncate font-semibold tracking-tight">
                      {v.name}
                    </h2>
                    <p className="truncate text-xs text-subtle">
                      {v.template ||
                        v.os ||
                        (v.hardwareSource === 'qemu' ? 'Live QEMU' : 'Custom VM')}
                      {v.firmware ? ` · ${v.firmware}` : ''}
                      {v.autostart ? ' · autostart' : ''}
                    </p>
                    <div className="mt-2 flex flex-wrap gap-2">
                      <StatusBadge
                        status={STATUS_MAP[v.state]}
                        label={
                          v.state === 'stopped'
                            ? 'Stopped'
                            : v.state.charAt(0).toUpperCase() + v.state.slice(1)
                        }
                        live={v.state === 'running' && 'steady'}
                      />
                      {v.passthrough > 0 && (
                        <span
                          title={
                            v.passthroughDevices?.length
                              ? v.passthroughDevices.join('\n')
                              : undefined
                          }
                        >
                          <Badge icon={<Microchip />}>{v.passthrough} passthrough</Badge>
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                <dl className="mt-4 grid grid-cols-2 gap-3 text-sm">
                  <div className="flex items-center gap-2">
                    <Cpu className="size-4 text-subtle" aria-hidden />
                    <dt className="sr-only">vCPUs</dt>
                    <dd className="tabular">{v.vcpus ? `${v.vcpus} vCPU` : '—'}</dd>
                  </div>
                  <div className="flex items-center gap-2">
                    <MemoryStick className="size-4 text-subtle" aria-hidden />
                    <dt className="sr-only">Memory</dt>
                    <dd className="tabular">
                      {v.memoryBytes ? bytes(v.memoryBytes, 0, false) : '—'}
                    </dd>
                  </div>
                  <div className="flex min-w-0 items-center gap-2">
                    <HardDrive className="size-4 flex-none text-subtle" aria-hidden />
                    <dt className="sr-only">Disks</dt>
                    <dd
                      className="truncate tabular"
                      title={v.disks
                        .map(
                          (d) =>
                            `${d.device ?? 'disk'}${d.target ? ` (${d.target})` : ''}: ${
                              d.source || 'empty'
                            }`,
                        )
                        .join('\n')}
                    >
                      {!hasHw
                        ? '—'
                        : `${diskList.length} disk${diskList.length === 1 ? '' : 's'}${
                            cdroms ? ` · ${cdroms} ISO` : ''
                          }`}
                    </dd>
                  </div>
                  <div className="flex min-w-0 items-center gap-2">
                    <Network className="size-4 flex-none text-subtle" aria-hidden />
                    <dt className="sr-only">Network</dt>
                    <dd
                      className="truncate"
                      title={v.nics
                        .map((n) => [n.bridge, n.mac, n.model].filter(Boolean).join(' · '))
                        .join('\n')}
                    >
                      {nicLabel || '—'}
                    </dd>
                  </div>
                </dl>

                {v.state === 'running' && (v.rssBytes || v.cpuPct !== null || v.graphics) && (
                  <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-subtle">
                    {(v.cpuPct !== null || (v.rssBytes ?? 0) > 0) && (
                      <span className="inline-flex items-center gap-1.5 tabular">
                        <Activity className="size-3.5 text-accent" aria-hidden />
                        {[
                          v.cpuPct !== null ? `${v.cpuPct.toFixed(1)}% host CPU` : '',
                          (v.rssBytes ?? 0) > 0 ? `${bytes(v.rssBytes, 1, false)} host RAM` : '',
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                    )}
                    {v.graphics && (
                      <span>
                        {v.graphics.type?.toUpperCase() ?? 'VNC'}{' '}
                        {v.graphics.port > 0 ? `:${v.graphics.port}` : '(auto port)'}
                      </span>
                    )}
                  </div>
                )}

                {!v.controllable && (
                  <p className="mt-3 text-xs text-warn">
                    Found in libvirt config only — connect the unRAID API to see state and control
                    it.
                  </p>
                )}

                <div className="mt-4 flex flex-wrap gap-1.5 border-t border-line pt-4">
                  {v.state === 'running' || v.state === 'idle' ? (
                    <>
                      <Button
                        size="sm"
                        icon={<Power />}
                        loading={b === 'stop'}
                        disabled={dis}
                        onClick={() => void act(v, 'stop')}
                      >
                        Shut down
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        icon={<RotateCcw />}
                        loading={b === 'reboot'}
                        disabled={dis}
                        onClick={() => void act(v, 'reboot')}
                      >
                        Reboot
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        icon={<Pause />}
                        loading={b === 'pause'}
                        disabled={dis}
                        onClick={() => void act(v, 'pause')}
                      >
                        Pause
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        iconOnly
                        icon={<RotateCw />}
                        loading={b === 'reset'}
                        disabled={dis}
                        onClick={() => void act(v, 'reset')}
                      >
                        Hard reset
                      </Button>
                      <Button
                        size="sm"
                        variant="danger"
                        className="ml-auto"
                        icon={<PowerOff />}
                        loading={b === 'force-stop'}
                        disabled={dis}
                        onClick={() => void act(v, 'force-stop')}
                      >
                        Force off
                      </Button>
                    </>
                  ) : v.state === 'paused' || v.state === 'suspended' ? (
                    <>
                      <Button
                        size="sm"
                        variant="primary"
                        icon={<Play />}
                        loading={b === 'resume'}
                        disabled={dis}
                        onClick={() => void act(v, 'resume')}
                      >
                        Resume
                      </Button>
                      <Button
                        size="sm"
                        variant="danger"
                        className="ml-auto"
                        icon={<PowerOff />}
                        loading={b === 'force-stop'}
                        disabled={dis}
                        onClick={() => void act(v, 'force-stop')}
                      >
                        Force off
                      </Button>
                    </>
                  ) : v.state === 'crashed' ? (
                    <>
                      <Button
                        size="sm"
                        variant="primary"
                        icon={<Play />}
                        loading={b === 'start'}
                        disabled={dis}
                        onClick={() => void act(v, 'start')}
                      >
                        Start
                      </Button>
                      <Button
                        size="sm"
                        variant="danger"
                        icon={<PowerOff />}
                        loading={b === 'force-stop'}
                        disabled={dis}
                        onClick={() => void act(v, 'force-stop')}
                      >
                        Force off
                      </Button>
                    </>
                  ) : (
                    <Button
                      size="sm"
                      variant="primary"
                      icon={<Play />}
                      loading={b === 'start'}
                      disabled={dis}
                      onClick={() => void act(v, 'start')}
                    >
                      Start
                    </Button>
                  )}
                </div>
              </Card>
            );
          })}
        </div>
      )}
    </>
  );
}
