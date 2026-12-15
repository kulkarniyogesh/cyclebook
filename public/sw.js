/*
 * Cyclebook service worker.
 *
 * The rule this file exists to enforce: a rider must never be shown a stale
 * position, a stale RSVP count or somebody else's session. So nothing under
 * /functions/ is ever read from or written to a cache — every API call goes to
 * the network, and the pages themselves explain what is offline.
 *
 * What is cached is the shell and its immutable assets, which is what makes the
 * app openable on a phone with no signal at a meeting point.
 */

const VERSION = "cyclebook-v1";
const SHELL = `${VERSION}-shell`;
const ASSETS = `${VERSION}-assets`;
const MEDIA = `${VERSION}-media`;

/** Never served from cache, never written to one. */
const NETWORK_ONLY = ["/functions/", "/__qoder_auth/", "/__qoder_internal/", "/api/"];

function isNetworkOnly(url) {
  return NETWORK_ONLY.some((prefix) => url.pathname.startsWith(prefix));
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL);
      // The SPA document, so a cold start with no signal still renders the app
      // chrome and its honest offline banner instead of a browser error page.
      await cache.addAll(["/", "/manifest.webmanifest"]);
    })().catch(() => {
      /* An unreachable origin during install must not wedge the worker. */
    }),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((key) => !key.startsWith(VERSION)).map((key) => caches.delete(key)));
      await self.clients.claim();
    })(),
  );
});

async function networkFirst(request) {
  try {
    const response = await fetch(request);
    if (response.ok) {
      const cache = await caches.open(SHELL);
      cache.put(request, response.clone());
    }
    return response;
  } catch {
    const cached = (await caches.match(request)) || (await caches.match("/"));
    return cached || Response.error();
  }
}

async function cacheFirst(request, cacheName) {
  const cached = await caches.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (response.ok && !response.headers.get("vary")) {
    const cache = await caches.open(cacheName);
    cache.put(request, response.clone());
  }
  return response;
}

/** Serve what is on hand immediately, then refresh it for the next open. */
async function staleWhileRevalidate(request, cacheName) {
  const cache = await caches.open(cacheName);
  const pending = fetch(request)
    .then(async (response) => {
      if (response.ok) await cache.put(request, response.clone());
      return response;
    })
    .catch(() => undefined);
  return (await cache.match(request)) || (await pending) || Response.error();
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (isNetworkOnly(url)) return;

  if (request.mode === "navigate") {
    event.respondWith(networkFirst(request));
    return;
  }
  if (url.pathname.startsWith("/assets/")) {
    event.respondWith(cacheFirst(request, ASSETS));
    return;
  }
  if (url.pathname.startsWith("/fonts/") || url.pathname.startsWith("/icons/") || /\.(svg|webp|png|jpg|woff2?)$/.test(url.pathname)) {
    event.respondWith(staleWhileRevalidate(request, MEDIA));
    return;
  }
  event.respondWith(cacheFirst(request, SHELL));
});
