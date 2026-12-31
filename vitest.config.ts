import { defineConfig } from "vitest/config";

// Unit tests run in Node, separate from the app's Vite config (which loads
// the Cloudflare plugin). Browser behaviour is covered by Playwright.
export default defineConfig({
  test: {
    include: ["tests/unit/**/*.test.ts"],
    environment: "node",
  },
});
