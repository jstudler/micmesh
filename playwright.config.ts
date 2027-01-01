import { defineConfig, devices } from "@playwright/test";
import { E2E_ORIGIN, E2E_PORT as PORT, LIMITED_ORIGIN, LIMITED_PORT, PERFORMANCE_WAV, PROD_ORIGIN, PROD_PORT } from "./tests/e2e/fixture";

// Own port, started via vite directly: `cf dev` detaches its vite child, which
// Playwright then cannot stop, and 5173 may be taken by a running dev server.
// --bypass-lock: Vite 8 refuses a second server per project and mode, but test
// runs on separate E2E_PORTs (own ports and state) may run side by side.
const FAKE_MEDIA = ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"];

// End-to-end tests. Every browser context is a separate device (own storage,
// own peer id); Chromium's fake media devices provide a test tone as mic input.
// The "align" project feeds a generated performance instead (see fixture.ts).
export default defineConfig({
  testDir: "tests/e2e",
  timeout: 120_000,
  // A hung run (e.g. a stuck browser) ends itself instead of waiting for a human.
  globalTimeout: 20 * 60_000,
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
      testIgnore: /(align|limits|prod|offline)\.spec\.ts/,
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
    {
      // Rate limits, against their own server with a tight limit.
      name: "limits",
      testMatch: /limits\.spec\.ts/,
      use: { baseURL: LIMITED_ORIGIN },
    },
    {
      // The production build, with the security headers from public/_headers.
      name: "prod",
      testMatch: /prod\.spec\.ts/,
      use: { ...devices["Desktop Chrome"], baseURL: PROD_ORIGIN, launchOptions: { args: FAKE_MEDIA } },
    },
    {
      // Offline editing: the production build's service worker, with the
      // generated performance as mic input so alignment has something to find.
      name: "offline",
      testMatch: /offline\.spec\.ts/,
      use: {
        ...devices["Desktop Chrome"],
        baseURL: PROD_ORIGIN,
        launchOptions: { args: [...FAKE_MEDIA, `--use-file-for-fake-audio-capture=${PERFORMANCE_WAV}`] },
      },
    },
  ],
  webServer: [
    {
      // Mode "e2e" turns the join rate limit off (see cloudflare.config.ts).
      command: `npx vite --port ${PORT} --strictPort --mode e2e --bypass-lock`,
      url: E2E_ORIGIN,
      reuseExistingServer: !process.env.CI,
      env: { E2E_STATE: `.wrangler/e2e-${PORT}` },
      timeout: 120_000,
    },
    {
      // Mode "e2e-limit": 3 attempts, then one per 10 minutes.
      command: `npx vite --port ${LIMITED_PORT} --strictPort --mode e2e-limit --bypass-lock`,
      url: LIMITED_ORIGIN,
      // Fresh limiter state on every run.
      reuseExistingServer: false,
      env: { E2E_STATE: "memory" },
      timeout: 120_000,
    },
    {
      command: `npx vite build --mode e2e --bypass-lock && npx vite preview --port ${PROD_PORT} --strictPort --mode e2e --bypass-lock`,
      url: PROD_ORIGIN,
      reuseExistingServer: false,
      env: { E2E_STATE: "memory" },
      timeout: 180_000,
    },
  ],
});
