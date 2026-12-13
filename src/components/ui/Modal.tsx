import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { X } from '../icons';

export interface ModalProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  description?: ReactNode;
  icon?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  size?: 'md' | 'lg' | 'xl' | '2xl';
  dismissible?: boolean;
  initialFocus?: string;
}

const supportsClosedBy =
  typeof HTMLDialogElement !== 'undefined' && 'closedBy' in HTMLDialogElement.prototype;
const supportsTopLayerTransition =
  typeof CSS !== 'undefined' &&
  CSS.supports('(overlay: auto) and (transition-behavior: allow-discrete)');

export function Modal({
  open,
  onClose,
  title,
  description,
  icon,
  children,
  footer,
  size = 'md',
  dismissible = true,
  initialFocus,
}: ModalProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const descId = useId();
  const returnFocus = useRef<Element | null>(null);
  const backdropDown = useRef(false);
  const programmaticClosesRef = useRef(0);
  const unmountTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);

  const openRef = useRef(open);
  openRef.current = open;

  const restoreFocus = useCallback(() => {
    const prev = returnFocus.current as HTMLElement | null;
    returnFocus.current = null;
    if (prev?.isConnected && (document.activeElement === document.body || !document.activeElement)) {
      prev.focus();
    }
  }, []);

  const cancelClosing = useRef<() => void>(() => {});
  const animateClose = useCallback(() => {
    const d = ref.current;
    if (!d?.open) return;
    const reduce =
      window.matchMedia('(prefers-reduced-motion: reduce)').matches ||
      document.documentElement.dataset.motion === 'reduce';

    if (reduce || supportsTopLayerTransition) {
      d.returnValue = '';
      programmaticClosesRef.current++;
      d.close();
      restoreFocus();
      return;
    }

    d.setAttribute('data-closing', '');
    let finished = false;
    const dialog = d;
    const cleanup = () => {
      finished = true;
      clearTimeout(safetyTimer);
      dialog.removeEventListener('animationend', onEnd);
      dialog.removeAttribute('data-closing');
    };
    const done = () => {
      if (finished) return;
      cleanup();
      dialog.returnValue = '';
      programmaticClosesRef.current++;
      dialog.close();
      restoreFocus();
    };
    const onEnd = (ev: AnimationEvent) => {
      if (ev.target === dialog && /-out$/.test(ev.animationName)) done();
    };
    const safetyTimer = setTimeout(done, 320);
    dialog.addEventListener('animationend', onEnd);
    cancelClosing.current = cleanup;
  }, [restoreFocus]);

  const scheduleUnmount = useCallback(() => {
    const reduce =
      window.matchMedia('(prefers-reduced-motion: reduce)').matches ||
      document.documentElement.dataset.motion === 'reduce';
    if (supportsTopLayerTransition && !reduce) {
      clearTimeout(unmountTimer.current);
      unmountTimer.current = setTimeout(() => {
        if (!openRef.current) setMounted(false);
      }, 250);
    } else {
      setMounted(false);
    }
  }, []);

  useEffect(
    () => () => {
      clearTimeout(unmountTimer.current);
      cancelClosing.current();
      returnFocus.current = null;
    },
    [],
  );

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open) {
      clearTimeout(unmountTimer.current);
      cancelClosing.current();
    }
    if (open && !d.open) {
      returnFocus.current = document.activeElement;
      d.returnValue = '';
      d.showModal();
      const target = initialFocus
        ? d.querySelector<HTMLElement>(initialFocus)
        : d.querySelector<HTMLElement>(
            '[autofocus]:not(:disabled), input:not([type="hidden"]):not(:disabled), select:not(:disabled), textarea:not(:disabled), button:not([data-close]):not(:disabled)',
          );
      const autoActive = document.activeElement;
      requestAnimationFrame(() => {
        const curr = document.activeElement;
        if (curr === autoActive || curr === d || curr === document.body || !d.contains(curr)) {
          target?.focus();
        }
      });
    } else if (!open && d.open && !d.hasAttribute('data-closing')) {
      animateClose();
    } else if (!open && !d.open && mounted) {
      restoreFocus();
      scheduleUnmount();
    }
  }, [open, mounted, animateClose, initialFocus, restoreFocus, scheduleUnmount]);

  const handleNativeClose = () => {
    const d = ref.current;
    if (d) d.returnValue = '';
    if (programmaticClosesRef.current > 0) {
      programmaticClosesRef.current--;
      if (!openRef.current) scheduleUnmount();
      return;
    }
    if (d?.open) return;
    if (openRef.current) {
      restoreFocus();
      if (dismissible) onClose();
      return;
    }
    scheduleUnmount();
  };

  return (
    <dialog
      ref={ref}
      className="dialog"
      data-size={size}
      aria-labelledby={titleId}
      aria-describedby={description ? descId : undefined}
      {...(supportsClosedBy ? ({ closedby: dismissible ? 'any' : 'none' } as Record<string, string>) : {})}
      onCancel={(e) => {
        e.preventDefault();
        if (dismissible) onClose();
      }}
      onClose={handleNativeClose}
      onPointerDown={(e) => {
        backdropDown.current = dismissible && !supportsClosedBy && e.target === e.currentTarget;
      }}
      onPointerUp={(e) => {
        if (backdropDown.current && e.target === e.currentTarget) onClose();
        backdropDown.current = false;
      }}
    >
      <div className="flex max-h-[calc(100dvh-2rem)] flex-col">
        <header className="flex items-start gap-3.5 px-6 pb-2 pt-5">
          {icon && (
            <span
              className="grid size-10 flex-none place-items-center rounded-xl border border-line bg-surface-2 text-accent [&>svg]:size-5"
              aria-hidden
            >
              {icon}
            </span>
          )}
          <div className="min-w-0 flex-1 pt-0.5">
            <h2 id={titleId} className="text-[17px] font-semibold tracking-tight">
              {title}
            </h2>
            {description && (
              <div id={descId} className="mt-1 text-sm text-muted">
                {description}
              </div>
            )}
          </div>
          {dismissible && (
            <button
              type="button"
              data-close
              className="btn btn-ghost btn-sm btn-icon -mr-2 -mt-1"
              onClick={onClose}
            >
              <X />
              <span className="sr-only">Close dialog</span>
            </button>
          )}
        </header>
        {mounted && children && <div className="scroll-shadow overflow-y-auto px-6 py-3">{children}</div>}
        {mounted && footer && (
          <footer className="flex flex-col-reverse gap-2 border-t border-line px-6 py-4 sm:flex-row sm:justify-end">
            {footer}
          </footer>
        )}
      </div>
    </dialog>
  );
}
