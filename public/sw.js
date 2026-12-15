const SHELL_CACHE = 'sd-lyft-shell-v10';
const SHELL_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './manifest.webmanifest',
  './icon.svg',
  './icon-192.png',
  './icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(SHELL_ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== SHELL_CACHE).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // Let app.js manage events.json freshness strictly via the 6:00 AM PT localStorage rule
  if (url.pathname.endsWith('/events.json')) {
    event.respondWith(
      fetch(event.request).catch(() => caches.match('./data/events.json'))
    );
    return;
  }

  // Cache-first for app shell so refreshing the PWA is instant and offline-ready
  event.respondWith(
    caches.match(event.request).then((cached) => cached || fetch(event.request))
  );
});
