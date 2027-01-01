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
  reopen,
  turnOnFirstChannel,
  wavInfo,
  closeDevices,
} from "./helpers";

test.afterEach(closeDevices);

test("a guest joins by typing the code on the start page", async ({ browser }) => {
  const { host, code } = await hostSession(browser);
  const guest = await openDevice(browser, "/");
  const field = guest.getByLabel("Session code");

  await field.fill("abc");
  await guest.getByRole("button", { name: /Join session/ }).click();
  await expect(guest.getByRole("alert")).toHaveText("Enter the 6-character code shown on the host.");

  await field.fill(`${code.slice(0, 3).toLowerCase()}-${code.slice(3)}`);
  await guest.getByRole("button", { name: /Join session/ }).click();
  await expect(guest).toHaveURL(new RegExp(`/join/${code}$`));
  await expect(guest.getByText("Connected to host")).toBeVisible({ timeout: 30_000 });

  // Without the QR link's key pin the guest can only compare safety codes.
  const prompt = host.getByRole("group", { name: /wants to join/ });
  await expect(prompt).toBeVisible();
  await expect(guestCards(host)).toHaveCount(0);
  const hostSafety = await prompt.locator(".safety-code").textContent();
  expect(hostSafety).toMatch(/^\d{3} \d{3}$/);
  await expect(guest.getByTestId("approval-wait").locator(".safety-code")).toHaveText(hostSafety!);
  await prompt.getByRole("button", { name: "Accept" }).click();
  await openTab(host, "Record");
  await expect(guestCards(host)).toHaveCount(1);
  await expect(guest.getByTestId("host-trust")).toHaveText("Not verified");
  await expect(guest.getByTestId("host-unverified")).toContainText(hostSafety!);

  // Accepted devices are let in again without asking.
  await guest.reload();
  await expect(guest.getByText("Connected to host")).toBeVisible({ timeout: 30_000 });
  await expect(guest.getByTestId("approval-wait")).toBeHidden();
  await expect(prompt).toHaveCount(0);
});

test("a declined device is not let in", async ({ browser }) => {
  const { host } = await hostSession(browser);
  const guest = await openDevice(browser, await joinPath(host));
  await expect(guest.getByTestId("approval-wait")).toBeVisible({ timeout: 30_000 });
  await expect(guest.getByTestId("host-trust")).toHaveText("Verified");
  await host
    .getByRole("group", { name: /wants to join/ })
    .getByRole("button", { name: "Decline" })
    .click();
  await expect(guest.getByText("The host declined this device.")).toBeVisible();
  await openTab(host, "Record");
  await expect(guestCards(host)).toHaveCount(0);
  await expect(host.getByRole("button", { name: "Start recording" })).toBeVisible();
});

test("a guest refuses a host whose key does not match the QR link", async ({ browser }) => {
  const { host, code } = await hostSession(browser);
  const guest = await openDevice(browser, `/join/${code}#h=${"A".repeat(43)}`);
  await expect(guest.getByRole("alert")).toContainText("could not be verified");
  await expect(host.getByRole("group", { name: /wants to join/ })).toHaveCount(0);
  await expect(guest.getByTestId("host-trust")).toHaveText("Failed");
});

test("an unknown session code is reported", async ({ browser }) => {
  const guest = await openDevice(browser, "/join/ZZZZZZ");
  await expect(guest.getByRole("alert")).toContainText("does not exist");
  await expect(guest.getByTestId("build-version")).toHaveText(/^([0-9a-f]{7,}|unknown)\+? · \d{4}-\d\d-\d\d \d\d:\d\d UTC$/);
});

test("the host renames a guest and controls its channels", async ({ browser }) => {
  const { host } = await hostSession(browser);
  const guest = await joinGuest(browser, host);
  const card = guestCards(host);
  await expect(card.getByRole("button", { name: "Turn on" })).toBeVisible();

  // The host turns the guest's mic on remotely.
  await card.getByRole("button", { name: "Turn on" }).click();
  await expect(guest.getByTestId("device-local").getByRole("button", { name: "Turn off" })).toBeVisible();

  await card.getByRole("textbox", { name: "Device name" }).fill("Peter's iPhone");
  await card.getByRole("textbox", { name: "Device name" }).press("Enter");
  await expect(guest.locator("#device-name")).toHaveValue("Peter's iPhone");

  await card.getByRole("textbox", { name: "Channel name" }).fill("Vocals");
  await card.getByRole("textbox", { name: "Channel name" }).press("Enter");
  await expect(guest.getByTestId("device-local").getByRole("textbox", { name: "Channel name" })).toHaveValue("Vocals");

  // Channel layout is locked while recording.
  await host.getByRole("button", { name: "Start recording" }).click();
  await expect(card.getByRole("button", { name: "Turn off" })).toBeDisabled();
  await expect(card.getByText("Locked while recording.")).toBeVisible();
  await host.waitForTimeout(2000);
  await host.getByRole("button", { name: "Stop recording" }).click();
  await expect(card.getByRole("button", { name: "Turn off" })).toBeEnabled();

  // Track names use the new labels.
  await expect(collected(host, "done").filter({ hasText: "Peter's iPhone · Vocals" })).toHaveCount(1, { timeout: 30_000 });

  await card.getByRole("button", { name: "Turn off" }).click();
  await expect(guest.getByTestId("device-local").getByRole("button", { name: /Turn on|Allow microphone/ })).toBeVisible();
});

test("takes are numbered, exported as a ZIP and deleted", async ({ browser }) => {
  const { host } = await hostSession(browser);
  // Force the download path; the save picker can't be driven headless.
  await host.addInitScript(() => delete (window as { showSaveFilePicker?: unknown }).showSaveFilePicker);
  await host.reload();
  await turnOnFirstChannel(host, "device-host");
  const guest = await joinGuest(browser, host);
  await turnOnFirstChannel(guest, "device-local");

  await record(host, 3, [guest]);
  await expect(collected(host, "done")).toHaveCount(2, { timeout: 30_000 });
  await record(host, 4, [guest]);
  await expect(collected(host, "done")).toHaveCount(4, { timeout: 30_000 });

  const panel = host.getByTestId("collection-panel");
  const take2 = panel.locator('[data-testid^="take-"][data-take-name="Take 2"]');
  await expect(panel.locator('[data-testid^="take-"]').first()).toHaveAttribute("data-take-name", "Take 2");
  await expect(panel.locator('[data-testid^="take-"][data-take-name="Take 1"]')).toHaveCount(1);

  const [download] = await Promise.all([host.waitForEvent("download"), take2.getByRole("button", { name: "ZIP ↓" }).click()]);
  expect(download.suggestedFilename()).toBe("Take 2.zip");
  const files = unzipSync(new Uint8Array(await downloadBytes(download)));
  const project = JSON.parse(new TextDecoder().decode(files["project.json"])) as {
    take: string;
    session: { devices: Record<string, unknown> };
    tracks: { file: string; frames: number; sampleRate: number; gaps: number; deviceId: string }[];
  };
  expect(project.take).toBe("Take 2");
  expect(project.tracks).toHaveLength(2);
  expect(Object.keys(project.session.devices)).toHaveLength(1);
  for (const track of project.tracks) {
    const info = wavInfo(Buffer.from(files[track.file]));
    expect(info.frames).toBe(track.frames);
    expect(info.sampleRate).toBe(track.sampleRate);
    expect(track.frames / track.sampleRate).toBeGreaterThan(3);
    expect(track.gaps).toBe(0);
  }

  await take2.getByRole("button", { name: "Delete" }).click();
  await expect(panel.locator('[data-testid^="take-"]')).toHaveCount(1);

  // Quota is a limit, with the remaining space estimated.
  await expect(host.getByTestId("storage-panel")).toContainText(/About .+ used · about .+ left of a .+ limit/);
  await host.getByTestId("storage-panel").getByRole("button", { name: "Clear all recordings" }).click();
  await expect(panel.getByText("No takes yet")).toBeVisible();
  await expect(host.getByTestId("storage-error")).toHaveCount(0);
  await host.reload();
  await expect(host.getByTestId("collection-panel").getByText("No takes yet")).toBeVisible();
});

test("the host keeps its session and collected takes across a reload", async ({ browser }) => {
  const { host, code } = await hostSession(browser);
  const guest = await joinGuest(browser, host);
  await turnOnFirstChannel(guest, "device-local");
  await record(host, 3, [guest]);
  await expect(collected(host, "done")).toHaveCount(1, { timeout: 30_000 });

  await host.reload();
  await expect(host.locator("#session-title")).toHaveText(`${code.slice(0, 3)}-${code.slice(3)}`);
  await expect(collected(host, "done")).toHaveCount(1);
  // The guest reconnects on its own and can record again.
  await expect(guestCards(host).getByRole("button", { name: "Turn off" })).toBeVisible({ timeout: 30_000 });
  await expect(guest.getByText("Connected to host")).toBeVisible({ timeout: 30_000 });
  await record(host, 2, [guest]);
  await expect(collected(host, "done")).toHaveCount(2, { timeout: 30_000 });
});

test("a guest keeps recording while the host is away and uploads when it returns", async ({ browser }) => {
  const { host, code } = await hostSession(browser);
  const hostContext = host.context();
  const guest = await joinGuest(browser, host);
  await turnOnFirstChannel(guest, "device-local");

  await host.getByRole("button", { name: "Start recording" }).click();
  await expect(guest.getByText(/REC \d\d:\d\d/)).toBeVisible();
  await host.close();
  await expect(guest.getByRole("heading", { name: "Waiting for host" })).toBeVisible({ timeout: 30_000 });
  await guest.waitForTimeout(12_000);
  await expect(guest.getByText(/REC 00:1\d/)).toBeVisible();
  await guest.getByRole("button", { name: /Stop locally/ }).click();
  await expect(guest.getByTestId("takes-panel").getByText("Not uploaded")).toBeVisible();

  const back = await reopen(hostContext, "/host");
  await expect(back.locator("#session-title")).toHaveText(`${code.slice(0, 3)}-${code.slice(3)}`);
  await openTab(back, "Record");
  await expect(collected(back, "done")).toHaveCount(1, { timeout: 60_000 });
  await expect(guest.getByTestId("takes-panel").getByText("On host ✓")).toBeVisible({ timeout: 30_000 });
});
