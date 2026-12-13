export const store = {
  get<T>(key: string, fallback: T): T {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      if (fallback !== null && typeof fallback === 'object' && !Array.isArray(fallback)) {
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? { ...fallback, ...parsed }
          : fallback;
      }
      if (Array.isArray(fallback)) return (Array.isArray(parsed) ? parsed : fallback) as T;
      return typeof parsed === typeof fallback ? parsed : fallback;
    } catch {
      return fallback;
    }
  },
  set(key: string, value: unknown) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Storage blocked (private mode / quota)
    }
  },
  session: {
    get(key: string): string | null {
      try {
        return sessionStorage.getItem(key);
      } catch {
        return null;
      }
    },
    set(key: string, value: string | null) {
      try {
        if (value === null) sessionStorage.removeItem(key);
        else sessionStorage.setItem(key, value);
      } catch {
        // Storage blocked
      }
    },
  },
};
