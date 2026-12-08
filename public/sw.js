// plank-it service worker — just enough to be installable + work offline.
//
// Strategy: network-first for the app shell (so you always get the latest after
// a deploy when online, and a cached copy when offline). API calls, the public
// share routes, and the share-target POST always go straight to the network.

const CACHE = "plankit-v5";
const SHELL = [
  "/", "/index.html", "/styles.css", "/app.js", "/md.js", "/icons.js",
  "/fonts/archivo.woff2",
  "/vendor/highlight.min.js", "/vendor/highlight-theme.css",
  "/icon-192.png", "/icon-512.png",
];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  // Only handle our own GETs; let POSTs (incl. share-target) and cross-origin pass through.
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  // Never cache dynamic endpoints, or Cloudflare Access's sign-in/out pages.
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/s/") || url.pathname.startsWith("/cdn-cgi/")) return;

  e.respondWith(
    fetch(e.request)
      .then((res) => {
        // Only keep good, same-origin copies. Caching a 404/500 (or Access's
        // redirect to Google) would mean serving that error later when offline.
        if (res.ok && res.type === "basic") {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(e.request).then((r) => r || caches.match("/index.html")))
  );
});
