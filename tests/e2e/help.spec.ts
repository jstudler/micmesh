import { expect, test } from "@playwright/test";
import { hostSession, joinGuest, openDevice, turnOnFirstChannel, closeDevices } from "./helpers";

test.afterEach(closeDevices);

test("help opens with ? and the button, shows the guide, shortcuts and GitHub link", async ({ browser }) => {
  const { host } = await hostSession(browser);
  const button = host.getByRole("button", { name: /Help/ });
  await expect(button).toHaveClass(/help-button-new/);

  await host.keyboard.press("?");
  const help = host.getByTestId("help-overlay");
  await expect(help).toBeVisible();
  await expect(help).toBeFocused();
  await expect(help.getByRole("heading", { name: "Micmesh user guide" })).toBeVisible();
  for (const section of ["Terms", "Record", "Align", "Mix", "Keyboard shortcuts", "Troubleshooting"])
    await expect(help.getByRole("heading", { name: section, exact: true })).toBeAttached();
  await expect(help.getByTestId("help-shortcuts")).toContainText("Start or stop recording");
  await expect(help.getByRole("link", { name: "GitHub ↗" })).toHaveAttribute("href", "https://github.com/jstudler/micmesh");
  await expect(help.getByRole("link", { name: "GitHub ↗" })).toHaveAttribute("rel", "noopener noreferrer");

  // Shortcuts don't fire behind the help.
  await host.keyboard.press("2");
  await expect(host.getByRole("tab", { name: "Session" })).toHaveAttribute("aria-selected", "true");

  await host.keyboard.press("Escape");
  await expect(help).toBeHidden();
  await expect(button).not.toHaveClass(/help-button-new/);

  await button.click();
  await expect(help).toBeVisible();
  await help.getByRole("button", { name: "Close help" }).click();
  await expect(help).toBeHidden();

  // The help fits a phone.
  await host.setViewportSize({ width: 390, height: 844 });
  await host.keyboard.press("?");
  const box = (await help.boundingBox())!;
  expect(box.width).toBeLessThanOrEqual(390);
  // Other shortcuts pause while help is open; "?" still closes it.
  const selected = await host.getByRole("tab", { selected: true }).textContent();
  await host.keyboard.press(selected === "Mix" ? "1" : "4");
  await expect(host.getByRole("tab", { selected: true })).toHaveText(selected!);
  await host.keyboard.press("?");
  await expect(help).toBeHidden();
  expect(await host.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
});

test("host keyboard shortcuts switch tabs and record, but not while typing", async ({ browser }) => {
  const { host } = await hostSession(browser);
  const tab = (name: string) => host.getByRole("tab", { name });
  await host.keyboard.press("2");
  await expect(tab("Record")).toHaveAttribute("aria-selected", "true");
  await host.keyboard.press("4");
  await expect(tab("Mix")).toHaveAttribute("aria-selected", "true");
  await host.keyboard.press("1");
  await expect(tab("Session")).toHaveAttribute("aria-selected", "true");

  const label = host.getByLabel("Session name");
  await label.fill("Take 2r");
  await label.press("2");
  await label.press("r");
  await expect(tab("Session")).toHaveAttribute("aria-selected", "true");
  await expect(label).toHaveValue("Take 2r2r");
  await label.blur();

  await turnOnFirstChannel(host, "device-host");
  await host.locator("body").click({ position: { x: 5, y: 5 } });
  await host.keyboard.press("r");
  await expect(host.getByRole("button", { name: "Stop recording" })).toBeVisible();
  await host.keyboard.press("r");
  await expect(host.getByRole("button", { name: "Start recording" })).toBeVisible();
});

test("the host tour walks through the views and switches tabs", async ({ browser }) => {
  const { host } = await hostSession(browser);
  await host.keyboard.press("2");
  await host.keyboard.press("?");
  await host.getByRole("button", { name: "Take the tour" }).click();
  const tour = host.getByTestId("tour");
  const card = tour.getByRole("dialog");
  await expect(card).toContainText("1 / 9");
  await expect(card).toBeFocused();
  await expect(tour.locator(".tour-spotlight")).toBeVisible();

  await card.getByRole("button", { name: "Next" }).click();
  await expect(card.getByRole("heading")).toHaveText("Invite devices");
  await expect(host.getByRole("tab", { name: "Session" })).toHaveAttribute("aria-selected", "true");
  // The spotlight sits on the invite card.
  await expect
    .poll(async () => {
      const spot = (await tour.locator(".tour-spotlight").boundingBox())!;
      const target = (await host.locator('[data-tour="invite"]').boundingBox())!;
      return Math.abs(spot.x + 6 - target.x) + Math.abs(spot.width - 12 - target.width);
    })
    .toBeLessThan(3);

  await host.keyboard.press("ArrowRight");
  await host.keyboard.press("ArrowRight");
  await expect(card.getByRole("heading")).toHaveText("Record on every device");
  await expect(host.getByRole("tab", { name: "Record" })).toHaveAttribute("aria-selected", "true");
  await host.keyboard.press("ArrowLeft");
  await expect(card.getByRole("heading")).toHaveText("Accept who joins");

  await host.keyboard.press("Escape");
  await expect(tour).toBeHidden();
  await host.keyboard.press("t");
  await expect(card).toContainText("1 / 9");
  for (let i = 0; i < 8; i++) await card.getByRole("button", { name: "Next" }).click();
  await expect(card.getByRole("heading")).toHaveText("Help is always here");
  await card.getByRole("button", { name: "Done" }).click();
  await expect(tour).toBeHidden();
});

test("guests get their own tour", async ({ browser }) => {
  const { host } = await hostSession(browser);
  const guest = await joinGuest(browser, host);
  await guest.keyboard.press("t");
  const card = guest.getByTestId("tour").getByRole("dialog");
  await expect(card).toContainText("1 / 5");
  await expect(card.getByRole("heading")).toHaveText("Name this device");
  for (const title of ["Connection to the host", "Your microphone", "Recordings", "Help"]) {
    await card.getByRole("button", { name: "Next" }).click();
    await expect(card.getByRole("heading")).toHaveText(title);
    await expect(guest.getByTestId("tour").locator(".tour-spotlight")).toBeVisible();
  }
  await card.getByRole("button", { name: "Skip tour" }).click();
  await expect(guest.getByTestId("tour")).toBeHidden();
});

test("the start page has help but no tour", async ({ browser }) => {
  const page = await openDevice(browser, "/");
  await page.keyboard.press("?");
  await expect(page.getByTestId("help-overlay")).toBeVisible();
  await expect(page.getByRole("button", { name: "Take the tour" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.keyboard.press("t");
  await expect(page.getByTestId("tour")).toHaveCount(0);
});

test("the tour card stays on screen next to tall targets", async ({ browser }) => {
  const { host } = await hostSession(browser);
  await host.setViewportSize({ width: 1280, height: 720 });
  await host.keyboard.press("t");
  await host.keyboard.press("ArrowRight");
  const card = host.getByTestId("tour").getByRole("dialog");
  await expect(card.getByRole("heading")).toHaveText("Invite devices");
  const box = (await card.boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(720);
});
