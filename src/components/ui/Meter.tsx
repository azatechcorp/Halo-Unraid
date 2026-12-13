import { memo } from 'react';
import { cn } from '@/lib/format';

export const Meter = memo(function Meter({
  value,
  max = 100,
  tone,
  label,
  striped,
  className,
}: {
  value: number;
  max?: number;
  tone?: 'ok' | 'warn' | 'danger' | 'muted';
  label: string;
  striped?: boolean;
  className?: string;
}) {
  const safeMax = max > 0 ? max : 100;
  const pct = Math.max(0, Math.min(100, (value / safeMax) * 100));
  return (
    <div
      className={cn('meter', striped && 'meter-striped', className)}
      data-tone={tone}
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={safeMax}
      aria-valuenow={Math.round(Math.max(0, Math.min(safeMax, value)))}
    >
      <span style={striped ? { width: `${pct}%` } : { transform: `scaleX(${pct / 100})` }} />
    </div>
  );
});
