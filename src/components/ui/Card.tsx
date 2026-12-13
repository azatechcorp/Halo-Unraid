import type { HTMLAttributes, ReactNode } from 'react';
import { cn } from '@/lib/format';

export function Card({
  className,
  hover,
  children,
  as: As = 'section',
  ...rest
}: HTMLAttributes<HTMLElement> & {
  hover?: boolean;
  as?: 'section' | 'div' | 'article';
}) {
  return (
    <As className={cn('glass card-pad', hover && 'card-hover', className)} {...rest}>
      {children}
    </As>
  );
}

export function CardHeader({
  title,
  icon,
  eyebrow,
  actions,
  id,
  level = 2,
}: {
  title: ReactNode;
  icon?: ReactNode;
  eyebrow?: ReactNode;
  actions?: ReactNode;
  id?: string;
  level?: 2 | 3;
}) {
  const Heading = level === 3 ? 'h3' : 'h2';
  return (
    <header className="mb-4 flex flex-wrap items-start justify-between gap-3">
      <div className="flex min-w-0 items-center gap-3">
        {icon && (
          <span
            className="grid size-9 flex-none place-items-center rounded-xl border border-line bg-surface-2 text-accent [&>svg]:size-[18px]"
            aria-hidden
          >
            {icon}
          </span>
        )}
        <div className="min-w-0">
          {eyebrow && <p className="eyebrow">{eyebrow}</p>}
          <Heading id={id} className="truncate text-[15px] font-semibold tracking-tight">
            {title}
          </Heading>
        </div>
      </div>
      {actions && <div className="flex max-w-full flex-none items-center gap-2 overflow-x-auto">{actions}</div>}
    </header>
  );
}

export function PageHeader({
  title,
  description,
  actions,
  badge,
}: {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
  badge?: ReactNode;
}) {
  return (
    <div className="mb-6 flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
      <div>
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="gradient-text text-[28px] font-semibold leading-tight tracking-[-0.03em] sm:text-[32px]">
            {title}
          </h1>
          {badge}
        </div>
        {description && <p className="mt-1.5 max-w-2xl text-sm text-muted">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}
