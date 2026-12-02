/**
 * Literati Service Worker
 *
 * Strategy:
 * - Cache-first for static assets (JS, CSS, images, fonts)
 * - Network-first for API/WebSocket routes (pass-through)
 * - Offline fallback page for navigation requests
 */

// Bump this whenever we need clients to drop a stale UI bundle immediately.
const CACHE_NAME = 'literati-v7';
// Sounds, cards and creature art keep their URLs forever, so changed files need new names.
const MEDIA_CACHE_NAME = 'literati-media-v1';

// Assets to pre-cache on install
const PRECACHE_URLS = [
  '/',
  '/offline.html',
  '/manifest.json',
  '/manifest.ja.json',
  '/manifest.fr.json',
  '/manifest.es.json',
  '/manifest.pt-BR.json',
];

// ── Install ──────────────────────────────────────────────────────────────────
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE_URLS))
  );
  // Activate immediately without waiting for old clients to close
  self.skipWaiting();
});

// ── Activate ─────────────────────────────────────────────────────────────────
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k !== CACHE_NAME && k !== MEDIA_CACHE_NAME)
          .map((k) => caches.delete(k))
      )
    )
  );
  self.clients.claim();
});

// ── Fetch ─────────────────────────────────────────────────────────────────────
self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);

  // Skip non-GET, WebSocket upgrades, and cross-origin API calls
  if (
    request.method !== 'GET' ||
    request.headers.has('range') ||
    url.pathname.startsWith('/api/') ||
    url.pathname.startsWith('/auth/') ||
    url.pathname.startsWith('/ws') ||
    url.origin !== self.location.origin
  ) {
    return; // Let the browser handle it normally
  }

  // Route payloads refer to chunks from the build that produced them.
  if (request.headers.has('rsc') || url.searchParams.has('_rsc')) return;

  if (['/sounds/', '/cards/', '/creatures/'].some((prefix) => url.pathname.startsWith(prefix))) {
    event.respondWith((async () => {
      const cache = await caches.open(MEDIA_CACHE_NAME);
      const cached = await cache.match(request);
      if (cached) return cached;
      const response = await fetch(request);
      if (_isComplete(response)) event.waitUntil(cache.put(request, response.clone()));
      return response;
    })());
    return;
  }

  // Cache-first for Next.js static assets (_next/static)
  if (url.pathname.startsWith('/_next/static')) {
    event.respondWith(
      caches.match(request).then(
        (cached) =>
          cached ||
          fetch(request).then((res) => {
            // A 404 during a deploy switch must not be cached, or the asset stays broken forever.
            if (_isComplete(res)) {
              const clone = res.clone();
              event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.put(request, clone)));
            }
            return res;
          })
      )
    );
    return;
  }

  // Network-first for navigation (HTML pages) with offline fallback
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request).catch(() =>
        caches
          .match(request)
          .then((cached) => cached || caches.match('/offline.html'))
      )
    );
    return;
  }

  // Stale-while-revalidate for everything else
  event.respondWith(
    caches.open(CACHE_NAME).then((cache) =>
      cache.match(request).then((cached) => {
        const fetchPromise = fetch(request)
          .then((res) => {
            if (_isComplete(res)) cache.put(request, res.clone());
            return res;
          })
          .catch(() => cached || caches.match('/offline.html'));
        return cached || fetchPromise;
      })
    )
  );
});

function _isComplete(response) {
  return response.status === 200 && !response.headers.has('content-range');
}
