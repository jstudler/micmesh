/// <reference lib="webworker" />
// Built to /sw.js by the precache plugin in vite.config.ts, which replaces the
// placeholder below with this build's file list. Keep this file free of
// imports shared with the app, so it stays one self-contained script.
import { CACHE_PREFIX, cacheName, routeOf, type StatusReply } from "./routes";

declare const self: ServiceWorkerGlobalScope;

type Manifest = { version: string; urls: string[] };

const manifest = JSON.parse("__MICMESH_PRECACHE__") as Manifest;
const CACHE = cacheName(manifest.version);
const PRECACHED = new Set(manifest.urls);

async function precache() {
  const cache = await caches.open(CACHE);
  await Promise.all(
    manifest.urls.map(async (url) => {
      if (await cache.match(url)) return;
      const response = await fetch(new Request(url, { cache: "no-cache", credentials: "same-origin" }));
      const type = response.headers.get("content-type") ?? "";
      // A missing file comes back as the SPA's index.html; never cache that as a script.
      if (
        !response.ok ||
        response.redirected ||
        response.type !== "basic" ||
        (url !== "/" && /\.(js|css)$/.test(url) && type.includes("html"))
      ) {
        throw new Error(`Cannot precache ${url}: ${response.status}`);
      }
      await cache.put(url, response);
    }),
  );
}

async function complete(): Promise<boolean> {
  const cache = await caches.open(CACHE);
  const hits = await Promise.all(manifest.urls.map((url) => cache.match(url)));
  return hits.every(Boolean);
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    precache().then(
      () => self.skipWaiting(),
      async (error: unknown) => {
        // Never leave a partial cache behind; the install fails and is retried on the next visit.
        await caches.delete(CACHE);
        throw error;
      },
    ),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) {
        if (key.startsWith(CACHE_PREFIX) && key !== CACHE) await caches.delete(key);
      }
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const route = routeOf(request.url, request.method, request.mode, self.location.origin, PRECACHED);
  if (route === "precache") {
    event.respondWith((async () => (await (await caches.open(CACHE)).match(new URL(request.url).pathname)) ?? fetch(request))());
  } else if (route === "navigate") {
    event.respondWith(
      fetch(request).catch(async (error: unknown) => {
        const shell = await (await caches.open(CACHE)).match("/");
        if (shell) return shell;
        throw error;
      }),
    );
  }
});

self.addEventListener("message", (event) => {
  const port = event.ports[0];
  if (!port || (event.data as { type?: unknown } | null)?.type !== "status") return;
  event.waitUntil(
    complete()
      .catch(() => false)
      .then((ready) => port.postMessage({ version: manifest.version, ready, urls: manifest.urls } satisfies StatusReply)),
  );
});
