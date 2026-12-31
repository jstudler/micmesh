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

// `--mode lan` serves over HTTPS with a self-signed certificate, because
// phones only allow microphone access in a secure context.
export default defineConfig(({ mode }) => ({
  plugins: [react(), cloudflare(), ...(mode === "lan" ? [basicSsl()] : [])],
  define: {
    __LAN_ORIGINS__: JSON.stringify(mode === "lan" ? lanOrigins() : []),
  },
  server: {
    port: PORT,
    strictPort: true,
  },
}));
