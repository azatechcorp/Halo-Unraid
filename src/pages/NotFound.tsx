import { EmptyState } from '@/components/ui/State';
import { Search } from '@/components/icons';

export function NotFoundPage() {
  return (
    <div className="glass mt-10">
      <EmptyState
        icon={<Search />}
        title="This page wandered off"
        headingAs="h1"
        body="The link may be outdated. Use ⌘K to jump anywhere."
        action={
          <a href="#/" className="btn btn-primary btn-sm">
            Back to dashboard
          </a>
        }
      />
    </div>
  );
}
