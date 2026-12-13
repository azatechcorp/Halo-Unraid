import { createContext, use, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, ENROL_REQUIRED, UNAUTHORIZED, type AuthStatus, type Role, type Session } from '@/api';
import { clearResources } from '@/hooks/useResource';

interface AuthContextValue {
  session: Session | null;
  status: AuthStatus | null;
  ready: boolean;
  error: string | null;
  login: (username: string, password: string, remember: boolean) => Promise<{ ticket: string } | null>;
  verify2fa: (ticket: string, code: string) => Promise<{ usedRecovery: boolean; recoveryLeft: number }>;
  setup: (username: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
  can: (role: Role) => boolean;
}

const AuthContext = createContext<AuthContextValue | null>(null);
const ROLE_RANK: Record<Role, number> = { viewer: 0, operator: 1, admin: 2 };

export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<AuthStatus | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const s = await api.authStatus();
      setStatus(s);
      setSession(s.session);
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (status === null) return;
    try {
      if (session && !session.mustEnrol) localStorage.setItem('halo.signedIn', '1');
      else localStorage.removeItem('halo.signedIn');
    } catch {
      // Ignore storage access errors
    }
  }, [status, session]);

  useEffect(() => {
    const onUnauthorized = () => {
      try {
        localStorage.removeItem('halo.signedIn');
      } catch {
        // Ignore
      }
      setSession(null);
      clearResources();
      void refresh();
    };
    const onEnrolRequired = () => {
      void refresh();
    };
    window.addEventListener(UNAUTHORIZED, onUnauthorized);
    window.addEventListener(ENROL_REQUIRED, onEnrolRequired);
    return () => {
      window.removeEventListener(UNAUTHORIZED, onUnauthorized);
      window.removeEventListener(ENROL_REQUIRED, onEnrolRequired);
    };
  }, [refresh]);

  const login = useCallback(async (username: string, password: string, remember: boolean) => {
    const res = await api.login(username, password, remember);
    if ('ticket' in res) return { ticket: res.ticket };
    clearResources();
    setSession(res);
    return null;
  }, []);

  const verify2fa = useCallback(async (ticket: string, code: string) => {
    const { usedRecovery, recoveryLeft, ...sess } = await api.verify2fa(ticket, code);
    clearResources();
    setSession(sess);
    return { usedRecovery, recoveryLeft };
  }, []);

  const setup = useCallback(
    async (username: string, password: string) => {
      const sess = await api.setup(username, password);
      setSession(sess);
      await refresh();
    },
    [refresh],
  );

  const logout = useCallback(async () => {
    try {
      localStorage.removeItem('halo.signedIn');
    } catch {
      // Ignore
    }
    setSession(null);
    clearResources();
    window.location.hash = '#/';
    try {
      await api.logout();
    } finally {
      void refresh();
    }
  }, [refresh]);

  const can = useCallback(
    (role: Role) => Boolean(session && ROLE_RANK[session.role] >= ROLE_RANK[role]),
    [session],
  );

  const value = useMemo(
    () => ({
      session,
      status,
      ready: status !== null || error !== null,
      error,
      login,
      verify2fa,
      setup,
      logout,
      refresh,
      can,
    }),
    [session, status, error, login, verify2fa, setup, logout, refresh, can],
  );

  return <AuthContext value={value}>{children}</AuthContext>;
}

export function useAuth(): AuthContextValue {
  const ctx = use(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}
