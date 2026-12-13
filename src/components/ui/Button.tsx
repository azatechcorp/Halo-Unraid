import type { ButtonHTMLAttributes, ReactNode, Ref } from 'react';
import { cn } from '@/lib/format';

export type ButtonVariant = 'default' | 'primary' | 'soft' | 'ghost' | 'danger' | 'danger-solid';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: 'md' | 'sm' | 'lg';
  icon?: ReactNode;
  iconOnly?: boolean;
  loading?: boolean;
  ref?: Ref<HTMLButtonElement>;
}

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  return '';
}

export function Button({
  variant = 'default',
  size = 'md',
  icon,
  iconOnly,
  loading,
  className,
  children,
  disabled,
  type = 'button',
  title,
  ref,
  ...rest
}: ButtonProps) {
  return (
    <button
      ref={ref}
      type={type}
      className={cn(
        'btn',
        variant !== 'default' && `btn-${variant}`,
        size !== 'md' && `btn-${size}`,
        iconOnly && 'btn-icon',
        className,
      )}
      disabled={disabled || loading}
      data-loading={loading || undefined}
      aria-busy={loading || undefined}
      title={title ?? (iconOnly ? extractText(children) || undefined : undefined)}
      {...rest}
    >
      {loading && <span className="spinner" aria-hidden />}
      {icon}
      {iconOnly ? <span className="sr-only">{children}</span> : children ? <span>{children}</span> : null}
    </button>
  );
}
