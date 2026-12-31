import { expect, type Browser, type BrowserContext, type Download, type Locator, type Page } from "@playwright/test";

export const CODE_PATTERN = /^[A-Z0-9]{3}-[A-Z0-9]{3}$/;

// Every browser context is a separate device with its own storage.
export async function openDevice(browser: Browser, path: string): Promise<Page> {
  const context = await browser.newContext();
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

export async function joinGuest(browser: Browser, code: string): Promise<Page> {
  const guest = await openDevice(browser, `/join/${code}`);
  await expect(guest.getByText("Connected to host")).toBeVisible({ timeout: 30_000 });
  return guest;
}

// Turns on the first channel of a device card.
export async function turnOnFirstChannel(page: Page, deviceTestId: string) {
  const card = page.getByTestId(deviceTestId);
  await card.getByRole("button", { name: /Turn on|Allow microphone/ }).first().click();
  await expect(card.getByRole("button", { name: "Turn off" }).first()).toBeVisible();
}

export function guestCards(host: Page): Locator {
  return host.locator('[data-testid^="device-"]:not([data-testid="device-host"])');
}

export async function record(host: Page, seconds: number, guests: Page[] = []) {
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
