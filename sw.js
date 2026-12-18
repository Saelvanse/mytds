// myTDS service worker: keeps every file of this version on the phone so the app opens offline.
const CACHE = "mytds-0.1.0-d7a8431ae20b";
const FILES = ["./", "index.html", "manifest.webmanifest", "static/style.css", "static/engine.js", "static/engine_data.json", "static/mytds.ico", "static/loshr.js", "static/csvio.js", "static/app.js", "static/icons/icon-192.png", "static/icons/icon-512.png", "static/icons/maskable-192.png", "static/icons/maskable-512.png", "static/icons/apple-touch-icon.png", "static/icons/favicon-32.png"];
self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith("mytds-") && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  if (e.request.method !== "GET") return;
  e.respondWith(caches.open(CACHE).then((c) =>
    c.match(e.request, {ignoreSearch: true}).then((hit) => hit || fetch(e.request))));
});
