import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  api,
  type Container,
  type ContainerInspect,
  type CreateContainerInput,
} from '@/api';
import { useResource } from '@/hooks/useResource';
import { useQueryParam } from '@/lib/router';
import { useAuth } from '@/lib/auth';
import { ago, bytes, cn, dateTime } from '@/lib/format';
import { Card, PageHeader } from '@/components/ui/Card';
import { Badge, StatusBadge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Tabs } from '@/components/ui/Tabs';
import { DataTable, type Column, type FilterDef } from '@/components/ui/DataTable';
import { Modal } from '@/components/ui/Modal';
import { Meter } from '@/components/ui/Meter';
import { Field, Segmented, Switch } from '@/components/ui/Field';
import { Sparkline } from '@/components/charts/Sparkline';
import { useToast } from '@/components/ui/Toast';
import { useConfirm } from '@/components/ui/Confirm';
import { ErrorState } from '@/components/ui/State';
import { Skeleton } from '@/components/ui/Skeleton';
import {
  Activity,
  Box,
  Container as ContainerIcon,
  Download,
  ExternalLink,
  FileText,
  Globe,
  LayoutGrid,
  Link2,
  List,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCw,
  Settings,
  Square,
  Terminal,
  Trash2,
} from '@/components/icons';
import { portUrl, safeImageUrl, useHostIp, webUiUrl } from '@/lib/webui';
import { DockerSettingsTab } from './docker/DockerSettingsTab';

const TerminalConsole = lazy(() =>
  import('@/components/TerminalConsole').then((m) => ({ default: m.TerminalConsole })),
);

type ContainerAction = 'start' | 'stop' | 'restart' | 'pause' | 'unpause' | 'update';
type DockerTab = 'containers' | 'activity' | 'settings';

const VERB: Record<ContainerAction, [string, string]> = {
  start: ['Starting', 'started'],
  stop: ['Stopping', 'stopped'],
  restart: ['Restarting', 'restarted'],
  pause: ['Pausing', 'paused'],
  unpause: ['Resuming', 'resumed'],
  update: ['Pulling and recreating', 'updated'],
};

function ContainerAvatar({
  icon,
  name,
  state,
}: {
  icon: string | null;
  name: string;
  state: Container['state'];
}) {
  const safeIcon = safeImageUrl(icon);
  const [broken, setBroken] = useState(false);
  useEffect(() => {
    setBroken(false);
  }, [safeIcon]);

  return (
    <span
      className="relative grid size-9 flex-none place-items-center rounded-xl border border-line bg-surface-2 text-xs font-semibold text-accent"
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
        name.slice(0, 2)
      )}
      <span
        className={cn(
          'absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full ring-2 ring-raised',
          state === 'running' ? 'bg-ok' : state === 'paused' ? 'bg-warn' : 'bg-subtle',
        )}
      />
    </span>
  );
}

export function DockerPage() {
  const { data, error, refresh } = useResource('containers', api.containersWithStats, {
    interval: 8000,
    priority: 1,
  });
  const [q, setQ] = useQueryParam('q');
  const [tabParam, setTabParam] = useQueryParam('tab');
  const tab: DockerTab =
    tabParam === 'activity'
      ? 'activity'
      : tabParam === 'settings' || tabParam === 'autoupdate'
        ? 'settings'
        : 'containers';
  const setTab = (next: DockerTab) => setTabParam(next === 'containers' ? '' : next);

  const [view, setView] = useState<'list' | 'grid'>('list');
  const [pending, setPending] = useState<Record<string, ContainerAction>>({});
  const [detailId, setDetailId] = useState<string | null>(null);
  const detail = data?.find((c) => c.id === detailId) ?? null;
  const toast = useToast();
  const confirm = useConfirm();
  const { can } = useAuth();
  const hostIp = useHostIp();
  const operator = can('operator');
  const admin = can('admin');
  const unmountAbortRef = useRef<AbortController | null>(null);
  useEffect(() => {
    const ac = new AbortController();
    unmountAbortRef.current = ac;
    return () => ac.abort();
  }, []);

  const runUpdate = async (c: Container) => {
    const signal = unmountAbortRef.current?.signal;
    if (signal?.aborted) return false;
    setPending((p) => ({ ...p, [c.id]: 'update' }));
    const tid = toast({
      title: `Updating ${c.name}…`,
      body: 'Starting',
      tone: 'info',
      duration: 0,
    });
    try {
      const job = await api.updateContainer(
        c.id,
        (step) =>
          toast.update(tid, {
            title: `Updating ${c.name}…`,
            body: step,
            tone: 'info',
            duration: 0,
          }),
        { signal },
      );
      const r = job.result;
      const deps = r?.dependents?.length
        ? `Also reconnected ${r.dependents.join(', ')}, which ${
            r.dependents.length === 1 ? 'uses' : 'use'
          } its network.`
        : '';
      const depErr = r?.dependentErrors?.length
        ? `Couldn’t reconnect ${r.dependentErrors.join('; ')}`
        : '';
      if (r?.unchanged) {
        toast.update(tid, {
          title: `${c.name} is already up to date`,
          body: 'The registry has nothing newer for this tag.',
          tone: 'success',
        });
      } else {
        toast.update(tid, {
          title: `${c.name} updated`,
          body:
            [deps, depErr].filter(Boolean).join(' ') ||
            (r?.via === 'unraid'
              ? 'Rebuilt by unRAID from its template.'
              : 'Recreated with the new image and your settings.'),
          tone: depErr ? 'warning' : 'success',
          duration: depErr ? 12_000 : 5000,
        });
      }
      return !r?.unchanged;
    } catch (e) {
      if (signal?.aborted) return false;
      toast.update(tid, {
        title: `Couldn’t update ${c.name}`,
        body: (e as Error).message,
        tone: 'error',
        duration: 12_000,
      });
      return false;
    } finally {
      if (!signal?.aborted) {
        setPending(({ [c.id]: _, ...rest }) => rest);
      }
    }
  };

  const act = async (c: Container, action: ContainerAction) => {
    if (action === 'stop' || action === 'update') {
      const ok = await confirm(
        action === 'stop'
          ? {
              title: `Stop ${c.name}?`,
              body: 'Anything that depends on this container will be unavailable until you start it again.',
              confirmText: 'Stop container',
              tone: 'danger',
            }
          : {
              title: `Update ${c.name}?`,
              body: `Pulls the newest ${c.image}:${c.tag} and recreates the container with your settings. It’s offline for a moment; if anything fails, the original is put back.`,
              confirmText: 'Update',
              icon: <Download />,
            },
      );
      if (!ok) return;
    }
    if (action === 'update') {
      if (await runUpdate(c)) setDetailId(null);
      await refresh();
      return;
    }
    setPending((p) => ({ ...p, [c.id]: action }));
    try {
      await toast.promise(api.containerAction(c.id, action), {
        loading: `${VERB[action][0]} ${c.name}…`,
        success: `${c.name} ${VERB[action][1]}`,
        error: `Couldn’t ${action} ${c.name}`,
      });
      await refresh();
    } catch {
      // Toast displayed
    } finally {
      setPending(({ [c.id]: _, ...rest }) => rest);
    }
  };

  const updateAll = async () => {
    const targets = data?.filter((c) => c.updateAvailable) ?? [];
    if (!targets.length) return;
    const ok = await confirm({
      title: `Update ${targets.length} containers?`,
      body: `${targets.map((t) => t.name).join(', ')} will be updated one at a time.`,
      confirmText: 'Update all',
      icon: <Download />,
    });
    if (!ok) return;
    for (const t of targets) {
      if (unmountAbortRef.current?.signal.aborted) return;
      await runUpdate(t);
    }
    if (!unmountAbortRef.current?.signal.aborted) await refresh();
  };

  const [checking, setChecking] = useState(false);
  const checkUpdates = async () => {
    setChecking(true);
    try {
      const r = await api.checkContainerUpdates();
      if (r.updates.length) {
        toast.info(
          `${r.updates.length} ${r.updates.length === 1 ? 'update' : 'updates'} available`,
          r.updates.join(', '),
        );
      } else {
        toast.success(
          'Everything is up to date',
          `Checked ${r.total} ${r.total === 1 ? 'container' : 'containers'}.`,
        );
      }
      if (r.unknown.length) {
        toast.warning(
          `Couldn’t check ${r.unknown.length} ${r.unknown.length === 1 ? 'container' : 'containers'}`,
          r.unknown.map((u) => `${u.name}: ${u.reason}`).join(' · '),
        );
      }
      await refresh();
    } catch (e) {
      toast.error('Couldn’t check for updates', (e as Error).message);
    } finally {
      setChecking(false);
    }
  };

  const [consoleFor, setConsoleFor] = useState<{
    execId: string;
    ticket: string;
    name: string;
  } | null>(null);

  const openConsole = async (c: Container) => {
    try {
      const { execId, ticket } = await api.containerExec(c.id);
      setConsoleFor({ execId, ticket, name: c.name });
    } catch (e) {
      toast.error(`Couldn’t open a console for ${c.name}`, (e as Error).message);
    }
  };

  const removeContainer = async (c: Container) => {
    const ok = await confirm({
      title: `Delete ${c.name}?`,
      body:
        c.state === 'running'
          ? 'The container is stopped and deleted — its name and any settings that only live in the container are gone. Images, volumes and bind-mounted data are kept.'
          : 'The container and its settings are removed. Images, volumes and bind-mounted data are kept.',
      confirmText: 'Delete container',
      tone: 'danger',
      icon: <Trash2 />,
    });
    if (!ok) return;
    try {
      await toast.promise(api.containerDelete(c.id, c.state === 'running'), {
        loading: `Deleting ${c.name}…`,
        success: `${c.name} deleted`,
        error: `Couldn’t delete ${c.name}`,
      });
      if (detailId === c.id) setDetailId(null);
      await refresh();
    } catch {
      // Toast displayed
    }
  };

  const [createOpen, setCreateOpen] = useState(false);

  const filters = useMemo<FilterDef<Container>[]>(
    () => [
      {
        key: 'state',
        label: 'State',
        options: [
          { value: 'running', label: 'Running' },
          { value: 'stopped', label: 'Stopped' },
          { value: 'updates', label: 'Updates' },
        ],
        match: (c, v) =>
          v === 'running'
            ? c.state === 'running'
            : v === 'stopped'
              ? c.state !== 'running'
              : c.updateAvailable,
      },
    ],
    [],
  );

  const renderActions = (
    c: Container,
    { inModal = false, wrap = inModal }: { inModal?: boolean; wrap?: boolean } = {},
  ) => {
    const busy = pending[c.id];
    const running = c.state === 'running';
    const url = webUiUrl(c, hostIp);

    return (
      <div
        className={cn(
          'flex items-center gap-1',
          wrap ? 'flex-wrap' : 'flex-nowrap',
          inModal ? 'justify-center sm:justify-end' : 'justify-end',
        )}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
      >
        {url && running && !inModal && (
          <a
            className="btn btn-ghost btn-sm btn-icon"
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`Open ${c.name} web UI`}
            title="Web UI"
          >
            <ExternalLink />
          </a>
        )}
        {c.state === 'paused' ? (
          <Button
            size="sm"
            variant="ghost"
            iconOnly={!inModal}
            icon={<Play />}
            loading={busy === 'unpause'}
            disabled={!operator || Boolean(busy)}
            onClick={() => void act(c, 'unpause')}
          >
            {inModal ? 'Resume' : `Resume ${c.name}`}
          </Button>
        ) : running ? (
          <>
            {inModal && (
              <Button
                size="sm"
                variant="ghost"
                icon={<Pause />}
                loading={busy === 'pause'}
                disabled={!operator || Boolean(busy)}
                onClick={() => void act(c, 'pause')}
              >
                Pause
              </Button>
            )}
            <Button
              size="sm"
              variant="ghost"
              iconOnly={!inModal}
              icon={<RotateCw />}
              loading={busy === 'restart'}
              disabled={!operator || Boolean(busy)}
              onClick={() => void act(c, 'restart')}
            >
              {inModal ? 'Restart' : `Restart ${c.name}`}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              iconOnly={!inModal}
              icon={<Square />}
              loading={busy === 'stop'}
              disabled={!operator || Boolean(busy)}
              onClick={() => void act(c, 'stop')}
            >
              {inModal ? 'Stop' : `Stop ${c.name}`}
            </Button>
          </>
        ) : (
          <Button
            size="sm"
            variant="ghost"
            iconOnly={!inModal}
            icon={<Play />}
            loading={busy === 'start'}
            disabled={!operator || Boolean(busy)}
            onClick={() => void act(c, 'start')}
          >
            {inModal ? 'Start' : `Start ${c.name}`}
          </Button>
        )}
        {(c.updateAvailable || inModal) && (
          <Button
            size="sm"
            variant={c.updateAvailable ? 'primary' : 'default'}
            icon={<Download />}
            loading={busy === 'update'}
            disabled={!operator || Boolean(busy)}
            onClick={() => void act(c, 'update')}
          >
            {c.updateAvailable ? 'Update' : 'Pull & recreate'}
          </Button>
        )}
        {running && admin && (
          <Button
            size="sm"
            variant="ghost"
            iconOnly={!inModal}
            icon={<Terminal />}
            onClick={() => void openConsole(c)}
          >
            {inModal ? 'Console' : `Console for ${c.name}`}
          </Button>
        )}
        {admin && (
          <Button
            size="sm"
            variant="ghost"
            iconOnly={!inModal}
            icon={<Trash2 />}
            onClick={() => void removeContainer(c)}
          >
            {inModal ? 'Delete' : `Delete ${c.name}`}
          </Button>
        )}
      </div>
    );
  };

  const renderAvatar = (c: Container) => (
    <ContainerAvatar icon={c.icon} name={c.name} state={c.state} />
  );

  const hasStats = Boolean(data?.some((c) => c.cpuHistory.length > 0));
  const columns: Column<Container>[] = [
    {
      key: 'name',
      header: 'Container',
      sort: (c) => c.name.toLowerCase(),
      cell: (c) => (
        <div className="flex items-center gap-3">
          {renderAvatar(c)}
          <div className="min-w-0">
            <p className="flex items-center gap-2 font-medium">
              {c.name}
              {c.updateAvailable && <Badge tone="accent">Update</Badge>}
            </p>
            <p className="truncate text-xs text-subtle">
              {c.image}:{c.tag}
            </p>
          </div>
        </div>
      ),
    },
    {
      key: 'state',
      header: 'Status',
      sort: (c) => c.state,
      cell: (c) => (
        <div>
          <StatusBadge status={c.state} />
          <p className="mt-1 text-[11px] text-subtle">{c.status}</p>
        </div>
      ),
    },
    ...(hasStats
      ? [
          {
            key: 'cpu',
            header: 'CPU',
            sort: (c: Container) => c.cpu,
            hideBelow: 'xl' as const,
            cell: (c: Container) => (
              <div className="flex w-32 items-center gap-2">
                <div className="w-16">
                  <Sparkline data={c.cpuHistory} height={22} label={`${c.name} CPU`} />
                </div>
                <span className="text-xs tabular text-muted">
                  {c.state === 'running' ? `${c.cpu.toFixed(1)}%` : '—'}
                </span>
              </div>
            ),
          },
          {
            key: 'mem',
            header: 'Memory',
            sort: (c: Container) => c.memBytes,
            hideBelow: 'xl' as const,
            cell: (c: Container) => (
              <span className="text-sm tabular text-muted">
                {c.memBytes ? bytes(c.memBytes, 0, false) : '—'}
              </span>
            ),
          },
        ]
      : []),
    {
      key: 'net',
      header: 'Network',
      hideBelow: '2xl',
      sort: (c) => c.network,
      cell: (c) => <span className="font-mono text-xs text-muted">{c.network}</span>,
    },
    {
      key: 'ports',
      header: 'Ports',
      hideBelow: 'lg',
      cell: (c) =>
        c.portMap.length > 0 ? (
          <div
            className="flex flex-wrap items-center gap-1.5"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
          >
            {c.portMap.slice(0, 3).map((pt) =>
              pt.type === 'udp' ? (
                <span
                  key={`${pt.public}:${pt.private}/udp`}
                  className="inline-flex items-center rounded-lg border border-line bg-surface-2 px-2 py-0.5 font-mono text-[11px] text-subtle"
                >
                  {pt.public}:{pt.private}/udp
                </span>
              ) : (
                <a
                  key={`${pt.public}:${pt.private}/${pt.type ?? 'tcp'}`}
                  href={portUrl(pt, hostIp, c)}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={portUrl(pt, hostIp, c)}
                  className={cn(
                    'inline-flex items-center gap-1 rounded-lg border border-line bg-surface-2 px-2 py-0.5 font-mono text-[11px] transition hover:border-accent/50 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent',
                    c.state === 'running' ? 'text-accent' : 'text-muted',
                  )}
                >
                  {pt.public}:{pt.private}
                  <ExternalLink className="size-3" aria-hidden />
                </a>
              ),
            )}
            {c.portMap.length > 3 && (
              <span className="font-mono text-[11px] text-subtle">+{c.portMap.length - 3}</span>
            )}
          </div>
        ) : (
          <span className="font-mono text-xs text-subtle">
            {c.ports.slice(0, 3).join(', ') || '—'}
            {c.ports.length > 3 ? ` +${c.ports.length - 3}` : ''}
          </span>
        ),
    },
    {
      key: 'act',
      header: '',
      align: 'right',
      className: 'w-px whitespace-nowrap',
      cell: (c) => renderActions(c),
    },
  ];

  if (error && !data) return <ErrorState error={error} onRetry={refresh} />;
  const running = data?.filter((c) => c.state === 'running').length ?? 0;
  const updates = data?.filter((c) => c.updateAvailable).length ?? 0;

  return (
    <>
      <PageHeader
        title="Docker"
        description={
          data
            ? `${running} running · ${data.length - running} stopped${
                updates ? ` · ${updates} ${updates === 1 ? 'update' : 'updates'} available` : ''
              }`
            : 'Loading containers…'
        }
        actions={
          tab === 'containers' ? (
            <>
              <Segmented
                label="View"
                value={view}
                onChange={setView}
                options={[
                  { value: 'list', label: 'List', icon: <List /> },
                  { value: 'grid', label: 'Grid', icon: <LayoutGrid /> },
                ]}
              />
              {operator && (
                <Button
                  icon={<RefreshCw />}
                  loading={checking}
                  onClick={() => void checkUpdates()}
                >
                  Check for updates
                </Button>
              )}
              {updates > 0 && (
                <Button
                  variant="primary"
                  icon={<Download />}
                  disabled={!operator || Object.keys(pending).length > 0}
                  onClick={() => void updateAll()}
                >
                  Update all ({updates})
                </Button>
              )}
              {admin && (
                <Button variant="primary" icon={<Plus />} onClick={() => setCreateOpen(true)}>
                  Create container
                </Button>
              )}
            </>
          ) : undefined
        }
      />

      <Tabs
        label="Docker sections"
        value={tab}
        onChange={setTab}
        idPrefix="docker"
        panelId="docker-panel"
        items={[
          { id: 'containers', label: 'Containers', icon: <ContainerIcon /> },
          { id: 'activity', label: 'Activity', icon: <Activity /> },
          { id: 'settings', label: 'Settings', icon: <Settings /> },
        ]}
      />

      <div id="docker-panel" role="tabpanel" aria-labelledby={`docker-${tab}`} className="mt-5">
        {tab === 'containers' &&
          (view === 'list' ? (
            <DataTable
              label="containers"
              rows={data}
              columns={columns}
              rowKey={(c) => c.id}
              search={(c) => `${c.name} ${c.image} ${c.network} ${c.ports.join(' ')}`}
              searchPlaceholder="Search containers…  ( / )"
              query={q}
              onQueryChange={setQ}
              filters={filters}
              initialSort={{ key: 'name', dir: 'asc' }}
              onRowClick={(c) => setDetailId(c.id)}
              mobileCard={(c) => (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                  <div className="flex min-w-[9rem] flex-1 items-center gap-3">
                    {renderAvatar(c)}
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-medium">{c.name}</p>
                      <p className="truncate text-xs text-subtle">{c.status}</p>
                    </div>
                  </div>
                  <div className="ml-auto">{renderActions(c, { wrap: true })}</div>
                </div>
              )}
            />
          ) : (
            <div className="stagger grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
              {!data
                ? Array.from({ length: 8 }, (_, i) => (
                    <Skeleton key={i} className="h-40 rounded-[20px]" />
                  ))
                : data
                    .filter(
                      (c) => !q || `${c.name} ${c.image}`.toLowerCase().includes(q.toLowerCase()),
                    )
                    .map((c) => (
                      <Card
                        key={c.id}
                        hover
                        as="article"
                        className="cursor-pointer"
                        onClick={(e) => {
                          if ((e.target as HTMLElement).closest('button, a')) return;
                          setDetailId(c.id);
                        }}
                      >
                        <div className="flex items-start gap-3">
                          {renderAvatar(c)}
                          <div className="min-w-0 flex-1">
                            <button
                              type="button"
                              onClick={() => setDetailId(c.id)}
                              className="block max-w-full truncate text-left font-medium hover:text-accent hover:underline"
                            >
                              {c.name}
                            </button>
                            <p className="truncate text-xs text-subtle">{c.image}</p>
                          </div>
                          <StatusBadge status={c.state} />
                        </div>
                        {c.cpuHistory.length > 1 ? (
                          <div className="mt-4">
                            <Sparkline
                              data={c.cpuHistory}
                              height={36}
                              label={`${c.name} CPU trend`}
                            />
                          </div>
                        ) : (
                          <p className="mt-4 text-xs text-subtle">{c.status}</p>
                        )}
                        <div className="mt-3 flex items-center justify-between gap-2 text-xs text-muted">
                          <span className="truncate tabular">
                            {c.state === 'running' && hasStats
                              ? `${c.cpu.toFixed(1)}% · ${bytes(c.memBytes, 0, false)}`
                              : c.network}
                          </span>
                          {renderActions(c, { wrap: true })}
                        </div>
                      </Card>
                    ))}
            </div>
          ))}
        {tab === 'activity' && <ActivityTab />}
        {tab === 'settings' && (
          <DockerSettingsTab
            initialSection={tabParam === 'autoupdate' ? 'automations' : undefined}
          />
        )}
      </div>

      <Modal
        open={Boolean(detail)}
        onClose={() => setDetailId(null)}
        size="lg"
        icon={<ContainerIcon />}
        title={detail?.name ?? ''}
        description={detail ? `${detail.image}:${detail.tag}` : undefined}
        footer={
          detail && (
            <>
              {webUiUrl(detail, hostIp) && detail.state === 'running' && (
                <a
                  className="btn btn-sm"
                  href={webUiUrl(detail, hostIp)!}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <Globe />
                  Open web UI
                </a>
              )}
              {renderActions(detail, { inModal: true })}
            </>
          )
        }
      >
        {detail && <ContainerDetail key={detail.id} c={detail} hostIp={hostIp} />}
      </Modal>

      <Modal
        open={Boolean(consoleFor)}
        onClose={() => setConsoleFor(null)}
        size="xl"
        icon={<Terminal />}
        title={`Console · ${consoleFor?.name ?? ''}`}
        description="A shell inside the container. Closing this ends the session."
      >
        {consoleFor && (
          <Suspense fallback={<Skeleton className="h-80" />}>
            <TerminalConsole
              wsPath={`/api/docker/exec?ticket=${encodeURIComponent(consoleFor.ticket)}`}
              onResize={(w, h) =>
                void api.containerExecResize(consoleFor.execId, w, h).catch(() => {})
              }
              sessionLabel="Container shell"
              ariaLabel={`Container shell for ${consoleFor.name}`}
              className="h-[58vh]"
            />
          </Suspense>
        )}
      </Modal>

      <CreateContainerModal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreated={async () => {
          await refresh();
        }}
      />
    </>
  );
}

function ContainerDetail({ c, hostIp }: { c: Container; hostIp: string | null }) {
  const [tab, setTab] = useState<'overview' | 'logs' | 'inspect'>('overview');
  const [logs, setLogs] = useState<{ ts: string | null; line: string }[] | null>(null);
  const [logErr, setLogErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [inspect, setInspect] = useState<ContainerInspect | null | undefined>(undefined);
  const [inspectErr, setInspectErr] = useState<string | null>(null);

  const loadLogs = async () => {
    setLoading(true);
    setLogErr(null);
    try {
      setLogs(await api.containerLogs(c.id, 400));
    } catch (e) {
      setLogErr((e as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const loadInspect = async () => {
    setInspect(undefined);
    setInspectErr(null);
    try {
      setInspect(await api.containerInspect(c.id));
    } catch (e) {
      setInspect(null);
      setInspectErr((e as Error).message);
    }
  };

  useEffect(() => {
    if (tab === 'logs' && !logs) void loadLogs();
  }, [tab]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (tab === 'inspect' && inspect === undefined) void loadInspect();
  }, [tab]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="space-y-5">
      <Tabs
        compact
        label="Container details"
        idPrefix="ctab"
        panelId="ctab-panel"
        value={tab}
        onChange={setTab}
        items={[
          { id: 'overview', label: 'Overview' },
          { id: 'logs', label: 'Logs', icon: <FileText /> },
          { id: 'inspect', label: 'Inspect' },
        ]}
      />
      <div id="ctab-panel" role="tabpanel" aria-labelledby={`ctab-${tab}`} className="space-y-5">
      {tab === 'overview' ? (
        <>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {(
              [
                ['Status', <StatusBadge key="s" status={c.state} />],
                ['Autostart', c.autoStart === null ? '—' : c.autoStart ? 'On' : 'Off'],
                ['Network', c.network],
                ['Created', c.createdAt ? dateTime(c.createdAt) : '—'],
              ] as const
            ).map(([k, v]) => (
              <div key={k} className="rounded-xl border border-line bg-surface-2 p-3">
                <p className="text-[11px] text-subtle">{k}</p>
                <div className="mt-1 truncate text-sm font-medium">{v}</div>
              </div>
            ))}
          </div>
          {c.cpuHistory.length > 1 && (
            <div>
              <div className="mb-2 flex justify-between text-sm">
                <span className="text-muted">CPU</span>
                <span className="tabular">{c.cpu.toFixed(1)}%</span>
              </div>
              <Sparkline data={c.cpuHistory} height={64} label="CPU trend" />
            </div>
          )}
          {c.memLimit > 0 && c.state === 'running' && (
            <div>
              <div className="mb-2 flex justify-between text-sm">
                <span className="text-muted">Memory</span>
                <span className="tabular">
                  {bytes(c.memBytes, 0, false)} / {bytes(c.memLimit, 0, false)}
                </span>
              </div>
              <Meter value={c.memBytes} max={c.memLimit} label="Memory used" />
            </div>
          )}
          <div>
            <p className="mb-2 text-sm text-muted">Ports</p>
            <div className="flex flex-wrap gap-2">
              {c.portMap.length > 0 ? (
                c.portMap.map((pt) =>
                  pt.type === 'udp' ? (
                    <Badge key={`${pt.public}:${pt.private}/udp`} icon={<Box />}>
                      <span className="font-mono">
                        {pt.public}:{pt.private}/udp
                      </span>
                    </Badge>
                  ) : (
                    <a
                      key={`${pt.public}:${pt.private}/${pt.type ?? 'tcp'}`}
                      href={portUrl(pt, hostIp, c)}
                      target="_blank"
                      rel="noopener noreferrer"
                      title={portUrl(pt, hostIp, c)}
                      className="inline-flex items-center gap-1.5 rounded-full border border-line bg-surface-2 px-3 py-1 font-mono text-xs text-accent transition hover:border-accent/50 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                    >
                      <Box className="size-3.5" aria-hidden />
                      {pt.public}:{pt.private}
                      <ExternalLink className="size-3" aria-hidden />
                    </a>
                  ),
                )
              ) : c.ports.length ? (
                c.ports.map((p) => (
                  <Badge key={p} icon={<Box />}>
                    <span className="font-mono">{p}</span>
                  </Badge>
                ))
              ) : (
                <span className="text-sm text-subtle">None published</span>
              )}
            </div>
          </div>
        </>
      ) : tab === 'logs' ? (
        <div>
          <div className="mb-2 flex items-center justify-between text-xs text-subtle">
            <span>Last {logs?.length ?? 0} lines</span>
            <Button
              size="sm"
              variant="ghost"
              icon={<RefreshCw />}
              loading={loading}
              onClick={() => void loadLogs()}
            >
              Refresh
            </Button>
          </div>
          {logErr ? (
            <p
              className="rounded-xl border border-danger/30 bg-danger/5 p-3 text-sm text-muted"
              role="alert"
            >
              {logErr}
            </p>
          ) : !logs ? (
            <Skeleton className="h-64" />
          ) : (
            <pre
              className="max-h-[50vh] overflow-auto rounded-xl border border-line bg-bg p-3 font-mono text-[12px] leading-relaxed text-ink/90"
              role="log"
              tabIndex={0}
              aria-label="Container log output"
            >
              {logs.length
                ? logs.map((l, i) => (
                    <div key={i}>
                      <span className="text-subtle">{l.ts ? l.ts.slice(11, 19) : ''} </span>
                      {l.line}
                    </div>
                  ))
                : 'No output yet.'}
            </pre>
          )}
        </div>
      ) : inspect === undefined ? (
        <Skeleton className="h-64" />
      ) : inspect === null ? (
        <p
          className="rounded-xl border border-danger/30 bg-danger/5 p-3 text-sm text-muted"
          role="alert"
        >
          {inspectErr ?? 'Could not read container config.'}
        </p>
      ) : (
        <div className="space-y-4">
          <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {(
              [
                ['Image', inspect.image],
                ['Command', inspect.cmd?.join(' ')],
                ['Entrypoint', inspect.entrypoint?.join(' ')],
                ['Working dir', inspect.workingDir],
                ['User', inspect.user],
                ['Restart policy', inspect.restartPolicy],
                ['Network mode', inspect.networkMode],
                ['Log driver', inspect.logDriver],
                ['Created', inspect.created ? dateTime(inspect.created) : '—'],
              ] as const
            )
              .filter(([, v]) => v)
              .map(([k, v]) => (
                <div key={k} className="rounded-xl border border-line bg-surface-2 p-3">
                  <dt className="text-[11px] text-subtle">{k}</dt>
                  <dd className="mt-1 break-all font-mono text-xs text-ink/90">{v}</dd>
                </div>
              ))}
          </dl>
          <div className="flex flex-wrap items-center gap-2">
            {inspect.privileged && (
              <Badge tone="warn" icon={<Box />}>
                Privileged
              </Badge>
            )}
            <Badge tone="muted">
              Memory: {inspect.memory ? bytes(inspect.memory, 0, false) : 'unlimited'}
            </Badge>
            <Badge tone="muted">CPUs: {inspect.cpus || 'unlimited'}</Badge>
          </div>
          {(inspect.env.length > 0 ||
            inspect.binds.length > 0 ||
            Object.keys(inspect.labels).length > 0) && (
            <div className="space-y-3">
              {inspect.env.length > 0 && (
                <div>
                  <div className="mb-1 flex items-center justify-between gap-2">
                    <p className="text-sm text-muted">Environment</p>
                    {inspect.envRedacted && (
                      <span className="text-[11px] text-subtle">
                        Sensitive values redacted (admin required)
                      </span>
                    )}
                  </div>
                  <pre
                    tabIndex={0}
                    role="region"
                    aria-label="Container environment variables"
                    className="max-h-40 overflow-auto rounded-xl border border-line bg-bg p-3 font-mono text-[12px] leading-relaxed"
                  >
                    {inspect.env.join('\n')}
                  </pre>
                </div>
              )}
              {inspect.binds.length > 0 && (
                <div>
                  <p className="mb-1 text-sm text-muted">Mounts</p>
                  <pre
                    tabIndex={0}
                    role="region"
                    aria-label="Container bind mounts"
                    className="max-h-40 overflow-auto rounded-xl border border-line bg-bg p-3 font-mono text-[12px] leading-relaxed"
                  >
                    {inspect.binds.join('\n')}
                  </pre>
                </div>
              )}
              {Object.keys(inspect.labels).length > 0 && (
                <div>
                  <p className="mb-1 text-sm text-muted">Labels</p>
                  <pre
                    tabIndex={0}
                    role="region"
                    aria-label="Container labels"
                    className="max-h-40 overflow-auto rounded-xl border border-line bg-bg p-3 font-mono text-[12px] leading-relaxed"
                  >
                    {Object.entries(inspect.labels)
                      .map(([k, v]) => `${k}=${v}`)
                      .join('\n')}
                  </pre>
                </div>
              )}
            </div>
          )}
          {(inspect.networks.length > 0 || inspect.ports.length > 0) && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {inspect.networks.length > 0 && (
                <div>
                  <p className="mb-1 text-sm text-muted">Networks</p>
                  <div className="flex flex-wrap gap-2">
                    {inspect.networks.map((net) => (
                      <Badge key={net.name} icon={<Link2 />}>
                        <span className="font-mono">
                          {net.name}
                          {net.ip ? ` · ${net.ip}` : ''}
                        </span>
                      </Badge>
                    ))}
                  </div>
                </div>
              )}
              {inspect.ports.length > 0 && (
                <div>
                  <p className="mb-1 text-sm text-muted">Port bindings</p>
                  <div className="flex flex-wrap gap-2">
                    {inspect.ports.map((p, i) => (
                      <Badge key={i} icon={<Box />}>
                        <span className="font-mono">
                          {p.hostPort ?? '?'} → {p.containerPort}
                        </span>
                      </Badge>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}
      </div>
    </div>
  );
}

const EVENT_ICON: Record<string, ReactNode> = {
  container: <ContainerIcon />,
  image: <Download />,
  network: <Globe />,
  volume: <Box />,
  daemon: <RefreshCw />,
};

function ActivityTab() {
  const { data, error, refresh } = useResource(
    'docker-activity',
    () => api.dockerActivity(150),
    { interval: 15_000 },
  );
  if (error && !data) return <ErrorState error={error} onRetry={refresh} />;
  if (!data) {
    return (
      <Card>
        <div className="p-6">
          <Skeleton className="h-40" />
        </div>
      </Card>
    );
  }
  return (
    <Card className="!p-0">
      <div className="flex items-center justify-between border-b border-line px-5 py-3">
        <p className="text-sm text-muted">
          Recent Docker events — newest first. The feed keeps the last few hundred events.
        </p>
        <Button size="sm" variant="ghost" icon={<RefreshCw />} onClick={() => void refresh()}>
          Refresh
        </Button>
      </div>
      {data.length === 0 ? (
        <p className="px-5 py-8 text-center text-sm text-subtle">
          No events yet. Start, stop or update a container and it will show up here.
        </p>
      ) : (
        <ul className="divide-y divide-line">
          {data.map((ev, i) => (
            <li key={`${ev.time}-${i}`} className="flex items-center gap-3 px-5 py-2.5 text-sm">
              <span
                className="grid size-8 flex-none place-items-center rounded-lg border border-line bg-surface-2 text-muted"
                aria-hidden
              >
                {EVENT_ICON[ev.type] ?? <Activity />}
              </span>
              <div className="min-w-0 flex-1">
                <p className="truncate">
                  <span className="font-medium">{ev.name}</span>{' '}
                  <span className="text-muted">— {ev.action}</span>
                </p>
                {ev.detail && <p className="truncate text-xs text-subtle">{ev.detail}</p>}
              </div>
              <span className="flex-none text-xs tabular text-subtle" title={dateTime(ev.time)}>
                {ago(ev.time)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

type PortRow = { host: string; container: string; proto: 'tcp' | 'udp' };
type EnvRow = { key: string; value: string };

function CreateContainerModal({
  open,
  onClose,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: () => Promise<void>;
}) {
  const toast = useToast();
  const [name, setName] = useState('');
  const [image, setImage] = useState('');
  const [ports, setPorts] = useState<PortRow[]>([]);
  const [env, setEnv] = useState<EnvRow[]>([]);
  const [binds, setBinds] = useState<string[]>([]);
  const [network, setNetwork] = useState('bridge');
  const [restart, setRestart] =
    useState<NonNullable<CreateContainerInput['restart']>>('unless-stopped');
  const [privileged, setPrivileged] = useState(false);
  const [start, setStart] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const { data: networks } = useResource('networks', api.networks, { enabled: open });

  const close = () => {
    onClose();
    setName('');
    setImage('');
    setPorts([]);
    setEnv([]);
    setBinds([]);
    setNetwork('bridge');
    setRestart('unless-stopped');
    setPrivileged(false);
    setStart(true);
    setErr(null);
  };

  const submit = async () => {
    if (!image.trim()) {
      setErr('An image is required.');
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      const res = await api.containerCreate({
        name: name.trim() || undefined,
        image: image.trim(),
        env: env.filter((e) => e.key.trim()),
        ports: ports
          .filter((p) => p.container.trim())
          .map((p) => ({
            host: p.host.trim() || undefined,
            container: p.container.trim(),
            proto: p.proto,
          })),
        binds: binds.map((b) => b.trim()).filter(Boolean),
        network: network || undefined,
        restart,
        privileged,
        start,
      });
      if (res.warnings?.length) toast.warning('Created with warnings', res.warnings.join(' · '));
      else toast.success('Container created', `${name || image}${start ? ' and started' : ''}.`);
      close();
      await onCreated();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={close}
      title="Create container"
      description="Pulls the image if it isn’t on the host yet."
      icon={<Plus />}
      size="lg"
      footer={
        <>
          <Button onClick={close}>Cancel</Button>
          <Button variant="primary" type="submit" form="create-container-form" loading={busy}>
            Create{start ? ' & start' : ''}
          </Button>
        </>
      }
    >
      <form
        id="create-container-form"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
        noValidate
        className="space-y-4"
      >
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field
            label="Image"
            hint="e.g. nginx:latest or ghcr.io/org/app"
            error={err ?? undefined}
          >
            <input
              className="input"
              value={image}
              onChange={(e) => setImage(e.target.value)}
              placeholder="nginx:latest"
              autoFocus
            />
          </Field>
          <Field label="Name" optional hint="Docker will generate one if left empty.">
            <input
              className="input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="my-nginx"
            />
          </Field>
        </div>

        <div>
          <div className="mb-2 flex items-center justify-between">
            <p className="field-label mb-0">Ports</p>
            <Button
              size="sm"
              variant="ghost"
              icon={<Plus />}
              onClick={() => setPorts([...ports, { host: '', container: '', proto: 'tcp' }])}
            >
              Add port
            </Button>
          </div>
          {ports.length === 0 ? (
            <p className="text-xs text-subtle">No published ports.</p>
          ) : (
            <div className="space-y-2">
              {ports.map((p, i) => (
                <div key={i} className="flex items-center gap-2">
                  <input
                    id={`cc-host-port-${i}`}
                    name={`hostPort-${i}`}
                    className="input w-28"
                    inputMode="numeric"
                    value={p.host}
                    onChange={(e) =>
                      setPorts(ports.map((r, j) => (j === i ? { ...r, host: e.target.value } : r)))
                    }
                    placeholder="Host"
                    aria-label={`Host port ${i + 1}`}
                  />
                  <span className="text-subtle" aria-hidden>→</span>
                  <input
                    id={`cc-ctr-port-${i}`}
                    name={`containerPort-${i}`}
                    className="input w-28"
                    inputMode="numeric"
                    value={p.container}
                    onChange={(e) =>
                      setPorts(
                        ports.map((r, j) => (j === i ? { ...r, container: e.target.value } : r)),
                      )
                    }
                    placeholder="Container"
                    aria-label={`Container port ${i + 1}`}
                  />
                  <select
                    id={`cc-proto-${i}`}
                    name={`proto-${i}`}
                    className="input w-24"
                    value={p.proto}
                    onChange={(e) =>
                      setPorts(
                        ports.map((r, j) =>
                          j === i ? { ...r, proto: e.target.value as 'tcp' | 'udp' } : r,
                        ),
                      )
                    }
                    aria-label={`Protocol ${i + 1}`}
                  >
                    <option value="tcp">tcp</option>
                    <option value="udp">udp</option>
                  </select>
                  <Button
                    size="sm"
                    variant="ghost"
                    iconOnly
                    icon={<Trash2 />}
                    onClick={() => setPorts(ports.filter((_, j) => j !== i))}
                  >
                    Remove port {i + 1}
                  </Button>
                </div>
              ))}
            </div>
          )}
        </div>

        <div>
          <div className="mb-2 flex items-center justify-between">
            <p className="field-label mb-0">Environment</p>
            <Button
              size="sm"
              variant="ghost"
              icon={<Plus />}
              onClick={() => setEnv([...env, { key: '', value: '' }])}
            >
              Add variable
            </Button>
          </div>
          {env.length === 0 ? (
            <p className="text-xs text-subtle">No environment variables.</p>
          ) : (
            <div className="space-y-2">
              {env.map((row, i) => (
                <div key={i} className="flex items-center gap-2">
                  <input
                    id={`cc-env-k-${i}`}
                    name={`envKey-${i}`}
                    className="input flex-1"
                    value={row.key}
                    onChange={(e) =>
                      setEnv(env.map((r, j) => (j === i ? { ...r, key: e.target.value } : r)))
                    }
                    placeholder="KEY"
                    aria-label={`Variable name ${i + 1}`}
                  />
                  <input
                    id={`cc-env-v-${i}`}
                    name={`envVal-${i}`}
                    className="input flex-1"
                    value={row.value}
                    onChange={(e) =>
                      setEnv(env.map((r, j) => (j === i ? { ...r, value: e.target.value } : r)))
                    }
                    placeholder="value"
                    aria-label={`Variable value ${i + 1}`}
                  />
                  <Button
                    size="sm"
                    variant="ghost"
                    iconOnly
                    icon={<Trash2 />}
                    onClick={() => setEnv(env.filter((_, j) => j !== i))}
                  >
                    Remove variable {i + 1}
                  </Button>
                </div>
              ))}
            </div>
          )}
        </div>

        <div>
          <div className="mb-2 flex items-center justify-between">
            <p className="field-label mb-0">Mounts</p>
            <Button
              size="sm"
              variant="ghost"
              icon={<Plus />}
              onClick={() => setBinds([...binds, ''])}
            >
              Add mount
            </Button>
          </div>
          {binds.length === 0 ? (
            <p className="text-xs text-subtle">No bind mounts. e.g. /mnt/user/appdata/app:/config</p>
          ) : (
            <div className="space-y-2">
              {binds.map((b, i) => (
                <div key={i} className="flex items-center gap-2">
                  <input
                    id={`cc-bind-${i}`}
                    name={`bind-${i}`}
                    className="input flex-1 font-mono text-xs"
                    value={b}
                    onChange={(e) =>
                      setBinds(binds.map((r, j) => (j === i ? e.target.value : r)))
                    }
                    placeholder="/host/path:/container/path"
                    aria-label={`Mount ${i + 1}`}
                  />
                  <Button
                    size="sm"
                    variant="ghost"
                    iconOnly
                    icon={<Trash2 />}
                    onClick={() => setBinds(binds.filter((_, j) => j !== i))}
                  >
                    Remove mount {i + 1}
                  </Button>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Network" optional>
            <select
              className="input"
              value={network}
              onChange={(e) => setNetwork(e.target.value)}
            >
              <option value="bridge">bridge</option>
              <option value="host">host</option>
              <option value="none">none</option>
              {(networks ?? [])
                .filter((n) => !['bridge', 'host', 'none'].includes(n.name))
                .map((n) => (
                  <option key={n.id} value={n.name}>
                    {n.name}
                  </option>
                ))}
            </select>
          </Field>
          <Field label="Restart policy" optional>
            <select
              className="input"
              value={restart}
              onChange={(e) =>
                setRestart(e.target.value as NonNullable<CreateContainerInput['restart']>)
              }
            >
              {(['unless-stopped', 'always', 'on-failure', 'no'] as const).map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          </Field>
        </div>

        <div className="space-y-3 rounded-xl border border-line bg-surface-2 p-3">
          <Switch checked={start} onChange={setStart} label="Start after creating" />
          <Switch
            checked={privileged}
            onChange={setPrivileged}
            label="Privileged"
            description="Grants the container almost all host devices — only for trusted images."
          />
        </div>
      </form>
    </Modal>
  );
}
