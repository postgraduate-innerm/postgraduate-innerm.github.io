/* PWA offline cache. Supabase cross-origin requests always go directly to network. */
const CACHE_PREFIX = 'tcm-department-exam-';
const CACHE_NAME = CACHE_PREFIX + 'v2026-12-29-supabase-icon';
const BASE = self.registration.scope;
const APP_FILES = [
  './',
  './index.html',
  './style.css?v=20261229-paywall2',
  './vendor/supabase-2.49.4.min.js',
  './cloud-config.js?v=20261229-paywall2',
  './cloud-service.js?v=20261229-paywall2',
  './app.js?v=20261229-paywall2',
  './questions.js',
  './manifest.webmanifest?v=20261229-icon',
  './assets/alipay-qr.png',
  './assets/icon-180.png?v=20261229-icon',
  './assets/icon-192.png?v=20261229-icon',
  './assets/icon-512.png?v=20261229-icon',
  './assets/icon-maskable-512.png?v=20261229-icon',
  './assets/submit.png',
  './assets/refresh.png',
  './assets/card.png',
  './assets/mark.png',
  './assets/home.png',
  './assets/ai.png',
  './assets/online.png',
  './assets/exam.png',
  './assets/teach.png',
  './assets/mine.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_FILES.map((file) => new URL(file, BASE).href)))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(
      keys
        .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
        .map((key) => caches.delete(key))
    )).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith(new URL(BASE).pathname)) return;

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request).then((response) => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)).catch(() => {});
        }
        return response;
      }).catch(async () => {
        const cached = await caches.match(request);
        return cached || caches.match(new URL('./index.html', BASE).href);
      })
    );
    return;
  }

  event.respondWith(
    caches.match(request).then((cached) => cached || fetch(request).then((response) => {
      if (response.ok) {
        const copy = response.clone();
        caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)).catch(() => {});
      }
      return response;
    }))
  );
});
