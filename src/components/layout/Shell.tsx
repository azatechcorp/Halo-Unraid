import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Sidebar } from './Sidebar';
import { Topbar } from './Topbar';
import { TabBar } from './TabBar';
import { CommandPalette } from './CommandPalette';
import { Modal } from '../ui/Modal';
import { useTheme } from '@/lib/theme';
import { useRouter } from '@/lib/router';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { cn } from '@/lib/format';
import { Command } from '../icons';

const CHORDS: Record<string, { path: string; label: string }> = {
  h: { path: '/', label: 'Dashboard' },
  v: { path: '/vms', label: 'Virtual machines' },
  d: { path: '/docker', label: 'Docker' },
  s: { path: '/stacks', label: 'Stacks' },
  f: { path: '/files', label: 'Files' },
  a: { path: '/array', label: 'Array & Parity' },
  k: { path: '/disks', label: 'Disks & Health' },
  z: { path: '/zfs', label: 'ZFS Master' },
  b: { path: '/backups', label: 'Backups' },
  t: { path: '/tools', label: 'Tools' },
  u: { path: '/users', label: 'Users & Access' },
  l: { path: '/logs', label: 'Logs & Alerts' },
  ',': { path: '/settings', label: 'Settings' },
};

export function Shell({ children }: { children: ReactNode }) {
  const [menu, setMenu] = useState(false);
  const [palette, setPalette] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const { prefs } = useTheme();
  const { navigate } = useRouter();
  const desktop = useMediaQuery('(min-width: 1024px)');
  const chordArmedRef = useRef(false);
  const chordTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const closeMenu = useCallback(() => setMenu(false), []);
  const openMenu = useCallback(() => setMenu(true), []);
  const closePalette = useCallback(() => setPalette(false), []);
  const openPalette = useCallback(() => setPalette(true), []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPalette((p) => !p);
        return;
      }

      const target = e.target as HTMLElement | null;
      if (
        e.metaKey ||
        e.ctrlKey ||
        e.altKey ||
        target?.closest('input, textarea, select, [contenteditable], .xterm') ||
        document.querySelector('dialog[open]')
      ) {
        return;
      }

      if (prefs.shortcuts === false) return;

      if (chordArmedRef.current) {
        chordArmedRef.current = false;
        clearTimeout(chordTimerRef.current);
        const dest = CHORDS[e.key.toLowerCase()];
        if (dest) {
          e.preventDefault();
          navigate(dest.path);
          return;
        }
      }

      if (e.key === 'g') {
        chordArmedRef.current = true;
        clearTimeout(chordTimerRef.current);
        chordTimerRef.current = setTimeout(() => {
          chordArmedRef.current = false;
        }, 900);
        return;
      }

      if (e.key === '/') {
        const searchBox = document.querySelector<HTMLInputElement>('main input[type="search"]');
        if (searchBox) {
          e.preventDefault();
          searchBox.focus();
        }
      } else if (e.key === '?') {
        e.preventDefault();
        setHelpOpen(true);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => {
      clearTimeout(chordTimerRef.current);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [navigate, prefs.shortcuts]);

  const mobileInert = !desktop && menu;

  return (
    <>
      <a
        href="#main"
        className="skip-link btn btn-primary"
        onClick={(e) => {
          e.preventDefault();
          document.getElementById('main')?.focus();
        }}
      >
        Skip to content
      </a>

      <Sidebar mobileOpen={menu} onClose={closeMenu} />

      <div
        inert={mobileInert}
        className={cn(
          'min-h-dvh transition-[padding] duration-500 ease-[var(--ease-out-expo)]',
          prefs.sidebarCollapsed
            ? 'lg:pl-[calc(76px+var(--frame))]'
            : 'lg:pl-[calc(var(--sidebar-w)+var(--frame))]',
        )}
      >
        <Topbar onPalette={openPalette} />
        <main
          id="main"
          tabIndex={-1}
          className="mx-auto max-w-[1600px] px-4 pb-32 pt-5 outline-none sm:px-6 lg:px-8 lg:pb-16"
        >
          {children}
        </main>
      </div>

      <TabBar onMore={openMenu} moreOpen={menu} inert={mobileInert} />
      <CommandPalette open={palette} onClose={closePalette} />

      <Modal
        open={helpOpen}
        onClose={() => setHelpOpen(false)}
        title="Keyboard shortcuts"
        description="Navigate Halo without leaving the keyboard."
        icon={<Command />}
      >
        <div className="space-y-4 text-sm">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div className="flex items-center justify-between rounded-xl border border-line bg-surface-2 px-3 py-2">
              <span>Command palette</span>
              <span className="flex gap-1">
                <kbd className="kbd">Ctrl</kbd>
                <kbd className="kbd">K</kbd>
              </span>
            </div>
            <div className="flex items-center justify-between rounded-xl border border-line bg-surface-2 px-3 py-2">
              <span>Focus page search</span>
              <kbd className="kbd">/</kbd>
            </div>
            {Object.entries(CHORDS).map(([key, item]) => (
              <div
                key={key}
                className="flex items-center justify-between rounded-xl border border-line bg-surface-2 px-3 py-2"
              >
                <span>{item.label}</span>
                <span className="flex gap-1">
                  <kbd className="kbd">g</kbd>
                  <kbd className="kbd">{key}</kbd>
                </span>
              </div>
            ))}
          </div>
        </div>
      </Modal>
    </>
  );
}
