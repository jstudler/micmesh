import { expect, test } from "@playwright/test";
import { collected, downloadBytes, guestCards, hostSession, joinGuest, record, turnOnFirstChannel, wavInfo, closeDevices } from "./helpers";

test.afterEach(closeDevices);

const RECORD_SECONDS = 12;

test("a guest's take is uploaded to the host and verified", async ({ browser }) => {
  const { host } = await hostSession(browser);
  await turnOnFirstChannel(host, "device-host");
  const guest = await joinGuest(browser, host);
  await turnOnFirstChannel(guest, "device-local");

  // The guest's live channel shows up on the host.
  await expect(guestCards(host).getByRole("button", { name: "Turn off" })).toBeVisible();

  await record(host, RECORD_SECONDS, [guest]);

  // Host's own track plus the guest's, both complete on the host.
  await expect(collected(host)).toHaveCount(2);
  await expect(collected(host, "done")).toHaveCount(2, { timeout: 60_000 });
  await expect(guest.getByTestId("takes-panel").getByText("On host ✓")).toBeVisible({ timeout: 30_000 });

  // The collected guest track downloads as a WAV of the right length.
  const guestRow = collected(host).filter({ hasText: "Collected ✓" });
  const [download] = await Promise.all([host.waitForEvent("download"), guestRow.getByRole("button", { name: "WAV ↓" }).click()]);
  const info = wavInfo(await downloadBytes(download));
  const seconds = info.frames / info.sampleRate;
  expect(info.bits).toBe(24);
  expect(seconds).toBeGreaterThan(RECORD_SECONDS - 2);
  expect(seconds).toBeLessThan(RECORD_SECONDS + 4);
});

test("a device records each of its channels as its own track", async ({ browser }) => {
  const { host } = await hostSession(browser);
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

  await record(host, 3);
  await expect(collected(host, "done")).toHaveCount(2);
  await expect(collected(host, "done").filter({ hasText: "Room mic" })).toHaveCount(1);
});

test("a take cut off by a guest reload is recovered and collected", async ({ browser }) => {
  const { host } = await hostSession(browser);
  const guest = await joinGuest(browser, host);
  await turnOnFirstChannel(guest, "device-local");

  await host.getByRole("button", { name: "Start recording" }).click();
  await expect(guest.getByText(/REC \d\d:\d\d/)).toBeVisible();
  await guest.waitForTimeout(13_000);
  await guest.reload();
  await host.getByRole("button", { name: "Stop recording" }).click();

  // If the guest is back before Stop, it also records a second part (see host-ui.spec.ts).
  const row = collected(host).filter({ hasText: "interrupted" });
  await expect(row).toHaveCount(1, { timeout: 30_000 });
  await expect(row).toHaveAttribute("data-state", "done", { timeout: 60_000 });
  await expect(collected(host, "pending")).toHaveCount(0, { timeout: 60_000 });
  await expect(guest.getByTestId("takes-panel").getByText("On host ✓")).toBeVisible({ timeout: 30_000 });
});
