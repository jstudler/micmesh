import { defineConfig, exports } from "cf/config";
import * as entrypoint from "./worker/index.ts" with { type: "cf-worker" };

// One Worker serves the built site and the signaling API. Production deploys
// to micmesh.app; `cf previews deploy` (local or Workers Builds on non-main
// branches) uploads an isolated Preview on workers.dev with its own Durable
// Object storage, because the Worker reaches `Room` through `ctx.exports`.
export default defineConfig({
  worker: {
    name: "micmesh",
    entrypoint,
    compatibilityDate: "2026-12-01",
    assets: {
      notFoundHandling: "single-page-application",
      runWorkerFirst: ["/api/*"],
    },
    exports: {
      Room: exports.durableObject({ storage: "sqlite" }),
    },
    domains: ["micmesh.app"],
    workersDev: false,
    previewUrls: true,
    observability: { enabled: true },
  },
});
