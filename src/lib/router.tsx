import {
  createContext,
  startTransition,
  use,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';

export interface Route {
  path: string;
  params: URLSearchParams;
}

function parseHash(): Route {
  const raw = window.location.hash.replace(/^#/, '') || '/';
  const [path, qs = ''] = raw.split('?');
  return { path: path || '/', params: new URLSearchParams(qs) };
}

interface RouterContextValue {
  route: Route;
  navigate: (to: string) => void;
}

const RouterContext = createContext<RouterContextValue | null>(null);

export function RouterProvider({ children }: { children: ReactNode }) {
  const [route, setRoute] = useState<Route>(parseHash);

  useEffect(() => {
    let currentPath = parseHash().path;
    const onHashChange = () => {
      const next = parseHash();
      if (next.path === currentPath) {
        setRoute(next);
        return;
      }
      currentPath = next.path;
      startTransition(() => {
        setRoute(next);
      });
      queueMicrotask(() => {
        document.getElementById('main')?.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
        window.scrollTo({ top: 0 });
      });
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  const navigate = useCallback((to: string) => {
    window.location.hash = to.startsWith('#') ? to : `#${to}`;
  }, []);

  const value = useMemo(() => ({ route, navigate }), [route, navigate]);
  return <RouterContext value={value}>{children}</RouterContext>;
}

export function useRouter(): RouterContextValue {
  const ctx = use(RouterContext);
  if (!ctx) throw new Error('useRouter must be used inside RouterProvider');
  return ctx;
}

/** Synchronizes a query parameter with the live hash URL without clobbering sibling updates in the same tick. */
export function useQueryParam(name: string, fallback = ''): [string, (val: string) => void] {
  const { route } = useRouter();
  const value = route.params.get(name) ?? fallback;

  const set = useCallback(
    (val: string) => {
      // Read directly from live location.hash so sequential param updates in one event never overwrite each other.
      const live = parseHash();
      const params = new URLSearchParams(live.params);
      if (val && val !== fallback) params.set(name, val);
      else params.delete(name);
      const qs = params.toString();
      window.history.replaceState(null, '', `#${live.path}${qs ? `?${qs}` : ''}`);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    },
    [name, fallback],
  );

  return [value, set];
}
