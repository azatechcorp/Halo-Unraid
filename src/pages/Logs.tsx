import { useCallback, useDeferredValue, useEffect, useRef, useState } from 'react';
import { api, type Alert, type LogEntry, type LogLevel } from '@/api';
import { useResource } from '@/hooks/useResource';
import { usePolling } from '@/hooks/usePolling';
import { useQueryParam } from '@/lib/router';
import { copyText } from '@/lib/clipboard';
import { ago, cn, dateTime, time } from '@/lib/format';
import { PageHeader } from '@/components/ui/Card';
import { Tabs, type TabItem } from '@/components/ui/Tabs';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Switch } from '@/components/ui/Field';
import { TableSkeleton } from '@/components/ui/Skeleton';
import { EmptyState, ErrorState } from '@/components/ui/State';
import { useToast } from '@/components/ui/Toast';
import { useAuth } from '@/lib/auth';
import { SEVERITY_ICON } from '@/components/layout/Topbar';
import {
  Bell,
  CircleCheck,
  Copy,
  Download,
  ScrollText,
  Search,
  Terminal,
  X,
} from '@/components/icons';

const MAX_LIVE_LOG_ITEMS = 2000;
const LEVELS: (LogLevel | 'all')[] = ['all', 'error', 'warn', 'info', 'debug'];
const LEVEL_CLS: Record<LogLevel, string> = {
  error: 'text-danger bg-danger/10 border-danger/30',
  warn: 'text-warn bg-warn/10 border-warn/30',
  info: 'text-info bg-info/10 border-info/30',
  debug: 'text-subtle bg-surface-2 border-line',
};

export function LogsPage() {
  const [tab, setTab] = useQueryParam('tab', 'logs');
  const { data: alerts } = useResource('alerts', api.alerts, { interval: 15_000 });
  const unread = alerts?.filter((a) => !a.read).length ?? 0;

  const tabs: TabItem<'logs' | 'alerts'>[] = [
    { id: 'logs', label: 'System log', icon: <Terminal /> },
    {
      id: 'alerts',
      label: 'Alerts',
      icon: <Bell />,
      badge: unread ? (
        <span className="tab-badge">
          <span aria-hidden>{unread}</span>
          <span className="sr-only">, {unread} unread</span>
        </span>
      ) : undefined,
    },
  ];
  const current = tab === 'alerts' ? 'alerts' : 'logs';

  return (
    <>
      <PageHeader
        title="Logs & Alerts"
        description="Everything your server has to say — searchable, filterable and live."
      />
      <Tabs
        label="Log views"
        items={tabs}
        value={current}
        onChange={setTab}
        panelId="logs-panel"
        className="mb-4"
      />
      <div id="logs-panel" role="tabpanel" aria-labelledby={`tab-${current}`}>
        {current === 'alerts' ? <AlertsPanel /> : <LogPanel />}
      </div>
    </>
  );
}

function LogPanel() {
  const [initialQ] = useQueryParam('q', '');
  const [level, setLevel] = useState<LogLevel | 'all'>('all');
  const [source, setSource] = useState('all');
  const [q, setQ] = useState(initialQ);
  const dq = useDeferredValue(q);
  const [items, setItems] = useState<LogEntry[] | null>(null);
  const [cursor, setCursor] = useState<number | null>(0);
  const [total, setTotal] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);
  const [live, setLive] = useState(true);
  const [fresh, setFresh] = useState<Set<string>>(new Set());
  const sentinelRef = useRef<HTMLDivElement>(null);
  const toast = useToast();
  const reqIdRef = useRef(0);
  const [error, setError] = useState<string | null>(null);
  const [sources, setSources] = useState<string[]>([]);

  useEffect(() => {
    const id = ++reqIdRef.current;
    setItems(null);
    setError(null);
    const timer = setTimeout(async () => {
      try {
        const page = await api.logs({ level, source, q: dq, cursor: 0, limit: 60 });
        if (id !== reqIdRef.current) return;
        setItems(page.items);
        setCursor(page.nextCursor);
        setTotal(page.total);
        if (page.sources.length) setSources(page.sources);
      } catch (e) {
        if (id === reqIdRef.current) {
          setError((e as Error).message);
          setItems([]);
        }
      }
    }, 150);
    return () => clearTimeout(timer);
  }, [level, source, dq]);

  const loadMore = useCallback(async () => {
    if (cursor === null || loadingMore || !items) return;
    setLoadingMore(true);
    const id = reqIdRef.current;
    try {
      const page = await api.logs({ level, source, q: dq, cursor, limit: 60 });
      if (id === reqIdRef.current) {
        setItems((prev) => [...(prev ?? []), ...page.items]);
        setCursor(page.nextCursor);
      }
    } catch {
      // Keep existing lines on transient error
    }
    setLoadingMore(false);
  }, [cursor, loadingMore, items, level, source, dq]);

  useEffect(() => {
    const el = sentinelRef.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) void loadMore();
      },
      { rootMargin: '600px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [loadMore]);

  const itemsRef = useRef(items);
  itemsRef.current = items;
  usePolling(
    async (signal) => {
      const pollReqId = reqIdRef.current;
      let page;
      try {
        page = await api.logs({ level, source, q: dq, cursor: 0, limit: 20 });
      } catch {
        return;
      }
      if (signal.aborted || pollReqId !== reqIdRef.current) return;
      const currentItems = itemsRef.current;
      if (!currentItems) return;
      const known = new Set(currentItems.map((x) => x.id));
      const added = page.items.filter((x) => !known.has(x.id));
      if (!added.length) return;
      setFresh(new Set(added.map((a) => a.id)));
      setTotal(page.total);
      const merged = [...added, ...currentItems];
      setItems(merged.length > MAX_LIVE_LOG_ITEMS ? merged.slice(0, MAX_LIVE_LOG_ITEMS) : merged);
    },
    2_000,
    live && !error,
  );

  const copyLine = async (entry: LogEntry) => {
    if (await copyText(`${entry.ts} ${entry.level.toUpperCase()} [${entry.source}] ${entry.message}`)) {
      toast.success('Copied to clipboard');
    } else {
      toast.error('Clipboard unavailable');
    }
  };

  const exportLog = () => {
    const text = (items ?? [])
      .map((l) => `${l.ts}\t${l.level}\t${l.source}\t${l.message}`)
      .join('\n');
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `syslog-${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.log`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
  };

  return (
    <div className="glass overflow-hidden">
      <search aria-label="Filter system logs" className="flex flex-wrap items-center gap-2.5 border-b border-line p-4">
        <div className="input-group w-full sm:w-64">
          <Search aria-hidden />
          <input
            id="logs-search"
            name="q"
            className="input pr-9"
            type="search"
            placeholder="Search messages…  ( / )"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            aria-label="Search log messages"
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
        </div>

        <div role="group" aria-label="Filter by level" className="flex flex-wrap gap-1.5">
          {LEVELS.map((lv) => (
            <button
              key={lv}
              type="button"
              className="chip flex-none capitalize"
              aria-pressed={level === lv}
              onClick={() => setLevel(lv)}
            >
              {lv}
            </button>
          ))}
        </div>

        <select
          id="logs-source"
          name="source"
          className="input !h-9 !w-auto flex-none whitespace-nowrap"
          value={source}
          onChange={(e) => setSource(e.target.value)}
          aria-label="Filter by source"
        >
          <option value="all">All sources</option>
          {sources.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>

        <div className="ml-auto flex flex-none items-center gap-3">
          <div className="w-32">
            <Switch
              checked={live}
              onChange={setLive}
              label={
                <span className="flex items-center gap-1.5">
                  {live && <span className="dot dot-live text-ok" aria-hidden />}
                  Live tail
                </span>
              }
            />
          </div>
          <Button size="sm" icon={<Download />} onClick={exportLog} disabled={!items?.length}>
            Export
          </Button>
        </div>
      </search>

      <p className="sr-only" aria-live="polite">
        {items ? `${total} log lines match` : 'Loading'}
      </p>

      {error ? (
        <div className="p-4">
          <p
            role="alert"
            className="rounded-xl border border-danger/30 bg-danger/5 p-4 text-sm text-muted"
          >
            {error}
          </p>
        </div>
      ) : !items ? (
        <TableSkeleton rows={10} />
      ) : items.length === 0 ? (
        <EmptyState
          icon={<ScrollText />}
          title="No log lines match"
          body="Loosen the filters or clear your search."
        />
      ) : (
        <ol className="font-mono text-[12.5px] leading-relaxed" aria-label="Log lines">
          {items.map((entry, idx) => (
            <li
              key={entry.id}
              className={cn(
                'group flex flex-wrap items-start gap-x-3 gap-y-0.5 border-b border-line/60 px-4 py-1.5 transition-colors hover:bg-surface-2 sm:flex-nowrap',
                idx >= 25 && '[contain-intrinsic-size:auto_32px] [content-visibility:auto]',
                fresh.has(entry.id) && 'animate-fade-up bg-accent/[0.06]',
              )}
            >
              <time
                dateTime={entry.ts}
                title={dateTime(entry.ts)}
                className="order-3 mt-0.5 whitespace-nowrap text-[11px] text-subtle tabular sm:order-none sm:mt-0 sm:w-[6.5rem] sm:flex-none sm:text-[12.5px]"
              >
                {time(entry.ts)}
              </time>
              <span
                className={cn(
                  'order-1 mt-px inline-flex h-5 w-14 flex-none items-center justify-center rounded border text-[10px] font-semibold uppercase sm:order-none',
                  LEVEL_CLS[entry.level],
                )}
              >
                {entry.level}
              </span>
              <span className="order-2 max-w-[45%] flex-none truncate text-accent sm:order-none sm:w-20 sm:max-w-none">
                {entry.source}
              </span>
              <span className="order-5 min-w-0 basis-full break-words whitespace-pre-wrap text-ink/90 sm:order-none sm:flex-1 sm:basis-auto">
                {entry.message}
              </span>
              <button
                type="button"
                className="order-4 -my-1 ml-auto flex-none rounded-lg p-1.5 text-subtle opacity-0 transition hover:text-ink focus-visible:opacity-100 group-hover:opacity-100 sm:order-none sm:ml-0 [@media(hover:none)]:opacity-100"
                onClick={() => void copyLine(entry)}
                aria-label={`Copy ${entry.source} log line from ${time(entry.ts)}`}
                title="Copy line"
              >
                <Copy className="size-4" />
              </button>
            </li>
          ))}
        </ol>
      )}

      <div ref={sentinelRef} className="h-px" aria-hidden />
      {items && (
        <div className="flex items-center justify-between px-4 py-2.5 text-xs text-subtle">
          <span className="tabular">
            {items.length.toLocaleString()} of {total.toLocaleString()} lines
          </span>
          {loadingMore && (
            <span className="flex items-center gap-2">
              <span className="spinner !size-3" />
              Loading older lines…
            </span>
          )}
          {cursor === null && <span>Beginning of log</span>}
        </div>
      )}
    </div>
  );
}

function AlertsPanel() {
  const { data, error, mutate, refresh } = useResource('alerts', api.alerts, { interval: 15_000 });
  const { can } = useAuth();
  const [sev, setSev] = useState<Alert['severity'] | 'all'>('all');
  const toast = useToast();
  const list = (data ?? []).filter((a) => sev === 'all' || a.severity === sev);

  const mark = async (ids: string[] | 'all') => {
    const prev = data;
    mutate((xs) =>
      (xs ?? []).map((a) => (ids === 'all' || ids.includes(a.id) ? { ...a, read: true } : a)),
    );
    try {
      await api.markAlerts(ids);
      if (ids === 'all') toast.success('All alerts marked as read');
    } catch (e) {
      if (prev) mutate(prev);
      toast.error('Could not mark as read', (e as Error).message);
    } finally {
      void refresh();
    }
  };

  if (error && !data) {
    return <ErrorState error={error} onRetry={refresh} />;
  }

  return (
    <div className="glass overflow-hidden">
      <div className="flex flex-wrap items-center gap-2 border-b border-line p-4">
        {(['all', 'alert', 'warning', 'info'] as const).map((s) => (
          <button
            key={s}
            type="button"
            className="chip capitalize"
            aria-pressed={sev === s}
            onClick={() => setSev(s)}
          >
            {s === 'alert' ? 'Critical' : s}
            <span className="count tabular">
              {s === 'all'
                ? (data?.length ?? 0)
                : (data?.filter((a) => a.severity === s).length ?? 0)}
            </span>
          </button>
        ))}
        <Button
          size="sm"
          className="ml-auto"
          icon={<CircleCheck />}
          disabled={!can('operator') || !data?.some((a) => !a.read)}
          onClick={() => void mark('all')}
        >
          Mark all read
        </Button>
      </div>

      {!data ? (
        <TableSkeleton />
      ) : list.length === 0 ? (
        <EmptyState icon={<CircleCheck />} title="All quiet" body="No alerts match this filter." />
      ) : (
        <ul className="divide-y divide-line">
          {list.map((a) => (
            <li
              key={a.id}
              className={cn('flex gap-4 px-4 py-4 sm:px-5', !a.read && 'bg-accent/[0.035]')}
            >
              <span className="mt-0.5 [&>svg]:size-5" aria-hidden>
                {SEVERITY_ICON[a.severity]}
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="font-medium">{a.title}</p>
                  <Badge
                    tone={
                      a.severity === 'alert'
                        ? 'danger'
                        : a.severity === 'warning'
                          ? 'warn'
                          : 'info'
                    }
                  >
                    {a.severity === 'alert' ? 'Critical' : a.severity}
                  </Badge>
                  {!a.read && <Badge tone="accent">New</Badge>}
                </div>
                <p className="mt-1 text-sm text-muted">{a.detail}</p>
                <p className="mt-1.5 text-xs text-subtle">
                  <time dateTime={a.ts} title={dateTime(a.ts)}>
                    {ago(a.ts)}
                  </time>{' '}
                  · {a.source}
                </p>
              </div>
              {!a.read && can('operator') && (
                <Button size="sm" variant="ghost" onClick={() => void mark([a.id])}>
                  Mark read
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
