import { describe, expect, it } from "vitest";
import { gccPhat } from "../../src/align/correlate";
import { fft } from "../../src/align/fft";
import { leastSquares, median, theilSen } from "../../src/align/fit";
import { driftPpm, mappingFrom, offsetMs, timeline } from "../../src/align/model";
import { onsetEnvelope } from "../../src/align/onset";
import { SincKernel } from "../../src/align/resample";
import { metadataMapping } from "../../src/align/stage1";
import type { TimingPoint } from "../../src/rec/types";
import { rng } from "../helpers/synth";

describe("fft", () => {
  it("matches a direct DFT and inverts", () => {
    const random = rng(3);
    const n = 64;
    const input = Array.from({ length: n }, () => random() - 0.5);
    const re = Float64Array.from(input);
    const im = new Float64Array(n);
    fft(re, im);
    for (const k of [0, 1, 7, 32, 63]) {
      let sr = 0;
      let si = 0;
      for (let t = 0; t < n; t++) {
        sr += input[t] * Math.cos((2 * Math.PI * k * t) / n);
        si -= input[t] * Math.sin((2 * Math.PI * k * t) / n);
      }
      expect(re[k]).toBeCloseTo(sr, 9);
      expect(im[k]).toBeCloseTo(si, 9);
    }
    fft(re, im, true);
    input.forEach((value, t) => expect(re[t]).toBeCloseTo(value, 12));
  });
});

describe("resampler", () => {
  it("converts rates and fractional offsets with high accuracy", () => {
    const from = 44_100;
    const to = 48_000;
    const freq = 997;
    const source = Float32Array.from({ length: from }, (_, n) => Math.sin((2 * Math.PI * freq * n) / from));
    const kernel = new SincKernel(from / to);
    const start = 1234.37;
    const out = new Float32Array(2000);
    kernel.render(source, 0, start, from / to, out);
    let worst = 0;
    out.forEach((value, n) => {
      const t = (start + (n * from) / to) / from;
      worst = Math.max(worst, Math.abs(value - Math.sin(2 * Math.PI * freq * t)));
    });
    expect(worst).toBeLessThan(1e-3);
  });

  it("suppresses content above the new Nyquist when downsampling", () => {
    const from = 48_000;
    const to = 16_000;
    const source = Float32Array.from({ length: from }, (_, n) => Math.sin((2 * Math.PI * 12_000 * n) / from));
    const kernel = new SincKernel(from / to);
    const out = new Float32Array(4000);
    kernel.render(source, 0, 4000, from / to, out);
    expect(Math.max(...out.map(Math.abs))).toBeLessThan(0.01);
  });

  it("treats audio outside the given buffer as silence", () => {
    const kernel = new SincKernel(1);
    const out = new Float32Array(4);
    kernel.render(new Float32Array(100).fill(1), 0, -500, 1, out);
    expect([...out]).toEqual([0, 0, 0, 0]);
    kernel.render(new Float32Array(100).fill(1), 0, 50, 1, out);
    out.forEach((value) => expect(value).toBeCloseTo(1, 5));
  });
});

describe("gccPhat", () => {
  it("finds a sub-sample delay between coloured copies", () => {
    const rate = 48_000;
    const random = rng(9);
    const base = Float32Array.from({ length: 30_000 }, () => random() * 2 - 1);
    const kernel = new SincKernel(1);
    const delay = 37.4;
    const delayed = new Float32Array(24_000);
    kernel.render(base, 0, 3000 - delay, 1, delayed);
    let state = 0;
    for (let i = 0; i < delayed.length; i++) delayed[i] = state += 0.3 * (delayed[i] - state);
    const result = gccPhat(base.subarray(3000, 27_000), delayed, Math.round(0.01 * rate));
    // The mic colouring adds a little frequency-dependent delay of its own.
    expect(Math.abs(result!.lag - delay)).toBeLessThan(1);
  });
});

describe("fits", () => {
  it("ignores outliers", () => {
    const xs = Array.from({ length: 40 }, (_, i) => i * 5);
    const ys = xs.map((x) => 0.25 + 1.00005 * x);
    ys[3] += 0.5;
    ys[20] -= 2;
    expect(theilSen(xs, ys)).toBeCloseTo(1.00005, 8);
    expect(median([5, 1, 3, 2])).toBe(2.5);
    expect(leastSquares([0, 1, 2], [1, 3, 5])).toEqual({ a: 1, b: 2 });
  });
});

describe("onsetEnvelope", () => {
  it("peaks where a hit starts, at the same time for any sample rate", () => {
    for (const rate of [8000, 44_100, 48_000]) {
      const samples = new Float32Array(rate * 2);
      const at = Math.round(1.234 * rate);
      for (let n = at; n < samples.length; n++) samples[n] = Math.sin((2 * Math.PI * 440 * (n - at)) / rate) * Math.exp(-(n - at) / (0.1 * rate));
      const envelope = onsetEnvelope(samples, rate);
      expect(envelope.length).toBe(400);
      const peak = envelope.indexOf(Math.max(...envelope));
      expect(Math.abs(peak / 200 - 1.234)).toBeLessThanOrEqual(0.01);
    }
  });
});

describe("mappings", () => {
  it("converts between offset/drift and the line", () => {
    const mapping = mappingFrom(-250, 40);
    expect(offsetMs(mapping)).toBeCloseTo(-250, 9);
    expect(driftPpm(mapping)).toBeCloseTo(40, 6);
    // The track started 250 ms before the reference, so at r = 0 it is 0.25 s in.
    expect(mapping.a).toBeCloseTo(0.25001, 6);
  });

  it("covers every track in the timeline", () => {
    const span = timeline(
      [
        { trackId: "r", frames: 48_000 * 10, sampleRate: 48_000, mapping: { a: 0, b: 1 } },
        { trackId: "t", frames: 44_100 * 10, sampleRate: 44_100, mapping: { a: 2, b: 1 } },
      ],
      48_000,
    );
    expect(span.start).toBeCloseTo(-2, 9);
    expect(span.frames).toBe(12 * 48_000);
  });
});

describe("stage 1 (clock metadata)", () => {
  // A device whose audio clock runs `ppm` fast relative to its system clock,
  // which itself is `offset` ms ahead of the host's.
  function timing(rate: number, startHostMs: number, offset: number, ppm: number, seed: number): TimingPoint[] {
    const random = rng(seed);
    const points: TimingPoint[] = [];
    for (let frame = 0; frame < rate * 120; frame += rate) {
      const deviceMs = startHostMs + offset + (frame / rate) * 1000 * (1 - ppm / 1e6);
      points.push([frame, deviceMs + 5 + random() * 40]);
    }
    return points;
  }

  it("places a guest from its timing points and clock offset", () => {
    const host = { sampleRate: 48_000, timing: timing(48_000, 1_000_000, 0, 0, 1) };
    const clock = { offsetMs: 7_000, rttMs: 10 };
    const guest = {
      sampleRate: 44_100,
      timing: timing(44_100, 1_000_300, 7_000, 50, 2),
      clockAtStart: clock,
      clockAtStop: clock,
      takeStartedAt: 1_000_000,
      takeStoppedAt: 1_120_000,
    };
    const mapping = metadataMapping(host, guest)!;
    // The guest started 300 ms after the host: at r = 0.3 it is at s ≈ 0.
    expect(Math.abs(mapping.a + mapping.b * 0.3) * 1000).toBeLessThan(10);
    expect(Math.abs(driftPpm(mapping) - 50)).toBeLessThan(15);
  });
});
