import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ChevronDown } from '../icons';
import { cn } from '@/lib/format';

/** Native <details> + <summary> disclosure (or button + until-found when header actions
 *  are present so DOM focus order stays Header toggle -> Header actions -> Body):
 *  - Animates via ::details-content with interpolate-size: allow-keywords
 *  - Automatically expands on browser Find-in-Page (Ctrl+F) */
export function Collapsible({
  title,
  subtitle,
  icon,
  defaultOpen = false,
  children,
  actions,
  className,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  icon?: ReactNode;
  defaultOpen?: boolean;
  children: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const panelId = useId();
  const bodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = bodyRef.current;
    if (!el || !actions) return;
    if (open) {
      el.removeAttribute('hidden');
    } else {
      el.setAttribute('hidden', 'until-found');
    }
    const onBeforeMatch = () => setOpen(true);
    el.addEventListener('beforematch', onBeforeMatch);
    return () => el.removeEventListener('beforematch', onBeforeMatch);
  }, [open, actions]);

  if (actions) {
    return (
      <section className={cn('glass overflow-hidden', className)}>
        <div className="flex items-center gap-2 pr-4">
          <button
            type="button"
            aria-expanded={open}
            aria-controls={panelId}
            onClick={() => setOpen((v) => !v)}
            className="flex min-w-0 flex-1 items-center gap-3 px-5 py-4 text-left transition hover:bg-surface-2/40"
          >
            {icon && (
              <span
                className="grid size-9 flex-none place-items-center rounded-xl border border-line bg-surface-2 text-accent [&>svg]:size-[18px]"
                aria-hidden
              >
                {icon}
              </span>
            )}
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[15px] font-semibold tracking-tight">{title}</span>
              {subtitle && <span className="block truncate text-xs text-subtle">{subtitle}</span>}
            </span>
            <ChevronDown
              className={cn(
                'size-4 flex-none text-subtle transition-transform duration-300',
                open && 'rotate-180',
              )}
              aria-hidden
            />
          </button>
          <div className="flex flex-none items-center gap-2">{actions}</div>
        </div>
        <div id={panelId} ref={bodyRef} className="border-t border-line px-5 py-4">
          {children}
        </div>
      </section>
    );
  }

  return (
    <section className={cn('glass relative overflow-hidden', className)}>
      <details className="collapsible group" open={defaultOpen}>
        <summary className="flex items-center gap-3 px-5 py-4 text-left">
          {icon && (
            <span
              className="grid size-9 flex-none place-items-center rounded-xl border border-line bg-surface-2 text-accent [&>svg]:size-[18px]"
              aria-hidden
            >
              {icon}
            </span>
          )}
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[15px] font-semibold tracking-tight">{title}</span>
            {subtitle && <span className="block truncate text-xs text-subtle">{subtitle}</span>}
          </span>
          <ChevronDown
            className="size-4 flex-none text-subtle transition-transform duration-300 group-open:rotate-180"
            aria-hidden
          />
        </summary>
        <div className="border-t border-line px-5 py-4">{children}</div>
      </details>
    </section>
  );
}
