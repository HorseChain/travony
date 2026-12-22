// Never cache API responses: they can contain private, session-specific data.
// Bump the cache to remove any API responses or stale assets stored by older workers.
const CACHE_NAME = 'travony-v4';
const STATIC_ASSETS = [
  '/manifest.json',
  '/icons/icon-192.png',
  '/icons/icon-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(STATIC_ASSETS))
      .catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (!url.protocol.startsWith('http') || event.request.method !== 'GET') {
    return;
  }
  if (url.origin !== self.location.origin || url.pathname === '/api' || url.pathname.startsWith('/api/')) {
    return;
  }

  // The Tap to Verify scripts are network-first too, so an update is never stuck behind the cache.
  const isNavigation = event.request.mode === 'navigate' ||
    url.pathname.startsWith('/tap-verify/') ||
    (event.request.headers.get('accept') || '').includes('text/html');

  if (isNavigation) {
    // Network-first for pages: always try the live site, fall back to the
    // last cached copy only when offline.
    event.respondWith(
      fetch(event.request)
        .then((response) => {
          if (response && response.status === 200 && response.type === 'basic') {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
          }
          return response;
        })
        .catch(() => caches.match(event.request))
    );
    return;
  }

  // Cache-first for static assets (icons, images, etc.)
  event.respondWith(
    caches.match(event.request).then((cached) => {
      if (cached) {
        return cached;
      }
      return fetch(event.request).then((response) => {
        if (response && response.status === 200 && response.type === 'basic') {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
        }
        return response;
      });
    })
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((names) => Promise.all(
        names.map((name) => (name !== CACHE_NAME ? caches.delete(name) : undefined))
      ))
      .then(() => self.clients.claim())
      .then(() => self.clients.matchAll({ type: 'window' }))
      .then((clients) => {
        // One-time refresh of any open tabs still showing the stale page
        // served by the old cache-first worker.
        clients.forEach((client) => {
          if (client.navigate) {
            client.navigate(client.url).catch(() => {});
          }
        });
      })
  );
});
