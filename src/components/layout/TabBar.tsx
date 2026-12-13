import { useRouter } from '@/lib/router';
import { useNavBadges } from '@/hooks/useNavBadges';
import { Container, Ellipsis, FolderOpen, LayoutDashboard, MonitorPlay } from '../icons';
import { isActive } from './Sidebar';

const QUICK_TABS = [
  { path: '/', label: 'Home', icon: LayoutDashboard },
  { path: '/vms', label: 'VMs', icon: MonitorPlay },
  { path: '/docker', label: 'Docker', icon: Container },
  { path: '/files', label: 'Files', icon: FolderOpen },
];

export function TabBar({
  onMore,
  moreOpen,
  inert,
}: {
  onMore: () => void;
  moreOpen: boolean;
  inert?: boolean;
}) {
  const { route } = useRouter();
  const badges = useNavBadges();
  const inMore = !QUICK_TABS.some((t) => isActive(route.path, t.path));
  const moreBadge = badges['/logs'] ?? badges['/disks'] ?? badges['/backups'];

  return (
    <nav className="tabbar lg:hidden" aria-label="Quick navigation" inert={inert}>
      {QUICK_TABS.map((t) => {
        const b = badges[t.path];
        return (
          <a
            key={t.path}
            href={`#${t.path}`}
            aria-current={isActive(route.path, t.path) ? 'page' : undefined}
          >
            <t.icon aria-hidden />
            <span>{t.label}</span>
            {b?.tone && (
              <span className="tab-badge" aria-hidden>
                {b.text}
              </span>
            )}
            {b && <span className="sr-only">, {b.label}</span>}
          </a>
        );
      })}
      <button
        type="button"
        onClick={onMore}
        aria-expanded={moreOpen}
        aria-controls="mobile-nav-drawer"
        aria-current={inMore ? 'page' : undefined}
        aria-label={`More pages${moreBadge ? `, ${moreBadge.label}` : ''}`}
      >
        <Ellipsis aria-hidden />
        <span aria-hidden>More</span>
        {moreBadge?.tone && (
          <span className="tab-badge" aria-hidden>
            {moreBadge.text}
          </span>
        )}
      </button>
    </nav>
  );
}
