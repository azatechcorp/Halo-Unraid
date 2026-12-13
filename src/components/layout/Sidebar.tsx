import { memo, useEffect, useRef } from 'react';
import { GROUPS, NAV } from '@/lib/nav';
import { useRouter } from '@/lib/router';
import { useTheme } from '@/lib/theme';
import { useAuth } from '@/lib/auth';
import { cn, duration } from '@/lib/format';
import { ChevronsLeft, ChevronsRight, LogOut, X } from '../icons';
import { Logo } from './Logo';
import { useResource } from '@/hooks/useResource';
import { useNavBadges } from '@/hooks/useNavBadges';
import { api } from '@/api';
import { useMediaQuery } from '@/hooks/useMediaQuery';

export const isActive = (current: string, target: string) =>
  target === '/' ? current === '/' : current === target || current.startsWith(`${target}/`);

function SidebarSubtitle() {
  const { data: sys } = useResource('system', api.systemLite, { interval: 8000 });
  return (
    <span className="block truncate text-[11px] text-subtle">
      {sys?.hostname ?? '…'}
      {sys?.version && sys.version !== 'unRAID' ? ` · ${sys.version.replace('unRAID ', 'v')}` : ''}
    </span>
  );
}

function ServerPulse({ collapsed }: { collapsed: boolean }) {
  const { data: sys } = useResource('system', api.systemLite, { interval: 8000 });
  const { data: arr, error: arrErr } = useResource('array', api.array, { interval: 20_000 });
  const started = arr?.state === 'STARTED';

  return (
    <div
      className={cn(
        'mx-3 mb-2.5 flex-none rounded-2xl border border-line bg-surface-2 p-2.5',
        collapsed && 'lg:hidden',
      )}
    >
      <div className="flex items-center gap-2 text-xs">
        <span className={cn('dot dot-glow', started ? 'text-ok' : 'text-warn')} aria-hidden />
        <span className="font-medium">
          Array {arr?.state.toLowerCase() ?? (arrErr ? 'unavailable' : '…')}
        </span>
        <span className="ml-auto text-subtle tabular">{sys ? duration(sys.uptime) : ''}</span>
      </div>
      <p className="mt-1 text-[11px] text-subtle">
        {arr ? (arr.protected ? 'Parity protected' : 'No parity') : '—'} · uptime
      </p>
    </div>
  );
}

export const Sidebar = memo(function Sidebar({
  mobileOpen,
  onClose,
}: {
  mobileOpen: boolean;
  onClose: () => void;
}) {
  const { route } = useRouter();
  const { prefs, set } = useTheme();
  const { session, logout } = useAuth();
  const collapsed = prefs.sidebarCollapsed;
  const panelRef = useRef<HTMLElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const desktop = useMediaQuery('(min-width: 1024px)');
  const badges = useNavBadges();

  useEffect(() => {
    if (desktop || !mobileOpen) return;
    returnFocusRef.current = document.activeElement as HTMLElement | null;
    const panel = panelRef.current;
    requestAnimationFrame(() => panel?.querySelector<HTMLElement>('a')?.focus());

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key === 'Tab' && panel) {
        const focusable = [
          ...panel.querySelectorAll<HTMLElement>(
            'a[href], button:not(:disabled), [tabindex]:not([tabindex="-1"])',
          ),
        ];
        if (focusable.length === 0) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      const prev = returnFocusRef.current;
      returnFocusRef.current = null;
      if (prev?.isConnected && (document.activeElement === document.body || panel?.contains(document.activeElement))) {
        prev.focus();
      }
    };
  }, [desktop, mobileOpen, onClose]);

  useEffect(() => () => {
    returnFocusRef.current = null;
  }, []);

  const isMobileDialog = !desktop && mobileOpen;

  return (
    <>
      <div
        className={cn(
          'fixed inset-0 z-40 overscroll-contain bg-black/50 [backdrop-filter:blur(calc(var(--blur)*0.35))] transition-opacity duration-300 lg:hidden',
          mobileOpen ? 'opacity-100' : 'pointer-events-none opacity-0',
        )}
        onClick={onClose}
        aria-hidden
      />
      <aside
        ref={panelRef}
        id="mobile-nav-drawer"
        aria-label="Primary"
        inert={!desktop && !mobileOpen}
        className={cn(
          'fixed z-50 flex flex-col overflow-hidden border-line bg-raised/90 [backdrop-filter:blur(var(--blur))] transition-[width,translate] duration-500 ease-[var(--ease-out-expo)]',
          'inset-y-0 left-0 w-[min(var(--sidebar-w),86vw)] border-r',
          'lg:inset-y-[var(--frame)] lg:left-[var(--frame)] lg:rounded-[1.375rem] lg:border lg:bg-surface lg:shadow-[var(--shadow)]',
          collapsed ? 'lg:w-[76px]' : 'lg:w-[var(--sidebar-w)]',
          mobileOpen ? 'translate-x-0' : '-translate-x-full lg:translate-x-0',
        )}
      >
        <div
          role={isMobileDialog ? 'dialog' : undefined}
          aria-modal={isMobileDialog || undefined}
          aria-label={isMobileDialog ? 'Navigation menu' : undefined}
          className="flex min-h-0 flex-1 flex-col"
        >
        <div
          className={cn(
            'flex h-14 flex-none items-center gap-3 px-4',
            collapsed && 'lg:justify-center lg:px-0',
          )}
        >
          <a href="#/" className="flex min-w-0 items-center gap-3 rounded-xl" aria-label="Halo home">
            <Logo size={34} />
            <span className={cn('min-w-0 leading-tight', collapsed && 'lg:hidden')}>
              <span className="block text-[15px] font-semibold tracking-tight">Halo</span>
              <SidebarSubtitle />
            </span>
          </a>
          <button
            type="button"
            className="btn btn-ghost btn-sm btn-icon ml-auto lg:hidden"
            onClick={onClose}
          >
            <X />
            <span className="sr-only">Close menu</span>
          </button>
        </div>

        <nav className="scroll-shadow flex-1 overflow-y-auto px-3 pb-3" aria-label="Main">
          {GROUPS.map((g) => (
            <div key={g} className="mt-3 first:mt-1">
              <p className={cn('eyebrow mb-1 px-3', collapsed && 'lg:sr-only')}>{g}</p>
              <ul className="space-y-0.5">
                {NAV.filter((n) => n.group === g).map((n) => {
                  const b = badges[n.path];
                  return (
                    <li key={n.path} className="relative">
                      <a
                        href={`#${n.path}`}
                        className={cn('nav-item', collapsed && 'lg:justify-center lg:px-0')}
                        aria-current={isActive(route.path, n.path) ? 'page' : undefined}
                        onClick={onClose}
                        title={collapsed ? `${n.label}${b ? ` — ${b.label}` : ''}` : undefined}
                      >
                        <span className="relative flex-none">
                          <n.icon aria-hidden />
                          {b?.tone && collapsed && (
                            <span
                              className={cn(
                                'absolute -right-1 -top-1 hidden size-2 rounded-full lg:block',
                                b.tone === 'danger' ? 'bg-danger' : 'bg-warn',
                              )}
                              aria-hidden
                            />
                          )}
                        </span>
                        <span className={cn('truncate', collapsed && 'lg:sr-only')}>{n.label}</span>
                        {b && (
                          <>
                            <span
                              className={cn('nav-count', collapsed && 'lg:hidden')}
                              data-tone={b.tone}
                              title={b.label}
                              aria-hidden
                            >
                              {b.text}
                            </span>
                            <span className="sr-only">, {b.label}</span>
                          </>
                        )}
                      </a>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </nav>

        <ServerPulse collapsed={collapsed} />

        <div
          className={cn(
            'flex flex-none items-center gap-2 border-t border-line p-3',
            collapsed && 'lg:flex-col',
          )}
        >
          <div
            className={cn(
              'flex min-w-0 flex-1 items-center gap-2.5 px-1',
              collapsed && 'lg:flex-none lg:px-0',
            )}
          >
            <span
              className="grid size-8 flex-none place-items-center rounded-full bg-gradient-to-br from-accent to-accent-2 text-xs font-semibold uppercase text-on-accent"
              aria-hidden
            >
              {session?.name[0]}
            </span>
            <span className={cn('min-w-0 leading-tight', collapsed && 'lg:hidden')}>
              <span className="block truncate text-sm font-medium">{session?.name}</span>
              <span className="block text-[11px] capitalize text-subtle">{session?.role}</span>
            </span>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-sm btn-icon"
            onClick={() => void logout()}
            title="Sign out"
          >
            <LogOut />
            <span className="sr-only">Sign out</span>
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm btn-icon hidden lg:inline-flex"
            onClick={() => set('sidebarCollapsed', !collapsed)}
            aria-pressed={collapsed}
            title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          >
            {collapsed ? <ChevronsRight /> : <ChevronsLeft />}
            <span className="sr-only">{collapsed ? 'Expand sidebar' : 'Collapse sidebar'}</span>
          </button>
        </div>
        </div>
      </aside>
    </>
  );
});
