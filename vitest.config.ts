import { playwright } from "@vitest/browser-playwright";
import { defineConfig } from "vitest/config";

// BROWSERS=chromium,firefox,webkit runs the browser project on more engines
// (CI's browser-matrix job; locally after `npx playwright install firefox webkit`).
const browsers = (process.env.BROWSERS ?? "chromium")
  .split(",")
  .map((name) => name.trim())
  .filter((name): name is "chromium" | "firefox" | "webkit" => ["chromium", "firefox", "webkit"].includes(name));

// Separate from the app's Vite config, which loads the Cloudflare plugin.
// - unit: pure logic in Node.
// - browser: integration tests in headless browsers with real OPFS, workers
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
            instances: browsers.map((browser) => ({ browser })),
          },
        },
      },
    ],
  },
});
