import { api, type Container } from '@/api';
import { useResource } from '@/hooks/useResource';

function formatHost(raw: string): string {
  const h = raw.trim();
  if (!h) return 'localhost';
  return h.includes(':') && !h.startsWith('[') ? `[${h}]` : h;
}

export function resolveAppHost(hostIp?: string | null): string {
  const ip = typeof hostIp === 'string' ? hostIp.trim() : '';
  if (ip) return formatHost(ip);
  const browserHost = typeof window !== 'undefined' ? window.location.hostname : '';
  return formatHost(browserHost || 'localhost');
}

export function useHostIp(): string | null {
  const { data } = useResource('system', api.systemLite, { interval: 0 });
  const { data: dockerCfg } = useResource('docker-settings', api.dockerSettings, { interval: 0 });
  const baseUrl = dockerCfg?.general.baseServerUrl?.trim();
  if (baseUrl) {
    try {
      const u = new URL(baseUrl);
      if (u.hostname) return u.hostname;
    } catch {
      // Fall back to system hostIp
    }
  }
  return data?.hostIp ?? null;
}

export function webUiUrl(
  c: Pick<Container, 'webUi' | 'portMap'>,
  hostIp?: string | null,
): string | null {
  if (!c.webUi) return null;
  const host = resolveAppHost(hostIp);
  const resolved = c.webUi
    .replace(/\[IP\]/g, host)
    .replace(/\[PORT:(\d+)\]/g, (_m, port) =>
      String(c.portMap.find((p) => p.private === Number(port))?.public ?? port),
    );
  try {
    const u = new URL(resolved);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.toString() : null;
  } catch {
    return null;
  }
}

export type AddressSpace = 'loopback' | 'private' | 'public';

const SPACE_RANK: Record<AddressSpace, number> = { loopback: 0, private: 1, public: 2 };

const PRIVATE_SUFFIXES = [
  '.local',
  '.lan',
  '.home',
  '.home.arpa',
  '.internal',
  '.intranet',
  '.localdomain',
  '.corp',
  '.private',
  '.ts.net',
];

function ipv4Space(a: number, b: number, c: number): AddressSpace {
  if (a === 127 || a === 0) return 'loopback';
  if (a === 10) return 'private';
  if (a === 172 && b >= 16 && b <= 31) return 'private';
  if (a === 192 && b === 168) return 'private';
  if (a === 169 && b === 254) return 'private';
  if (a === 100 && b >= 64 && b <= 127) return 'private';
  if (a === 198 && (b === 18 || b === 19)) return 'private';
  if (a === 192 && b === 0 && c === 0) return 'private';
  return 'public';
}

export function hostAddressSpace(hostname: string): AddressSpace {
  let h = hostname.trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  const pct = h.indexOf('%');
  if (pct >= 0) h = h.slice(0, pct);
  h = h.replace(/\.+$/, '');
  if (!h || h === 'localhost' || h.endsWith('.localhost')) return 'loopback';

  if (h.includes(':')) {
    if (h === '::1' || h === '::' || /^(0+:){7}0*[01]$/.test(h)) return 'loopback';
    const mappedV4 = h.match(/^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (mappedV4) {
      const octs = mappedV4.slice(1).map(Number);
      if (octs.every((n) => n >= 0 && n <= 255)) return ipv4Space(octs[0], octs[1], octs[2]);
    }
    const mappedHex = h.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16);
      const lo = parseInt(mappedHex[2], 16);
      return ipv4Space((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff);
    }
    if (/^(f[cd][0-9a-f]{2}|fe[89a-f][0-9a-f]):/.test(h)) return 'private';
    return 'public';
  }

  const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const octs = v4.slice(1).map(Number);
    if (octs.every((n) => n >= 0 && n <= 255)) return ipv4Space(octs[0], octs[1], octs[2]);
  }

  if (!h.includes('.') || PRIVATE_SUFFIXES.some((sfx) => h.endsWith(sfx))) return 'private';
  return 'public';
}

export function faviconUrl(rawUrl: string, pageOrigin?: string | null): string | null {
  let target: URL;
  try {
    target = new URL(rawUrl);
  } catch {
    return null;
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return null;

  const origin =
    pageOrigin !== undefined
      ? pageOrigin
      : typeof window !== 'undefined'
        ? window.location.href
        : null;

  if (origin) {
    try {
      const page = new URL(origin);
      if (target.origin !== page.origin) {
        if (page.protocol === 'https:' && target.protocol !== 'https:') return null;
        if (
          SPACE_RANK[hostAddressSpace(target.hostname)] <
          SPACE_RANK[hostAddressSpace(page.hostname)]
        ) {
          return null;
        }
      }
    } catch {
      // Ignore malformed page origin
    }
  }

  return new URL('/favicon.ico', target).toString();
}

/** Validates that a URL is strictly http:// or https:// and returns its normalized string. */
export function safeHttpUrl(raw?: string | null): string | null {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.toString() : null;
  } catch {
    return null;
  }
}

/**
 * Validates an external icon/image URL: requires http(s) and avoids mixed-content
 * or cross-origin lower-address-space fetches (e.g., public HTTPS page fetching LAN HTTP).
 */
export function safeImageUrl(raw?: string | null, pageOrigin?: string | null): string | null {
  const normalized = safeHttpUrl(raw);
  if (!normalized) return null;
  const target = new URL(normalized);
  const origin =
    pageOrigin !== undefined
      ? pageOrigin
      : typeof window !== 'undefined'
        ? window.location.href
        : null;
  if (origin) {
    try {
      const page = new URL(origin);
      if (target.origin !== page.origin) {
        if (page.protocol === 'https:' && target.protocol !== 'https:') return null;
        if (
          SPACE_RANK[hostAddressSpace(target.hostname)] <
          SPACE_RANK[hostAddressSpace(page.hostname)]
        ) {
          return null;
        }
      }
    } catch {
      // Ignore malformed page origin
    }
  }
  return target.toString();
}

/** Resolves a relative path against a trusted http(s) base URL and ensures the origin matches. */
export function safeSameOriginPath(baseRaw?: string | null, relPath?: string | null): string | null {
  const baseStr = safeHttpUrl(baseRaw);
  if (!baseStr) return null;
  try {
    const base = new URL(baseStr);
    const cleanRel = String(relPath ?? '').replace(/^\/+/, '');
    const target = new URL(`/${cleanRel}`, base);
    return target.origin === base.origin ? target.toString() : null;
  } catch {
    return null;
  }
}

export function portUrl(
  port: { public: number; private?: number; type?: string },
  hostIp?: string | null,
  container?: Pick<Container, 'webUi' | 'portMap'>,
): string {
  const host = resolveAppHost(hostIp);
  let proto: 'http:' | 'https:' =
    port.private === 443 || port.public === 443 ? 'https:' : 'http:';

  if (container?.webUi) {
    const resolved = webUiUrl(container, hostIp);
    if (resolved) {
      try {
        const u = new URL(resolved);
        const effPort = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
        const plainHost = host.replace(/^\[|\]$/g, '').toLowerCase();
        if (u.hostname.toLowerCase() === plainHost && effPort === port.public) {
          proto = u.protocol === 'https:' ? 'https:' : 'http:';
        }
      } catch {
        // Keep default protocol
      }
    }
  }
  const safePort = Number.isInteger(port.public) && port.public >= 1 && port.public <= 65535 ? port.public : 80;
  try {
    return new URL(`${proto}//${host}:${safePort}`).toString();
  } catch {
    return `${proto}//localhost:${safePort}`;
  }
}
