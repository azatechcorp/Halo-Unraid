import type { ReactNode } from 'react';
import { cn } from '@/lib/format';

export interface TabItem<T extends string> {
  id: T;
  label: string;
  icon?: ReactNode;
  badge?: ReactNode;
}

export function Tabs<T extends string>({
  label,
  items,
  value,
  onChange,
  idPrefix = 'tab',
  panelId,
  className,
  compact,
}: {
  label: string;
  items: TabItem<T>[];
  value: T;
  onChange: (id: T) => void;
  idPrefix?: string;
  panelId?: string;
  className?: string;
  compact?: boolean;
}) {
  const onKeyDown = (e: React.KeyboardEvent) => {
    const idx = items.findIndex((t) => t.id === value);
    const nextIdx =
      e.key === 'ArrowRight'
        ? idx + 1
        : e.key === 'ArrowLeft'
          ? idx - 1
          : e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? items.length - 1
              : null;
    if (nextIdx === null || items.length === 0) return;
    e.preventDefault();
    const target = items[(nextIdx + items.length) % items.length];
    onChange(target.id);
    requestAnimationFrame(() => document.getElementById(`${idPrefix}-${target.id}`)?.focus());
  };

  return (
    <div
      role="tablist"
      aria-label={label}
      className={cn('tabs', compact && 'tabs-compact', className)}
      onKeyDown={onKeyDown}
    >
      {items.map((t) => (
        <button
          key={t.id}
          id={`${idPrefix}-${t.id}`}
          type="button"
          role="tab"
          aria-selected={t.id === value}
          aria-controls={panelId}
          tabIndex={t.id === value ? 0 : -1}
          onClick={() => onChange(t.id)}
        >
          {t.icon}
          <span className="tab-label">{t.label}</span>
          {t.badge}
        </button>
      ))}
    </div>
  );
}
