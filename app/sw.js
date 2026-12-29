// PawPilot service worker — offline after first load. Same-origin only.
const CACHE_NAME = 'pawpilot-__BUILD_HASH__';
const PRECACHE = __PRECACHE_MANIFEST__;

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(cache =>
      cache.addAll(PRECACHE.map(u => new Request(u, { cache: 'reload' }))))
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys => Promise.all(
      keys.filter(k => k.startsWith('pawpilot-') && k !== CACHE_NAME).map(k => caches.delete(k))
    )).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // never proxy external origins
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(req, { ignoreSearch: req.mode === 'navigate' });
    if (cached) return cached;
    try {
      const res = await fetch(req);
      if (res && res.ok && res.type === 'basic') await cache.put(req, res.clone());
      return res;
    } catch (err) {
      if (req.mode === 'navigate') {
        const p = url.pathname;
        const shellRel = (p.endsWith('/embed') || p.endsWith('/embed.html'))
          ? './embed.html'
          : (p.endsWith('/embed-demo') || p.endsWith('/embed-demo.html')) ? './embed-demo.html' : './index.html';
        const shell = await cache.match(shellRel);
        if (shell) return shell;
      }
      throw err;
    }
  })());
});
