import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';

/* Shared resource cache & poller:
   - Structural sharing keeps unchanged object/array references stable across polls.
   - Microtask-coalesced mount fetch picks the highest-priority fetcher in the commit
     (preventing lite + detail double-fetch on initial Dashboard mount).
   - Generation counter prevents stale in-flight polls from overwriting optimistic mutate() calls.
   - Automatic pause on background tabs with immediate catch-up on visibility restore. */

interface Snapshot<T> {
  data: T | undefined;
  error: Error | undefined;
  refreshing: boolean;
}

interface Entry<T = unknown> {
  key: string;
  data: T | undefined;
  error: Error | undefined;
  refreshing: boolean;
  inflight: Promise<void> | null;
  inflightPriority: number;
  pendingReload: boolean;
  scheduledMountLoad: boolean;
  mutateGen: number;
  fetcher: (() => Promise<T>) | null;
  fetchers: Map<symbol, { fn: () => Promise<T>; priority: number }>;
  subs: Set<() => void>;
  intervals: Map<symbol, number>;
  timer: ReturnType<typeof setInterval> | undefined;
  timerMs: number;
  evictTimer: ReturnType<typeof setTimeout> | undefined;
  lastUsedAt: number;
  snapshot: Snapshot<T>;
}

const store = new Map<string, Entry>();
const IDLE_EVICT_MS = 60_000;
const MAX_IDLE_ENTRIES = 32;

function scheduleIdleEviction(e: Entry) {
  if (e.evictTimer) {
    clearTimeout(e.evictTimer);
    e.evictTimer = undefined;
  }
  if (e.subs.size > 0 || e.fetchers.size > 0 || e.inflight) return;
  e.fetcher = null;
  e.lastUsedAt = Date.now();
  e.evictTimer = setTimeout(() => {
    e.evictTimer = undefined;
    if (e.subs.size === 0 && e.fetchers.size === 0 && !e.inflight) {
      if (e.timer) clearInterval(e.timer);
      store.delete(e.key);
    }
  }, IDLE_EVICT_MS);

  // Also enforce an LRU cap on unsubscribed cached entries immediately
  const idle: Entry[] = [];
  for (const item of store.values()) {
    if (item.subs.size === 0 && item.fetchers.size === 0 && !item.inflight) idle.push(item);
  }
  if (idle.length > MAX_IDLE_ENTRIES) {
    idle.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    for (const old of idle.slice(0, idle.length - MAX_IDLE_ENTRIES)) {
      if (old.evictTimer) clearTimeout(old.evictTimer);
      if (old.timer) clearInterval(old.timer);
      store.delete(old.key);
    }
  }
}

function getOrCreateEntry<T>(key: string, fetcher: () => Promise<T>): Entry<T> {
  let e = store.get(key) as Entry<T> | undefined;
  if (!e) {
    e = {
      key,
      data: undefined,
      error: undefined,
      refreshing: false,
      inflight: null,
      inflightPriority: -Infinity,
      pendingReload: false,
      scheduledMountLoad: false,
      mutateGen: 0,
      fetcher,
      fetchers: new Map(),
      subs: new Set(),
      intervals: new Map(),
      timer: undefined,
      timerMs: 0,
      evictTimer: undefined,
      lastUsedAt: Date.now(),
      snapshot: { data: undefined, error: undefined, refreshing: false },
    };
    store.set(key, e as Entry);
  }
  if (e.evictTimer) {
    clearTimeout(e.evictTimer);
    e.evictTimer = undefined;
  }
  e.lastUsedAt = Date.now();
  e.fetcher = fetcher;
  return e;
}

function selectActiveFetcher<T>(e: Entry<T>): { fn: () => Promise<T>; priority: number } | null {
  let best: { fn: () => Promise<T>; priority: number } | null = null;
  for (const candidate of e.fetchers.values()) {
    if (!best || candidate.priority > best.priority) best = candidate;
  }
  if (best) return best;
  return e.fetcher ? { fn: e.fetcher, priority: 0 } : null;
}

function emit(e: Entry) {
  e.snapshot = { data: e.data, error: e.error, refreshing: e.refreshing };
  e.subs.forEach((cb) => cb());
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' &&
  v !== null &&
  (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

export function share<T>(prev: unknown, next: T): T {
  if (Object.is(prev, next)) return prev as T;
  if (Array.isArray(prev) && Array.isArray(next)) {
    let unchanged = prev.length === next.length;
    const out = next.map((item, idx) => {
      const merged = share(prev[idx], item);
      if (merged !== prev[idx]) unchanged = false;
      return merged;
    });
    return (unchanged ? prev : out) as T;
  }
  if (isPlainObject(prev) && isPlainObject(next)) {
    const keys = Object.keys(next);
    let unchanged = keys.length === Object.keys(prev).length;
    const out: Record<string, unknown> = {};
    for (const k of keys) {
      const merged = share(prev[k], next[k]);
      out[k] = merged;
      if (merged !== prev[k] || !Object.hasOwn(prev, k)) unchanged = false;
    }
    return (unchanged ? prev : out) as T;
  }
  return next;
}

function loadEntry(e: Entry, silent = false): Promise<void> {
  const best = selectActiveFetcher(e);
  if (!best) return Promise.resolve();
  if (e.inflight) {
    if (best.priority > e.inflightPriority) e.pendingReload = true;
    return e.inflight;
  }
  if (!silent) {
    e.refreshing = true;
    emit(e);
  }

  const startData = e.data;
  const startError = e.error;
  const startGen = e.mutateGen;
  e.inflightPriority = best.priority;
  e.pendingReload = false;

  e.inflight = best
    .fn()
    .then((nextData) => {
      // Do not clobber an optimistic mutate() that happened while this request was in flight
      if (e.mutateGen !== startGen) {
        e.pendingReload = true;
        return;
      }
      e.data = share(e.data, nextData);
      e.error = undefined;
    })
    .catch((err) => {
      if (e.mutateGen !== startGen) return;
      const nextErr = err instanceof Error ? err : new Error(String(err));
      const prevErr = e.error as (Error & { status?: number }) | undefined;
      e.error =
        prevErr &&
        prevErr.message === nextErr.message &&
        prevErr.constructor === nextErr.constructor &&
        prevErr.status === (nextErr as Error & { status?: number }).status
          ? prevErr
          : nextErr;
    })
    .finally(() => {
      const wasRefreshing = e.refreshing;
      const shouldRerun = e.pendingReload;
      e.refreshing = false;
      e.inflight = null;
      e.inflightPriority = -Infinity;
      e.pendingReload = false;
      if (wasRefreshing || e.data !== startData || e.error !== startError) emit(e);
      if (shouldRerun && e.subs.size > 0) void loadEntry(e, true);
      else if (e.subs.size === 0 && e.fetchers.size === 0) scheduleIdleEviction(e);
    });

  return e.inflight;
}

function reschedule(e: Entry) {
  const activeIntervals = [...e.intervals.values()].filter((ms) => ms > 0);
  const fastest = activeIntervals.length > 0 ? Math.min(...activeIntervals) : Infinity;
  const wantMs = Number.isFinite(fastest) && !document.hidden ? fastest : 0;
  if (wantMs === e.timerMs) return;
  if (e.timer) clearInterval(e.timer);
  e.timer = wantMs ? setInterval(() => void loadEntry(e, true), wantMs) : undefined;
  e.timerMs = wantMs;
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    for (const e of store.values()) {
      if (e.intervals.size === 0) continue;
      reschedule(e);
      if (!document.hidden && e.subs.size > 0) void loadEntry(e, true);
    }
  });
}

export interface Resource<T> {
  data: T | undefined;
  error: Error | undefined;
  loading: boolean;
  refreshing: boolean;
  refresh: () => Promise<void>;
  mutate: (next: T | ((prev: T | undefined) => T | undefined)) => void;
}

export function useResource<T>(
  key: string,
  fetcher: () => Promise<T>,
  opts: { interval?: number; enabled?: boolean; priority?: number } = {},
): Resource<T> {
  const { interval = 0, enabled = true, priority = 0 } = opts;
  const e = getOrCreateEntry(key, fetcher);
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;

  const snap = useSyncExternalStore(
    useCallback(
      (cb: () => void) => {
        if (e.evictTimer) {
          clearTimeout(e.evictTimer);
          e.evictTimer = undefined;
        }
        e.subs.add(cb);
        return () => {
          e.subs.delete(cb);
          scheduleIdleEviction(e as Entry);
        };
      },
      [e],
    ),
    () => e.snapshot,
    () => e.snapshot,
  );

  useEffect(() => {
    if (!enabled) return;
    const subId = Symbol(key);
    e.fetchers.set(subId, { fn: () => fetcherRef.current(), priority });
    e.intervals.set(subId, interval);
    reschedule(e as Entry);

    // Coalesce all synchronous subscriber mounts in the same React commit so the highest-priority
    // fetcher wins immediately without firing a redundant lower-priority request first.
    if (!e.scheduledMountLoad) {
      e.scheduledMountLoad = true;
      queueMicrotask(() => {
        e.scheduledMountLoad = false;
        if (e.fetchers.size > 0) {
          void loadEntry(e as Entry, e.data !== undefined);
        }
      });
    } else if (e.inflight && priority > e.inflightPriority) {
      e.pendingReload = true;
    }

    return () => {
      e.fetchers.delete(subId);
      e.intervals.delete(subId);
      reschedule(e as Entry);
      scheduleIdleEviction(e as Entry);
    };
  }, [e, key, interval, enabled, priority]);

  const refresh = useCallback(() => loadEntry(e as Entry), [e]);
  const mutate = useCallback(
    (next: T | ((prev: T | undefined) => T | undefined)) => {
      e.mutateGen++;
      const val =
        typeof next === 'function' ? (next as (prev: T | undefined) => T | undefined)(e.data) : next;
      e.data = val;
      emit(e as Entry);
    },
    [e],
  );

  return {
    data: snap.data,
    error: snap.error,
    loading: snap.data === undefined && !snap.error,
    refreshing: snap.refreshing,
    refresh,
    mutate,
  };
}

export function clearResources() {
  for (const [key, e] of [...store.entries()]) {
    if (e.evictTimer) {
      clearTimeout(e.evictTimer);
      e.evictTimer = undefined;
    }
    if (e.timer) {
      clearInterval(e.timer);
      e.timer = undefined;
      e.timerMs = 0;
    }
    e.mutateGen++;
    e.data = undefined;
    e.error = undefined;
    e.refreshing = false;
    e.fetcher = null;
    if (e.subs.size === 0 && e.fetchers.size === 0) {
      store.delete(key);
    } else {
      emit(e);
    }
  }
}
