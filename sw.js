/* Service Worker：离线缓存应用外壳与第三方库
 * - App 自身文件与常用 CDN：缓存优先（离线可用）
 * - 图书查询接口（Google Books / Open Library）：始终直连，不缓存
 */
const CACHE = 'tsjlibrary-v5';

const CORE = [
  './',
  './index.html',
  './shelf.html',
  './manifest.json',
  './static/css/app.css',
  './static/js/db.js',
  './static/js/lookup.js',
  './static/js/backup.js',
  './static/js/scanner.js',
  './static/js/scan-app.js',
  './static/js/shelf.js',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png',
];

const CDN_HOSTS = ['registry.npmmirror.com', 'cdn.tailwindcss.com'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => Promise.all(CORE.map((url) => cache.add(url).catch(() => null))))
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

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // 图书查询接口：不缓存，保证实时（失败时由页面兜底为手动录入）
  if (url.hostname.indexOf('googleapis.com') >= 0 || url.hostname.indexOf('openlibrary.org') >= 0) {
    return;
  }

  const sameOrigin = url.origin === self.location.origin;
  const isCdn = CDN_HOSTS.indexOf(url.hostname) >= 0;
  if (!sameOrigin && !isCdn) return;

  event.respondWith(
    caches.match(req).then((cached) => {
      const networked = fetch(req)
        .then((res) => {
          if (res && (res.ok || res.type === 'opaque')) {
            const copy = res.clone();
            caches.open(CACHE).then((cache) => cache.put(req, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => cached);
      return cached || networked;
    })
  );
});
