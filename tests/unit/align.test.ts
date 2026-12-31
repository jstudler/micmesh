import { describe, expect, it } from "vitest";
import { alignTrack, envelopeOf } from "../../src/align/align";
import type { Mapping } from "../../src/align/model";
import { MemorySource, maxErrorMs, performance, record } from "../helpers/synth";

const REF_RATE = 48_000;

async function prepared(samples: Float32Array, rate: number) {
  const source = new MemorySource(samples, rate);
  return { source, envelope: await envelopeOf(source) };
}

async function scenario({
  seconds,
  truth,
  trackRate = 44_100,
  prior,
  seed = 1,
  trackSeed,
  noise = 0.003,
}: {
  seconds: number;
  truth: Mapping;
  trackRate?: number;
  prior?: Mapping;
  seed?: number;
  trackSeed?: number;
  noise?: number;
}) {
  const hits = performance(seconds + 10, seed);
  const ref = record(hits, { sampleRate: REF_RATE, seconds, mapping: { a: 0, b: 1 }, seed: 11 });
  const trackHits = trackSeed === undefined ? hits : performance(seconds + 10, trackSeed);
  const trk = record(trackHits, { sampleRate: trackRate, seconds: seconds - 1, mapping: truth, seed: 12, colour: 0.4, gain: 0.3, noise });
  return alignTrack(await prepared(ref, REF_RATE), await prepared(trk, trackRate), prior);
}

describe("alignTrack", () => {
  it("recovers offset and drift across sample rates within 1 ms", async () => {
    // Track started 0.8 s after the reference and its clock runs 80 ppm fast.
    const truth: Mapping = { a: -0.8, b: 1 + 80e-6 };
    const prior: Mapping = { a: -0.8 + 0.045, b: 1 + 70e-6 };
    const result = await scenario({ seconds: 150, truth, prior });
    expect(result.source).toBe("audio");
    expect(maxErrorMs(result, truth, 150)).toBeLessThan(1);
    expect(result.audioDriftPpm).toBeCloseTo(80, 0);
    expect(result.confidence).toBeGreaterThan(0.8);
    expect(result.warning).toBeUndefined();
  }, 60_000);

  it("searches the whole take when there is no clock estimate", async () => {
    const truth: Mapping = { a: 3.2, b: 1 - 30e-6 };
    const result = await scenario({ seconds: 60, truth, trackRate: 48_000 });
    expect(result.source).toBe("audio");
    expect(maxErrorMs(result, truth, 60)).toBeLessThan(1);
  }, 60_000);

  it("handles short takes and noisy tracks", async () => {
    const truth: Mapping = { a: -0.12, b: 1 };
    const result = await scenario({ seconds: 12, truth, prior: { a: -0.2, b: 1 }, noise: 0.05 });
    expect(result.source).toBe("audio");
    expect(maxErrorMs(result, truth, 12)).toBeLessThan(2);
  }, 60_000);

  it("falls back to the clock estimate when nothing is shared", async () => {
    const prior: Mapping = { a: 0.3, b: 1 + 10e-6 };
    const result = await scenario({ seconds: 40, truth: { a: 0.3, b: 1 }, prior, trackSeed: 99 });
    expect(result.source).toBe("metadata");
    expect(result.a).toBe(prior.a);
    expect(result.warning).toMatch(/No clear shared sound/);
  }, 60_000);

  it("flags a match far from the clock estimate", async () => {
    const truth: Mapping = { a: 2.5, b: 1 };
    const result = await scenario({ seconds: 40, truth, prior: { a: 0, b: 1 } });
    expect(result.source).toBe("audio");
    expect(maxErrorMs(result, truth, 40)).toBeLessThan(1);
    expect(result.warning).toMatch(/far from the clock estimate/);
  }, 60_000);
});
