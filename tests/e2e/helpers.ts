import { expect, type Browser, type BrowserContext, type Download, type Locator, type Page } from "@playwright/test";

export const CODE_PATTERN = /^[A-Z0-9]{3}-[A-Z0-9]{3}$/;

// Every browser context is a separate device with its own storage.
const devices: BrowserContext[] = [];

// Closes the devices a test opened, so their microphones are released before the next test.
export async function closeDevices() {
  await Promise.all(devices.splice(0).map((context) => context.close().catch(() => undefined)));
}

export async function openDevice(browser: Browser, path: string): Promise<Page> {
  const context = await browser.newContext();
  devices.push(context);
  const page = await context.newPage();
  page.on("dialog", (dialog) => void dialog.accept());
  await page.goto(path);
  return page;
}

export async function reopen(context: BrowserContext, path: string): Promise<Page> {
  const page = await context.newPage();
  page.on("dialog", (dialog) => void dialog.accept());
  await page.goto(path);
  return page;
}

export async function hostSession(browser: Browser): Promise<{ host: Page; code: string }> {
  const host = await openDevice(browser, "/host");
  const title = host.locator("#session-title");
  await expect(title).toHaveText(CODE_PATTERN);
  return { host, code: (await title.textContent())!.replace("-", "") };
}

// The join link as shown on the host, including the `#h=` key pin.
export async function joinPath(host: Page): Promise<string> {
  if ((await host.getByRole("tablist").count()) > 0) await openTab(host, "Session");
  const link = (await host.locator(".link-row code").getAttribute("title")) ?? "";
  expect(link).toMatch(/\/join\/[A-Z0-9]{6}#h=[A-Za-z0-9_-]{43}$/);
  const url = new URL(link);
  return url.pathname + url.hash;
}

// Joins through the host's link and accepts the device on the host.
export async function joinGuest(browser: Browser, host: Page, path?: string): Promise<Page> {
  const guest = await openDevice(browser, path ?? (await joinPath(host)));
  await expect(guest.getByText("Connected to host")).toBeVisible({ timeout: 30_000 });
  await acceptGuest(host);
  await expect(guest.getByTestId("approval-wait")).toBeHidden();
  await openTab(host, "Record");
  return guest;
}

export async function acceptGuest(host: Page) {
  await openTab(host, "Session");
  const prompt = host.getByRole("group", { name: /wants to join/ }).first();
  await expect(prompt).toBeVisible();
  await prompt.getByRole("button", { name: "Accept" }).click();
  await expect(prompt).toBeHidden();
}

// Turns on the first channel of a device card.
export async function turnOnFirstChannel(page: Page, deviceTestId: string) {
  if (await page.getByRole("tablist").count()) await openTab(page, "Record");
  const card = page.getByTestId(deviceTestId);
  const on = card.getByRole("button", { name: "Turn off" }).first();
  const failed = card.getByText("Could not start audio source");
  await card
    .getByRole("button", { name: /Turn on|Allow microphone/ })
    .first()
    .click();
  // Chromium's fake mic now and then fails to open while other contexts start theirs;
  // like a user, try once more.
  await expect(on.or(failed).first()).toBeVisible();
  if (await failed.isVisible()) await card.getByRole("button", { name: "Turn on" }).first().click();
  await expect(on).toBeVisible();
}

export function guestCards(host: Page): Locator {
  return host.locator('[data-testid^="device-"]:not([data-testid="device-host"])');
}

export async function record(host: Page, seconds: number, guests: Page[] = []) {
  await openTab(host, "Record");
  await host.getByRole("button", { name: "Start recording" }).click();
  for (const guest of guests) await expect(guest.getByText(/REC \d\d:\d\d/)).toBeVisible();
  await host.waitForTimeout(seconds * 1000);
  await host.getByRole("button", { name: "Stop recording" }).click();
}

export function collected(host: Page, state?: "done" | "pending" | "error"): Locator {
  const selector = state ? `[data-testid^="collected-"][data-state="${state}"]` : '[data-testid^="collected-"]';
  return host.getByTestId("collection-panel").locator(selector);
}

export async function downloadBytes(download: Download): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of await download.createReadStream()) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

export function wavInfo(wav: Buffer) {
  expect(wav.subarray(0, 4).toString("ascii")).toBe("RIFF");
  expect(wav.subarray(8, 12).toString("ascii")).toBe("WAVE");
  const channels = wav.readUInt16LE(22);
  const sampleRate = wav.readUInt32LE(24);
  const bits = wav.readUInt16LE(34);
  const dataBytes = wav.readUInt32LE(40);
  expect(wav.length).toBe(44 + dataBytes);
  return { channels, sampleRate, bits, frames: dataBytes / (channels * (bits / 8)) };
}

export type HostTab = "Session" | "Record" | "Align" | "Mix";

export async function openTab(host: Page, name: HostTab) {
  const tab = host.getByRole("tab", { name: new RegExp(`^${name}`) });
  await tab.click();
  await expect(tab).toHaveAttribute("aria-selected", "true");
}
