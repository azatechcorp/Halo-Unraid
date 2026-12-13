import {
  Component,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentType,
  type ErrorInfo,
  type ReactNode,
} from 'react';
import { ThemeProvider } from '@/lib/theme';
import { AuthProvider, useAuth } from '@/lib/auth';
import { RouterProvider, useRouter } from '@/lib/router';
import { ToastProvider, useToast } from '@/components/ui/Toast';
import { ConfirmProvider } from '@/components/ui/Confirm';
import { Shell } from '@/components/layout/Shell';
import { Splash } from '@/components/layout/Splash';
import { Button } from '@/components/ui/Button';
import { CircleAlert, RefreshCw } from '@/components/icons';
import { api } from '@/api';
import { usePolling } from '@/hooks/usePolling';

import { DashboardPage } from '@/pages/Dashboard';
import { LoginPage } from '@/pages/Login';
import { EnrolRequiredPage } from '@/pages/EnrolRequired';

const NotFoundPage = lazy(() =>
  import('@/pages/NotFound').then((m) => ({ default: m.NotFoundPage })),
);
const DockerPage = lazy(() => import('@/pages/Docker').then((m) => ({ default: m.DockerPage })));
const ImagesPage = lazy(() => import('@/pages/Images').then((m) => ({ default: m.ImagesPage })));
const NetworksPage = lazy(() =>
  import('@/pages/Networks').then((m) => ({ default: m.NetworksPage })),
);
const VolumesPage = lazy(() =>
  import('@/pages/Volumes').then((m) => ({ default: m.VolumesPage })),
);
const StacksPage = lazy(() => import('@/pages/Stacks').then((m) => ({ default: m.StacksPage })));
const VmsPage = lazy(() => import('@/pages/Vms').then((m) => ({ default: m.VmsPage })));
const FilesPage = lazy(() => import('@/pages/Files').then((m) => ({ default: m.FilesPage })));
const ArrayPage = lazy(() => import('@/pages/Array').then((m) => ({ default: m.ArrayPage })));
const DisksPage = lazy(() => import('@/pages/Disks').then((m) => ({ default: m.DisksPage })));
const ZfsPage = lazy(() => import('@/pages/Zfs').then((m) => ({ default: m.ZfsPage })));
const UsersPage = lazy(() => import('@/pages/Users').then((m) => ({ default: m.UsersPage })));
const BackupsPage = lazy(() =>
  import('@/pages/Backups').then((m) => ({ default: m.BackupsPage })),
);
const ToolsPage = lazy(() => import('@/pages/Tools').then((m) => ({ default: m.ToolsPage })));
const LogsPage = lazy(() => import('@/pages/Logs').then((m) => ({ default: m.LogsPage })));
const SettingsPage = lazy(() =>
  import('@/pages/Settings').then((m) => ({ default: m.SettingsPage })),
);

const ROUTES: Record<string, { component: ComponentType; title: string }> = {
  '/': { component: DashboardPage, title: 'Dashboard' },
  '/docker': { component: DockerPage, title: 'Docker' },
  '/images': { component: ImagesPage, title: 'Images' },
  '/networks': { component: NetworksPage, title: 'Networks' },
  '/volumes': { component: VolumesPage, title: 'Volumes' },
  '/stacks': { component: StacksPage, title: 'Stacks' },
  '/vms': { component: VmsPage, title: 'Virtual machines' },
  '/files': { component: FilesPage, title: 'Files' },
  '/array': { component: ArrayPage, title: 'Array & Parity' },
  '/disks': { component: DisksPage, title: 'Disks & Health' },
  '/zfs': { component: ZfsPage, title: 'ZFS Master' },
  '/users': { component: UsersPage, title: 'Users & Access' },
  '/backups': { component: BackupsPage, title: 'Backups' },
  '/tools': { component: ToolsPage, title: 'Tools' },
  '/logs': { component: LogsPage, title: 'Logs & Alerts' },
  '/settings': { component: SettingsPage, title: 'Settings' },
};

class RouteErrorBoundary extends Component<
  { routeKey: string; children: ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidUpdate(prevProps: { routeKey: string }) {
    if (prevProps.routeKey !== this.props.routeKey && this.state.error) {
      this.setState({ error: null });
    }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Halo route render error:', error, info);
  }

  render() {
    if (this.state.error) {
      return (
        <div
          role="alert"
          className="glass card-pad mt-6 flex flex-col items-start gap-3 border-danger/40 sm:flex-row sm:items-center"
        >
          <CircleAlert className="size-5 flex-none text-danger" aria-hidden />
          <div className="min-w-0 flex-1">
            <p className="font-semibold">This page hit an unexpected error</p>
            <p className="mt-0.5 text-sm text-muted">{this.state.error.message}</p>
          </div>
          <Button
            size="sm"
            icon={<RefreshCw />}
            onClick={() => this.setState({ error: null })}
          >
            Try again
          </Button>
        </div>
      );
    }
    return this.props.children;
  }
}

function useServerEvents(enabled: boolean) {
  const toast = useToast();
  const seqRef = useRef<number | null>(null);
  const poll = useCallback(async () => {
    try {
      const res = await api.events(seqRef.current ?? 0);
      if (seqRef.current !== null) {
        for (const ev of res.events) {
          if (ev.type === 'backup-complete') {
            if (ev.ok) toast.success('Backup complete', ev.name);
            else toast.error(`Backup failed: ${ev.name ?? 'job'}`, ev.error);
          }
        }
      }
      seqRef.current = res.seq;
    } catch {
      // Transient disconnect; retry on next poll
    }
  }, [toast]);

  usePolling(poll, 30_000, enabled);
}

function Routes() {
  const { route, navigate } = useRouter();
  const { session } = useAuth();
  const effectivePath = session && !session.mustEnrol && route.path === '/login' ? '/' : route.path;
  const match = ROUTES[effectivePath];
  useServerEvents(Boolean(session && !session.mustEnrol));

  useEffect(() => {
    if (session && !session.mustEnrol && route.path === '/login') {
      navigate('/');
    }
  }, [session, route.path, navigate]);

  useEffect(() => {
    document.title = !session
      ? 'Sign in · Halo'
      : session.mustEnrol
        ? 'Set up two-factor · Halo'
        : `${match?.title ?? 'Not found'} · Halo`;
  }, [match, session]);

  if (!session) return <LoginPage />;
  if (session.mustEnrol) return <EnrolRequiredPage />;

  const Page = match?.component ?? NotFoundPage;

  return (
    <Shell>
      <div key={effectivePath} className="page-enter">
        <RouteErrorBoundary routeKey={effectivePath}>
          <Suspense
            fallback={
              <div className="space-y-4">
                <div className="skeleton h-9 w-56 rounded-xl" />
                <div className="skeleton h-64 rounded-2xl" />
              </div>
            }
          >
            <Page />
          </Suspense>
        </RouteErrorBoundary>
      </div>
    </Shell>
  );
}

function Boot() {
  const { ready } = useAuth();
  const [phase, setPhase] = useState<'loading' | 'leaving' | 'done'>('loading');

  useEffect(() => {
    if (ready && phase === 'loading') setPhase('leaving');
  }, [ready, phase]);

  useEffect(() => {
    if (phase !== 'leaving') return;
    const timer = setTimeout(() => setPhase('done'), 220);
    return () => clearTimeout(timer);
  }, [phase]);

  return (
    <>
      {ready && <Routes />}
      {phase !== 'done' && <Splash leaving={phase === 'leaving'} />}
    </>
  );
}

class AppErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Halo root render error:', error, info);
  }

  render() {
    if (this.state.error) {
      return (
        <main className="grid min-h-dvh place-items-center p-6">
          <div
            role="alert"
            className="glass card-pad max-w-lg space-y-4 border-danger/40 text-center"
          >
            <CircleAlert className="mx-auto size-8 text-danger" aria-hidden />
            <h1 className="text-lg font-semibold">Halo ran into an unexpected error</h1>
            <p className="text-sm text-muted">{this.state.error.message}</p>
            <Button
              variant="primary"
              icon={<RefreshCw />}
              onClick={() => window.location.reload()}
            >
              Reload page
            </Button>
          </div>
        </main>
      );
    }
    return this.props.children;
  }
}

export function App() {
  return (
    <AppErrorBoundary>
      <ThemeProvider>
        <AuthProvider>
          <RouterProvider>
            <ToastProvider>
              <ConfirmProvider>
                <Boot />
              </ConfirmProvider>
            </ToastProvider>
          </RouterProvider>
        </AuthProvider>
      </ThemeProvider>
    </AppErrorBoundary>
  );
}
