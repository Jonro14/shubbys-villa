'use strict';

// OWNER app. Bump on EVERY change of a file in app/owner/ (or of ../style.css), or the phone keeps the old version.
const CACHE_VERSION = 'o1';

// All GitHub Pages sites of one account share the origin: only touch caches with this prefix (the villa app has its own).
const PREFIX = 'shubbys-owner-';
const CACHE = PREFIX + CACHE_VERSION;

// Every file of app/ must be listed here, or it is missing offline.
const FILES = [
  './',
  'index.html',
  'owner.js',
  '../style.css',                      // the villa's style sheet: same look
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
    if (request.mode === 'navigate') {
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
