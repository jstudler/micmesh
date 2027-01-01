import { expect, test, type Locator, type Page } from "@playwright/test";
import { gunzipSync, unzipSync } from "fflate";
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
  // Touching a strip's controls selects it; go back to the first channel.
  await expect(panel.getByTestId("mix-editor")).toHaveAttribute("data-kind", "master");
  await strips.first().locator(".mix-strip-meta").click();
  await expect(panel.getByTestId("mix-editor")).toHaveAttribute("data-kind", "channel");

  // Interactive EQ: a click on a hollow (off) point switches the band on, dragging moves it, the wheel changes Q.
  const eq = panel.getByRole("region", { name: /^Equalizer of / });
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
  const bypass = eq.getByRole("button", { name: /^Equalizer of .* on$/ });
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

  // Export project: a DAW project folder with the aligned WAVs and this mix in Live's stock devices.
  // Headless Chromium can't answer the save picker; the fallback is a plain download.
  await host.evaluate(() => delete (window as { showSaveFilePicker?: unknown }).showSaveFilePicker);
  const exporting = host.waitForEvent("download", { timeout: 120_000 });
  await panel.getByTestId("mix-export").click();
  const zip = await exporting;
  expect(zip.suggestedFilename()).toMatch(/\(project\)\.zip$/);
  const files = unzipSync(new Uint8Array(await downloadBytes(zip)));
  const names = Object.keys(files);
  const root = names.find((name) => name.endsWith(".als"))!.replace(/[^/]+\.als$/, "");
  expect(root).toMatch(/^[^/]+ Project\/$/);
  expect(names).toContain(`${root}Ableton Project Info/About.txt`);
  expect(names.filter((name) => name.startsWith(`${root}Samples/Recorded/`) && name.endsWith(".wav"))).toHaveLength(2);
  const als = new TextDecoder().decode(gunzipSync(files[names.find((name) => name.endsWith(".als"))!]));
  for (const device of ["<Eq8", "<Compressor2", "<Saturator", "<StereoGain"]) expect(als).toContain(device);
  const exported = JSON.parse(new TextDecoder().decode(files[`${root}project.json`])) as {
    mix?: { tracks: Record<string, { gainDb: number }> };
  };
  expect(Object.values(exported.mix?.tracks ?? {}).some((track) => track.gainDb === -6)).toBe(true);
  await expect(panel.getByTestId("mix-export")).toBeEnabled();

  // The mixer fits a phone screen: strips scroll inside the console, not the page.
  await host.setViewportSize({ width: 390, height: 844 });
  const overflow = await host.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);

  await host.reload();
  await openTab(host, "Mix");
  const reloaded = host.getByTestId("mix-panel").getByRole("region", { name: /^Equalizer of / });
  await expect(reloaded.getByRole("button", { name: /^Equalizer of .* on$/ })).toHaveAttribute("aria-pressed", "false");
  await expect(reloaded.getByRole("button", { name: "Band 4 on" })).toHaveAttribute("aria-pressed", "true");
});

test("the mixer works like a DAW: select anywhere, strip knobs and toggles, one-gesture EQ drag, master chain", async ({ browser }) => {
  test.setTimeout(240_000);
  const { host } = await hostSession(browser);
  await turnOnFirstChannel(host, "device-host");
  await record(host, 4);
  await expect(collected(host, "done")).toHaveCount(1, { timeout: 60_000 });
  await host.bringToFront();
  await host.setViewportSize({ width: 1400, height: 1000 });
  await openTab(host, "Mix");
  const panel = host.getByTestId("mix-panel");
  const strip = panel.locator('[data-testid^="mix-strip-"]').first();
  const master = panel.getByTestId("mix-master");
  const editor = panel.getByTestId("mix-editor");
  const name = (await strip.getByRole("textbox").getAttribute("placeholder")) ?? "";
  expect(name).not.toBe("");
  await expect(editor).toHaveAttribute("data-kind", "channel");

  // Clicking anywhere in a strip selects it, including its controls.
  await master.locator(".mix-db").click();
  await expect(editor).toHaveAttribute("data-kind", "master");
  await expect(editor.getByRole("heading", { name: "Master" })).toBeVisible();
  await expect(master).toHaveAttribute("data-selected", "true");
  await strip.locator(".mix-strip-meta").click();
  await expect(editor).toHaveAttribute("data-kind", "channel");
  await master.getByRole("button", { name: "Master compressor" }).click();
  await expect(editor).toHaveAttribute("data-kind", "master");
  await expect(editor.getByRole("button", { name: "Compressor of Master on" })).toHaveAttribute("aria-pressed", "true");
  await strip.getByRole("button", { name: `Mute ${name}` }).click();
  await expect(editor).toHaveAttribute("data-kind", "channel");
  await strip.getByRole("button", { name: `Mute ${name}` }).click();

  // Insert switches on the strip and in the editor stay in step and stick.
  const stripComp = strip.getByRole("button", { name: `${name} compressor`, exact: true });
  const editorComp = editor.getByRole("button", { name: `Compressor of ${name} on` });
  await expect(stripComp).toHaveAttribute("aria-pressed", "false");
  await stripComp.click();
  await expect(stripComp).toHaveAttribute("aria-pressed", "true");
  await expect(editorComp).toHaveAttribute("aria-pressed", "true");
  await editorComp.click();
  await expect(editorComp).toHaveAttribute("aria-pressed", "false");
  await expect(stripComp).toHaveAttribute("aria-pressed", "false");
  const editorSat = editor.getByRole("button", { name: `Saturator of ${name} on` });
  await editorSat.click();
  await expect(strip.getByRole("button", { name: `${name} saturator`, exact: true })).toHaveAttribute("aria-pressed", "true");
  await editorSat.click();
  const stripEq = strip.getByRole("button", { name: `${name} equalizer`, exact: true });
  await stripEq.click();
  await expect(editor.getByRole("button", { name: `Equalizer of ${name} on` })).toHaveAttribute("aria-pressed", "false");
  await host.waitForTimeout(500);
  await expect(stripEq).toHaveAttribute("aria-pressed", "false");
  await expect(editorSat).toHaveAttribute("aria-pressed", "false");
  await stripEq.click();
  await expect(stripEq).toHaveAttribute("aria-pressed", "true");

  // Knobs: keyboard, double-click reset; Drive switches the saturator, Lo-cut switches its band on.
  const drive = strip.getByRole("slider", { name: `${name} drive` });
  const sat = strip.getByRole("button", { name: `${name} saturator`, exact: true });
  await drive.focus();
  await drive.press("ArrowUp");
  expect(Number(await drive.getAttribute("aria-valuenow"))).toBeGreaterThan(6);
  await expect(sat).toHaveAttribute("aria-pressed", "true");
  await drive.press("Home");
  await expect(drive).toHaveAttribute("aria-valuenow", "0");
  await expect(sat).toHaveAttribute("aria-pressed", "false");
  await drive.press("End");
  await expect(drive).toHaveAttribute("aria-valuenow", "36");
  await drive.press("PageDown");
  expect(Number(await drive.getAttribute("aria-valuenow"))).toBeCloseTo(32.4, 1);
  await drive.dblclick();
  await expect(drive).toHaveAttribute("aria-valuenow", "6");
  await expect(sat).toHaveAttribute("aria-pressed", "false");
  const lowCut = strip.getByRole("slider", { name: `${name} low cut` });
  await expect(lowCut).toHaveAttribute("aria-valuetext", "Off");
  await lowCut.focus();
  await lowCut.press("PageUp");
  await expect(lowCut).not.toHaveAttribute("aria-valuetext", "Off");
  await expect(editor.getByRole("button", { name: "Band 1 on" })).toHaveAttribute("aria-pressed", "true");
  const box = await lowCut.boundingBox();
  if (!box) throw new Error("no knob");
  const before = Number(await lowCut.getAttribute("aria-valuenow"));
  await host.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await host.mouse.down();
  await host.mouse.move(box.x + box.width / 2, box.y - 40, { steps: 5 });
  await host.mouse.up();
  expect(Number(await lowCut.getAttribute("aria-valuenow"))).toBeGreaterThan(before);
  const invert = strip.getByRole("button", { name: `Invert polarity of ${name}` });
  await invert.click();
  await expect(invert).toHaveAttribute("aria-pressed", "true");
  // A mono source has no width to change.
  await expect(strip.getByRole("slider", { name: `${name} width` })).toHaveAttribute("aria-disabled", "true");

  // One gesture: pressing on a point that is not selected (or not on) grabs it right away.
  const eq = editor.getByRole("region", { name: /^Equalizer of / });
  await eq.getByRole("button", { name: "Band 4 on" }).click();
  for (const band of [4, 6]) {
    const freq = eq.getByRole("slider", { name: `Band ${band} freq` });
    const gain = eq.getByRole("slider", { name: `Band ${band} gain` });
    const freqBefore = await freq.getAttribute("aria-valuetext");
    const start = await centre(eq.getByTestId(`eq-point-${band}`));
    await host.mouse.move(start.x, start.y);
    await host.mouse.down();
    await host.mouse.move(start.x + 30, start.y - 20, { steps: 5 });
    await host.mouse.up();
    await expect(eq.getByTestId(`eq-band-${band}`)).toHaveClass(/mix-band-selected/);
    await expect(eq.getByRole("button", { name: `Band ${band} on` })).toHaveAttribute("aria-pressed", "true");
    await expect(freq).not.toHaveAttribute("aria-valuetext", freqBefore ?? "");
    expect(Number((await gain.getAttribute("aria-valuetext"))?.replace(" dB", ""))).toBeGreaterThan(1);
  }
  // The curve is clipped to the plot, so cuts leave the box instead of running along its edge.
  await expect(eq.locator("g[clip-path]").getByTestId("eq-line")).toHaveCount(1);

  // Layout: all eight bands in one line; compressor and saturator stacked right of the equalizer.
  const tops = await eq
    .locator('[data-testid^="eq-band-"]')
    .evaluateAll((bands) => bands.map((b) => Math.round(b.getBoundingClientRect().top)));
  expect(new Set(tops).size).toBe(1);
  const eqBox = await eq.boundingBox();
  const compBox = await editor.getByRole("region", { name: /^Compressor of / }).boundingBox();
  const satBox = await editor.getByRole("region", { name: /^Saturator of / }).boundingBox();
  expect(compBox!.x).toBeGreaterThan(eqBox!.x + eqBox!.width - 1);
  expect(Math.abs(satBox!.x - compBox!.x)).toBeLessThan(2);
  expect(satBox!.y).toBeGreaterThan(compBox!.y);

  // Gain reduction is metered live for the channel and for the master.
  await editor.getByRole("button", { name: `Compressor of ${name} on` }).click();
  const threshold = editor.getByRole("slider", { name: "Threshold" });
  await threshold.focus();
  await threshold.press("Home");
  await expect(editor.getByTestId("comp-curve")).toBeVisible();
  await panel.getByRole("button", { name: "Play" }).click();
  const meter = editor.getByTestId("comp-meter");
  await expect.poll(async () => Number(await meter.getAttribute("data-gr")), { timeout: 15_000 }).toBeLessThan(-1);
  await master.locator(".mix-db").click();
  await expect(editor).toHaveAttribute("data-kind", "master");
  await master.getByRole("slider", { name: "Master compressor threshold" }).focus();
  await master.getByRole("slider", { name: "Master compressor threshold" }).press("Home");
  await expect
    .poll(async () => Number(await editor.getByTestId("comp-meter").getAttribute("data-gr")), { timeout: 15_000 })
    .toBeLessThan(-1);
  await panel.getByRole("button", { name: "Pause" }).click();

  // Narrow screens: the right column wraps below the equalizer.
  await host.setViewportSize({ width: 820, height: 1000 });
  const narrowEq = await editor.getByRole("region", { name: /^Equalizer of / }).boundingBox();
  const narrowComp = await editor.getByRole("region", { name: /^Compressor of / }).boundingBox();
  expect(narrowComp!.y).toBeGreaterThan(narrowEq!.y + narrowEq!.height - 1);

  await host.reload();
  await openTab(host, "Mix");
  const again = host.getByTestId("mix-panel").locator('[data-testid^="mix-strip-"]').first();
  await expect(again.getByRole("button", { name: `Invert polarity of ${name}` })).toHaveAttribute("aria-pressed", "true");
  await expect(again.getByRole("button", { name: `${name} compressor`, exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(host.getByTestId("mix-master").getByRole("button", { name: "Master compressor" })).toHaveAttribute("aria-pressed", "true");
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
