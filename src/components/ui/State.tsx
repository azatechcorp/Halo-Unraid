import type { ReactNode } from 'react';
import { CircleAlert, RefreshCw } from '../icons';
import { Button } from './Button';

export function EmptyState({
  icon,
  title,
  body,
  action,
  headingAs: Heading = 'p',
}: {
  icon: ReactNode;
  title: string;
  body?: ReactNode;
  action?: ReactNode;
  headingAs?: 'h1' | 'h2' | 'p';
}) {
  return (
    <div className="flex flex-col items-center justify-center gap-3 px-6 py-14 text-center">
      <div className="relative grid size-14 place-items-center rounded-2xl border border-line bg-surface-2 text-accent [&>svg]:size-6">
        <div className="absolute inset-0 -z-10 rounded-2xl bg-accent/20 blur-xl" />
        {icon}
      </div>
      <div>
        <Heading className="font-semibold">{title}</Heading>
        {body && <p className="mx-auto mt-1 max-w-sm text-sm text-muted">{body}</p>}
      </div>
      {action}
    </div>
  );
}

export function ErrorState({ error, onRetry }: { error: Error; onRetry?: () => void }) {
  return (
    <div
      role="alert"
      className="glass card-pad flex flex-col items-start gap-3 border-danger/40 sm:flex-row sm:items-center"
    >
      <CircleAlert className="size-5 flex-none text-danger" aria-hidden />
      <div className="flex-1">
        <p className="font-medium">Couldn’t load this data</p>
        <p className="text-sm text-muted">{error.message}</p>
      </div>
      {onRetry && (
        <Button size="sm" icon={<RefreshCw />} onClick={onRetry}>
          Retry
        </Button>
      )}
    </div>
  );
}
