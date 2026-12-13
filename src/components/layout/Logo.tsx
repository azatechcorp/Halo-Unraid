import { useId } from 'react';

export function Logo({ size = 32, spinning = false }: { size?: number; spinning?: boolean }) {
  const gradId = useId();
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden className="flex-none">
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="var(--accent)" />
          <stop offset="1" stopColor="var(--accent-2)" />
        </linearGradient>
      </defs>
      <rect width="64" height="64" rx="18" fill="var(--raised)" stroke="var(--line-strong)" />
      <g
        style={
          spinning
            ? { transformOrigin: '32px 32px', animation: 'halo-spin 1.4s linear infinite' }
            : undefined
        }
      >
        <circle
          cx="32"
          cy="32"
          r="16"
          fill="none"
          stroke={`url(#${gradId})`}
          strokeWidth="5"
          strokeDasharray={spinning ? '70 40' : undefined}
          strokeLinecap="round"
        />
      </g>
      <circle cx="32" cy="32" r="4.5" fill="var(--accent-2)" />
    </svg>
  );
}
