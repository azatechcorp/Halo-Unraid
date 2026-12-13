type ViewTransitionHandle = {
  ready: Promise<void>;
  finished: Promise<void>;
  updateCallbackDone: Promise<void>;
};

type ViewTransitionDocument = Document & {
  startViewTransition?: (cb: () => void) => ViewTransitionHandle;
};

export function withTransition(update: () => void, enabled = true) {
  const doc = document as ViewTransitionDocument;
  const reduced =
    window.matchMedia('(prefers-reduced-motion: reduce)').matches ||
    document.documentElement.dataset.motion === 'reduce';
  if (!enabled || reduced || document.hidden || !doc.startViewTransition) {
    update();
    return;
  }
  try {
    const t = doc.startViewTransition(update);
    for (const p of [t.ready, t.finished, t.updateCallbackDone]) {
      p?.catch(() => {});
    }
  } catch {
    update();
  }
}
