import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { NAV } from '@/lib/nav';
import { useRouter } from '@/lib/router';
import { useTheme, type Accent } from '@/lib/theme';
import { useAuth } from '@/lib/auth';
import { useResource } from '@/hooks/useResource';
import { api } from '@/api';
import {
  BellRing,
  Box,
  ChevronsLeft,
  CornerDownLeft,
  Cpu,
  Fingerprint,
  LogOut,
  Monitor,
  MonitorPlay,
  Moon,
  Palette,
  Search,
  SlidersHorizontal,
  Sun,
  Terminal,
  Volume2,
  Wrench,
} from '../icons';
import { cn } from '@/lib/format';

interface CommandItem {
  id: string;
  label: string;
  hint?: string;
  group: string;
  icon: ReactNode;
  run: () => void;
  keywords?: string;
}

const supportsClosedBy =
  typeof HTMLDialogElement !== 'undefined' && 'closedBy' in HTMLDialogElement.prototype;

export function CommandPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const returnFocus = useRef<Element | null>(null);
  const backdropDown = useRef(false);
  const [q, setQ] = useState('');
  const [idx, setIdx] = useState(0);
  const baseId = useId();
  const { navigate } = useRouter();
  const { prefs, set } = useTheme();
  const { logout, can } = useAuth();
  const { data: containers } = useResource('containers', api.containers, { enabled: open });
  const { data: vms } = useResource('vms', api.vms, { enabled: open });

  useEffect(() => () => {
    returnFocus.current = null;
  }, []);

  useEffect(() => {
    const d = dialogRef.current;
    if (!d) return;
    if (open && !d.open) {
      returnFocus.current = document.activeElement;
      d.returnValue = '';
      d.showModal();
      setQ('');
      setIdx(0);
      requestAnimationFrame(() => inputRef.current?.focus());
    } else if (!open && d.open) {
      d.returnValue = '';
      d.close();
      const prev = returnFocus.current as HTMLElement | null;
      returnFocus.current = null;
      if (prev?.isConnected && (document.activeElement === document.body || !document.activeElement)) {
        prev.focus();
      }
    } else if (!open && !d.open && returnFocus.current) {
      const prev = returnFocus.current as HTMLElement | null;
      returnFocus.current = null;
      if (prev?.isConnected && (document.activeElement === document.body || !document.activeElement)) {
        prev.focus();
      }
    }
  }, [open]);

  const cmds = useMemo<CommandItem[]>(() => {
    if (!open) return [];
    const go = (path: string) => () => {
      navigate(path);
      onClose();
    };
    const act = (fn: () => void) => () => {
      fn();
      onClose();
    };
    const accents: Accent[] = ['opus', 'aurora', 'solar', 'mono'];

    return [
      ...NAV.map((n) => ({
        id: `nav-${n.path}`,
        label: n.label,
        group: 'Go to',
        icon: <n.icon />,
        run: go(n.path),
        keywords: n.keywords,
      })),
      ...(can('admin')
        ? [
            {
              id: 't-ssh',
              label: 'Unraid SSH terminal',
              group: 'Tools',
              icon: <Terminal />,
              run: go('/tools?tab=ssh'),
              keywords: 'ssh console shell root unraid terminal',
            },
            {
              id: 't-maint',
              label: 'Server power, mover & diagnostics',
              group: 'Tools',
              icon: <Wrench />,
              run: go('/tools?tab=maintenance'),
              keywords: 'reboot shutdown mover trim diagnostics flash backup',
            },
            {
              id: 't-unraid-cfg',
              label: 'Unraid settings & config files',
              group: 'Tools',
              icon: <SlidersHorizontal />,
              run: go('/tools?tab=settings'),
              keywords: 'unraid settings ident disk share docker vm network wireguard cron go smb-extra vfio',
            },
          ]
        : []),
      {
        id: 't-devices',
        label: 'System devices & CPU pinning',
        group: 'Tools',
        icon: <Cpu />,
        run: go('/tools?tab=devices'),
        keywords: 'pci iommu usb vfio cpu pinning isolation',
      },
      {
        id: 's-sec',
        label: 'Security: two-factor & sessions',
        group: 'Settings',
        icon: <Fingerprint />,
        run: go('/settings?tab=security'),
        keywords: '2fa totp authenticator 2fauth aegis sessions sign out audit log',
      },
      ...(can('admin')
        ? [
            {
              id: 's-notify',
              label: 'Push notifications',
              group: 'Settings',
              icon: <BellRing />,
              run: go('/settings?tab=notifications'),
              keywords: 'ntfy discord telegram gotify webhook alerts phone',
            },
          ]
        : []),
      {
        id: 't-light',
        label: 'Switch to light mode',
        group: 'Appearance',
        icon: <Sun />,
        run: act(() => set('mode', 'light')),
      },
      {
        id: 't-dark',
        label: 'Switch to dark mode',
        group: 'Appearance',
        icon: <Moon />,
        run: act(() => set('mode', 'dark')),
      },
      {
        id: 't-sys',
        label: 'Follow system theme',
        group: 'Appearance',
        icon: <Monitor />,
        run: act(() => set('mode', 'system')),
      },
      ...accents.map((a) => ({
        id: `acc-${a}`,
        label: `Accent: ${a[0].toUpperCase() + a.slice(1)}`,
        group: 'Appearance',
        icon: <Palette />,
        run: act(() => set('accent', a)),
        keywords: 'theme color neon',
      })),
      {
        id: 'sound',
        label: prefs.sounds ? 'Mute notification sounds' : 'Enable notification sounds',
        group: 'Preferences',
        icon: <Volume2 />,
        run: act(() => set('sounds', !prefs.sounds)),
      },
      {
        id: 'side',
        label: prefs.sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar',
        group: 'Preferences',
        icon: <ChevronsLeft />,
        run: act(() => set('sidebarCollapsed', !prefs.sidebarCollapsed)),
      },
      ...(containers ?? []).map((c) => ({
        id: `ctr-${c.id}`,
        label: c.name,
        hint: c.state,
        group: 'Containers',
        icon: <Box />,
        run: go(`/docker?q=${encodeURIComponent(c.name)}`),
        keywords: c.image,
      })),
      ...(vms?.vms ?? []).map((v) => ({
        id: `vm-${v.id}`,
        label: v.name,
        hint: v.state,
        group: 'Virtual machines',
        icon: <MonitorPlay />,
        run: go(`/vms?q=${encodeURIComponent(v.name)}`),
        keywords: v.os,
      })),
      {
        id: 'logout',
        label: 'Sign out',
        group: 'Account',
        icon: <LogOut />,
        run: act(() => void logout()),
      },
    ];
  }, [open, navigate, onClose, set, prefs.sounds, prefs.sidebarCollapsed, containers, vms, logout, can]);

  const { flatResults, groupedResults } = useMemo(() => {
    const needle = q.trim().toLowerCase();
    let matched: CommandItem[];
    if (!needle) {
      matched = cmds.filter((c) => c.group !== 'Containers' && c.group !== 'Virtual machines');
    } else {
      const score = (c: CommandItem) => {
        const hay = `${c.label} ${c.keywords ?? ''} ${c.group}`.toLowerCase();
        if (c.label.toLowerCase().startsWith(needle)) return 3;
        if (hay.includes(needle)) return 2;
        let p = 0;
        for (const ch of hay) if (ch === needle[p]) p++;
        return p === needle.length ? 1 : 0;
      };
      matched = cmds
        .map((c) => [c, score(c)] as const)
        .filter(([, s]) => s > 0)
        .sort((a, b) => b[1] - a[1])
        .map(([c]) => c);
    }

    const groupMap = new Map<string, CommandItem[]>();
    for (const item of matched) {
      let bucket = groupMap.get(item.group);
      if (!bucket) {
        bucket = [];
        groupMap.set(item.group, bucket);
      }
      bucket.push(item);
    }

    const flat: CommandItem[] = [];
    const groups: { name: string; items: { item: CommandItem; flatIndex: number }[] }[] = [];
    for (const [name, bucket] of groupMap.entries()) {
      const entries = bucket.map((item) => {
        const flatIndex = flat.length;
        flat.push(item);
        return { item, flatIndex };
      });
      groups.push({ name, items: entries });
    }

    return { flatResults: flat, groupedResults: groups };
  }, [q, cmds]);

  useEffect(() => {
    setIdx(0);
  }, [q]);

  useEffect(() => {
    const active = flatResults[idx];
    if (active) {
      document.getElementById(`cmd-${active.id}`)?.scrollIntoView({ block: 'nearest' });
    }
  }, [idx, flatResults]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setIdx((i) => Math.min(Math.max(0, flatResults.length - 1), i + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setIdx((i) => Math.max(0, i - 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      flatResults[idx]?.run();
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="dialog !mb-auto !mt-[12vh]"
      data-size="lg"
      aria-label="Command palette"
      {...(supportsClosedBy ? ({ closedby: 'any' } as Record<string, string>) : {})}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClose={() => {
        if (open) onClose();
      }}
      onPointerDown={(e) => {
        backdropDown.current = !supportsClosedBy && e.target === e.currentTarget;
      }}
      onPointerUp={(e) => {
        if (backdropDown.current && e.target === e.currentTarget) onClose();
        backdropDown.current = false;
      }}
    >
      <div className="flex items-center gap-3 border-b border-line px-5 focus-within:ring-2 focus-within:ring-inset focus-within:ring-accent/70">
        <Search className="size-5 flex-none text-accent" aria-hidden />
        <input
          ref={inputRef}
          id={`${baseId}-search`}
          name="commandSearch"
          className="h-14 flex-1 bg-transparent text-[15px] outline-none placeholder:text-subtle"
          placeholder="Search pages, containers, actions…"
          aria-label="Search commands"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={onKeyDown}
          role="combobox"
          aria-expanded={flatResults.length > 0}
          aria-controls="cmd-list"
          aria-activedescendant={flatResults[idx] ? `cmd-${flatResults[idx].id}` : undefined}
          aria-autocomplete="list"
        />
        <kbd className="kbd" aria-hidden="true">Esc</kbd>
      </div>

      {flatResults.length === 0 && (
        <div role="status" aria-live="polite" className="px-3 py-10 text-center text-sm text-muted">
          No results for “{q}”
        </div>
      )}
      <div
        id="cmd-list"
        role="listbox"
        aria-label="Results"
        hidden={flatResults.length === 0}
        className="max-h-[50vh] overflow-y-auto p-2"
      >
        {groupedResults.map((group, gi) => {
          const headingId = `${baseId}-grp-${gi}`;
          return (
            <div key={group.name} role="group" aria-labelledby={headingId}>
              <p id={headingId} className="eyebrow px-3 pb-1 pt-3">
                {group.name}
              </p>
              {group.items.map(({ item, flatIndex }) => {
                const active = flatIndex === idx;
                return (
                  <div
                    key={item.id}
                    id={`cmd-${item.id}`}
                    role="option"
                    aria-selected={active}
                    onMouseMove={() => setIdx(flatIndex)}
                    onClick={item.run}
                    className={cn(
                      'flex cursor-pointer items-center gap-3 rounded-xl px-3 py-2.5 text-sm transition-colors [&>svg]:size-4',
                      active ? 'bg-accent/15 text-ink' : 'text-muted',
                    )}
                  >
                    <span className={cn('[&>svg]:size-4', active && 'text-accent')} aria-hidden>
                      {item.icon}
                    </span>
                    <span className="flex-1">{item.label}</span>
                    {item.hint && <span className="text-xs capitalize text-subtle">{item.hint}</span>}
                    {active && <CornerDownLeft className="size-3.5 text-subtle" aria-hidden />}
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>

      <div className="flex gap-4 border-t border-line px-5 py-2.5 text-[11px] text-subtle">
        <span className="flex items-center gap-1.5">
          <kbd className="kbd">↑</kbd>
          <kbd className="kbd">↓</kbd> navigate
        </span>
        <span className="flex items-center gap-1.5">
          <kbd className="kbd">↵</kbd> select
        </span>
      </div>
    </dialog>
  );
}
