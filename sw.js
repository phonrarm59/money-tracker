// Offline support: serve the app from cache, refresh the cache in the background.
// Bump VERSION whenever app files change so phones pick up the new version.
const VERSION = 'v26';
const CACHE = `money-${VERSION}`;
const ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './css/style.css',
  './css/theme-fighter.css',
  './css/tone-dark.css',
  './css/fonts/noto-sans-thai-thai.woff2',
  './css/fonts/noto-sans-thai-latin.woff2',
  './js/util.js',
  './js/icons.js',
  './js/db.js',
  './js/cycle.js',
  './js/charts.js',
  './js/line.js',
  './js/cloud.js',
  './js/mood.js',
  './js/lock.js',
  './js/vendor/three.module.min.js',
  './js/vendor/three.core.js',
  './js/vendor/GLTFLoader.js',
  './js/vendor/BufferGeometryUtils.js',
  './js/vendor/SkeletonUtils.js',
  './js/app.js',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k.startsWith('money-') && k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  e.respondWith(
    caches.open(CACHE).then(async cache => {
      const cached = await cache.match(req, { ignoreSearch: true });
      const network = fetch(req)
        .then(res => {
          if (res.ok) cache.put(req, res.clone());
          return res;
        })
        .catch(() => cached);
      return cached || network;
    })
  );
});
