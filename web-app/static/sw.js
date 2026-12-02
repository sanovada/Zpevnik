// VERSION is filled in by build.py (content hash) – every content change ships a new cache.
const VERSION = "__BUILD__";
const CACHE = "zpevnik-" + VERSION;
// Playlists change without a new app version: network-first, kept across app updates for offline use
const DATA_CACHE = "zpevnik-data";
const API = new URL("api/", self.registration.scope).pathname;
const ASSETS = [
  "./", "style.css", "app.js", "chords.js", "songs.json", "manifest.webmanifest",
  "icons/icon-192.png", "icons/icon-512.png", "icons/maskable-512.png",
  "icons/apple-touch-icon.png", "icons/favicon-32.png",
];

self.addEventListener("install", (e) => {
  e.waitUntil(
    caches.open(CACHE)
      .then((cache) => Promise.all(ASSETS.map(async (url) => {
        // fetch + put instead of addAll: put() overwrites, addAll() rejects on concurrent installs
        const res = await fetch(new Request(url, { cache: "reload" }));
        if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
        await cache.put(url, res);
      })))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("zpevnik-") && k !== CACHE && k !== DATA_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Cache-first: the app opens instantly even offline. New data arrives with a new SW version.
self.addEventListener("fetch", (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== location.origin) return;
  if (url.pathname.startsWith(API)) {
    if (url.pathname === API + "playlists") e.respondWith(networkFirst(req));
    return; // login state etc. always straight from the server
  }
  e.respondWith(
    caches.match(req, { ignoreSearch: true }).then((hit) => {
      if (hit) return hit;
      if (req.mode === "navigate") return caches.match("./").then((r) => r || fetch(req));
      return fetch(req);
    })
  );
});

async function networkFirst(req) {
  const cache = await caches.open(DATA_CACHE);
  try {
    const res = await fetch(req);
    if (res.ok) await cache.put(req.url, res.clone());
    return res;
  } catch (err) {
    const hit = await cache.match(req.url);
    if (hit) return hit;
    throw err;
  }
}
