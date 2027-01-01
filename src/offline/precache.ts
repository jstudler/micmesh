// Build-time helpers (used by vite.config.ts); no DOM, no Node APIs.

export const SW_FILE = "sw.js";
export const MANIFEST_PLACEHOLDER = "__MICMESH_PRECACHE__";

export type PrecacheManifest = { version: string; urls: string[] };

// Output files (relative to the client output dir) the offline app needs.
// index.html is cached as "/", which is what navigations fall back to.
export function precacheUrls(files: Iterable<string>): string[] {
  const urls = new Set<string>();
  for (const raw of files) {
    const file = raw.replace(/\\/g, "/").replace(/^\/+/, "");
    const parts = file.split("/");
    if (!file || parts.some((part) => part.startsWith(".") || part === "")) continue;
    if (file === SW_FILE || file.endsWith(".map")) continue;
    // Cloudflare Workers asset config files, never served.
    if (parts.length === 1 && /^_(headers|redirects|routes\.json)$/.test(file)) continue;
    urls.add(file === "index.html" ? "/" : `/${file}`);
  }
  return [...urls].sort();
}

// Replaces the quoted placeholder in the built service worker with the manifest.
export function injectManifest(code: string, manifest: PrecacheManifest): string | undefined {
  const pattern = new RegExp(`(["'\`])${MANIFEST_PLACEHOLDER}\\1`);
  if (!pattern.test(code)) return undefined;
  return code.replace(pattern, () => JSON.stringify(JSON.stringify(manifest)));
}
