// How the service worker treats a request. Everything else (other origins,
// non-GET, the signaling API, files outside the build) goes to the network untouched.
export type Route = "navigate" | "precache" | null;

export const CACHE_PREFIX = "micmesh-offline-";

export const cacheName = (version: string) => CACHE_PREFIX + version;

export function routeOf(url: string, method: string, mode: string, origin: string, precached: ReadonlySet<string>): Route {
  if (method !== "GET") return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.origin !== origin) return null;
  if (parsed.pathname === "/api" || parsed.pathname.startsWith("/api/")) return null;
  if (mode === "navigate") return "navigate";
  return !parsed.search && precached.has(parsed.pathname) ? "precache" : null;
}

// The service worker's answer to a { type: "status" } message.
export type StatusReply = { version: string; ready: boolean; urls: string[] };
