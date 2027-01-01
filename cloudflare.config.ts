import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./worker/index.ts" with { type: "cf-worker" };

// One Worker serves the built site and the signaling API. Production deploys
// to micmesh.app; `cf previews deploy` (local or Workers Builds on non-main
// branches) uploads an isolated Preview on workers.dev with its own Durable
// Object storage, because the Worker reaches `Session` through `ctx.exports`.
export default defineConfig(({ mode }) => ({
  worker: {
    name: "micmesh",
    entrypoint,
    compatibilityDate: "2026-12-01",
    assets: {
      notFoundHandling: "single-page-application",
      runWorkerFirst: ["/api/*"],
    },
    env: {
      // Join attempts per IP: "<burst>/<seconds per attempt>". The e2e tests
      // open many devices from one address, so they get a relaxed limit.
      JOIN_LIMIT: bindings.text(mode === "e2e" ? "1000/0" : mode === "e2e-limit" ? "3/600" : "5/10"),
    },
    exports: {
      Session: exports.durableObject({ storage: "sqlite" }),
      Room: exports.durableObject({ state: "renamed", renamedTo: "Session" }),
      Limiter: exports.durableObject({ storage: "sqlite" }),
    },
    domains: ["micmesh.app"],
    workersDev: false,
    previewUrls: true,
    observability: { enabled: true },
  },
}));
