// Service worker: network-first so clock data is never stale;
// caches the app shell only as an offline fallback. The cache name
// is versioned and old caches are deleted on activate, so a new
// deploy never leaves a phone running an old app.js.
const CACHE = 'clockin-v2';
self.addEventListener('install', (e) => { self.skipWaiting(); e.waitUntil(caches.open(CACHE).then((c) => c.addAll(['/', '/styles.css', '/app.js', '/manifest.webmanifest', '/icon.svg']))); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  if (e.request.url.includes('/api/')) return; // never cache API
  // cache:'no-cache' makes even this fetch revalidate with the
  // server instead of trusting any HTTP cache entry.
  e.respondWith(fetch(e.request, { cache: 'no-cache' }).then((r) => { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); return r; }).catch(() => caches.match(e.request)));
});
