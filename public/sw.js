// Minimal service worker: network-first so clock data is never stale;
// caches the app shell only as an offline fallback.
const CACHE = 'clockin-v1';
self.addEventListener('install', (e) => { self.skipWaiting(); e.waitUntil(caches.open(CACHE).then((c) => c.addAll(['/', '/styles.css', '/app.js', '/manifest.webmanifest', '/icon.svg']))); });
self.addEventListener('fetch', (e) => {
  if (e.request.url.includes('/api/')) return; // never cache API
  e.respondWith(fetch(e.request).then((r) => { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); return r; }).catch(() => caches.match(e.request)));
});
