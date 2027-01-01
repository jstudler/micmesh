import { expect, test } from "@playwright/test";
import { unzipSync } from "fflate";
import { gccPhat } from "../../src/align/correlate";
import { collected, downloadBytes, hostSession, joinGuest, record, turnOnFirstChannel, wavInfo, closeDevices } from "./helpers";

test.afterEach(closeDevices);

function decode24(wav: Uint8Array): Float32Array {
  const frames = (wav.length - 44) / 3;
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    const o = 44 + i * 3;
    out[i] = (((wav[o] | (wav[o + 1] << 8) | (wav[o + 2] << 16)) << 8) >> 8) / 8_388_608;
  }
  return out;
}

function rms(samples: Float32Array): number {
  let sum = 0;
  for (const value of samples) sum += value * value;
  return Math.sqrt(sum / Math.max(1, samples.length));
}

test("host and guest recordings are aligned and exported as stems that line up", async ({ browser }) => {
  const { host } = await hostSession(browser);
  await host.addInitScript(() => delete (window as { showSaveFilePicker?: unknown }).showSaveFilePicker);
  await host.reload();
  const guest = await joinGuest(browser, host);
  // Both devices play the same file as their mic, each from where it opened it.
  await turnOnFirstChannel(host, "device-host");
  await turnOnFirstChannel(guest, "device-local");
  await record(host, 25, [guest]);
  await expect(collected(host, "done")).toHaveCount(2, { timeout: 60_000 });

  const take = host.getByTestId("collection-panel").locator('[data-testid^="take-"]').first();
  await take.getByRole("button", { name: "Align" }).click();
  const panel = host.getByTestId("align-panel");
  await expect(panel.locator('[data-source="reference"]')).toHaveCount(1);
  const guestRow = panel.locator('[data-testid^="align-track-"]:not([data-source="reference"])');
  await expect(guestRow).toHaveAttribute("data-source", "audio", { timeout: 60_000 });
  await expect(guestRow).toContainText(/Audio · \d+%/);

  // A manual nudge is shown and can be undone.
  const offset = guestRow.getByRole("textbox", { name: "Offset (ms)" });
  const auto = Number(await offset.inputValue());
  await guestRow.getByRole("button", { name: "Nudge later 10 ms" }).click();
  await expect(offset).toHaveValue((auto + 10).toFixed(2));
  await expect(guestRow).toHaveAttribute("data-source", "manual");
  await guestRow.getByRole("button", { name: "Reset to auto" }).click();
  await expect(offset).toHaveValue(auto.toFixed(2));

  // Dragging the clip later on the timeline moves it later.
  const lane = guestRow.getByLabel("Track waveform");
  const box = (await lane.boundingBox())!;
  await host.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await host.mouse.down();
  await host.mouse.move(box.x + box.width / 2 + 40, box.y + box.height / 2, { steps: 5 });
  await host.mouse.up();
  await expect(guestRow).toHaveAttribute("data-source", "manual");
  expect(Number(await offset.inputValue())).toBeGreaterThan(auto + 1);
  await guestRow.getByRole("button", { name: "Reset to auto" }).click();
  await expect(offset).toHaveValue(auto.toFixed(2));

  // Normalize sets a virtual gain; the recordings stay untouched.
  await panel.getByRole("button", { name: "Normalize all" }).click();
  await expect(guestRow).not.toHaveAttribute("data-gain-db", "0", { timeout: 30_000 });
  const guestGain = Number(await guestRow.getAttribute("data-gain-db"));
  expect(Number.isFinite(guestGain)).toBe(true);
  await expect(guestRow.getByRole("textbox", { name: "Gain (dB)" })).toHaveValue(guestGain.toFixed(1));
  const guestId = (await guestRow.getAttribute("data-testid"))!.replace("align-track-", "");

  const [download] = await Promise.all([host.waitForEvent("download"), panel.getByRole("button", { name: "Aligned stems ↓" }).click()]);
  expect(download.suggestedFilename()).toMatch(/\(aligned\)\.zip$/);
  const files = unzipSync(new Uint8Array(await downloadBytes(download)));
  // Everything sits in one Live project folder.
  const names = Object.keys(files);
  const root = names.find((name) => name.endsWith("/project.json"))!.replace(/project\.json$/, "");
  expect(root).toMatch(/^[^/]+ Project\/$/);
  expect(names.every((name) => name.startsWith(root))).toBe(true);
  expect(names).toContain(`${root}Ableton Project Info/About.txt`);
  const project = JSON.parse(new TextDecoder().decode(files[`${root}project.json`])) as {
    tracks: { file: string }[];
    aligned: { projectRate: number; frames: number; tracks: { trackId: string; offsetMs: number; gainDb: number }[] };
  };
  expect(project.aligned.projectRate).toBe(48_000);
  expect(project.tracks).toHaveLength(2);
  expect(project.aligned.tracks.find((track) => track.trackId === guestId)?.gainDb).toBe(guestGain);

  // DAW projects next to the stems, referencing them by relative path.
  for (const extension of [".als", ".rpp", ".sesx", ".lof"]) expect(names.filter((name) => name.endsWith(extension))).toHaveLength(1);
  const als = files[names.find((name) => name.endsWith(".als"))!];
  expect([als[0], als[1]]).toEqual([0x1f, 0x8b]);
  const rpp = new TextDecoder().decode(files[names.find((name) => name.endsWith(".rpp"))!]);
  for (const { file } of project.tracks) {
    expect(file).toMatch(/^Samples\/Recorded\//);
    expect(rpp).toContain(file);
  }

  const stems = project.tracks.map(({ file }) => {
    const info = wavInfo(Buffer.from(files[root + file]));
    expect(info.frames).toBe(project.aligned.frames);
    expect(info.sampleRate).toBe(48_000);
    return decode24(files[root + file]);
  });

  // Wherever both stems have sound, they must line up within 5 ms.
  const rate = 48_000;
  const checked: number[] = [];
  for (let from = 0; from + rate <= stems[0].length; from += 2 * rate) {
    const a = stems[0].subarray(from, from + rate);
    const b = stems[1].subarray(from, from + rate);
    if (rms(a) < 0.01 || rms(b) < 0.01) continue;
    const result = gccPhat(a, b, Math.round(0.05 * rate));
    if (!result || result.sharpness < 8) continue;
    checked.push((result.lag / rate) * 1000);
  }
  test.info().annotations.push({ type: "residual-ms", description: checked.map((ms) => ms.toFixed(3)).join(", ") });
  expect(checked.length).toBeGreaterThanOrEqual(3);
  for (const ms of checked) expect(Math.abs(ms)).toBeLessThan(5);
});
