const CACHE_VERSION = 'paldose-2.17.1';
self.addEventListener('install', () => { self.skipWaiting(); });
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(k => k !== CACHE_VERSION).map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const isNav = req.mode === 'navigate';
  const isCode = /\.(js|css|json|webmanifest|html)$/.test(url.pathname);
  if (!isNav && !isCode) return;
  e.respondWith((async () => {
    try {
      const fresh = await fetch(req, { cache: 'no-store' });
      const c = await caches.open(CACHE_VERSION);
      c.put(req, fresh.clone());
      return fresh;
    } catch (err) {
      const hit = await caches.match(req);
      return hit || new Response('offline', { status: 503, headers: { 'Content-Type': 'text/plain' } });
    }
  })());
});
