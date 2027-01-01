import { expect, test, type APIRequestContext, type BrowserContext, type Page } from "@playwright/test";
import { collected, downloadBytes, hostSession, joinGuest, openTab, record, turnOnFirstChannel, wavInfo, closeDevices } from "./helpers";

test.afterEach(closeDevices);

// Runs against the production build (`vite build` + `vite preview`): the
// service worker is only registered there. Every test starts with a fresh
// browser context, so with an empty cache and no service worker.

type Manifest = { version: string; urls: string[] };

async function swManifest(request: APIRequestContext): Promise<Manifest> {
  const response = await request.get("/sw.js");
  expect(response.status()).toBe(200);
  expect(response.headers()["cache-control"]).toBe("no-cache");
  const literal = (await response.text()).match(/JSON\.parse\(("(?:[^"\\]|\\.)*")\)/)?.[1];
  expect(literal).toBeTruthy();
  return JSON.parse(JSON.parse(literal!) as string) as Manifest;
}

// Records, when the chip first says "ready", which build files were cached at that moment.
async function watchReadiness(page: Page) {
  await page.addInitScript(() => {
    const win = window as unknown as { __cachedWhenReady?: Promise<string[]> };
    new MutationObserver(() => {
      if (win.__cachedWhenReady || !document.querySelector('[data-testid="offline-status"][data-state="ready"]')) return;
      win.__cachedWhenReady = (async () => {
        const urls: string[] = [];
        for (const name of await caches.keys()) {
          if (!name.startsWith("micmesh-offline-")) continue;
          for (const request of await (await caches.open(name)).keys()) urls.push(new URL(request.url).pathname);
        }
        return urls.sort();
      })();
    }).observe(document, { childList: true, subtree: true, attributes: true });
  });
}

async function goOffline(context: BrowserContext) {
  await context.setOffline(true);
  // Belt and braces: nothing reaches the server any more.
  await context.route("**/*", (route) => route.abort("internetdisconnected"));
}

async function alignCompletes(host: Page) {
  await openTab(host, "Align");
  await expect(host.getByTestId("single-take-align")).toBeVisible();
  const panel = host.getByTestId("align-panel");
  await expect(panel.locator('[data-source="reference"]')).toHaveCount(1);
  const guestRow = panel.locator('[data-testid^="align-track-"]:not([data-source="reference"])');
  await expect(guestRow).toHaveAttribute("data-source", "audio", { timeout: 60_000 });
  await expect(guestRow).toContainText(/Audio · \d+%/);
}

async function mixPlaysAndBounces(host: Page) {
  await host.bringToFront();
  await openTab(host, "Mix");
  const panel = host.getByTestId("mix-panel");
  await expect(panel).toBeVisible();
  await panel.getByRole("button", { name: "Play" }).click();
  await expect
    .poll(async () => Number(await panel.getByTestId("master-meter").getAttribute("data-peak")), { timeout: 15_000 })
    .toBeGreaterThan(0.001);
  await panel.getByRole("button", { name: "Pause" }).click();

  const duration = Number(await panel.getAttribute("data-duration"));
  expect(duration).toBeGreaterThan(3);
  const downloading = host.waitForEvent("download", { timeout: 120_000 });
  await panel.getByRole("button", { name: "Bounce mix" }).click();
  const info = wavInfo(await downloadBytes(await downloading));
  expect(info.channels).toBe(2);
  expect(info.bits).toBe(24);
  expect(info.sampleRate).toBe(Number(await panel.getAttribute("data-rate")));
  expect(Math.abs(info.frames / info.sampleRate - duration)).toBeLessThan(0.5);
}

test("collected takes can be aligned, previewed and bounced offline, also after an offline reload", async ({ browser, request }) => {
  test.setTimeout(300_000);
  const manifest = await swManifest(request);
  for (const part of ["/", "/favicon.svg", "align.worker-", "mix.worker-", "mix.worklet-", "recorder.worker-", "capture.worklet-"]) {
    expect(manifest.urls.some((url) => url === part || url.includes(`/${part}`))).toBe(true);
  }

  const { host } = await hostSession(browser);
  const context = host.context();
  await host.addInitScript(() => delete (window as { showSaveFilePicker?: unknown }).showSaveFilePicker);
  await watchReadiness(host);
  await host.reload();
  await expect(host.locator("#session-title")).toHaveText(/^[A-Z0-9]{3}-[A-Z0-9]{3}$/);
  // Nothing claims readiness before the worker has even been registered.
  await expect(host.getByTestId("offline-status").and(host.locator('[data-state="ready"]'))).toHaveCount(0);

  const guest = await joinGuest(browser, host);
  await turnOnFirstChannel(host, "device-host");
  await turnOnFirstChannel(guest, "device-local");
  await record(host, 12, [guest]);
  await expect(collected(host, "done")).toHaveCount(2, { timeout: 60_000 });

  const status = host.getByTestId("offline-status");
  await expect(status).toHaveAttribute("data-state", "ready", { timeout: 30_000 });
  await expect(status).toHaveText("Ready for offline editing");
  await expect(status).toHaveRole("status");
  // The chip appeared only once every file of this build was in the cache.
  const cachedWhenReady = await host.evaluate(() => (window as unknown as { __cachedWhenReady?: Promise<string[]> }).__cachedWhenReady);
  expect(cachedWhenReady).toEqual([...manifest.urls].sort());

  await goOffline(context);
  // The signaling API is never answered from the cache.
  const api = await host.evaluate(() =>
    fetch("/api/session/ZZZZZZ").then(
      (response) => `served ${response.status}`,
      () => "failed",
    ),
  );
  expect(api).toBe("failed");

  await alignCompletes(host);
  await mixPlaysAndBounces(host);

  // The same session reloads offline from the service worker, with its takes.
  await host.reload();
  await expect(host.locator("#session-title")).toHaveText(/^[A-Z0-9]{3}-[A-Z0-9]{3}$/);
  await expect(status).toHaveAttribute("data-state", "ready");
  await openTab(host, "Record");
  await expect(collected(host, "done")).toHaveCount(2);
  await alignCompletes(host);
  await mixPlaysAndBounces(host);
});

test("offline readiness is not claimed when a build file cannot be cached", async ({ browser }) => {
  const context = await browser.newContext();
  try {
    await context.route("**/assets/mix.worklet-*.js", (route) => route.fulfill({ status: 503, body: "unavailable" }));
    const page = await context.newPage();
    await page.goto("/");
    const status = page.getByTestId("offline-status");
    await expect(status).toHaveAttribute("data-state", "failed", { timeout: 30_000 });
    await expect(status).toHaveText("Offline editing unavailable");
    expect(await page.evaluate(() => navigator.serviceWorker.controller)).toBeNull();
    expect((await page.evaluate(() => caches.keys())).filter((name) => name.startsWith("micmesh-offline-"))).toEqual([]);
  } finally {
    await context.close();
  }
});
