const CACHE_VERSION = 'paldose-2.17.7';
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
    const network = fetch(req, { cache: 'no-store' });
    // wait up to NET_TIMEOUT; if the network is still silent, serve what we have instead
    const fresh = await Promise.race([
      network.catch(() => null),
      new Promise(res => setTimeout(() => res(null), NET_TIMEOUT))
    ]);
    if (fresh && fresh.ok) {
      cache.put(req, fresh.clone()).catch(() => {});
      return fresh;
    }
    if (fresh) return fresh;                       // the network answered, just not with a 200
    const hit = await cache.match(req);            // stalled: the saved copy beats a hang
    if (hit) return hit;
    if (isNav) {
      const shell = (await cache.match('index.html')) || (await cache.match('./'));
      if (shell) return shell;
    }
    return network;                                // nothing saved: let the request finish
  })());
});
