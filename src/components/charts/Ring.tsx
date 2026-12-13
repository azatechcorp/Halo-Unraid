import { memo, useId, type ReactNode } from 'react';

export const Ring = memo(function Ring({
  value,
  size = 112,
  stroke = 10,
  label,
  children,
  warn = 75,
  danger = 90,
  invert = false,
}: {
  value: number;
  size?: number;
  stroke?: number;
  label: string;
  children?: ReactNode;
  warn?: number;
  danger?: number;
  invert?: boolean;
}) {
  const id = useId();
  const r = (size - stroke) / 2;
  const circumference = 2 * Math.PI * r;
  const clamped = Math.max(0, Math.min(100, value));
  const thresholdColor = invert
    ? clamped <= danger
      ? 'var(--danger)'
      : clamped <= warn
        ? 'var(--warn)'
        : null
    : clamped >= danger
      ? 'var(--danger)'
      : clamped >= warn
        ? 'var(--warn)'
        : null;
  const offset = circumference * (1 - clamped / 100);
  const strokeColor = thresholdColor ?? `url(#${id})`;

  return (
    <div
      className="relative grid place-items-center"
      style={{ width: size, height: size, contain: 'layout style' }}
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(clamped)}
    >
      <svg width={size} height={size} className="-rotate-90" aria-hidden>
        <defs>
          <linearGradient id={id} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="var(--accent)" />
            <stop offset="100%" stopColor="var(--accent-2)" />
          </linearGradient>
        </defs>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--surface-2)" strokeWidth={stroke} />
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--line)" strokeWidth={1} />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke={strokeColor}
          strokeOpacity={0.16}
          strokeWidth={stroke + 4}
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          style={{ transition: 'stroke-dashoffset 0.55s var(--ease-out-expo), stroke 0.3s' }}
        />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke={strokeColor}
          strokeWidth={stroke}
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          style={{ transition: 'stroke-dashoffset 0.55s var(--ease-out-expo), stroke 0.3s' }}
        />
      </svg>
      <div className="absolute inset-0 grid place-items-center text-center">{children}</div>
    </div>
  );
});
