/* PALDOSE review PWA — service worker */
const SHELL = 'pdr-shell-v24';
const IMGS  = 'pdr-imgs-v1';
const ASSETS = ['./', './index.html', './app.js?v=42', './manifest.webmanifest',
  './icons/icon-192.png', './icons/icon-512.png', './icons/icon-maskable-512.png', './icons/apple-touch-icon.png', './pending.json', './categories.json'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(SHELL).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting()).catch(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(k => k !== SHELL && k !== IMGS).map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});

async function trimCache(name, max){
  const c = await caches.open(name);
  const keys = await c.keys();
  if (keys.length <= max) return;
  for (let i = 0; i < keys.length - max; i++) await c.delete(keys[i]);
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // pack images: cache-first, bounded
  if (/\.(jpe?g|png|webp|gif|avif)$/i.test(url.pathname) && url.hostname.endsWith('github.io')) {
    e.respondWith((async () => {
      const c = await caches.open(IMGS);
      const hit = await c.match(req);
      if (hit) return hit;
      try {
        const res = await fetch(req);
        if (res && (res.ok || res.type === 'opaque')) { c.put(req, res.clone()); trimCache(IMGS, 900); }
        return res;
      } catch (err) { return hit || Response.error(); }
    })());
    return;
  }

  // the manifest: network first, cache fallback, so a new night of images shows up
  if (url.pathname.endsWith('/paldose.json')) {
    e.respondWith((async () => {
      try {
        const res = await fetch(req, { cache: 'no-store' });
        if (res && res.ok) { const c = await caches.open(IMGS); c.put(req, res.clone()); }
        return res;
      } catch (err) { return (await caches.match(req)) || Response.error(); }
    })());
    return;
  }

  // navigations: network first, shell fallback
  if (req.mode === 'navigate') {
    e.respondWith((async () => {
      try { return await fetch(req); }
      catch (err) { return (await caches.match('./index.html')) || (await caches.match('./')) || Response.error(); }
    })());
    return;
  }

  // same-origin assets: cache first
  if (url.origin === location.origin) {
    e.respondWith((async () => {
      const hit = await caches.match(req);
      if (hit) return hit;
      try {
        const res = await fetch(req);
        if (res && res.ok) { const c = await caches.open(SHELL); c.put(req, res.clone()); }
        return res;
      } catch (err) { return Response.error(); }
    })());
  }
});
