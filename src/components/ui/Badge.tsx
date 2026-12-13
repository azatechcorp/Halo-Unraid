import type { ReactNode } from 'react';
import { cn } from '@/lib/format';
import { CircleCheck, CircleDot, CircleX, Info, Moon, Pause, RotateCw, TriangleAlert } from '../icons';

export type Tone = 'ok' | 'warn' | 'danger' | 'info' | 'accent' | 'muted';
export type LiveIndicator = boolean | 'steady';

export function Badge({
  tone = 'muted',
  children,
  icon,
  className,
  live,
}: {
  tone?: Tone;
  children: ReactNode;
  icon?: ReactNode;
  className?: string;
  live?: LiveIndicator;
}) {
  return (
    <span className={cn('badge', tone !== 'muted' && `badge-${tone}`, className)} data-tone={tone}>
      {live ? <span className={cn('dot', live === 'steady' ? 'dot-glow' : 'dot-live')} aria-hidden /> : icon}
      {children}
    </span>
  );
}

const STATUS_MAP: Record<string, { tone: Tone; icon: ReactNode; label?: string }> = {
  ok: { tone: 'ok', icon: <CircleCheck />, label: 'Healthy' },
  warn: { tone: 'warn', icon: <TriangleAlert />, label: 'Warning' },
  danger: { tone: 'danger', icon: <CircleX />, label: 'Failing' },
  running: { tone: 'ok', icon: <CircleDot />, label: 'Running' },
  exited: { tone: 'muted', icon: <CircleX />, label: 'Stopped' },
  stopped: { tone: 'muted', icon: <CircleX />, label: 'Stopped' },
  paused: { tone: 'warn', icon: <Pause />, label: 'Paused' },
  restarting: { tone: 'info', icon: <RotateCw />, label: 'Restarting' },
  created: { tone: 'muted', icon: <CircleDot />, label: 'Created' },
  active: { tone: 'ok', icon: <CircleDot />, label: 'Active' },
  standby: { tone: 'muted', icon: <Moon />, label: 'Spun down' },
  disabled: { tone: 'danger', icon: <CircleX />, label: 'Disabled' },
  emulated: { tone: 'danger', icon: <TriangleAlert />, label: 'Emulated' },
  missing: { tone: 'danger', icon: <CircleX />, label: 'Missing' },
  success: { tone: 'ok', icon: <CircleCheck />, label: 'Succeeded' },
  failed: { tone: 'danger', icon: <CircleX />, label: 'Failed' },
  idle: { tone: 'muted', icon: <CircleDot />, label: 'Idle' },
  queued: { tone: 'info', icon: <Info />, label: 'Queued' },
};

export function StatusBadge({
  status,
  label,
  live,
}: {
  status: string;
  label?: string;
  live?: LiveIndicator;
}) {
  const entry = STATUS_MAP[status] ?? { tone: 'muted' as Tone, icon: <Info /> };
  return (
    <Badge tone={entry.tone} icon={entry.icon} live={live}>
      {label ?? entry.label ?? status}
    </Badge>
  );
}
