import { createContext, use, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { store } from './storage';
import { withTransition } from './transition';

export type Mode = 'system' | 'light' | 'dark';
export type Accent = 'opus' | 'aurora' | 'solar' | 'mono';

export interface ThemePrefs {
  mode: Mode;
  accent: Accent;
  contrast: 'normal' | 'more';
  motion: 'full' | 'reduce';
  glass: boolean;
  density: 'comfortable' | 'compact';
  sounds: boolean;
  shortcuts: boolean;
  sidebarCollapsed: boolean;
}

export function prefersReducedMotion(): boolean {
  if (typeof document !== 'undefined' && document.documentElement.dataset.motion === 'reduce') {
    return true;
  }
  if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
    return true;
  }
  return false;
}

function systemPrefersLight(): boolean {
  const pinned = document.documentElement.getAttribute('data-theme');
  if (pinned === 'light' || pinned === 'dark') return pinned === 'light';
  if (window.HALO_UNTRUSTED_SYSTEM_THEME) return false;
  return window.matchMedia('(prefers-color-scheme: light)').matches;
}

const DEFAULTS: ThemePrefs = {
  mode: 'system',
  accent: 'opus',
  contrast: 'normal',
  motion: 'full',
  glass: true,
  density: 'comfortable',
  sounds: true,
  shortcuts: true,
  sidebarCollapsed: false,
};

const STORAGE_KEY = 'halo.theme';

interface ThemeContextValue {
  prefs: ThemePrefs;
  resolved: 'light' | 'dark';
  set: <K extends keyof ThemePrefs>(key: K, val: ThemePrefs[K]) => void;
  reset: () => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [prefs, setPrefs] = useState<ThemePrefs>(() => store.get(STORAGE_KEY, DEFAULTS));
  const [systemLight, setSystemLight] = useState<boolean>(systemPrefersLight);

  useEffect(() => {
    const mql = window.matchMedia('(prefers-color-scheme: light)');
    const sync = () => setSystemLight(systemPrefersLight());
    mql.addEventListener('change', sync);
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => {
      mql.removeEventListener('change', sync);
      observer.disconnect();
    };
  }, []);

  const resolved: 'light' | 'dark' =
    prefs.mode === 'system' ? (systemLight ? 'light' : 'dark') : prefs.mode;

  useEffect(() => {
    const ds = document.documentElement.dataset;
    ds.mode = resolved;
    ds.accent = prefs.accent;
    ds.contrast = prefs.contrast;
    ds.motion = prefs.motion;
    ds.glass = prefs.glass ? 'on' : 'off';
    ds.density = prefs.density;
    store.set(STORAGE_KEY, prefs);
    document.querySelectorAll('meta[name="theme-color"]').forEach((meta) => {
      meta.setAttribute('content', resolved === 'light' ? '#f5f5fa' : '#07070c');
    });
  }, [prefs, resolved]);

  const set = useCallback(
    <K extends keyof ThemePrefs>(key: K, val: ThemePrefs[K]) => {
      const apply = () => setPrefs((prev) => ({ ...prev, [key]: val }));
      withTransition(apply, (key === 'mode' || key === 'accent') && prefs.motion === 'full');
    },
    [prefs.motion],
  );

  const reset = useCallback(() => setPrefs(DEFAULTS), []);

  const value = useMemo(
    () => ({ prefs, resolved, set, reset }),
    [prefs, resolved, set, reset],
  );

  return <ThemeContext value={value}>{children}</ThemeContext>;
}

export function useTheme(): ThemeContextValue {
  const ctx = use(ThemeContext);
  if (!ctx) throw new Error('useTheme must be used inside ThemeProvider');
  return ctx;
}
