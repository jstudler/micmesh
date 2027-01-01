import { execSync } from "node:child_process";
import { networkInterfaces } from "node:os";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { cloudflare } from "@cloudflare/vite-plugin";
import basicSsl from "@vitejs/plugin-basic-ssl";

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
      return execSync(`git ${command}`, { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    } catch {
      return "";
    }
  };
  const commit = git("rev-parse --short HEAD") || "unknown";
  const dirty = git("status --porcelain --untracked-files=no") ? "+" : "";
  return { commit: commit + dirty, time: new Date().toISOString() };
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
