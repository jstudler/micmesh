import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  collected,
  downloadBytes,
  guestCards,
  hostSession,
  joinGuest,
  openTab,
  record,
  turnOnFirstChannel,
  wavInfo,
  closeDevices,
} from "./helpers";

test.afterEach(closeDevices);

// Chromium's fake audio device delivers 2 channels, so stereo is available.

function firstChannel(card: Locator): Locator {
  return card.locator('[data-testid^="channel-"]').first();
}

async function downloadWav(host: Page, row: Locator) {
  const [download] = await Promise.all([host.waitForEvent("download"), row.getByRole("button", { name: "WAV ↓" }).click()]);
  return wavInfo(await downloadBytes(download));
}

test("a channel switched to stereo records a 2-channel WAV; mono picks one input", async ({ browser }) => {
  const { host } = await hostSession(browser);
  await turnOnFirstChannel(host, "device-host");
  const channel = firstChannel(host.getByTestId("device-host"));
  // Mono by default: one meter bar, input 1.
  await expect(channel.getByRole("button", { name: "Mono" })).toHaveAttribute("aria-pressed", "true");
  await expect(channel.getByRole("meter")).toHaveAttribute("data-channels", "1");
  await expect(channel.locator(".input-meta")).toContainText("Mono · In 1 of 2");

  await channel.getByRole("button", { name: "Stereo" }).click();
  await expect(channel.getByRole("button", { name: "Stereo" })).toHaveAttribute("aria-pressed", "true");
  await expect(channel.locator(".input-meta")).toContainText("Stereo · In 1/2");
  await expect(channel.getByRole("meter")).toHaveAttribute("data-channels", "2");
  await expect(channel.getByRole("combobox", { name: "Input number" })).toBeDisabled();

  await record(host, 3);
  const stereoRow = collected(host, "done").first();
  await expect(stereoRow).toContainText("stereo");
  const stereo = await downloadWav(host, stereoRow);
  expect(stereo.channels).toBe(2);
  expect(stereo.bits).toBe(24);
  expect(stereo.frames / stereo.sampleRate).toBeGreaterThan(2);

  // Back to mono on the second input.
  await channel.getByRole("button", { name: "Mono" }).click();
  await channel.getByRole("combobox", { name: "Input number" }).selectOption({ label: "In 2" });
  await expect(channel.locator(".input-meta")).toContainText("Mono · In 2");
  await expect(channel.getByRole("meter")).toHaveAttribute("data-channels", "1");
  await record(host, 2);
  await expect(collected(host, "done")).toHaveCount(2);
  // Newest take first.
  const monoRow = collected(host, "done").first();
  await expect(monoRow).toContainText("mono");
  const mono = await downloadWav(host, monoRow);
  expect(mono.channels).toBe(1);

  // The choice survives a reload.
  await host.reload();
  await openTab(host, "Record");
  const again = firstChannel(host.getByTestId("device-host"));
  await expect(again.getByRole("button", { name: "Mono" })).toHaveAttribute("aria-pressed", "true");
  await expect(again.getByRole("combobox", { name: "Input number" })).toHaveValue("1");
});

test("the host switches a guest's channel to stereo remotely", async ({ browser }) => {
  const { host } = await hostSession(browser);
  const guest = await joinGuest(browser, host);
  await turnOnFirstChannel(guest, "device-local");
  const remote = firstChannel(guestCards(host));
  const local = firstChannel(guest.getByTestId("device-local"));
  await expect(remote.getByRole("button", { name: "Turn off" })).toBeVisible();
  await expect(remote.locator(".input-meta")).toContainText("Mono · In 1 of 2");

  await remote.getByRole("button", { name: "Stereo" }).click();
  await expect(local.getByRole("button", { name: "Stereo" })).toHaveAttribute("aria-pressed", "true");
  await expect(local.locator(".input-meta")).toContainText("Stereo · In 1/2");
  await expect(remote.getByRole("button", { name: "Stereo" })).toHaveAttribute("aria-pressed", "true");
  await expect(remote.getByRole("meter")).toHaveAttribute("data-channels", "2");

  await record(host, 3, [guest]);
  const row = collected(host, "done");
  await expect(row).toHaveCount(1, { timeout: 30_000 });
  await expect(row).toContainText("stereo");
  expect((await downloadWav(host, row)).channels).toBe(2);

  // And back to mono, on the second input.
  await remote.getByRole("button", { name: "Mono" }).click();
  await expect(local.getByRole("button", { name: "Mono" })).toHaveAttribute("aria-pressed", "true");
  await remote.getByRole("combobox", { name: "Input number" }).selectOption({ label: "In 2" });
  await expect(local.locator(".input-meta")).toContainText("Mono · In 2");
});
