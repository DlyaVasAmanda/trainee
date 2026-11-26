// Оболочка: stale-while-revalidate — мгновенно из кэша, обновление подтягивается в фоне
// и применяется при следующем открытии. Шрифты Google кэшируются для офлайна.
const CACHE = 'trainee-v14';
const FONTS = 'trainee-fonts-v1';
const SHELL = ['./', './index.html', './config.js', './vendor/supabase-2.117.2.js', './cloud.js', './app.js', './programs/bench-100-2026.json', './programs/glutes-2026.json', './programs/novice-fullbody.json', './programs/mass-upper-lower.json', './programs/strength-waves.json', './programs/home-bodyweight.json', './programs/glutes-figure.json', './programs/bench-100.json', './manifest.webmanifest', './icon.svg', './icon-180.png', './icon-192.png', './icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== CACHE && k !== FONTS).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') {
    e.respondWith(caches.open(FONTS).then(async c => {
      const hit = await c.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok || res.type === 'opaque') c.put(req, res.clone());
      return res;
    }));
    return;
  }
  if (url.origin !== location.origin) return;

  e.respondWith(caches.open(CACHE).then(async c => {
    const hit = await c.match(req, { ignoreSearch: true });
    const net = fetch(req).then(res => { if (res.ok) c.put(req, res.clone()); return res; }).catch(() => hit);
    return hit || net;
  }));
});
