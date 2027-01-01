import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join, relative, resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { cloudflare } from "@cloudflare/vite-plugin";
import basicSsl from "@vitejs/plugin-basic-ssl";
import { SW_FILE, injectManifest, precacheUrls } from "./src/offline/precache.ts";

const PORT = 5173;

function lanOrigins(): string[] {
  const isPrivate = (ip: string) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
  return Object.values(networkInterfaces())
    .flat()
    .filter((net) => net && net.family === "IPv4" && !net.internal)
    .map((net) => net!.address)
    .sort((a, b) => Number(isPrivate(b)) - Number(isPrivate(a)))
    .map((address) => `https://${address}:${PORT}`);
}

// Commit (with "+" when the tree has uncommitted changes) and build time.
function buildInfo() {
  const git = (command: string) => {
    try {
      return execSync(`git ${command}`, { stdio: ["ignore", "pipe", "ignore"] })
        .toString()
        .trim();
    } catch {
      return "";
    }
  };
  const commit = git("rev-parse --short HEAD") || "unknown";
  const dirty = git("status --porcelain --untracked-files=no") ? "+" : "";
  return { commit: commit + dirty, time: new Date().toISOString() };
}

function publicFiles(dir: string): string[] {
  try {
    return readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => relative(dir, join(entry.parentPath, entry.name)));
  } catch {
    return [];
  }
}

// Builds src/offline/sw.ts to /sw.js in the client build and embeds the list of
// files to precache (taken from this bundle and the public dir) plus a version
// hash of their contents, so every build gets its own cache.
function offlinePrecache(): Plugin {
  return {
    name: "micmesh:offline-precache",
    apply: "build",
    applyToEnvironment: (environment) => environment.name === "client",
    buildStart() {
      this.emitFile({ type: "chunk", id: resolve(import.meta.dirname, "src/offline/sw.ts"), fileName: SW_FILE });
    },
    generateBundle: {
      order: "post",
      handler(_options, bundle) {
        const sw = bundle[SW_FILE];
        if (sw?.type !== "chunk") return this.error(`${SW_FILE} is missing from the bundle`);
        if (sw.imports.length || sw.dynamicImports.length || sw.exports.length) {
          return this.error(
            `${SW_FILE} must be self-contained; it shares code with the app: ${[...sw.imports, ...sw.dynamicImports].join(", ")}`,
          );
        }
        const { publicDir, build } = this.environment.config;
        const statics = build.copyPublicDir && publicDir ? publicFiles(publicDir) : [];
        const hash = createHash("sha256");
        const files = new Map<string, string | Uint8Array>();
        for (const output of Object.values(bundle)) {
          if (output.fileName !== SW_FILE) files.set(output.fileName, output.type === "chunk" ? output.code : output.source);
        }
        for (const file of statics) files.set(file, readFileSync(join(publicDir, file)));
        const urls = precacheUrls(files.keys());
        const kept = new Set(urls.map((url) => (url === "/" ? "index.html" : url.slice(1))));
        for (const [file, content] of [...files].sort(([a], [b]) => a.localeCompare(b))) {
          if (kept.has(file.replace(/\\/g, "/"))) hash.update(file).update("\0").update(content).update("\0");
        }
        const code = injectManifest(sw.code, { version: hash.digest("hex").slice(0, 16), urls });
        if (!code) return this.error(`${SW_FILE}: precache placeholder not found`);
        sw.code = code;
      },
    },
  };
}

// `--mode lan` serves over HTTPS with a self-signed certificate, because
// phones only allow microphone access in a secure context.
export default defineConfig(({ mode }) => ({
  plugins: [
    react(),
    // Separate Durable Object state per e2e server, so parallel runs don't share storage.
    // "memory" keeps nothing between server starts.
    cloudflare(
      process.env.E2E_STATE ? { persistState: process.env.E2E_STATE === "memory" ? false : { path: process.env.E2E_STATE } } : undefined,
    ),
    offlinePrecache(),
    ...(mode === "lan" ? [basicSsl()] : []),
  ],
  define: {
    __LAN_ORIGINS__: JSON.stringify(mode === "lan" ? lanOrigins() : []),
    __BUILD__: JSON.stringify(buildInfo()),
  },
  server: {
    port: PORT,
    strictPort: true,
  },
}));
