import { describe, expect, it } from "vitest";
import { MixEngine, TAP_SIZE } from "../../src/mix/engine";
import { dbToY, freqToX, nearestPoint, spectrumColumns, stepFreq, stepQ, wheelSteps, xToFreq, yToDb } from "../../src/mix/eqmath";
import { defaultMix, defaultTrackMix, sanitizeMix, sanitizeTrack, type MixSettings } from "../../src/mix/params";

const SR = 48_000;
const sine = (freq: number, frames: number, amp = 1) =>
  Float32Array.from({ length: frames }, (_, n) => amp * Math.sin((2 * Math.PI * freq * n) / SR));
const rms = (x: ArrayLike<number>, from: number) => {
  let s = 0;
  for (let i = from; i < x.length; i++) s += x[i] * x[i];
  return Math.sqrt(s / (x.length - from));
};

function withCut(eqOn: boolean): MixSettings {
  const mix = defaultMix();
  const track = defaultTrackMix("a");
  track.eqOn = eqOn;
  track.eq[0] = { on: true, type: "highcut48", freq: 200, gainDb: 0, q: 0.71 };
  mix.tracks.a = track;
  return mix;
}

function render(engine: MixEngine, x: Float32Array) {
  const l = new Float32Array(x.length);
  const r = new Float32Array(x.length);
  engine.process([[x]], x.length, l, r);
  return l;
}

describe("EQ display math", () => {
  it("maps frequency to x on a log scale and back", () => {
    expect(freqToX(20, 400, 20, 20_000)).toBe(0);
    expect(freqToX(20_000, 400, 20, 20_000)).toBeCloseTo(400);
    expect(freqToX(632.46, 400, 20, 20_000)).toBeCloseTo(200, 1);
    for (const f of [20, 85, 1000, 7777, 20_000]) expect(xToFreq(freqToX(f, 333, 20, 24_000), 333, 20, 24_000)).toBeCloseTo(f, 6);
    expect(xToFreq(-50, 400, 20, 20_000)).toBe(20);
    expect(xToFreq(900, 400, 20, 20_000)).toBe(20_000);
  });

  it("maps gain to y around the centre line and back", () => {
    expect(dbToY(0, 120)).toBe(60);
    expect(dbToY(12, 120)).toBeLessThan(dbToY(0, 120));
    for (const g of [-15, -3.5, 0, 9]) expect(yToDb(dbToY(g, 120), 120)).toBeCloseTo(g, 9);
  });

  it("steps Q geometrically within limits", () => {
    expect(stepQ(1, 6)).toBeCloseTo(2);
    expect(stepQ(1, -6)).toBeCloseTo(0.5);
    expect(stepQ(stepQ(0.71, 1), -1)).toBeCloseTo(0.71);
    expect(stepQ(17, 10)).toBe(18);
    expect(stepQ(0.12, -10)).toBe(0.1);
    expect(stepFreq(440, 12)).toBeCloseTo(880);
    expect(stepFreq(19_000, 12, 22_050)).toBe(20_000);
  });

  it("turns wheel deltas into capped notches, up = positive", () => {
    expect(wheelSteps(-100, 0)).toBe(1);
    expect(wheelSteps(3, 1)).toBeCloseTo(-0.99);
    expect(wheelSteps(-5000, 0)).toBe(3);
  });

  it("hits the nearest point within the radius", () => {
    const points = [{ x: 0, y: 0 }, undefined, { x: 10, y: 0 }];
    expect(nearestPoint(points, 7, 0, 12)).toBe(2);
    expect(nearestPoint(points, 2, 0, 12)).toBe(0);
    expect(nearestPoint(points, 50, 50, 12)).toBe(-1);
  });

  it("finds a sine at its frequency in the spectrum columns", () => {
    const columns = spectrumColumns(sine(1000, 2048, 0.5), SR, 100, 20, 20_000);
    const top = columns.indexOf(Math.max(...columns));
    expect(xToFreq(top + 0.5, 100, 20, 20_000)).toBeGreaterThan(900);
    expect(xToFreq(top + 0.5, 100, 20, 20_000)).toBeLessThan(1100);
    expect(columns[top]).toBeGreaterThan(-9);
    expect(columns[5]).toBeLessThan(columns[top] - 40);
  });
});

describe("EQ bypass", () => {
  it("defaults to on for settings saved without it and keeps a stored off", () => {
    expect(sanitizeTrack({ name: "x" }).eqOn).toBe(true);
    expect(sanitizeTrack({ eqOn: "nope" }).eqOn).toBe(true);
    expect(sanitizeMix({ tracks: { a: { eqOn: false } } }).tracks.a.eqOn).toBe(false);
  });

  it("skips the whole EQ when off", () => {
    const x = sine(2000, 9600, 0.5);
    const on = new MixEngine(SR, 128);
    on.setSettings(withCut(true), [{ id: "a", channels: 1 }]);
    const off = new MixEngine(SR, 128);
    off.setSettings(withCut(false), [{ id: "a", channels: 1 }]);
    const dry = rms(render(off, x), 4800);
    expect(dry).toBeCloseTo((0.5 / Math.SQRT2) * Math.SQRT1_2, 3);
    expect(rms(render(on, x), 4800)).toBeLessThan(dry * 0.01);
    off.setSettings(withCut(true), [{ id: "a", channels: 1 }]);
    expect(rms(render(off, x), 4800)).toBeLessThan(dry * 0.01);
  });

  it("taps the selected track's post-EQ signal", () => {
    const engine = new MixEngine(SR, 128);
    engine.setSettings(withCut(false), [{ id: "a", channels: 1 }]);
    expect(engine.readTap()).toBeUndefined();
    engine.setTap("a");
    const x = sine(2000, 4800, 0.5);
    render(engine, x);
    const tap = engine.readTap();
    expect(tap).toHaveLength(TAP_SIZE);
    expect(Array.from(tap!)).toEqual(Array.from(x.subarray(4800 - TAP_SIZE)));
  });
});
