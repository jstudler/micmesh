import { expect, test } from "@playwright/test";
import { unzipSync } from "fflate";
import {
  collected,
  downloadBytes,
  guestCards,
  hostSession,
  joinGuest,
  joinPath,
  openDevice,
  openTab,
  record,
  turnOnFirstChannel,
  closeDevices,
} from "./helpers";

test.afterEach(closeDevices);

test("tabs flag waiting devices, and the session name reaches guests", async ({ browser }) => {
  const { host } = await hostSession(browser);
  await expect(host.getByRole("tab", { name: "Session" })).toHaveAttribute("aria-selected", "true");

  await host.getByLabel("Session name").fill("Band practice");
  await host.getByLabel("Session name").press("Enter");

  const path = await joinPath(host);
  await openTab(host, "Record");
  const guest = await openDevice(browser, path);
  await expect(guest.getByTestId("approval-wait")).toBeVisible({ timeout: 30_000 });

  // A waiting device is visible from any tab.
  await expect(host.getByRole("tab", { name: /^Session/ }).locator(".tab-badge")).toHaveText("1");
  const bar = host.getByRole("status").filter({ hasText: "wants to join" });
  await expect(bar).toBeVisible();
  await bar.getByRole("button", { name: "Review" }).click();
  await expect(host.getByRole("tab", { name: /^Session/ })).toHaveAttribute("aria-selected", "true");
  await host
    .getByRole("group", { name: /wants to join/ })
    .getByRole("button", { name: "Accept" })
    .click();
  await expect(host.getByRole("tab", { name: /^Session/ }).locator(".tab-badge")).toHaveCount(0);

  await expect(guest.getByTestId("session-name")).toHaveText(" · Band practice");
  await host.getByLabel("Session name").fill("Gig");
  await host.getByLabel("Session name").press("Enter");
  await expect(guest.getByTestId("session-name")).toHaveText(" · Gig");

  // The chosen tab survives a reload.
  await openTab(host, "Align");
  await host.reload();
  await expect(host.getByRole("tab", { name: "Align" })).toHaveAttribute("aria-selected", "true");
});

test("the host can go back to an earlier session", async ({ browser }) => {
  const { host, code } = await hostSession(browser);
  await host.getByLabel("Session name").fill("First");
  await host.getByLabel("Session name").press("Enter");
  const title = host.locator("#session-title");

  await host.getByRole("button", { name: /Start a new session/ }).click();
  await expect(title).toHaveText(/^[A-Z0-9]{3}-[A-Z0-9]{3}$/);
  await expect(title).not.toHaveText(`${code.slice(0, 3)}-${code.slice(3)}`);

  const list = host.getByTestId("previous-sessions");
  const earlier = list.getByRole("listitem").filter({ hasText: "First" });
  await expect(earlier).toBeVisible();
  await earlier.getByRole("button", { name: "Resume" }).click();
  await expect(title).toHaveText(`${code.slice(0, 3)}-${code.slice(3)}`);
  await expect(host.getByLabel("Session name")).toHaveValue("First");
  await expect(earlier.getByText("Current")).toBeVisible();

  // Guests can join the resumed session.
  const guest = await joinGuest(browser, host);
  await expect(guestCards(host)).toHaveCount(1);
  await expect(guest.getByText("Connected to host")).toBeVisible();
});

test("overlays point at a missing microphone and a lost host", async ({ browser }) => {
  const { host } = await hostSession(browser);
  const guest = await joinGuest(browser, host);

  const guestOverlay = guest.getByTestId("no-live-channel");
  await expect(guestOverlay).toBeVisible();
  await guestOverlay.getByRole("button", { name: "Turn on microphone" }).click();
  await expect(guestOverlay).toBeHidden();
  await expect(guest.getByTestId("device-local").getByRole("button", { name: "Turn off" })).toBeVisible();

  // The guest's live mic is enough for the host to record.
  await openTab(host, "Record");
  await expect(host.getByTestId("no-live-channel")).toBeHidden();
  await guest.getByTestId("device-local").getByRole("button", { name: "Turn off" }).click();
  const hostOverlay = host.getByTestId("no-live-channel");
  await expect(hostOverlay).toBeVisible();
  await hostOverlay.getByRole("button", { name: /Turn on this device/ }).click();
  await expect(hostOverlay).toBeHidden();

  await expect(guest.getByTestId("disconnected")).toBeHidden();
  await host.close();
  await expect(guest.getByTestId("disconnected")).toBeVisible({ timeout: 30_000 });
});

test("a guest that reloads mid-take records the rest as a new part", async ({ browser }) => {
  const { host } = await hostSession(browser);
  const guest = await joinGuest(browser, host);
  await turnOnFirstChannel(guest, "device-local");

  await host.getByRole("button", { name: "Start recording" }).click();
  await expect(guest.getByText(/REC \d\d:\d\d/)).toBeVisible();
  await guest.waitForTimeout(3000);
  await guest.reload();
  await expect(guest.getByText("Connected to host")).toBeVisible({ timeout: 30_000 });
  // The mic comes back on its own (permission and channel choice are remembered).
  await expect(guest.getByText(/REC \d\d:\d\d/)).toBeVisible({ timeout: 30_000 });
  await guest.waitForTimeout(3000);
  await host.getByRole("button", { name: "Stop recording" }).click();

  const rows = collected(host);
  await expect(rows).toHaveCount(2, { timeout: 30_000 });
  await expect(collected(host, "done")).toHaveCount(2, { timeout: 60_000 });
  await expect(rows.filter({ hasText: "interrupted" })).toHaveCount(1);
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test("the host console fits the screen on every tab", async ({ browser }) => {
    const { host } = await hostSession(browser);
    await joinGuest(browser, host);
    for (const name of ["Session", "Record", "Align", "Mix"] as const) {
      await openTab(host, name);
      const overflow = await host.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow, `horizontal overflow on ${name}`).toBeLessThanOrEqual(0);
    }
  });
});

test("with one take, Align and Mix open it without asking", async ({ browser }) => {
  const { host } = await hostSession(browser);
  await openTab(host, "Align");
  await expect(host.getByText("No collected takes yet.")).toBeVisible();

  await turnOnFirstChannel(host, "device-host");
  const guest = await joinGuest(browser, host);
  await turnOnFirstChannel(guest, "device-local");
  await record(host, 3, [guest]);
  await expect(collected(host, "done")).toHaveCount(2, { timeout: 30_000 });

  await openTab(host, "Align");
  await expect(host.getByTestId("single-take-align")).toContainText("Take 1");
  await expect(host.getByRole("combobox", { name: "Take to align" })).toHaveCount(0);
  await expect(host.getByTestId("align-panel")).toBeVisible();
  await openTab(host, "Mix");
  await expect(host.getByTestId("single-take-mix")).toContainText("Take 1");
  await expect(host.getByTestId("mix-panel")).toBeVisible();

  // A second take brings the choice back.
  await openTab(host, "Record");
  await record(host, 2, [guest]);
  await expect(collected(host, "done")).toHaveCount(4, { timeout: 30_000 });
  await openTab(host, "Align");
  await expect(host.getByRole("combobox", { name: "Take to align" })).toBeVisible();
});

test("cards fit their content and labels stay on one line on a phone", async ({ browser }) => {
  const { host } = await hostSession(browser);
  await host.setViewportSize({ width: 390, height: 844 });
  await openTab(host, "Record");
  const tag = host.getByTestId("device-host").locator(".input-tag");
  await expect(tag).toHaveText("HOST · THIS DEVICE");
  const lineHeight = await tag.evaluate((element) => parseFloat(getComputedStyle(element).lineHeight) || 12);
  expect((await tag.boundingBox())!.height).toBeLessThan(lineHeight * 1.6);
  // The storage card is a single line of text plus two links, not a 252px block.
  expect((await host.getByTestId("storage-panel").boundingBox())!.height).toBeLessThan(200);
});

test("Share opens the system share sheet with the join link, and copies it where there is none", async ({ browser }) => {
  const { host } = await hostSession(browser);
  const path = await joinPath(host);
  await host.evaluate(() => {
    const w = window as unknown as { shared: unknown[]; copied: string[] };
    w.shared = [];
    w.copied = [];
    Object.defineProperty(navigator, "share", { configurable: true, value: async (data: unknown) => void w.shared.push(data) });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (text: string) => void w.copied.push(text) },
    });
  });
  const share = host.locator(".link-row").getByRole("button", { name: "Share" });
  await share.click();
  const shared = await host.evaluate(() => (window as unknown as { shared: { url: string }[] }).shared);
  expect(shared).toHaveLength(1);
  expect(new URL(shared[0].url).pathname + new URL(shared[0].url).hash).toBe(path);

  // Without a share sheet (desktop Firefox) the link is copied instead.
  await host.evaluate(() => Object.defineProperty(navigator, "share", { configurable: true, value: undefined }));
  await share.click();
  await expect(host.locator(".link-row").getByRole("button", { name: "Copied" })).toBeVisible();
  const copied = await host.evaluate(() => (window as unknown as { copied: string[] }).copied);
  expect(copied).toHaveLength(1);
  expect(copied[0]).toContain(path);
});

test("takes can be named before recording and renamed in the collection, Align and Mix", async ({ browser }) => {
  const { host, code } = await hostSession(browser);
  await host.getByLabel("Session name").fill("Gig");
  await host.getByLabel("Session name").press("Enter");
  await expect(host.locator("#session-title")).toHaveText(`${code.slice(0, 3)}-${code.slice(3)}`);
  await expect(host.getByTestId("session-name")).toHaveText(" · Gig");
  await expect(host.getByRole("heading", { level: 2, name: `${code.slice(0, 3)}-${code.slice(3)} · Gig` })).toBeVisible();

  await turnOnFirstChannel(host, "device-host");
  const guest = await joinGuest(browser, host);
  await turnOnFirstChannel(guest, "device-local");
  await expect(guest.getByTestId("takes-session")).toContainText(`SESSION ${code.slice(0, 3)}-${code.slice(3)} · Gig`);
  await expect(guest.getByRole("heading", { name: "Takes started by the host" })).toBeVisible();

  await openTab(host, "Record");
  await expect(host.getByRole("heading", { name: "Collected takes in this session" })).toBeVisible();
  const next = host.getByRole("textbox", { name: "Next take name" });
  await expect(next).toHaveValue("Take 1");
  // Escape restores the suggestion.
  await next.fill("Nope");
  await next.press("Escape");
  await expect(next).toHaveValue("Take 1");
  await next.fill("  Sound   check ");
  await next.press("Enter");
  await expect(next).toHaveValue("Sound check");

  await record(host, 3, [guest]);
  await expect(collected(host, "done")).toHaveCount(2, { timeout: 30_000 });
  await expect(host.getByTestId("transfer-stats")).toHaveCount(0);
  const take = host.getByTestId("collection-panel").locator('[data-testid^="take-"]').first();
  await expect(take).toHaveAttribute("data-take-name", "Sound check");
  await expect(next).toHaveValue("Take 2");

  const name = take.getByRole("textbox", { name: "Take name" });
  await name.fill("");
  await name.press("Enter");
  await expect(name).toHaveValue("Sound check");
  await name.fill("First song");
  await name.press("Enter");
  await expect(take).toHaveAttribute("data-take-name", "First song");

  await openTab(host, "Align");
  await expect(host.getByTestId("single-take-align")).toContainText("First song");
  const alignName = host.getByTestId("align-take-name");
  await expect(alignName).toHaveValue("First song");
  await alignName.fill("Opener");
  await alignName.press("Enter");

  await openTab(host, "Mix");
  const mixName = host.getByTestId("mix-take-name");
  await expect(mixName).toHaveValue("Opener");
  await mixName.fill("Opener (live)");
  await mixName.blur();

  // Stored with the session, so it survives a reload, and names the export.
  await host.addInitScript(() => delete (window as { showSaveFilePicker?: unknown }).showSaveFilePicker);
  await host.reload();
  await openTab(host, "Record");
  const renamed = host.getByTestId("collection-panel").locator('[data-take-name="Opener (live)"]');
  await expect(renamed).toHaveCount(1);
  const [download] = await Promise.all([host.waitForEvent("download"), renamed.getByRole("button", { name: "ZIP ↓" }).click()]);
  expect(download.suggestedFilename()).toBe("Opener (live).zip");
  const files = unzipSync(new Uint8Array(await downloadBytes(download)));
  expect(JSON.parse(new TextDecoder().decode(files["project.json"])).take).toBe("Opener (live)");
  expect(
    Object.keys(files)
      .filter((file) => file.endsWith(".wav"))
      .every((file) => file.startsWith("Opener (live)")),
  ).toBe(true);
});
