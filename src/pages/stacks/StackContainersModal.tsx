import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { api, type Container, type ContainerInspect, type Stack } from '@/api';
import { useResource } from '@/hooks/useResource';
import { bytes, cn, dateTime } from '@/lib/format';
import { portUrl, useHostIp } from '@/lib/webui';
import { Modal } from '@/components/ui/Modal';
import { Badge, StatusBadge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Skeleton } from '@/components/ui/Skeleton';
import { useToast } from '@/components/ui/Toast';
import { useConfirm } from '@/components/ui/Confirm';
import {
  Boxes,
  Container as ContainerIcon,
  ExternalLink,
  FileCode,
  FileText,
  Info,
  Pause,
  Play,
  RefreshCw,
  RotateCw,
  Search,
  Square,
  Terminal,
  Trash2,
  TriangleAlert,
} from '@/components/icons';

const TerminalConsole = lazy(() =>
  import('@/components/TerminalConsole').then((m) => ({ default: m.TerminalConsole })),
);

type BulkAction = 'start' | 'stop' | 'restart' | 'pause' | 'unpause';

function containerStateBadge(c: Container) {
  if (c.state === 'running' && c.health === 'healthy') {
    return <Badge tone="ok">healthy</Badge>;
  }
  if (c.state === 'running' && c.health === 'unhealthy') {
    return <Badge tone="danger">unhealthy</Badge>;
  }
  if (c.state === 'running' && c.health === 'starting') {
    return <Badge tone="info">starting</Badge>;
  }
  return <StatusBadge status={c.state} label={c.state} />;
}

export function StackContainersModal({
  stack,
  operator,
  admin,
  onClose,
  onOpenCompose,
  onChanged,
}: {
  stack: Stack | null;
  operator: boolean;
  admin: boolean;
  onClose: () => void;
  onOpenCompose: (stackId: string) => void;
  onChanged: () => Promise<void>;
}) {
  const toast = useToast();
  const confirm = useConfirm();
  const hostIp = useHostIp();
  const open = Boolean(stack);

  const containersRes = useResource('containers', api.containersWithStats, {
    interval: 8000,
    enabled: open,
    priority: 1,
  });

  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState<string | null>(null);
  const [logsFor, setLogsFor] = useState<Container | null>(null);
  const [inspectFor, setInspectFor] = useState<Container | null>(null);
  const [consoleFor, setConsoleFor] = useState<{
    name: string;
    execId: string;
    ticket: string;
  } | null>(null);

  useEffect(() => {
    setSearch('');
    setSelected(new Set());
    setLogsFor(null);
    setInspectFor(null);
    setConsoleFor(null);
  }, [stack?.id]);

  const stackContainers = useMemo(() => {
    if (!stack) return [];
    const list = containersRes.data ?? [];
    const byProject = list.filter(
      (c) => c.labels?.['com.docker.compose.project'] === stack.id,
    );
    const matched =
      byProject.length > 0
        ? byProject
        : (() => {
            const ids = new Set(stack.containers.map((x) => x.id));
            const names = new Set(stack.containers.map((x) => x.name));
            return list.filter((c) => ids.has(c.id.slice(0, 12)) || names.has(c.name));
          })();
    return matched.toSorted((a, b) => a.name.localeCompare(b.name));
  }, [stack, containersRes.data]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return stackContainers;
    return stackContainers.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        `${c.image}:${c.tag}`.toLowerCase().includes(q) ||
        (c.ip ?? '').includes(q) ||
        c.state.toLowerCase().includes(q),
    );
  }, [stackContainers, search]);

  // Prune vanished containers from selection
  useEffect(() => {
    const alive = new Set(stackContainers.map((c) => c.id));
    setSelected((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (alive.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [stackContainers]);

  const selectedContainers = useMemo(
    () => stackContainers.filter((c) => selected.has(c.id)),
    [stackContainers, selected],
  );

  const toggleOne = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const allFilteredSelected =
    filtered.length > 0 && filtered.every((c) => selected.has(c.id));

  const runBulkAction = async (action: BulkAction, targets = selectedContainers) => {
    if (targets.length === 0) return;
    setBusy(action);
    const labelMap: Record<BulkAction, [string, string]> = {
      start: ['Starting', 'started'],
      stop: ['Stopping', 'stopped'],
      restart: ['Restarting', 'restarted'],
      pause: ['Pausing', 'paused'],
      unpause: ['Resuming', 'resumed'],
    };
    const [ing, ed] = labelMap[action];
    const desc = targets.length === 1 ? targets[0].name : `${targets.length} containers`;
    try {
      await toast.promise(
        Promise.all(targets.map((c) => api.containerAction(c.id, action))),
        {
          loading: `${ing} ${desc}…`,
          success: `${desc} ${ed}`,
          error: `Could not ${action} ${desc}`,
        },
      );
      await Promise.all([containersRes.refresh(), onChanged()]);
    } catch {
      // Toast displayed
    } finally {
      setBusy(null);
    }
  };

  const removeSelected = async () => {
    if (selectedContainers.length === 0) return;
    const names = selectedContainers.map((c) => c.name);
    const anyRunning = selectedContainers.some((c) => c.state === 'running');
    const ok = await confirm({
      title:
        names.length === 1
          ? `Remove container ${names[0]}?`
          : `Remove ${names.length} containers?`,
      body: anyRunning
        ? `Running containers (${names.join(', ')}) will be force-stopped and removed. Volumes and bind mounts are kept.`
        : `Containers (${names.join(', ')}) will be removed permanently. Volumes and bind mounts are kept.`,
      confirmText: anyRunning ? 'Force remove' : 'Remove',
      tone: 'danger',
      icon: <Trash2 />,
    });
    if (!ok) return;
    setBusy('remove');
    try {
      await toast.promise(
        Promise.all(
          selectedContainers.map((c) => api.containerDelete(c.id, c.state === 'running')),
        ),
        {
          loading: `Removing ${names.length === 1 ? names[0] : `${names.length} containers`}…`,
          success: `Removed ${names.length === 1 ? names[0] : `${names.length} containers`}`,
          error: 'Could not remove container(s)',
        },
      );
      setSelected(new Set());
      await Promise.all([containersRes.refresh(), onChanged()]);
    } catch {
      // Toast displayed
    } finally {
      setBusy(null);
    }
  };

  const openConsole = async (c: Container) => {
    if (c.state !== 'running') return;
    try {
      const { execId, ticket } = await api.containerExec(c.id);
      setConsoleFor({ name: c.name, execId, ticket });
    } catch (e) {
      toast.error(`Couldn’t open console for ${c.name}`, (e as Error).message);
    }
  };

  const isExternal = stack?.source.type === 'external';
  const runningCount = stackContainers.filter((c) => c.state === 'running').length;

  return (
    <>
      <Modal
        open={open}
        onClose={onClose}
        size="2xl"
        icon={<Boxes />}
        title={stack?.name ?? 'Stack details'}
        description={
          stack &&
          `${runningCount} of ${stackContainers.length || stack.services} running · ${
            isExternal
              ? stack.source.path
                ? `External · ${stack.source.path}`
                : 'External compose stack'
              : stack.source.type === 'git'
                ? stack.source.url ?? 'Git stack'
                : 'Local compose stack'
          }`
        }
        footer={
          stack && (
            <>
              <Button
                icon={<FileCode />}
                onClick={() => {
                  const id = stack.id;
                  onClose();
                  onOpenCompose(id);
                }}
              >
                {isExternal ? 'View compose' : 'Edit compose'}
              </Button>
              <div className="flex-1" />
              <Button onClick={onClose}>Close</Button>
            </>
          )
        }
      >
        {stack && (
          <div className="space-y-4">
            {isExternal && (
              <p className="flex items-start gap-2.5 rounded-xl border border-warn/35 bg-warn/5 px-3.5 py-2.5 text-xs text-muted">
                <TriangleAlert className="mt-0.5 size-4 flex-none text-warn" aria-hidden />
                <span>
                  This stack was created outside Halo — compose editing is limited, while container
                  actions below work directly.
                </span>
              </p>
            )}

            {/* Portainer-style Containers Header & Bulk Action Bar */}
            <div className="flex flex-col gap-3 rounded-2xl border border-line bg-surface-2/60 p-3 lg:flex-row lg:items-center">
              <div className="relative min-w-[200px] flex-1">
                <Search
                  className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-subtle"
                  aria-hidden
                />
                <input
                  type="search"
                  className="input !h-9 !pl-9 text-sm"
                  placeholder="Search containers…"
                  aria-label="Search stack containers"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>

              {operator && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    size="sm"
                    icon={<Play />}
                    loading={busy === 'start'}
                    disabled={selectedContainers.length === 0 || Boolean(busy)}
                    onClick={() => void runBulkAction('start')}
                  >
                    Start
                  </Button>
                  <Button
                    size="sm"
                    icon={<Square />}
                    loading={busy === 'stop'}
                    disabled={selectedContainers.length === 0 || Boolean(busy)}
                    onClick={() => void runBulkAction('stop')}
                  >
                    Stop
                  </Button>
                  <Button
                    size="sm"
                    icon={<RotateCw />}
                    loading={busy === 'restart'}
                    disabled={selectedContainers.length === 0 || Boolean(busy)}
                    onClick={() => void runBulkAction('restart')}
                  >
                    Restart
                  </Button>
                  <Button
                    size="sm"
                    icon={<Pause />}
                    loading={busy === 'pause'}
                    disabled={selectedContainers.length === 0 || Boolean(busy)}
                    onClick={() => void runBulkAction('pause')}
                  >
                    Pause
                  </Button>
                  <Button
                    size="sm"
                    icon={<Play />}
                    loading={busy === 'unpause'}
                    disabled={selectedContainers.length === 0 || Boolean(busy)}
                    onClick={() => void runBulkAction('unpause')}
                  >
                    Resume
                  </Button>
                  {admin && (
                    <Button
                      size="sm"
                      variant="danger"
                      icon={<Trash2 />}
                      loading={busy === 'remove'}
                      disabled={selectedContainers.length === 0 || Boolean(busy)}
                      onClick={() => void removeSelected()}
                    >
                      Remove
                    </Button>
                  )}
                </div>
              )}
            </div>

            {!containersRes.data ? (
              <div className="space-y-2">
                {Array.from({ length: 4 }, (_, i) => (
                  <Skeleton key={i} className="h-11" />
                ))}
              </div>
            ) : filtered.length === 0 ? (
              <p className="rounded-xl border border-dashed border-line p-6 text-center text-sm text-subtle">
                {stackContainers.length === 0
                  ? 'No containers deployed for this stack yet.'
                  : 'No containers match your search.'}
              </p>
            ) : (
              <div
                className="overflow-x-auto rounded-2xl border border-line"
                tabIndex={0}
                role="region"
                aria-label={`Containers in stack ${stack.name}`}
              >
                <table className="w-full min-w-[860px] text-sm">
                  <caption className="sr-only">Containers in stack {stack.name}</caption>
                  <thead>
                    <tr className="border-b border-line bg-surface-2/80 text-left text-[11px] uppercase tracking-wider text-subtle">
                      {operator && (
                        <th scope="col" className="w-10 py-2.5 pl-3.5">
                          <label className="inline-grid size-6 cursor-pointer place-items-center">
                            <input
                              id="stack-ctrs-select-all"
                              name="selectAllContainers"
                              type="checkbox"
                              className="size-4 accent-[var(--accent)]"
                              aria-label="Select all containers in stack"
                              checked={allFilteredSelected}
                              onChange={(e) => {
                                if (e.target.checked) {
                                  setSelected(new Set(filtered.map((c) => c.id)));
                                } else {
                                  setSelected(new Set());
                                }
                              }}
                            />
                          </label>
                        </th>
                      )}
                      <th scope="col" className="px-3 py-2.5">
                        Name
                      </th>
                      <th scope="col" className="px-3 py-2.5">
                        State
                      </th>
                      <th scope="col" className="px-3 py-2.5">
                        Quick Actions
                      </th>
                      <th scope="col" className="px-3 py-2.5">
                        Image
                      </th>
                      <th scope="col" className="px-3 py-2.5">
                        Created
                      </th>
                      <th scope="col" className="px-3 py-2.5">
                        IP Address
                      </th>
                      <th scope="col" className="py-2.5 pl-3 pr-4">
                        Published Ports
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line/60">
                    {filtered.map((c) => (
                      <tr
                        key={c.id}
                        className={cn(
                          'transition hover:bg-surface-2/60',
                          selected.has(c.id) && 'bg-accent/[0.06]',
                        )}
                      >
                        {operator && (
                          <td className="py-2.5 pl-3.5">
                            <label className="inline-grid size-6 cursor-pointer place-items-center">
                              <input
                                id={`stack-ctr-${c.id}`}
                                name={`container-${c.id}`}
                                type="checkbox"
                                className="size-4 accent-[var(--accent)]"
                                aria-label={`Select ${c.name}`}
                                checked={selected.has(c.id)}
                                onChange={() => toggleOne(c.id)}
                              />
                            </label>
                          </td>
                        )}
                        <td className="px-3 py-2.5">
                          <button
                            type="button"
                            onClick={() => setInspectFor(c)}
                            className="text-left font-medium text-accent hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                          >
                            {c.name}
                          </button>
                          {c.state === 'running' && (c.cpu > 0 || c.memBytes > 0) && (
                            <p className="mt-0.5 text-[11px] tabular text-subtle">
                              {c.cpu.toFixed(1)}% CPU · {bytes(c.memBytes, 0, false)}
                            </p>
                          )}
                        </td>
                        <td className="px-3 py-2.5 whitespace-nowrap">
                          {containerStateBadge(c)}
                        </td>
                        <td className="px-3 py-2.5 whitespace-nowrap">
                          <div className="flex items-center gap-0.5">
                            <Button
                              size="sm"
                              variant="ghost"
                              iconOnly
                              icon={<FileText />}
                              title={`Logs for ${c.name}`}
                              onClick={() => setLogsFor(c)}
                            >
                              Logs for {c.name}
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              iconOnly
                              icon={<Info />}
                              title={`Inspect ${c.name}`}
                              onClick={() => setInspectFor(c)}
                            >
                              Inspect {c.name}
                            </Button>
                            {admin && (
                              <Button
                                size="sm"
                                variant="ghost"
                                iconOnly
                                icon={<Terminal />}
                                title={`Console for ${c.name}`}
                                disabled={c.state !== 'running'}
                                onClick={() => void openConsole(c)}
                              >
                                Console for {c.name}
                              </Button>
                            )}
                            {operator && (
                              <Button
                                size="sm"
                                variant="ghost"
                                iconOnly
                                icon={<RotateCw />}
                                title={`Restart ${c.name}`}
                                disabled={Boolean(busy)}
                                onClick={() => void runBulkAction('restart', [c])}
                              >
                                Restart {c.name}
                              </Button>
                            )}
                          </div>
                        </td>
                        <td className="max-w-[260px] px-3 py-2.5">
                          <div className="flex items-center gap-1.5">
                            <span
                              className={cn(
                                'size-2 flex-none rounded-full',
                                c.updateAvailable ? 'bg-warn' : 'bg-ok',
                              )}
                              title={c.updateAvailable ? 'Update available' : 'Up to date'}
                              aria-hidden
                            />
                            <span
                              className="truncate font-mono text-xs text-muted"
                              title={c.tag ? `${c.image}:${c.tag}` : c.image}
                            >
                              {c.tag ? `${c.image}:${c.tag}` : c.image}
                            </span>
                          </div>
                        </td>
                        <td className="px-3 py-2.5 whitespace-nowrap text-xs tabular text-muted">
                          {c.createdAt ? dateTime(c.createdAt) : '—'}
                        </td>
                        <td className="px-3 py-2.5 whitespace-nowrap font-mono text-xs tabular text-muted">
                          {c.ip || '—'}
                        </td>
                        <td className="py-2.5 pl-3 pr-4">
                          {c.portMap.length > 0 ? (
                            <div className="flex flex-wrap gap-1.5">
                              {c.portMap.slice(0, 4).map((pt) =>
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
                                    className="inline-flex items-center gap-1 rounded-lg border border-line bg-surface-2 px-2 py-0.5 font-mono text-[11px] text-accent transition hover:border-accent/50 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                                  >
                                    {pt.public}:{pt.private}
                                    <ExternalLink className="size-3" aria-hidden />
                                  </a>
                                ),
                              )}
                              {c.portMap.length > 4 && (
                                <span className="text-[11px] text-subtle">
                                  +{c.portMap.length - 4}
                                </span>
                              )}
                            </div>
                          ) : (
                            <span className="text-xs text-subtle">—</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </Modal>

      {/* Container Logs Sub-Modal */}
      <ContainerLogsModal container={logsFor} onClose={() => setLogsFor(null)} />

      {/* Container Inspect Sub-Modal */}
      <ContainerInspectModal container={inspectFor} onClose={() => setInspectFor(null)} />

      {/* Interactive Container Console Sub-Modal */}
      <Modal
        open={Boolean(consoleFor)}
        onClose={() => setConsoleFor(null)}
        size="xl"
        icon={<Terminal />}
        title={`Console · ${consoleFor?.name ?? ''}`}
        description="Interactive shell inside the container."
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
    </>
  );
}

function ContainerLogsModal({
  container,
  onClose,
}: {
  container: Container | null;
  onClose: () => void;
}) {
  const [logs, setLogs] = useState<{ ts: string | null; line: string }[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const load = async (id: string) => {
    setLoading(true);
    setErr(null);
    try {
      setLogs(await api.containerLogs(id, 400));
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!container) return;
    setLogs(null);
    void load(container.id);
  }, [container]);

  return (
    <Modal
      open={Boolean(container)}
      onClose={onClose}
      size="xl"
      icon={<FileText />}
      title={container ? `Logs · ${container.name}` : 'Logs'}
      description={container ? (container.tag ? `${container.image}:${container.tag}` : container.image) : undefined}
      footer={
        container && (
          <>
            <Button
              size="sm"
              icon={<RefreshCw className={cn(loading && 'animate-spin')} />}
              loading={loading}
              onClick={() => void load(container.id)}
            >
              Refresh
            </Button>
            <Button onClick={onClose}>Close</Button>
          </>
        )
      }
    >
      {err ? (
        <p
          role="alert"
          className="rounded-xl border border-danger/30 bg-danger/5 p-3 text-sm text-muted"
        >
          {err}
        </p>
      ) : !logs ? (
        <p className="text-sm text-subtle">Loading logs…</p>
      ) : logs.length === 0 ? (
        <p className="text-sm text-subtle">No log output yet.</p>
      ) : (
        <pre
          className="max-h-[60vh] overflow-auto rounded-xl border border-line bg-bg p-3 font-mono text-[11px] leading-relaxed text-ink/90"
          tabIndex={0}
        >
          {logs.map((l, i) => (
            <div key={i} className="whitespace-pre-wrap break-all">
              {l.ts && <span className="mr-2 text-subtle">{l.ts.slice(11, 19)}</span>}
              {l.line}
            </div>
          ))}
        </pre>
      )}
    </Modal>
  );
}

function ContainerInspectModal({
  container,
  onClose,
}: {
  container: Container | null;
  onClose: () => void;
}) {
  const [data, setData] = useState<ContainerInspect | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (!container) return;
    setData(null);
    setErr(null);
    void api
      .containerInspect(container.id)
      .then(setData)
      .catch((e) => setErr((e as Error).message));
  }, [container]);

  return (
    <Modal
      open={Boolean(container)}
      onClose={onClose}
      size="lg"
      icon={<ContainerIcon />}
      title={container ? `Inspect · ${container.name}` : 'Inspect container'}
      description={container ? (container.tag ? `${container.image}:${container.tag}` : container.image) : undefined}
    >
      {err ? (
        <p
          role="alert"
          className="rounded-xl border border-danger/30 bg-danger/5 p-3 text-sm text-muted"
        >
          {err}
        </p>
      ) : !data ? (
        <p className="text-sm text-subtle">Loading container config…</p>
      ) : (
        <div className="space-y-4 text-xs">
          <dl className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
            <div className="rounded-xl border border-line bg-surface-2 p-2.5">
              <dt className="text-[10px] uppercase text-subtle">Status</dt>
              <dd className="mt-1 font-medium">{data.status || container?.state}</dd>
            </div>
            <div className="rounded-xl border border-line bg-surface-2 p-2.5">
              <dt className="text-[10px] uppercase text-subtle">Restart policy</dt>
              <dd className="mt-1 font-medium">{data.restartPolicy || 'no'}</dd>
            </div>
            <div className="rounded-xl border border-line bg-surface-2 p-2.5">
              <dt className="text-[10px] uppercase text-subtle">Network</dt>
              <dd className="mt-1 truncate font-mono">{data.networkMode || 'bridge'}</dd>
            </div>
          </dl>

          {data.networks.length > 0 && (
            <div>
              <p className="mb-1.5 font-semibold text-ink">Networks</p>
              <ul className="space-y-1 font-mono text-muted">
                {data.networks.map((n) => (
                  <li key={n.name} className="rounded-lg border border-line bg-surface-2 px-2.5 py-1.5">
                    {n.name} {n.ip ? `· ${n.ip}` : ''}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {data.binds.length > 0 && (
            <div>
              <p className="mb-1.5 font-semibold text-ink">Mounts ({data.binds.length})</p>
              <ul
                tabIndex={0}
                role="region"
                aria-label="Container mounts"
                className="max-h-40 space-y-1 overflow-y-auto font-mono text-muted"
              >
                {data.binds.map((b, i) => (
                  <li key={i} className="break-all rounded-lg border border-line bg-surface-2 px-2.5 py-1.5">
                    {b}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {data.env.length > 0 && (
            <div>
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <p className="font-semibold text-ink">Environment ({data.env.length})</p>
                {data.envRedacted && (
                  <span className="text-[11px] text-subtle">
                    Sensitive values redacted (admin required)
                  </span>
                )}
              </div>
              <ul
                tabIndex={0}
                role="region"
                aria-label="Container environment variables"
                className="max-h-48 space-y-1 overflow-y-auto font-mono text-muted"
              >
                {data.env.map((e, i) => (
                  <li key={i} className="break-all rounded-lg border border-line bg-surface-2 px-2.5 py-1">
                    {e}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
