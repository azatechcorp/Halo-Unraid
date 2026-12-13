import {
  createContext,
  use,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { CircleCheck, CircleX, Info, TriangleAlert, X } from '../icons';
import { playTone, type Tone } from '@/lib/sound';
import { useTheme } from '@/lib/theme';

export interface ToastInput {
  title: string;
  body?: ReactNode;
  tone?: Tone;
  duration?: number;
  action?: { label: string; onClick: () => void };
}

interface ToastItem extends Required<Pick<ToastInput, 'title' | 'tone' | 'duration'>> {
  id: number;
  body?: ReactNode;
  action?: ToastInput['action'];
  leaving?: boolean;
}

export type ToastFn = ((t: ToastInput) => number) & {
  success: (title: string, body?: ReactNode) => number;
  error: (title: string, body?: ReactNode) => number;
  info: (title: string, body?: ReactNode) => number;
  warning: (title: string, body?: ReactNode) => number;
  promise: <T>(
    p: Promise<T>,
    m: {
      loading: string;
      success: string | ((v: T) => string);
      error?: string | ((e: Error) => string);
    },
  ) => Promise<T>;
  update: (id: number, t: ToastInput) => void;
};

const ToastContext = createContext<ToastFn | null>(null);

const ICON: Record<Tone, ReactNode> = {
  success: <CircleCheck className="text-ok" />,
  error: <CircleX className="text-danger" />,
  warning: <TriangleAlert className="text-warn" />,
  info: <Info className="text-info" />,
};

const COLOR: Record<Tone, string> = {
  success: 'text-ok',
  error: 'text-danger',
  warning: 'text-warn',
  info: 'text-info',
};

const supportsPopover =
  typeof HTMLElement !== 'undefined' && 'showPopover' in HTMLElement.prototype;

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const { prefs } = useTheme();
  const soundRef = useRef(prefs.sounds);
  soundRef.current = prefs.sounds;
  const seq = useRef(0);
  const timers = useRef(
    new Map<
      number,
      {
        timer?: ReturnType<typeof setTimeout>;
        remaining: number;
        startedAt: number;
        paused: boolean;
      }
    >(),
  );
  const exitTimers = useRef(new Map<number, ReturnType<typeof setTimeout>>());
  const itemsCountRef = useRef(0);
  itemsCountRef.current = items.length;

  const clearItemTimer = useCallback((id: number) => {
    const entry = timers.current.get(id);
    if (entry?.timer) clearTimeout(entry.timer);
    timers.current.delete(id);
    const exitTimer = exitTimers.current.get(id);
    if (exitTimer) {
      clearTimeout(exitTimer);
      exitTimers.current.delete(id);
    }
  }, []);

  const dismiss = useCallback(
    (id: number) => {
      setItems((xs) => xs.map((t) => (t.id === id ? { ...t, leaving: true } : t)));
      clearItemTimer(id);
      const timer = setTimeout(() => {
        exitTimers.current.delete(id);
        setItems((xs) => xs.filter((x) => x.id !== id));
      }, 240);
      exitTimers.current.set(id, timer);
    },
    [clearItemTimer],
  );

  const armTimer = useCallback(
    (id: number, ms: number) => {
      clearItemTimer(id);
      if (ms <= 0) return;
      timers.current.set(id, {
        remaining: ms,
        startedAt: Date.now(),
        paused: false,
        timer: setTimeout(() => dismiss(id), ms),
      });
    },
    [clearItemTimer, dismiss],
  );

  const pauseTimer = useCallback((id: number) => {
    const entry = timers.current.get(id);
    if (!entry || entry.paused) return;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = undefined;
    entry.remaining = Math.max(250, entry.remaining - (Date.now() - entry.startedAt));
    entry.paused = true;
  }, []);

  const resumeTimer = useCallback(
    (id: number) => {
      const entry = timers.current.get(id);
      if (!entry || !entry.paused) return;
      entry.paused = false;
      entry.startedAt = Date.now();
      entry.timer = setTimeout(() => dismiss(id), entry.remaining);
    },
    [dismiss],
  );

  useEffect(
    () => () => {
      timers.current.forEach((v) => {
        if (v.timer) clearTimeout(v.timer);
      });
      timers.current.clear();
      exitTimers.current.forEach((t) => clearTimeout(t));
      exitTimers.current.clear();
    },
    [],
  );

  const show = useCallback(
    (input: ToastInput) => {
      const id = ++seq.current;
      const item: ToastItem = {
        id,
        title: input.title,
        body: input.body,
        tone: input.tone ?? 'info',
        duration: input.duration ?? (input.action ? 0 : input.tone === 'error' ? 7000 : 4200),
        action: input.action,
      };
      setItems((xs) => {
        if (xs.length >= 4) {
          for (const evicted of xs.slice(0, -3)) clearItemTimer(evicted.id);
        }
        return [...xs.slice(-3), item];
      });
      if (soundRef.current) playTone(item.tone);
      if (item.duration > 0) armTimer(id, item.duration);
      return id;
    },
    [armTimer, clearItemTimer],
  );

  const update = useCallback(
    (id: number, input: ToastInput) => {
      setItems((xs) =>
        xs.map((t) =>
          t.id === id
            ? {
                ...t,
                ...input,
                tone: input.tone ?? t.tone,
                duration: input.duration ?? 4200,
              }
            : t,
        ),
      );
      if (soundRef.current && input.tone) playTone(input.tone);
      const d = input.duration ?? 4200;
      if (d > 0) armTimer(id, d);
      else clearItemTimer(id);
    },
    [armTimer, clearItemTimer],
  );

  const toastApi = useMemo(() => {
    const fn = ((t: ToastInput) => show(t)) as ToastFn;
    fn.update = update;
    fn.success = (title, body) => show({ title, body, tone: 'success' });
    fn.error = (title, body) => show({ title, body, tone: 'error' });
    fn.info = (title, body) => show({ title, body, tone: 'info' });
    fn.warning = (title, body) => show({ title, body, tone: 'warning' });
    fn.promise = async (p, m) => {
      const id = show({ title: m.loading, tone: 'info', duration: 0 });
      try {
        const val = await p;
        update(id, {
          title: typeof m.success === 'function' ? m.success(val) : m.success,
          tone: 'success',
        });
        return val;
      } catch (e) {
        const err = e instanceof Error ? e : new Error(String(e));
        update(id, {
          title: m.error
            ? typeof m.error === 'function'
              ? m.error(err)
              : m.error
            : 'Something went wrong',
          body: err.message,
          tone: 'error',
          duration: 7000,
        });
        throw err;
      }
    };
    return fn;
  }, [show, update]);

  const layerRef = useRef<HTMLElement>(null);

  const promoteLayer = useCallback(() => {
    const el = layerRef.current as
      | (HTMLElement & { showPopover?: () => void; hidePopover?: () => void })
      | null;
    if (!el || !supportsPopover) return;
    try {
      if (itemsCountRef.current > 0) {
        if (el.matches(':popover-open')) el.hidePopover?.();
        el.showPopover?.();
      } else if (el.matches(':popover-open')) {
        el.hidePopover?.();
      }
    } catch {
      // Fallback to z-[60] fixed positioning
    }
  }, []);

  useLayoutEffect(() => {
    promoteLayer();
  }, [items.length, items[items.length - 1]?.id, promoteLayer]);

  // Whenever any modal <dialog> opens while toasts are visible, re-promote the toast
  // popover so it stays above the new <dialog> in the browser's top-layer stack.
  useEffect(() => {
    if (!supportsPopover || typeof MutationObserver === 'undefined') return;
    const mo = new MutationObserver((records) => {
      if (itemsCountRef.current === 0) return;
      for (const r of records) {
        if (
          r.target instanceof HTMLDialogElement &&
          r.target.open &&
          r.attributeName === 'open'
        ) {
          promoteLayer();
          break;
        }
      }
    });
    mo.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['open'] });
    return () => mo.disconnect();
  }, [promoteLayer]);

  return (
    <ToastContext value={toastApi}>
      {children}
      <section
        ref={layerRef}
        {...(supportsPopover ? { popover: 'manual' as const } : {})}
        aria-label="Notifications"
        className="toast-layer pointer-events-none fixed inset-x-0 bottom-[calc(5.25rem+env(safe-area-inset-bottom,0px))] top-auto z-[60] flex flex-col items-center gap-2 p-4 sm:left-auto sm:right-2 sm:items-end lg:bottom-2"
      >
        <ol className="flex flex-col gap-2">
          {items.map((t) => (
            <li
              key={t.id}
              className={`toast ${COLOR[t.tone]}`}
              data-leaving={t.leaving || undefined}
              onMouseEnter={() => pauseTimer(t.id)}
              onMouseLeave={(e) => {
                if (!e.currentTarget.contains(document.activeElement)) resumeTimer(t.id);
              }}
              onFocus={() => pauseTimer(t.id)}
              onBlur={(e) => {
                if (
                  !e.currentTarget.contains(e.relatedTarget as Node | null) &&
                  !e.currentTarget.matches(':hover')
                ) {
                  resumeTimer(t.id);
                }
              }}
            >
              <span className="mt-0.5 flex-none [&>svg]:size-[18px]" aria-hidden>
                {ICON[t.tone]}
              </span>
              <div
                className="min-w-0 flex-1 text-ink"
                role={t.tone === 'error' ? 'alert' : 'status'}
              >
                <p className="text-sm font-medium">{t.title}</p>
                {t.body && <div className="mt-0.5 text-[13px] text-muted">{t.body}</div>}
                {t.action && (
                  <button
                    type="button"
                    className="mt-2 text-[13px] font-medium text-accent hover:underline"
                    onClick={() => {
                      t.action!.onClick();
                      dismiss(t.id);
                    }}
                  >
                    {t.action.label}
                  </button>
                )}
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-sm btn-icon -mr-2 -mt-1 text-subtle"
                onClick={() => dismiss(t.id)}
              >
                <X />
                <span className="sr-only">Dismiss notification</span>
              </button>
              {t.duration > 0 && (
                <span
                  className="toast-bar"
                  style={{ animationDuration: `${t.duration}ms` }}
                  aria-hidden
                />
              )}
            </li>
          ))}
        </ol>
      </section>
    </ToastContext>
  );
}

export function useToast(): ToastFn {
  const ctx = use(ToastContext);
  if (!ctx) throw new Error('useToast must be used inside ToastProvider');
  return ctx;
}
