import { Children, cloneElement, isValidElement, useId, type ReactElement, type ReactNode } from 'react';
import { CircleAlert } from '../icons';
import { cn } from '@/lib/format';

type AnyElement = ReactElement<Record<string, unknown> & { children?: ReactNode }>;
const FORM_CONTROLS = new Set(['input', 'select', 'textarea']);

function wireControl(
  node: ReactNode,
  controlProps: Record<string, unknown>,
): { node: ReactNode; wired: boolean } {
  if (!isValidElement(node)) return { node, wired: false };
  const el = node as AnyElement;
  if (typeof el.type === 'string' && FORM_CONTROLS.has(el.type)) {
    return { node: cloneElement(el, controlProps), wired: true };
  }
  if (el.props.children === undefined) return { node, wired: false };
  let wired = false;
  const nextChildren = Children.map(el.props.children, (child) => {
    if (wired) return child;
    const res = wireControl(child, controlProps);
    wired = res.wired;
    return res.node;
  });
  return wired ? { node: cloneElement(el, {}, nextChildren), wired: true } : { node, wired: false };
}

export function Field({
  label,
  hint,
  error,
  children,
  className,
  optional,
}: {
  label: ReactNode;
  hint?: ReactNode;
  error?: string;
  children: ReactElement;
  className?: string;
  optional?: boolean;
}) {
  const id = useId();
  const hintId = hint && !error ? `${id}-hint` : undefined;
  const errId = error ? `${id}-err` : undefined;
  const describedBy = [hintId, errId].filter(Boolean).join(' ') || undefined;
  const { node } = wireControl(children, {
    id,
    'aria-invalid': error ? true : undefined,
    'aria-describedby': describedBy,
  });

  return (
    <div className={className}>
      <label className="field-label" htmlFor={id}>
        {label}
        {optional && <span className="ml-1 font-normal text-subtle">(optional)</span>}
      </label>
      {node}
      {error ? (
        <p id={errId} role="alert" className="field-error">
          <CircleAlert className="size-3.5" aria-hidden />
          {error}
        </p>
      ) : (
        hint && (
          <p id={hintId} className="field-hint">
            {hint}
          </p>
        )
      )}
    </div>
  );
}

export function Switch({
  checked,
  onChange,
  label,
  description,
  disabled,
  id,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: ReactNode;
  description?: ReactNode;
  disabled?: boolean;
  id?: string;
}) {
  const autoId = useId();
  const switchId = id ?? autoId;
  const labelId = `${switchId}-label`;
  return (
    <div className={cn('flex items-center justify-between gap-4', disabled && 'opacity-50')}>
      <div className="min-w-0">
        <label id={labelId} htmlFor={switchId} className="block cursor-pointer text-sm font-medium">
          {label}
        </label>
        {description && (
          <p id={`${switchId}-desc`} className="text-xs text-subtle">
            {description}
          </p>
        )}
      </div>
      <button
        id={switchId}
        type="button"
        role="switch"
        aria-checked={checked}
        aria-labelledby={labelId}
        aria-describedby={description ? `${switchId}-desc` : undefined}
        disabled={disabled}
        className="switch"
        onClick={() => onChange(!checked)}
      />
    </div>
  );
}

export function Segmented<T extends string>({
  value,
  onChange,
  options,
  label,
}: {
  value: T;
  onChange: (v: T) => void;
  options: { value: T; label: ReactNode; icon?: ReactNode }[];
  label: string;
}) {
  const hasActive = options.some((o) => o.value === value);
  return (
    <div
      className="segmented"
      role="radiogroup"
      aria-label={label}
      onKeyDown={(e) => {
        const idx = Math.max(0, options.findIndex((o) => o.value === value));
        const step =
          e.key === 'ArrowRight' || e.key === 'ArrowDown'
            ? 1
            : e.key === 'ArrowLeft' || e.key === 'ArrowUp'
              ? -1
              : 0;
        if (!step || options.length === 0) return;
        e.preventDefault();
        const next = options[(idx + step + options.length) % options.length];
        onChange(next.value);
        const esc = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(next.value) : next.value.replace(/"/g, '\\"');
        (e.currentTarget.querySelector(`[data-v="${esc}"]`) as HTMLElement | null)?.focus();
      }}
    >
      {options.map((o, i) => (
        <button
          key={o.value}
          data-v={o.value}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          tabIndex={o.value === value || (!hasActive && i === 0) ? 0 : -1}
          onClick={() => onChange(o.value)}
        >
          {o.icon}
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Check({
  checked,
  indeterminate,
  label,
  onToggle,
  className,
}: {
  checked: boolean;
  indeterminate?: boolean;
  label: string;
  onToggle: (shift: boolean) => void;
  className?: string;
}) {
  const mixed = Boolean(indeterminate && !checked);
  const active = checked || mixed;
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={mixed ? 'mixed' : checked}
      aria-label={label}
      data-checked={active ? 'true' : 'false'}
      className={cn('check-hit', className)}
      onClick={(e) => {
        e.stopPropagation();
        onToggle(e.shiftKey);
      }}
    >
      <span className="check-box" aria-hidden="true">
        {checked && (
          <svg
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M3.5 8.5 6.5 11.5 12.5 4.5" />
          </svg>
        )}
        {mixed && (
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
            <path d="M4 8h8" />
          </svg>
        )}
      </span>
    </button>
  );
}
