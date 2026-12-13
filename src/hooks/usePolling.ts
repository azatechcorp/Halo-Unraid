import { useEffect, useRef } from 'react';

/* Visibility-aware non-overlapping interval hook:
   - Never stacks overlapping async polls if a request takes longer than `ms`.
   - Does not start polling while the document is hidden; executes immediately on tab focus.
   - Aborts its AbortSignal on unmount or dependency change. */
export function usePolling(
  fn: (signal: AbortSignal) => void | Promise<void>,
  ms: number,
  enabled = true,
) {
  const fnRef = useRef(fn);
  fnRef.current = fn;

  useEffect(() => {
    if (!enabled) return;
    const ctrl = new AbortController();
    let inFlight = false;
    let timer: ReturnType<typeof setInterval> | undefined;

    const tick = () => {
      if (inFlight || ctrl.signal.aborted || document.hidden) return;
      inFlight = true;
      Promise.resolve()
        .then(() => fnRef.current(ctrl.signal))
        .catch(() => {})
        .finally(() => {
          inFlight = false;
        });
    };

    const startTimer = () => {
      if (timer) clearInterval(timer);
      if (!document.hidden && !ctrl.signal.aborted) {
        timer = setInterval(tick, ms);
      }
    };

    startTimer();

    const onVisibility = () => {
      if (timer) {
        clearInterval(timer);
        timer = undefined;
      }
      if (!document.hidden && !ctrl.signal.aborted) {
        tick();
        startTimer();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      ctrl.abort();
      if (timer) clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [ms, enabled]);
}
