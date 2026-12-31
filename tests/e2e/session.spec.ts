import { expect, test, type Browser, type Page } from "@playwright/test";

const RECORD_SECONDS = 12;

async function openDevice(browser: Browser, path: string): Promise<Page> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(path);
  return page;
}

// Turns on the first channel of this device's own card.
async function turnOnFirstChannel(page: Page, deviceTestId: string) {
  const card = page.getByTestId(deviceTestId);
  await card.getByRole("button", { name: /Turn on|Allow microphone/ }).first().click();
  await expect(card.getByRole("button", { name: "Turn off" }).first()).toBeVisible();
}

test("a guest's take is uploaded to the host and verified", async ({ browser }) => {
  const host = await openDevice(browser, "/host");
  const title = host.locator("#session-title");
  await expect(title).toHaveText(/^[A-Z0-9]{3}-[A-Z0-9]{3}$/);
  const code = (await title.textContent())!.replace("-", "");
  await turnOnFirstChannel(host, "device-host");

  const guest = await openDevice(browser, `/join/${code}`);
  await expect(guest.getByText("Connected to host")).toBeVisible({ timeout: 30_000 });
  await turnOnFirstChannel(guest, "device-local");

  // The guest's live channel shows up on the host.
  const guestCard = host.locator('[data-testid^="device-"]:not([data-testid="device-host"])');
  await expect(guestCard.getByRole("button", { name: "Turn off" })).toBeVisible();

  await host.getByRole("button", { name: "Start recording" }).click();
  await expect(guest.getByText(/REC \d\d:\d\d/)).toBeVisible();
  await host.waitForTimeout(RECORD_SECONDS * 1000);
  await host.getByRole("button", { name: "Stop recording" }).click();

  // Host's own track plus the guest's, both complete on the host.
  const collection = host.getByTestId("collection-panel");
  await expect(collection.locator('[data-testid^="collected-"]')).toHaveCount(2);
  await expect(collection.locator('[data-testid^="collected-"][data-state="done"]')).toHaveCount(2, { timeout: 60_000 });
  await expect(guest.getByTestId("takes-panel").getByText("On host ✓")).toBeVisible({ timeout: 30_000 });

  // The collected guest track downloads as a WAV of the right length.
  const guestRow = collection.locator('[data-testid^="collected-"]', { hasText: "Collected ✓" });
  const [download] = await Promise.all([host.waitForEvent("download"), guestRow.getByRole("button", { name: "WAV ↓" }).click()]);
  const stream = await download.createReadStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  const wav = Buffer.concat(chunks);
  expect(wav.subarray(0, 4).toString("ascii")).toBe("RIFF");
  const channels = wav.readUInt16LE(22);
  const rate = wav.readUInt32LE(24);
  const seconds = wav.readUInt32LE(40) / (rate * channels * 3);
  expect(seconds).toBeGreaterThan(RECORD_SECONDS - 2);
  expect(seconds).toBeLessThan(RECORD_SECONDS + 4);
  expect(wav.length).toBe(44 + wav.readUInt32LE(40));
});

test("a device records each of its channels as its own track", async ({ browser }) => {
  const host = await openDevice(browser, "/host");
  await expect(host.locator("#session-title")).toHaveText(/^[A-Z0-9]{3}-[A-Z0-9]{3}$/);
  await turnOnFirstChannel(host, "device-host");
  const card = host.getByTestId("device-host");
  await card.getByRole("button", { name: "+ Add channel" }).click();
  await expect(card.getByRole("button", { name: "Turn off" })).toHaveCount(2);

  // Each channel uses a different input.
  const selects = card.getByRole("combobox", { name: "Audio input" });
  const [first, second] = await Promise.all([selects.nth(0).inputValue(), selects.nth(1).inputValue()]);
  expect(first).not.toBe(second);

  await card.getByRole("textbox", { name: "Channel name" }).nth(1).fill("Room mic");
  await card.getByRole("textbox", { name: "Channel name" }).nth(1).press("Enter");

  await host.getByRole("button", { name: "Start recording" }).click();
  await host.waitForTimeout(3000);
  await host.getByRole("button", { name: "Stop recording" }).click();

  const rows = host.getByTestId("collection-panel").locator('[data-testid^="collected-"][data-state="done"]');
  await expect(rows).toHaveCount(2);
  await expect(rows.filter({ hasText: "Room mic" })).toHaveCount(1);
});

test("a take cut off by a guest reload is recovered and collected", async ({ browser }) => {
  const host = await openDevice(browser, "/host");
  const title = host.locator("#session-title");
  await expect(title).toHaveText(/^[A-Z0-9]{3}-[A-Z0-9]{3}$/);
  const code = (await title.textContent())!.replace("-", "");

  const guest = await openDevice(browser, `/join/${code}`);
  await expect(guest.getByText("Connected to host")).toBeVisible({ timeout: 30_000 });
  await turnOnFirstChannel(guest, "device-local");

  await host.getByRole("button", { name: "Start recording" }).click();
  await expect(guest.getByText(/REC \d\d:\d\d/)).toBeVisible();
  await guest.waitForTimeout(13_000);
  guest.on("dialog", (dialog) => void dialog.accept());
  await guest.reload();
  await host.getByRole("button", { name: "Stop recording" }).click();

  const row = host.getByTestId("collection-panel").locator('[data-testid^="collected-"]');
  await expect(row).toHaveCount(1);
  await expect(row).toHaveAttribute("data-state", "done", { timeout: 60_000 });
  await expect(row).toContainText("interrupted");
  await expect(guest.getByTestId("takes-panel").getByText("On host ✓")).toBeVisible({ timeout: 30_000 });
});
