/// <reference types="vite/client" />

interface Window {
  __haloPrefetch?: Record<string, { at: number; res: Promise<Response> }>;
  HALO_UNTRUSTED_SYSTEM_THEME?: boolean;
}
