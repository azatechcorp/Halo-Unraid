import { useMemo, useState } from 'react';
import { api } from '@/api';
import { useResource } from '@/hooks/useResource';
import { bytes } from '@/lib/format';
import { safeHttpUrl, safeSameOriginPath } from '@/lib/webui';
import { Card, CardHeader } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Segmented, Switch } from '@/components/ui/Field';
import { Skeleton } from '@/components/ui/Skeleton';
import { ErrorState } from '@/components/ui/State';
import { Activity, Box, ExternalLink, RefreshCw, Search, X } from '@/components/icons';

const STATE_TONE: Record<string, 'ok' | 'info' | 'warn' | 'danger' | 'muted'> = {
  R: 'ok',
  S: 'muted',
  D: 'warn',
  Z: 'danger',
  T: 'info',
};

export function SystemTab({ unraidUrl }: { unraidUrl: string }) {
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [sortBy, setSortBy] = useState<'cpu' | 'mem' | 'pid'>('cpu');
  const [procQ, setProcQ] = useState('');
  const [plugQ, setPlugQ] = useState('');

  const plugins = useResource('tools-plugins', api.toolsPlugins);
  const procs = useResource('tools-processes', api.toolsProcesses, {
    interval: autoRefresh ? 5_000 : undefined,
  });

  const filteredPlugins = useMemo(() => {
    const list = plugins.data?.plugins ?? [];
    const n = plugQ.trim().toLowerCase();
    if (!n) return list;
    return list.filter((p) =>
      `${p.name} ${p.author} ${p.version}`.toLowerCase().includes(n),
    );
  }, [plugins.data, plugQ]);

  const filteredProcs = useMemo(() => {
    const list = [...(procs.data?.items ?? [])];
    const n = procQ.trim().toLowerCase();
    const matched = n
      ? list.filter((p) =>
          `${p.pid} ${p.name} ${p.user} ${p.command}`.toLowerCase().includes(n),
        )
      : list;
    if (sortBy === 'mem') matched.sort((a, b) => b.rssBytes - a.rssBytes || b.cpuPct - a.cpuPct);
    else if (sortBy === 'pid') matched.sort((a, b) => a.pid - b.pid);
    else matched.sort((a, b) => b.cpuPct - a.cpuPct || b.rssBytes - a.rssBytes);
    return matched;
  }, [procs.data, procQ, sortBy]);

  const safeUnraidUrl = safeHttpUrl(unraidUrl);
  const pluginsManageUrl = safeSameOriginPath(safeUnraidUrl, '/Plugins');

  return (
    <div className="stagger space-y-4">
      <Card aria-labelledby="plg-h">
        <CardHeader
          id="plg-h"
          icon={<Box />}
          eyebrow="Plugins"
          title={`Installed unRAID plugins (${plugins.data?.plugins.length ?? 0})`}
          actions={
            <div className="flex items-center gap-2">
              {pluginsManageUrl && (
                <a
                  href={pluginsManageUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="btn btn-ghost btn-sm"
                >
                  <ExternalLink />
                  Manage in unRAID
                  <span className="sr-only"> (opens in a new tab)</span>
                </a>
              )}
              <Button
                size="sm"
                variant="ghost"
                icon={<RefreshCw />}
                loading={plugins.refreshing}
                onClick={() => void plugins.refresh()}
              >
                Refresh
              </Button>
            </div>
          }
        />

        {plugins.error && !plugins.data ? (
          <ErrorState error={plugins.error} onRetry={plugins.refresh} />
        ) : !plugins.data ? (
          <Skeleton className="h-32" />
        ) : !plugins.data.available ? (
          <p className="text-sm text-subtle">
            Mount <code className="font-mono">/boot/config</code> to list installed unRAID plugins.
          </p>
        ) : plugins.data.plugins.length === 0 ? (
          <p className="rounded-xl border border-dashed border-line p-4 text-sm text-subtle">
            No <code className="font-mono">.plg</code> plugins found in{' '}
            <code className="font-mono">/boot/config/plugins</code>.
          </p>
        ) : (
          <>
            {plugins.data.plugins.length > 6 && (
              <search aria-label="Filter installed plugins" className="input-group mb-3 max-w-sm">
                <Search aria-hidden />
                <input
                  id="tools-plugins-filter"
                  name="pluginsFilter"
                  type="search"
                  className="input !h-9 pr-9"
                  aria-label="Filter installed plugins"
                  placeholder="Filter plugins…"
                  value={plugQ}
                  onChange={(e) => setPlugQ(e.target.value)}
                />
                {plugQ && (
                  <button
                    type="button"
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1 text-subtle hover:text-ink"
                    onClick={() => setPlugQ('')}
                  >
                    <X className="size-4" />
                    <span className="sr-only">Clear plugin filter</span>
                  </button>
                )}
              </search>
            )}
            <ul className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
              {filteredPlugins.map((pl) => (
                <li
                  key={pl.id}
                  className="flex flex-col justify-between gap-2 rounded-2xl border border-line bg-surface-2 p-3.5"
                >
                  <div className="min-w-0">
                    <div className="flex items-start justify-between gap-2">
                      <p className="truncate text-sm font-medium" title={pl.name}>
                        {pl.name}
                      </p>
                      {pl.version && <Badge tone="muted">{pl.version}</Badge>}
                    </div>
                    <p className="mt-1 truncate text-xs text-subtle">
                      {pl.author ? `by ${pl.author}` : pl.filename}
                      {pl.min ? ` · min unRAID ${pl.min}` : ''}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    {(() => {
                      const launchUrl = safeSameOriginPath(safeUnraidUrl, pl.launch);
                      const supportUrl = safeHttpUrl(pl.support);
                      return (
                        <>
                          {launchUrl && (
                            <a
                              href={launchUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              aria-label={`Open ${pl.name} (opens in a new tab)`}
                              className="inline-flex min-h-6 items-center gap-1 text-xs font-medium text-accent hover:underline"
                            >
                              Open
                              <ExternalLink className="size-3" aria-hidden />
                            </a>
                          )}
                          {supportUrl && (
                            <a
                              href={supportUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              aria-label={`Support for ${pl.name} (opens in a new tab)`}
                              className="inline-flex min-h-6 items-center gap-1 text-xs text-subtle hover:text-ink"
                            >
                              Support
                              <ExternalLink className="size-3" aria-hidden />
                            </a>
                          )}
                        </>
                      );
                    })()}
                  </div>
                </li>
              ))}
            </ul>
          </>
        )}
      </Card>

      <Card aria-labelledby="proc-h">
        <CardHeader
          id="proc-h"
          icon={<Activity />}
          eyebrow="Tools → Processes"
          title={
            procs.data ? `Top processes (${procs.data.total} total)` : 'Live host processes'
          }
          actions={
            <div className="flex flex-wrap items-center gap-3">
              <Switch checked={autoRefresh} onChange={setAutoRefresh} label="Live (5s)" />
              <Button
                size="sm"
                variant="ghost"
                icon={<RefreshCw />}
                loading={procs.refreshing}
                onClick={() => void procs.refresh()}
              >
                Refresh
              </Button>
            </div>
          }
        />

        <search aria-label="Filter host processes" className="mb-3 flex flex-wrap items-center gap-2">
          <div className="input-group min-w-[14rem] flex-1">
            <Search aria-hidden />
            <input
              id="tools-processes-filter"
              name="processesFilter"
              type="search"
              className="input !h-9 pr-9"
              aria-label="Filter processes"
              placeholder="Filter by PID, user, or command…"
              value={procQ}
              onChange={(e) => setProcQ(e.target.value)}
            />
            {procQ && (
              <button
                type="button"
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1 text-subtle hover:text-ink"
                onClick={() => setProcQ('')}
              >
                <X className="size-4" />
                <span className="sr-only">Clear process filter</span>
              </button>
            )}
          </div>
          <Segmented
            label="Sort processes"
            value={sortBy}
            onChange={setSortBy}
            options={[
              { value: 'cpu', label: 'CPU' },
              { value: 'mem', label: 'Memory' },
              { value: 'pid', label: 'PID' },
            ]}
          />
        </search>

        {procs.error && !procs.data ? (
          <ErrorState error={procs.error} onRetry={procs.refresh} />
        ) : !procs.data ? (
          <Skeleton className="h-64" />
        ) : !procs.data.available ? (
          <p className="text-sm text-subtle">
            Mount <code className="font-mono">/proc</code> into Halo to view live host processes.
          </p>
        ) : (
          <div
            className="max-h-[55vh] overflow-auto rounded-xl border border-line"
            tabIndex={0}
            role="region"
            aria-label="Running host processes"
          >
            <table className="table">
              <caption className="sr-only">Live host processes</caption>
              <thead>
                <tr>
                  <th scope="col">PID</th>
                  <th scope="col">User</th>
                  <th scope="col">State</th>
                  <th scope="col">CPU</th>
                  <th scope="col">Memory</th>
                  <th scope="col">Command</th>
                </tr>
              </thead>
              <tbody>
                {filteredProcs.map((p) => (
                  <tr key={p.pid}>
                    <td className="font-mono text-xs text-muted tabular">{p.pid}</td>
                    <td className="text-xs">{p.user}</td>
                    <td>
                      <Badge tone={STATE_TONE[p.state] ?? 'muted'}>{p.state}</Badge>
                    </td>
                    <td className="font-mono text-xs tabular">{p.cpuPct.toFixed(1)}%</td>
                    <td className="font-mono text-xs tabular">
                      {bytes(p.rssBytes, 1)}
                      <span className="ml-1 text-subtle">({p.memPct.toFixed(1)}%)</span>
                    </td>
                    <td
                      className="max-w-md truncate font-mono text-xs text-muted"
                      title={p.command}
                    >
                      {p.command}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
