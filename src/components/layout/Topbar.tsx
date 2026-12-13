import { memo, useEffect, useRef, useState, type ReactNode } from 'react';
import { Bell, CircleCheck, CircleX, Command, Info, Moon, Search, Sun, TriangleAlert } from '../icons';
import { useTheme } from '@/lib/theme';
import { useRouter } from '@/lib/router';
import { NAV } from '@/lib/nav';
import { useResource } from '@/hooks/useResource';
import { api, type Alert } from '@/api';
import { ago, cn } from '@/lib/format';
import { useAuth } from '@/lib/auth';
import { useToast } from '../ui/Toast';

export const SEVERITY_ICON: Record<Alert['severity'], ReactNode> = {
  alert: <CircleX className="text-danger" />,
  warning: <TriangleAlert className="text-warn" />,
  info: <Info className="text-info" />,
};

function TopbarHost() {
  const { data: sys } = useResource('system', api.systemLite, { interval: 6000 });
  return <>{sys?.hostname ?? 'unRAID'}</>;
}

function TopbarVitals() {
  const { data: sys } = useResource('system', api.systemLite, { interval: 6000 });
  if (!sys) return null;
  const memPct = sys.memory.total ? (sys.memory.used / sys.memory.total) * 100 : null;

  return (
    <ul className="ml-4 hidden items-center gap-1.5 xl:flex" aria-label="Server vitals">
      <Vital label="CPU" value={sys.cpu.usage} />
      {memPct !== null && <Vital label="RAM" value={memPct} />}
      {sys.cpu.temp !== null && (
        <li className="flex h-8 items-center gap-1.5 rounded-full border border-line bg-surface-2 px-3 text-xs">
          <span className="text-subtle">Temp</span>
          <span
            className={cn(
              'font-semibold tabular',
              sys.cpu.temp >= 85 ? 'text-danger' : sys.cpu.temp >= 75 ? 'text-warn' : 'text-ink',
            )}
          >
            {Math.round(sys.cpu.temp)}°
          </span>
        </li>
      )}
    </ul>
  );
}

const Vital = memo(function Vital({ label, value }: { label: string; value: number }) {
  const clamped = Math.max(0, Math.min(100, value));
  const tone = clamped >= 90 ? 'var(--danger)' : clamped >= 75 ? 'var(--warn)' : 'var(--accent)';
  return (
    <li
      className="flex h-8 items-center gap-2 rounded-full border border-line bg-surface-2 px-2.5 text-xs 2xl:pl-3"
      title={`${label} ${Math.round(clamped)}%`}
    >
      <span className="text-subtle">{label}</span>
      <span className="relative hidden h-1.5 w-10 overflow-hidden rounded-full bg-line 2xl:block" aria-hidden>
        <span
          className="absolute inset-0 origin-left rounded-full transition-transform duration-700"
          style={{ transform: `scaleX(${clamped / 100})`, background: tone }}
        />
      </span>
      <span className="min-w-[2.2rem] text-right font-semibold tabular text-ink">
        {Math.round(clamped)}%
      </span>
    </li>
  );
});

const supportsPopover =
  typeof HTMLElement !== 'undefined' && 'showPopover' in HTMLElement.prototype;

const AlertsMenu = memo(function AlertsMenu() {
  const [open, setOpen] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const { route } = useRouter();
  const { can } = useAuth();
  const toast = useToast();
  const { data, error, mutate, refresh } = useResource('alerts', api.alerts, { interval: 45_000 });
  const unread = data?.filter((a) => !a.read).length ?? 0;

  const routeQuery = route.params.toString();
  useEffect(() => {
    const el = panelRef.current as (HTMLDivElement & { hidePopover?: () => void }) | null;
    if (supportsPopover && el?.matches(':popover-open')) {
      el.hidePopover?.();
    } else {
      setOpen(false);
    }
  }, [route.path, routeQuery]);

  useEffect(() => {
    const el = panelRef.current;
    if (!el || !supportsPopover) return;
    const onToggle = (ev: Event) => {
      const nextOpen = (ev as Event & { newState?: string }).newState === 'open';
      setOpen(nextOpen);
      if (nextOpen) void refresh();
    };
    el.addEventListener('toggle', onToggle);
    return () => el.removeEventListener('toggle', onToggle);
  }, [refresh]);

  useEffect(() => {
    if (supportsPopover || !open) return;
    void refresh();
    const onDown = (e: PointerEvent) => {
      if (!wrapperRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        wrapperRef.current?.querySelector('button')?.focus();
      }
    };
    window.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open, refresh]);

  const closeMenu = () => {
    const el = panelRef.current as (HTMLDivElement & { hidePopover?: () => void }) | null;
    if (supportsPopover && el?.matches(':popover-open')) {
      el.hidePopover?.();
    } else {
      setOpen(false);
    }
  };

  const toggleMenu = () => {
    const el = panelRef.current as (HTMLDivElement & { togglePopover?: () => void }) | null;
    if (supportsPopover && el?.togglePopover) {
      el.togglePopover();
    } else {
      setOpen((o) => !o);
    }
  };

  const markAll = async () => {
    const prev = data;
    mutate((xs) => (xs ?? []).map((a) => ({ ...a, read: true })));
    try {
      await api.markAlerts('all');
      toast.success('All alerts marked as read');
    } catch (e) {
      if (prev) mutate(prev);
      toast.error('Could not mark alerts read', (e as Error).message);
    }
  };

  return (
    <div ref={wrapperRef} className="relative">
      <button
        type="button"
        className="btn btn-ghost btn-icon alerts-anchor-btn"
        aria-expanded={open}
        aria-controls="alerts-panel"
        {...(supportsPopover ? { popoverTarget: 'alerts-panel' } : { onClick: toggleMenu })}
        aria-label={`Alerts, ${unread} unread`}
      >
        <Bell />
        {unread > 0 && (
          <span className="absolute right-1.5 top-1.5 grid min-w-4 place-items-center rounded-full bg-danger-solid px-1 text-[10px] font-semibold leading-4 text-white ring-2 ring-bg tabular">
            {unread}
          </span>
        )}
      </button>

      {(supportsPopover || open) && (
        <div
          ref={panelRef}
          id="alerts-panel"
          role="region"
          aria-label="Recent alerts"
          {...(supportsPopover ? { popover: 'auto' as const } : {})}
          className={
            supportsPopover
              ? 'alerts-popover'
              : 'glass glass-float absolute right-0 top-12 w-[min(22rem,calc(100vw-2rem))] origin-top-right animate-fade-up overflow-hidden !bg-raised/95 p-0'
          }
        >
          <div className="flex items-center justify-between border-b border-line px-4 py-3">
            <p className="text-sm font-semibold">Alerts</p>
            {can('operator') && (
              <button
                type="button"
                className="text-xs font-medium text-accent hover:underline disabled:opacity-40"
                disabled={!unread}
                onClick={() => void markAll()}
              >
                Mark all read
              </button>
            )}
          </div>
          <ul className="max-h-96 divide-y divide-line overflow-y-auto">
            {(data ?? []).slice(0, 20).map((a) => (
              <li key={a.id} className={cn('flex gap-3 px-4 py-3', !a.read && 'bg-accent/[0.04]')}>
                <span className="mt-0.5 [&>svg]:size-4" aria-hidden>
                  {SEVERITY_ICON[a.severity]}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="flex items-center gap-2 text-sm font-medium">
                    {a.title}
                    {!a.read && (
                      <>
                        <span className="size-1.5 rounded-full bg-accent" aria-hidden />
                        <span className="sr-only"> (unread)</span>
                      </>
                    )}
                  </p>
                  <p className="line-clamp-2 text-xs text-muted">{a.detail}</p>
                  <p className="mt-1 text-[11px] text-subtle">
                    {ago(a.ts)} · {a.source}
                  </p>
                </div>
              </li>
            ))}
            {error && !data && <li className="px-4 py-6 text-sm text-muted">{error.message}</li>}
            {data?.length === 0 && (
              <li className="flex items-center gap-2 px-4 py-8 text-sm text-muted">
                <CircleCheck className="size-4 text-ok" /> All quiet.
              </li>
            )}
          </ul>
          <a
            href="#/logs?tab=alerts"
            onClick={closeMenu}
            className="block border-t border-line px-4 py-2.5 text-center text-xs font-medium text-accent hover:bg-surface-2"
          >
            View all alerts
          </a>
        </div>
      )}
    </div>
  );
});

export const Topbar = memo(function Topbar({ onPalette }: { onPalette: () => void }) {
  const { resolved, set } = useTheme();
  const { route } = useRouter();
  const current = NAV.find((n) =>
    n.path === '/' ? route.path === '/' : route.path === n.path || route.path.startsWith(`${n.path}/`),
  );
  const toDark = resolved === 'light';
  const PageIcon = current?.icon;

  return (
    <header className="sticky top-0 z-30 pt-[var(--frame)]">
      <div className="mx-auto max-w-[1600px] px-[var(--frame)] sm:px-6 lg:px-8">
        <div className="glass glass-float flex h-14 items-center gap-2 !rounded-2xl bg-raised/95 px-2.5 sm:px-3">
          <nav aria-label="Breadcrumb" className="min-w-0 max-w-[42%] flex-none text-sm sm:max-w-none">
            <ol className="flex items-center gap-2 text-subtle">
              <li className="hidden whitespace-nowrap sm:block">
                <TopbarHost />
              </li>
              <li className="hidden sm:block" aria-hidden>
                /
              </li>
              <li className="flex min-w-0 items-center gap-2 font-medium text-ink" aria-current="page">
                {PageIcon && (
                  <span
                    className="grid size-7 flex-none place-items-center rounded-lg bg-accent/15 text-accent [&>svg]:size-4"
                    aria-hidden
                  >
                    <PageIcon />
                  </span>
                )}
                <span className="truncate whitespace-nowrap">{current?.label ?? 'Not found'}</span>
              </li>
            </ol>
          </nav>

          <TopbarVitals />

          <button
            type="button"
            onClick={onPalette}
            className="ml-auto hidden h-9 w-44 items-center gap-2 rounded-xl border border-line bg-surface-2 px-3 text-sm text-subtle transition hover:border-line-strong hover:text-muted md:flex lg:w-52 2xl:w-64"
            aria-keyshortcuts="Control+K Meta+K"
          >
            <Search className="size-4 flex-none" aria-hidden />
            <span className="truncate whitespace-nowrap 2xl:hidden">Search…</span>
            <span className="hidden truncate whitespace-nowrap 2xl:inline">
              Search or run a command…
            </span>
            <span className="ml-auto flex flex-none gap-1" aria-hidden="true">
              <kbd className="kbd">
                <Command className="size-3" />
              </kbd>
              <kbd className="kbd">K</kbd>
            </span>
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-icon ml-auto md:hidden"
            onClick={onPalette}
            aria-label="Search and commands"
          >
            <Search />
          </button>

          <button
            type="button"
            className="btn btn-ghost btn-icon"
            onClick={() => set('mode', toDark ? 'dark' : 'light')}
            aria-label={toDark ? 'Switch to dark theme' : 'Switch to light theme'}
            title={toDark ? 'Dark theme' : 'Light theme'}
          >
            {toDark ? <Moon /> : <Sun />}
          </button>

          <AlertsMenu />
        </div>
      </div>
    </header>
  );
});
