import { describe, expect, it } from "vitest";
import { Biquad, bandSections, cookbook, magnitudeDb } from "../../src/mix/biquad";
import { Compressor, KNEE_DB, Saturator, compressorTransfer } from "../../src/mix/dynamics";
import { MASTER_ID, MixEngine, type TrackInput } from "../../src/mix/engine";
import { defaultMix, defaultTrackMix, sanitizeMix, type EqBand, type MixSettings, type TrackMix } from "../../src/mix/params";
import { rng } from "../helpers/synth";

const SR = 48_000;
const db = (x: number) => 20 * Math.log10(x);
const band = (type: EqBand["type"], freq: number, gainDb = 0, q = 0.71): EqBand => ({ on: true, type, freq, gainDb, q });
const sine = (freq: number, frames: number, amp = 1, phase = 0) =>
  Float32Array.from({ length: frames }, (_, n) => amp * Math.sin((2 * Math.PI * freq * n) / SR + phase));
const peak = (x: ArrayLike<number>, from = 0, to = x.length) => {
  let p = 0;
  for (let i = from; i < to; i++) p = Math.max(p, Math.abs(x[i]));
  return p;
};
const rms = (x: ArrayLike<number>, from = 0, to = x.length) => {
  let s = 0;
  for (let i = from; i < to; i++) s += x[i] * x[i];
  return Math.sqrt(s / (to - from));
};

function mixOf(tracks: Record<string, Partial<TrackMix>>, masterDb = 0): MixSettings {
  const mix = defaultMix();
  mix.master.gainDb = masterDb;
  for (const [id, t] of Object.entries(tracks)) mix.tracks[id] = { ...defaultTrackMix(id), ...t };
  return mix;
}

function render(engine: MixEngine, inputs: Float32Array[][], frames: number, block: number) {
  const outL = new Float32Array(frames);
  const outR = new Float32Array(frames);
  const bl = new Float32Array(block);
  const br = new Float32Array(block);
  for (let pos = 0; pos < frames; pos += block) {
    const n = Math.min(block, frames - pos);
    engine.process(
      inputs.map((chs) => chs.map((c) => c.subarray(pos, pos + n))),
      n,
      bl,
      br,
    );
    outL.set(bl.subarray(0, n), pos);
    outR.set(br.subarray(0, n), pos);
  }
  return [outL, outR];
}

describe("biquad", () => {
  it("matches the analytic cookbook responses", () => {
    expect(magnitudeDb(bandSections(band("bell", 1000, 6, 1), SR), 1000, SR)).toBeCloseTo(6, 6);
    expect(magnitudeDb(bandSections(band("bell", 1000, 6, 1), SR), 20, SR)).toBeCloseTo(0, 1);
    const low = bandSections(band("lowshelf", 200, -9), SR);
    expect(magnitudeDb(low, 20, SR)).toBeCloseTo(-9, 0);
    expect(magnitudeDb(low, 200, SR)).toBeCloseTo(-4.5, 1);
    expect(magnitudeDb(low, 15_000, SR)).toBeCloseTo(0, 1);
    const high = bandSections(band("highshelf", 5000, 12), SR);
    expect(magnitudeDb(high, 20_000, SR)).toBeCloseTo(12, 0);
    expect(magnitudeDb(high, 50, SR)).toBeCloseTo(0, 1);
    expect(magnitudeDb(bandSections(band("notch", 1000, 0, 4), SR), 1000, SR)).toBeLessThan(-60);
    const cut = bandSections(band("lowcut48", 1000), SR);
    expect(cut).toHaveLength(4);
    expect(magnitudeDb(cut, 1000, SR)).toBeCloseTo(-3.01, 1);
    expect(Math.abs(magnitudeDb(cut, 500, SR) + 48)).toBeLessThan(3);
    expect(magnitudeDb(cut, 8000, SR)).toBeCloseTo(0, 2);
    const hc = bandSections(band("highcut48", 2000), SR);
    expect(magnitudeDb(hc, 2000, SR)).toBeCloseTo(-3, 0);
    expect(magnitudeDb(hc, 4000, SR)).toBeLessThan(-44);
    expect(magnitudeDb(bandSections(band("lowcut12", 100, 0, Math.SQRT1_2), SR), 100, SR)).toBeCloseTo(-3.01, 1);
    expect(bandSections({ ...band("bell", 1000, 6), on: false }, SR)).toEqual([]);
  });

  it("filters a sine by the analytic gain", () => {
    const sections = [...bandSections(band("bell", 800, 9, 2), SR), ...bandSections(band("lowcut48", 300), SR)];
    for (const freq of [200, 300, 600, 800, 3000]) {
      const filters = sections.map((c) => {
        const f = new Biquad(1);
        f.setCoefficients(c);
        return f;
      });
      const x = sine(freq, SR);
      for (const f of filters) f.process(x, 0, x.length);
      expect(Math.abs(db(rms(x, SR / 2) / Math.SQRT1_2) - magnitudeDb(sections, freq, SR))).toBeLessThan(0.2);
    }
  });

  it("keeps channel state separate and processes in place at an offset", () => {
    const f = new Biquad(2);
    f.setCoefficients(cookbook("lowpass", 1000, 0.71, 0, SR));
    const x = sine(3000, 256);
    const y = Float32Array.from(x);
    f.process(x, 0, 256, 0);
    const z = new Float32Array(512);
    z.set(y, 100);
    f.process(z, 100, 256, 1);
    for (let i = 0; i < 256; i++) expect(z[100 + i]).toBe(x[i]);
    expect(z[0]).toBe(0);
  });
});

describe("dynamics", () => {
  const params = { on: true, thresholdDb: -24, ratio: 4, attackMs: 5, releaseMs: 100, makeupDb: 0 };

  it("compresses a loud sine by (in - threshold)(1 - 1/ratio)", () => {
    const c = new Compressor(SR);
    c.setParams(params);
    const amp = 0.5;
    const x = sine(1000, SR, amp);
    c.process(x, null, 0, x.length);
    const reduction = db(peak(x, SR / 2) / amp);
    expect(Math.abs(reduction + (db(amp) + 24) * 0.75)).toBeLessThan(1);
  });

  it("is stereo-linked and leaves quiet signals alone", () => {
    const c = new Compressor(SR);
    c.setParams({ ...params, makeupDb: 3 });
    const l = sine(500, SR, 0.01);
    const r = sine(700, SR, 0.02);
    c.process(l, r, 0, SR);
    expect(db(peak(l, SR / 2) / 0.01)).toBeCloseTo(3, 1);
    expect(db(peak(r, SR / 2) / 0.02)).toBeCloseTo(3, 1);
    const loudL = sine(500, SR, 0.9);
    const quietR = sine(700, SR, 0.01);
    c.process(loudL, quietR, 0, SR);
    expect(db(peak(loudL, SR / 2) / 0.9) - db(peak(quietR, SR / 2) / 0.01)).toBeCloseTo(0, 0);
  });

  it("shares one static transfer curve with the UI, continuous through the knee", () => {
    const p = { thresholdDb: -20, ratio: 4, makeupDb: 3 };
    expect(compressorTransfer(-40, p)).toBeCloseTo(-37, 9);
    expect(compressorTransfer(-20 - KNEE_DB / 2, p)).toBeCloseTo(-20 - KNEE_DB / 2 + 3, 9);
    expect(compressorTransfer(-20 + KNEE_DB / 2, p)).toBeCloseTo(-20 + KNEE_DB / 2 / 4 + 3, 9);
    expect(compressorTransfer(0, p)).toBeCloseTo(-20 + 20 / 4 + 3, 9);
    let last = -Infinity;
    for (let level = -60; level <= 0; level += 0.1) {
      const out = compressorTransfer(level, p);
      expect(out).toBeGreaterThan(last);
      last = out;
    }
  });

  it("meters the deepest reduction and the loudest level since the last read", () => {
    const c = new Compressor(SR);
    c.setParams(params);
    const x = sine(1000, SR / 2, 0.5);
    c.process(x, null, 0, x.length);
    const { reductionDb, levelDb } = c.takeMeter();
    expect(levelDb).toBeCloseTo(db(0.5), 1);
    expect(reductionDb).toBeLessThan(-8);
    expect(reductionDb).toBeCloseTo(compressorTransfer(levelDb, { ...params, makeupDb: 0 }) - levelDb, 0);
    const quiet = sine(1000, SR, 0.001);
    c.process(quiet, null, 0, quiet.length);
    c.takeMeter();
    c.process(quiet, null, 0, quiet.length);
    expect(c.takeMeter().reductionDb).toBeGreaterThan(-0.01);
  });

  it("saturates bounded and roughly level-compensated", () => {
    for (const driveDb of [0, 6, 18, 36]) {
      const s = new Saturator();
      s.setParams({ on: true, driveDb, mix: 1 });
      const hot = sine(100, SR, 4);
      s.process(hot, 0, hot.length);
      expect(peak(hot)).toBeLessThanOrEqual(1);
      const x = sine(100, SR, 0.25);
      s.process(x, 0, x.length);
      expect(Math.abs(db(rms(x) / (0.25 * Math.SQRT1_2)))).toBeLessThan(6);
    }
  });
});

describe("mix engine", () => {
  const mono: TrackInput[] = [{ id: "a", channels: 1 }];

  it("pans mono at -3 dB centre, hard left silences right", () => {
    const e = new MixEngine(SR, 128);
    e.setSettings(mixOf({ a: {} }), mono);
    const x = sine(440, 4800, 0.5);
    let [l, r] = render(e, [[x]], 4800, 128);
    expect(db(peak(l) / 0.5)).toBeCloseTo(-3.01, 1);
    expect(db(peak(r) / 0.5)).toBeCloseTo(-3.01, 1);
    const hard = new MixEngine(SR, 128);
    hard.setSettings(mixOf({ a: { pan: -1 } }), mono);
    [l, r] = render(hard, [[x]], 4800, 128);
    expect(peak(l)).toBeCloseTo(0.5, 4);
    expect(peak(r)).toBeLessThan(1e-7);
  });

  it("applies width and balance to stereo sources", () => {
    const stereo: TrackInput[] = [{ id: "s", channels: 2 }];
    const l0 = sine(300, 4800, 0.5);
    const r0 = sine(500, 4800, 0.3);
    const e = new MixEngine(SR, 256);
    e.setSettings(mixOf({ s: {} }), stereo);
    let [l, r] = render(e, [[l0, r0]], 4800, 256);
    for (let i = 0; i < 4800; i += 97) {
      expect(l[i]).toBeCloseTo(l0[i], 6);
      expect(r[i]).toBeCloseTo(r0[i], 6);
    }
    const narrow = new MixEngine(SR, 256);
    narrow.setSettings(mixOf({ s: { width: 0 } }), stereo);
    [l, r] = render(narrow, [[l0, r0]], 4800, 256);
    for (let i = 0; i < 4800; i++) expect(l[i]).toBe(r[i]);
    const right = new MixEngine(SR, 256);
    right.setSettings(mixOf({ s: { pan: 1 } }), stereo);
    [l, r] = render(right, [[l0, r0]], 4800, 256);
    expect(peak(l)).toBe(0);
    expect(peak(r)).toBeCloseTo(0.3, 5);
  });

  it("leaves mono sources alone whatever the width, and widens stereo by mid/side", () => {
    const x = sine(440, 4800, 0.5);
    const out = (width: number) => {
      const e = new MixEngine(SR, 128);
      e.setSettings(mixOf({ a: { width } }), mono);
      return render(e, [[x]], 4800, 128);
    };
    const [l1, r1] = out(1);
    for (const width of [0, 2]) {
      const [l, r] = out(width);
      for (let i = 0; i < 4800; i++) expect([l[i], r[i]]).toEqual([l1[i], r1[i]]);
    }
    const stereo: TrackInput[] = [{ id: "s", channels: 2 }];
    const l0 = sine(300, 4800, 0.4);
    const r0 = sine(500, 4800, 0.2);
    const e = new MixEngine(SR, 128);
    e.setSettings(mixOf({ s: { width: 2 } }), stereo);
    const [l, r] = render(e, [[l0, r0]], 4800, 128);
    for (let i = 0; i < 4800; i += 31) {
      expect(l[i] + r[i]).toBeCloseTo(l0[i] + r0[i], 6);
      expect(l[i] - r[i]).toBeCloseTo(2 * (l0[i] - r0[i]), 6);
    }
  });

  it("inverts polarity through the whole chain", () => {
    const stereo: TrackInput[] = [{ id: "s", channels: 2 }];
    const chain = defaultTrackMix("");
    const busy: Partial<TrackMix> = {
      eq: chain.eq.map((b, i) => ({ ...b, on: true, gainDb: i % 2 ? 4 : -4 })),
      compressor: { ...chain.compressor, on: true, thresholdDb: -30 },
      saturator: { on: true, driveDb: 12, mix: 0.8 },
      width: 1.5,
      pan: 0.3,
    };
    const inputs = [[sine(300, 9600, 0.7), sine(170, 9600, 0.4)]];
    const out = (invert: boolean) => {
      const e = new MixEngine(SR, 128);
      e.setSettings(mixOf({ s: { ...busy, invert } }), stereo);
      return render(e, inputs, 9600, 128);
    };
    const [l, r] = out(false);
    const [li, ri] = out(true);
    expect(peak(l)).toBeGreaterThan(0.05);
    for (let i = 0; i < 9600; i++) {
      expect(li[i]).toBeCloseTo(-l[i], 6);
      expect(ri[i]).toBeCloseTo(-r[i], 6);
    }
  });

  it("applies the fader after the inserts, as a DAW does", () => {
    const x = sine(440, SR / 2, 0.8);
    const comp = { ...defaultTrackMix("").compressor, on: true, thresholdDb: -30, ratio: 8, releaseMs: 20 };
    const level = (gainDb: number) => {
      const e = new MixEngine(SR, 128);
      e.setSettings(mixOf({ a: { compressor: comp, gainDb } }), mono);
      return peak(render(e, [[x]], x.length, 128)[0], x.length - 4800);
    };
    // Pulling the fader down 12 dB lowers the output 12 dB; the compressor sees the same input.
    expect(level(-12) / level(0)).toBeCloseTo(10 ** (-12 / 20), 3);
  });

  it("switches each insert off and on again (regression)", () => {
    // Long enough for the compressor to settle after each switch.
    const x = sine(440, SR / 2, 0.8);
    const base = defaultTrackMix("");
    const on: Partial<TrackMix> = {
      eq: base.eq.map((b, i) => (i === 3 ? { ...b, on: true, freq: 440, gainDb: 9 } : b)),
      compressor: { ...base.compressor, on: true, thresholdDb: -40, ratio: 10, releaseMs: 20 },
      saturator: { on: true, driveDb: 24, mix: 1 },
    };
    const dry = new MixEngine(SR, 128);
    dry.setSettings(mixOf({ a: {} }), mono);
    const [reference] = render(dry, [[x]], x.length, 128);
    const e = new MixEngine(SR, 128);
    const level = (t: Partial<TrackMix>) => {
      e.setSettings(mixOf({ a: t }), mono);
      return peak(render(e, [[x]], x.length, 128)[0], x.length - 4800);
    };
    const dryPeak = peak(reference, x.length - 4800);
    const all = { ...on, eqOn: true };
    const everything = level(all);
    expect(
      level({ ...all, eqOn: false, compressor: { ...on.compressor!, on: false }, saturator: { ...on.saturator!, on: false } }),
    ).toBeCloseTo(dryPeak, 4);
    expect(level(all)).toBeCloseTo(everything, 3);
    // The compressor pulls the level well down; switching it off brings it back, on again pulls it down again.
    const compOnly = { compressor: on.compressor };
    const squashed = level(compOnly);
    expect(squashed).toBeLessThan(dryPeak / 3);
    expect(level({ compressor: { ...on.compressor!, on: false } })).toBeCloseTo(dryPeak, 4);
    expect(level(compOnly)).toBeCloseTo(squashed, 3);
    const satOnly = { saturator: on.saturator };
    const saturated = level(satOnly);
    expect(Math.abs(saturated - dryPeak)).toBeGreaterThan(0.05);
    expect(level({ saturator: { ...on.saturator!, on: false } })).toBeCloseTo(dryPeak, 4);
    expect(level(satOnly)).toBeCloseTo(saturated, 4);
    const eqOnly = { eq: on.eq };
    const boosted = level(eqOnly);
    expect(boosted).toBeGreaterThan(dryPeak * 2);
    expect(level({ eq: on.eq, eqOn: false })).toBeCloseTo(dryPeak, 4);
    expect(level(eqOnly)).toBeCloseTo(boosted, 3);
  });

  it("runs the same chain on the master bus, with its own gain-reduction meter", () => {
    const stereo: TrackInput[] = [{ id: "s", channels: 2 }];
    const l0 = sine(300, 9600, 0.8);
    const r0 = sine(50, 9600, 0.6);
    const run = (master: Partial<MixSettings["master"]>) => {
      const mix = mixOf({ s: {} });
      mix.master = { ...mix.master, ...master };
      const e = new MixEngine(SR, 128);
      e.setSettings(mix, stereo);
      const out = render(e, [[l0, r0]], 9600, 128);
      return { out, dynamics: e.dynamics() };
    };
    const plain = run({});
    expect(plain.dynamics.master).toBeNull();
    const { out: mono } = run({ width: 0 });
    for (let i = 0; i < 9600; i++) expect(mono[0][i]).toBe(mono[1][i]);
    const { out: inverted } = run({ invert: true });
    for (let i = 0; i < 9600; i += 7) expect(inverted[0][i]).toBeCloseTo(-plain.out[0][i], 6);
    const base = defaultTrackMix("");
    const { out: squashed, dynamics } = run({ compressor: { ...base.compressor, on: true, thresholdDb: -40, ratio: 10 } });
    expect(peak(squashed[0], 4800)).toBeLessThan(peak(plain.out[0], 4800) / 3);
    expect(dynamics.master!.reductionDb).toBeLessThan(-10);
    expect(dynamics.tracks).toEqual({});
    // A 200 Hz low cut on the master removes the 50 Hz right channel but keeps the 300 Hz left.
    const { out: cut } = run({ eq: base.eq.map((b, i) => (i === 0 ? { ...b, on: true, freq: 200 } : b)) });
    expect(peak(cut[1], 4800)).toBeLessThan(0.01);
    expect(peak(cut[0], 4800)).toBeGreaterThan(0.5);
  });

  it("taps the master bus for the spectrum", () => {
    const e = new MixEngine(SR, 128);
    e.setSettings(mixOf({ a: {} }), mono);
    e.setTap(MASTER_ID);
    render(e, [[sine(440, 4096, 0.5)]], 4096, 128);
    expect(peak(e.readTap()!)).toBeGreaterThan(0.3);
  });

  it("mutes and solos", () => {
    const order: TrackInput[] = ["a", "b", "c"].map((id) => ({ id, channels: 1 }));
    const inputs = [[sine(100, 4800, 0.1)], [sine(100, 4800, 0.2)], [sine(100, 4800, 0.4)]];
    const level = (tracks: Record<string, Partial<TrackMix>>) => {
      const e = new MixEngine(SR, 128);
      e.setSettings(mixOf(tracks), order);
      return Math.round(peak(render(e, inputs, 4800, 128)[0]) / Math.SQRT1_2 / 0.1);
    };
    expect(level({ a: {}, b: {}, c: {} })).toBe(7);
    expect(level({ a: {}, b: { mute: true }, c: {} })).toBe(5);
    expect(level({ a: { solo: true }, b: {}, c: { solo: true } })).toBe(5);
    expect(level({ a: { solo: true, mute: true }, b: {}, c: {} })).toBe(0);
    expect(level({ a: { gainDb: -60 }, b: { mute: true }, c: { mute: true } })).toBe(0);
  });

  it("ramps gain changes without zipper steps", () => {
    const e = new MixEngine(SR, 128);
    e.setSettings(mixOf({ a: { pan: -1 } }), mono);
    const dc = new Float32Array(4800).fill(1);
    render(e, [[dc]], 1000, 128);
    e.setSettings(mixOf({ a: { pan: -1, gainDb: -20 } }), mono);
    const [l] = render(e, [[dc]], 4800, 128);
    expect(l[0]).toBeLessThan(1);
    expect(l[0]).toBeGreaterThan(0.99);
    let maxStep = 0;
    for (let i = 1; i < l.length; i++) maxStep = Math.max(maxStep, Math.abs(l[i] - l[i - 1]));
    expect(maxStep).toBeLessThan((0.9 / (0.01 * SR)) * 1.01);
    expect(l[600]).toBeCloseTo(0.1, 6);
  });

  it("produces the same output for any block size", () => {
    const random = rng(7);
    const frames = SR;
    const noise = () => Float32Array.from({ length: frames }, () => random() * 2 - 1);
    const order: TrackInput[] = [
      { id: "m", channels: 1 },
      { id: "s", channels: 2 },
    ];
    const settings = mixOf({
      m: {
        gainDb: 3,
        pan: 0.3,
        eq: defaultTrackMix("").eq.map((b) => ({ ...b, on: true, gainDb: 4 })),
        compressor: { ...defaultTrackMix("").compressor, on: true },
      },
      s: { width: 1.6, saturator: { on: true, driveDb: 12, mix: 0.7 } },
    });
    const inputs = [[noise()], [noise(), noise()]];
    const run = (block: number) => {
      const e = new MixEngine(SR, 1024);
      e.setSettings(settings, order);
      const out = render(e, inputs, frames / 2, block);
      e.setSettings({ ...settings, master: { ...settings.master, gainDb: -6 } }, order);
      const rest = render(
        e,
        inputs.map((chs) => chs.map((c) => c.subarray(frames / 2))),
        frames / 2,
        block,
      );
      return [...out, ...rest];
    };
    const small = run(128);
    const large = run(4096);
    for (let k = 0; k < 4; k++) for (let i = 0; i < frames / 2; i++) expect(Math.abs(small[k][i] - large[k][i])).toBeLessThan(1e-6);
  });

  it("reports peaks since the last call", () => {
    const e = new MixEngine(SR, 128);
    e.setSettings(mixOf({ a: { pan: -1 } }, -6), mono);
    render(e, [[sine(100, 4800, 0.5)]], 4800, 128);
    const m = e.meters();
    expect(m.tracks.a).toBeCloseTo(0.5, 3);
    expect(m.master).toBeCloseTo(0.25, 2);
    expect(e.meters()).toEqual({ tracks: expect.objectContaining({ a: 0 }), master: 0 });
  });

  it("mixes 8 fully loaded tracks × 60 s faster than realtime", () => {
    const frames = 60 * SR;
    const order: TrackInput[] = Array.from({ length: 8 }, (_, i) => ({ id: `t${i}`, channels: i % 2 ? 2 : 1 }));
    const full: Partial<TrackMix> = {
      eq: defaultTrackMix("").eq.map((b, i) => ({ ...b, on: true, gainDb: i % 2 ? 3 : -3 })),
      compressor: { ...defaultTrackMix("").compressor, on: true },
      saturator: { on: true, driveDb: 6, mix: 1 },
    };
    const e = new MixEngine(SR, 4096);
    e.setSettings(mixOf(Object.fromEntries(order.map((t) => [t.id, full]))), order);
    const block = 4096;
    const src = sine(220, block, 0.3);
    const inputs = order.map((t) => (t.channels === 2 ? [src, src] : [src]));
    const outL = new Float32Array(block);
    const outR = new Float32Array(block);
    const start = performance.now();
    for (let pos = 0; pos < frames; pos += block) e.process(inputs, Math.min(block, frames - pos), outL, outR);
    const seconds = (performance.now() - start) / 1000;
    expect(seconds).toBeLessThan(20);
    expect(Number.isFinite(peak(outL))).toBe(true);
  }, 30_000);
});

describe("sanitizeMix", () => {
  it("clamps, defaults and drops hostile input", () => {
    const json = JSON.parse(
      `{
      "v": 9, "extra": 1, "master": { "gainDb": 1e308 },
      "tracks": {
        "__proto__": { "gainDb": 3, "polluted": true },
        "constructor": {},
        "ok": {
          "name": "${"x".repeat(100)}", "gainDb": "loud", "pan": -7, "width": null, "mute": 1, "solo": true,
          "normalizeDb": -1e9, "evil": 1,
          "eq": [{ "on": true, "type": "bogus", "freq": 1e9, "gainDb": -99, "q": 0 }, "x", null],
          "compressor": { "on": true, "thresholdDb": NaN, "ratio": 0.2, "attackMs": -1, "releaseMs": 1e6, "makeupDb": 99 },
          "saturator": [1, 2]
        },
        "bad": 42
      }
    }`.replace("NaN", '"NaN"'),
    );
    const mix = sanitizeMix(json);
    expect(mix.v).toBe(1);
    expect("extra" in mix).toBe(false);
    expect(mix.master.gainDb).toBe(12);
    expect(Object.getPrototypeOf(mix.tracks)).toBeNull();
    expect(Object.keys(mix.tracks)).toEqual(["ok", "bad"]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    const t = mix.tracks.ok;
    expect(t.name).toHaveLength(64);
    expect(t).toMatchObject({ gainDb: 0, pan: -1, width: 1, mute: false, solo: true, normalizeDb: -24 });
    expect("evil" in t).toBe(false);
    expect(t.eq).toHaveLength(8);
    expect(t.eq[0]).toEqual({ on: true, type: "lowcut48", freq: 20_000, gainDb: -15, q: 0.1 });
    expect(t.eq[1]).toEqual(defaultTrackMix("").eq[1]);
    expect(t.compressor).toEqual({ on: true, thresholdDb: -18, ratio: 1, attackMs: 0.1, releaseMs: 2000, makeupDb: 24 });
    expect(t.saturator).toEqual(defaultTrackMix("").saturator);
    expect(mix.tracks.bad).toEqual(defaultTrackMix(""));
    expect(sanitizeMix(null)).toEqual(defaultMix());
    expect(sanitizeMix({ master: { gainDb: NaN }, tracks: [] }).master.gainDb).toBe(0);
    expect(sanitizeMix({ master: { gainDb: -Infinity } }).master.gainDb).toBe(0);
  });
});
