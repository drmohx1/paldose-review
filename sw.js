const CACHE_VERSION = 'paldose-2.17.5';
const NET_TIMEOUT = 8000;   // a stalled mobile connection must not hold the page hostage
self.addEventListener('install', () => { self.skipWaiting(); });
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(k => k !== CACHE_VERSION && k !== 'paldose-data-v1').map(k => caches.delete(k)));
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
    const cache = await caches.open(CACHE_VERSION);
    try {
      const fresh = await new Promise((res, rej) => {
        const t = setTimeout(() => rej(new Error('timeout')), NET_TIMEOUT);
        fetch(req, { cache: 'no-store' }).then(r => { clearTimeout(t); res(r); }, err => { clearTimeout(t); rej(err); });
      });
      cache.put(req, fresh.clone()).catch(() => {});
      return fresh;
    } catch (err) {
      const hit = await cache.match(req);
      if (hit) return hit;
      if (isNav) {
        const shell = (await cache.match('index.html')) || (await cache.match('./'));
        if (shell) return shell;
      }
      return new Response('offline', { status: 503, headers: { 'Content-Type': 'text/plain' } });
    }
  })());
});
