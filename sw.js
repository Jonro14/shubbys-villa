'use strict';

// Bump on EVERY change of any file in app/, or her phone keeps the old version.
const CACHE_VERSION = 'v40';

// All GitHub Pages sites of one account share the origin: only touch caches with this prefix.
const PREFIX = 'shubbys-villa-';
const CACHE = PREFIX + CACHE_VERSION;

// Every file of app/ must be listed here, or it is missing offline.
const FILES = [
  './',
  'index.html',
  'app.js',
  'pdf.js',
  'sync.js',
  'style.css',
  'p7k2m/ext.js',
  'p7k2m/ext.css',
  'manifest.json',
  'icons/apple-touch-icon.png',
  'icons/icon-192.png',
  'icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  // 'reload' skips the browser's own cache, so a new version never contains old files.
  // No skipWaiting here: the new version takes over at the next launch (app.js asks for it).
  event.waitUntil(caches.open(CACHE)
    .then((cache) => cache.addAll(FILES.map((file) => new Request(file, { cache: 'reload' })))));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys()
    .then((names) => Promise.all(names
      .filter((name) => name.startsWith(PREFIX) && name !== CACHE)
      .map((name) => caches.delete(name))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET' || new URL(request.url).origin !== self.location.origin) return;
  event.respondWith(caches.open(CACHE).then(async (cache) => {
    const hit = await cache.match(request, { ignoreSearch: true });
    if (hit) return hit;
    // Only this app's own address falls back to its page: another page inside the folder (a different app) is not hijacked.
    if (request.mode === 'navigate' && new URL(request.url).pathname === new URL('./', self.location).pathname) {
      const page = await cache.match('index.html');
      if (page) return page;
    }
    return fetch(request);
  }));
});

self.addEventListener('message', (event) => {
  if (event.data?.type === 'activate') self.skipWaiting();
  if (event.data?.type === 'version') event.ports[0].postMessage(CACHE_VERSION);
});
