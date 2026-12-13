/* Halo service worker: offline shell support without ever caching live API or share data.
   - /api*, /s*, and /healthz are never intercepted (always live, never stale).
   - Hashed /assets/* are immutable -> cache-first with bounded growth.
   - Top-level HTML navigations are network-first with cached shell fallback.
   - Only explicitly allowlisted static shell assets are cached. */
const CACHE = 'halo-shell-v4';
const MAX_ASSET_ENTRIES = 120;
const STATIC_ALLOWLIST = new Set(['/', '/favicon.svg', '/manifest.webmanifest']);

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(['/', '/favicon.svg', '/manifest.webmanifest']))
      .catch(() => {}),
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

function canCache(res) {
  if (!res || !res.ok || res.redirected || res.type !== 'basic') return false;
  const cc = String(res.headers.get('cache-control') || '').toLowerCase();
  if (cc.includes('no-store') || cc.includes('private')) return false;
  return true;
}

async function trimAssetCache(cache) {
  const keys = await cache.keys();
  const assetKeys = keys.filter((k) => new URL(k.url).pathname.startsWith('/assets/'));
  if (assetKeys.length > MAX_ASSET_ENTRIES) {
    const excess = assetKeys.slice(0, assetKeys.length - MAX_ASSET_ENTRIES);
    await Promise.all(excess.map((k) => cache.delete(k)));
  }
}

function cachePut(req, res, { isAsset = false } = {}) {
  if (canCache(res)) {
    const copy = res.clone();
    caches
      .open(CACHE)
      .then(async (cache) => {
        await cache.put(req, copy);
        if (isAsset) await trimAssetCache(cache);
      })
      .catch(() => {});
  }
  return res;
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (
    req.method !== 'GET' ||
    url.origin !== location.origin ||
    url.pathname === '/api' ||
    url.pathname.startsWith('/api/') ||
    url.pathname === '/s' ||
    url.pathname.startsWith('/s/') ||
    url.pathname === '/healthz' ||
    req.headers.has('range')
  ) {
    return;
  }

  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          const ct = String(res.headers.get('content-type') || '').toLowerCase();
          if (ct.includes('text/html')) cachePut('/', res);
          return res;
        })
        .catch(() => caches.match('/').then((hit) => hit ?? Response.error())),
    );
    return;
  }

  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      caches.match(req).then(
        (hit) =>
          hit ??
          fetch(req)
            .then((res) => cachePut(req, res, { isAsset: true }))
            .catch(() => Response.error()),
      ),
    );
    return;
  }

  if (STATIC_ALLOWLIST.has(url.pathname) || url.pathname.startsWith('/icons/')) {
    event.respondWith(
      caches.match(req).then((hit) => {
        const net = fetch(req)
          .then((res) => cachePut(req, res))
          .catch(() => hit ?? Response.error());
        return hit ?? net;
      }),
    );
  }
});
