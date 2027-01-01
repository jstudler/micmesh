import { expect, test, type Locator, type Page } from "@playwright/test";
import { collected, downloadBytes, hostSession, joinGuest, openTab, record, turnOnFirstChannel, wavInfo, closeDevices } from "./helpers";

test.afterEach(closeDevices);

test("the host mixes a take, previews it and bounces a stereo WAV", async ({ browser }) => {
  test.setTimeout(240_000);
  const { host } = await hostSession(browser);
  const guest = await joinGuest(browser, host);
  await turnOnFirstChannel(host, "device-host");
  await turnOnFirstChannel(guest, "device-local");
  await record(host, 5, [guest]);
  await expect(collected(host, "done")).toHaveCount(2, { timeout: 60_000 });

  // Meters animate with requestAnimationFrame, which only runs in the visible page.
  await host.bringToFront();
  await openTab(host, "Mix");
  // A single collected take is picked automatically.
  await expect(host.getByTestId("single-take-mix")).toBeVisible();
  const panel = host.getByTestId("mix-panel");
  await expect(panel).toBeVisible();
  await expect(panel.getByRole("note")).toContainText("not aligned");
  const strips = panel.locator('[data-testid^="mix-strip-"]');
  await expect(strips).toHaveCount(2);

  const fader = strips.first().getByRole("slider", { name: / volume$/ });
  await fader.fill("-6");
  await expect(strips.first().locator(".mix-db")).toHaveText("-6.0 dB");
  await panel.getByRole("slider", { name: "Master volume" }).fill("-1");

  // Interactive EQ: a click on a hollow (off) point switches the band on, dragging moves it, the wheel changes Q.
  const eq = panel.getByRole("region", { name: /^EQ of / });
  const point = eq.getByTestId("eq-point-4");
  await expect(point).toHaveAttribute("data-on", "false");
  await clickCentre(host, point);
  await expect(eq.getByRole("button", { name: "Band 4 on" })).toHaveAttribute("aria-pressed", "true");
  await expect(eq.getByTestId("eq-band-4")).toHaveClass(/mix-band-selected/);
  const freq = eq.getByRole("slider", { name: "Band 4 freq" });
  const gain = eq.getByRole("slider", { name: "Band 4 gain" });
  const q = eq.getByRole("slider", { name: "Band 4 Q" });
  await expect(freq).toHaveAttribute("aria-valuetext", "1.00k Hz");
  await expect(gain).toHaveAttribute("aria-valuetext", "0.0 dB");
  const start = await centre(point);
  await host.mouse.move(start.x, start.y);
  await host.mouse.down();
  await host.mouse.move(start.x + 40, start.y - 25, { steps: 6 });
  await host.mouse.up();
  await expect(freq).not.toHaveAttribute("aria-valuetext", "1.00k Hz");
  await expect(gain).not.toHaveAttribute("aria-valuetext", "0.0 dB");
  expect(Number((await gain.getAttribute("aria-valuetext"))?.replace(" dB", ""))).toBeGreaterThan(1);
  const qBefore = await q.getAttribute("aria-valuetext");
  const moved = await centre(point);
  await host.mouse.move(moved.x, moved.y);
  await host.mouse.wheel(0, -200);
  await expect(q).not.toHaveAttribute("aria-valuetext", qBefore ?? "");
  expect(Number(await q.getAttribute("aria-valuetext"))).toBeGreaterThan(Number(qBefore));
  // Keyboard: the focused curve nudges the selected band.
  const qKeyed = await q.getAttribute("aria-valuetext");
  await eq.getByTestId("eq-curve").press("PageDown");
  await expect(q).not.toHaveAttribute("aria-valuetext", qKeyed ?? "");

  const spectrum = eq.getByTestId("eq-spectrum");
  await expect(spectrum).toHaveAttribute("data-active", "false");
  const meter = panel.getByTestId("master-meter");
  await panel.getByRole("button", { name: "Play" }).click();
  await expect(spectrum).toHaveAttribute("data-active", "true", { timeout: 15_000 });
  const painted = await spectrum.evaluate((canvas: HTMLCanvasElement) => {
    const data = canvas.getContext("2d")?.getImageData(0, 0, canvas.width, canvas.height).data ?? [];
    let count = 0;
    for (let i = 3; i < data.length; i += 4) if (data[i] > 0) count++;
    return count;
  });
  expect(painted).toBeGreaterThan(100);
  await expect
    .poll(async () => Number(await meter.getAttribute("data-peak")), { timeout: 15_000, message: "master meter never moved" })
    .toBeGreaterThan(0.001);
  await expect.poll(async () => (await panel.getByTestId("mix-time").textContent()) ?? "").not.toMatch(/^0:00\.0 /);
  await panel.getByRole("button", { name: "Pause" }).click();
  await expect(spectrum).toHaveAttribute("data-active", "false");

  // Bypassing the whole EQ dims the curve and is saved with the mix.
  const bypass = eq.getByRole("button", { name: "EQ on" });
  await expect(bypass).toHaveAttribute("aria-pressed", "true");
  await bypass.click();
  await expect(bypass).toHaveAttribute("aria-pressed", "false");
  await expect(eq.locator(".mix-eq-view")).toHaveClass(/mix-eq-bypassed/);

  // Settings persist per take.
  const stored = await host.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith("micmesh.mix.")));
  expect(stored).toHaveLength(1);

  const duration = Number(await panel.getAttribute("data-duration"));
  expect(duration).toBeGreaterThan(3);
  const downloading = host.waitForEvent("download", { timeout: 120_000 });
  await panel.getByRole("button", { name: "Bounce mix" }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toMatch(/ - mix\.wav$/);
  const info = wavInfo(await downloadBytes(download));
  expect(info.channels).toBe(2);
  expect(info.bits).toBe(24);
  expect(info.sampleRate).toBe(Number(await panel.getAttribute("data-rate")));
  expect(Math.abs(info.frames / info.sampleRate - duration)).toBeLessThan(0.5);
  await expect(panel.getByRole("button", { name: "Bounce mix" })).toBeVisible();

  // The mixer fits a phone screen: strips scroll inside the console, not the page.
  await host.setViewportSize({ width: 390, height: 844 });
  const overflow = await host.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);

  await host.reload();
  await openTab(host, "Mix");
  const reloaded = host.getByTestId("mix-panel").getByRole("region", { name: /^EQ of / });
  await expect(reloaded.getByRole("button", { name: "EQ on" })).toHaveAttribute("aria-pressed", "false");
  await expect(reloaded.getByRole("button", { name: "Band 4 on" })).toHaveAttribute("aria-pressed", "true");
});

async function centre(locator: Locator) {
  await locator.scrollIntoViewIfNeeded();
  const box = await locator.locator("circle").boundingBox();
  if (!box) throw new Error("EQ point is not visible");
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

async function clickCentre(page: Page, locator: Locator) {
  const { x, y } = await centre(locator);
  await page.mouse.click(x, y);
}
