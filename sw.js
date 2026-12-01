const CACHE = 'dickontop-v26';
const ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './manifest.webmanifest?v=22',
  './favicon.ico',
  './favicon.ico?v=22',
  './icons/icon-192-v22.png',
  './icons/icon-512-v22.png',
  './icons/apple-touch-icon-v22.png',
  './icons/favicon-64-v22.png',
  './js/geo.js',
  './js/checkpoints.js',
  './js/plan-edit.js',
  './js/plan-op.js',
  './js/api-policy.js',
  './js/mode.js',
  './js/road.js',
  './js/track.js',
  './vendor/leaflet/leaflet.js',
  './vendor/leaflet/leaflet.css',
  './vendor/leaflet/images/marker-icon.png',
  './vendor/leaflet/images/marker-icon-2x.png',
  './vendor/leaflet/images/marker-shadow.png',
  './vendor/leaflet/images/layers.png',
  './vendor/leaflet/images/layers-2x.png',
  './map/map.json',
  './map/roads.json',
  './map/west.jpg',
  './map/east.jpg'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

/* 先给缓存、后台悄悄更新：断网能开、联网也能拿到新版本 */
function staleWhileRevalidate(req) {
  return caches.match(req).then((hit) => {
    const refresh = fetch(req)
      .then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(req, copy));
        }
        return res;
      })
      .catch(() => hit);
    return hit || refresh;
  });
}

/* 导航请求：网络优先，但最多等 4 秒，超时就吃缓存，避免地铁里白屏 */
function networkFirstNavigation(req) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      caches.match('./index.html').then((hit) => {
        if (settled) return;
        settled = true;
        resolve(hit || Response.error());
      });
    }, 4000);

    fetch(req)
      .then((res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(req, copy));
        }
        resolve(res);
      })
      .catch(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        caches.match('./index.html').then((hit) => {
          resolve(hit || caches.match('./'));
        });
      });
  });
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  // 只处理本站资源；学校接口和统计图片都直接走网络，避免缓存脏数据
  if (url.origin !== self.location.origin) return;
  if (url.pathname.indexOf('/__proxy/') === 0) return;

  if (req.mode === 'navigate') {
    event.respondWith(networkFirstNavigation(req));
    return;
  }

  event.respondWith(staleWhileRevalidate(req));
});