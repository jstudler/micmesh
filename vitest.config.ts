import { playwright } from "@vitest/browser-playwright";
import { defineConfig } from "vitest/config";

// Separate from the app's Vite config, which loads the Cloudflare plugin.
// - unit: pure logic in Node.
// - browser: integration tests in headless Chromium with real OPFS, workers
//   and Web Locks (storage, recorder worker, upload and collection).
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          include: ["tests/unit/**/*.test.ts"],
          environment: "node",
        },
      },
      {
        test: {
          name: "browser",
          include: ["tests/browser/**/*.test.ts"],
          testTimeout: 30_000,
          browser: {
            enabled: true,
            headless: true,
            provider: playwright(),
            instances: [{ browser: "chromium" }],
          },
        },
      },
    ],
  },
});
