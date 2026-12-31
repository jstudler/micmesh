import { defineConfig, devices } from "@playwright/test";
import { E2E_ORIGIN, E2E_PORT as PORT, PERFORMANCE_WAV } from "./tests/e2e/fixture";

// Own port, started via vite directly: `cf dev` detaches its vite child, which
// Playwright then cannot stop, and 5173 may be taken by a running dev server.
const FAKE_MEDIA = ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"];

// End-to-end tests. Every browser context is a separate device (own storage,
// own peer id); Chromium's fake media devices provide a test tone as mic input.
// The "align" project feeds a generated performance instead (see fixture.ts).
export default defineConfig({
  testDir: "tests/e2e",
  timeout: 120_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  globalSetup: "./tests/e2e/global-setup.ts",
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? "github" : "list",
  use: {
    baseURL: E2E_ORIGIN,
    trace: "retain-on-failure",
    permissions: ["microphone"],
  },
  projects: [
    {
      name: "chromium",
      testIgnore: /align\.spec\.ts/,
      use: { ...devices["Desktop Chrome"], launchOptions: { args: FAKE_MEDIA } },
    },
    {
      name: "align",
      testMatch: /align\.spec\.ts/,
      use: {
        ...devices["Desktop Chrome"],
        launchOptions: { args: [...FAKE_MEDIA, `--use-file-for-fake-audio-capture=${PERFORMANCE_WAV}`] },
      },
    },
  ],
  webServer: {
    command: `npx vite --port ${PORT} --strictPort`,
    url: E2E_ORIGIN,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});
