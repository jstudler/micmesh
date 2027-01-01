import { describe, expect, it } from "vitest";
import type { Mapping } from "../../src/align/model";
import type { PlanarSource } from "../../src/align/source";
import { bounceMix, wavSink } from "../../src/mix/bounce";
import { MixEngine } from "../../src/mix/engine";
import { defaultMix, defaultTrackMix, sanitizeMix, type MixSettings } from "../../src/mix/params";
import { PlacedStream } from "../../src/mix/stream";

// Computed on the fly, so a 10 minute source costs no memory.
class SynthSource implements PlanarSource {
  maxRead = 0;
  constructor(
    readonly sampleRate: number,
    readonly frames: number,
    readonly channels: number,
    private readonly freq: number,
  ) {}

  async read(start: number, count: number): Promise<Float32Array[]> {
    this.maxRead = Math.max(this.maxRead, count);
    return Array.from({ length: this.channels }, (_, c) => {
      const plane = new Float32Array(count);
      const w = (2 * Math.PI * this.freq * (c + 1)) / this.sampleRate;
      for (let i = 0; i < count; i++) {
        const n = start + i;
        if (n >= 0 && n < this.frames) plane[i] = 0.5 * Math.sin(w * n) + 0.2 * Math.sin(w * 3.3 * n);
      }
      return plane;
    });
  }

  async readMono(start: number, count: number) {
    return (await this.read(start, count))[0];
  }
}

type Spec = { id: string; source: SynthSource; mapping: Mapping; gain: number };

function settingsFor(ids: string[]): MixSettings {
  const mix = defaultMix();
  mix.master.gainDb = -3;
  ids.forEach((id, k) => {
    const t = defaultTrackMix(id);
    t.pan = k % 2 ? 0.4 : -0.6;
    t.gainDb = -2 * k;
    t.normalizeDb = k;
    t.eq[3] = { on: true, type: "bell", freq: 700, gainDb: 6, q: 1.2 };
    t.eq[0] = { on: k === 1, type: "lowcut48", freq: 90, gainDb: 0, q: 0.71 };
    t.compressor = { ...t.compressor, on: k !== 2, thresholdDb: -20, ratio: 4 };
    t.saturator = { on: k === 2, driveDb: 12, mix: 0.7 };
    t.width = 1.4;
    mix.tracks[id] = t;
  });
  return mix;
}

const streamsOf = (specs: Spec[], start: number, rate: number) =>
  specs.map(({ id, source, mapping, gain }) => Object.assign(new PlacedStream(source, mapping, { start, rate, gain }), { id }));

describe("bounceMix", () => {
  it("matches a direct whole-take render", async () => {
    const rate = 8000;
    const start = -0.02;
    const frames = 3 * rate + 123;
    const specs: Spec[] = [
      { id: "a", source: new SynthSource(8000, 3 * 8000, 1, 220), mapping: { a: 0, b: 1 }, gain: 1 },
      { id: "b", source: new SynthSource(8000, 3 * 8000, 2, 330), mapping: { a: 0.013, b: 1.0002 }, gain: -1 },
      { id: "c", source: new SynthSource(11_025, 3 * 11_025, 1, 150), mapping: { a: -0.05, b: 0.9998 }, gain: 1 },
    ];
    const settings = settingsFor(specs.map((s) => s.id));

    // Direct path: every track rendered in one piece, mixed in one call.
    const inputs = await Promise.all(streamsOf(specs, start, rate).map((stream) => stream.render(0, frames)));
    const engine = new MixEngine(rate, 1024);
    engine.setSettings(
      settings,
      specs.map((s) => ({ id: s.id, channels: s.source.channels as 1 | 2 })),
    );
    const directL = new Float32Array(frames);
    const directR = new Float32Array(frames);
    engine.process(inputs, frames, directL, directR);

    const outL = new Float32Array(frames);
    const outR = new Float32Array(frames);
    const offsets: number[] = [];
    const stats = await bounceMix({ tracks: streamsOf(specs, start, rate), settings, frames, rate, chunk: 777 }, (l, r, offset) => {
      offsets.push(offset);
      outL.set(l, offset);
      outR.set(r, offset);
    });

    expect(stats.frames).toBe(frames);
    expect(offsets).toEqual(Array.from({ length: Math.ceil(frames / 777) }, (_, i) => i * 777));
    let peak = 0;
    let error = 0;
    let differing = 0;
    for (let i = 0; i < frames; i++) {
      peak = Math.max(peak, Math.abs(directL[i]), Math.abs(directR[i]));
      const e = Math.max(Math.abs(outL[i] - directL[i]), Math.abs(outR[i] - directR[i]));
      error = Math.max(error, e);
      // Below one 24-bit step (1.2e-7 of full scale) the WAV is bit-identical.
      if (e >= 1e-7) differing++;
    }
    expect(peak).toBeGreaterThan(0.1);
    // A drifting track's read position is a float; where it lands within ~1e-11
    // of a whole sample, rounding can put the chunked and the one-piece render
    // on different sides of the sinc table's seam (~1e-4 on one input sample,
    // which the EQ/compressor state then carries for a few dozen samples).
    expect(differing).toBeLessThanOrEqual(64);
    expect(error).toBeLessThan(1e-3);
  });

  it("keeps memory bounded for long multitrack takes", async () => {
    const rate = 8000;
    const chunk = 4096;
    const run = async (minutes: number) => {
      const frames = minutes * 60 * rate;
      const specs: Spec[] = Array.from({ length: 8 }, (_, k) => ({
        id: `t${k}`,
        source: new SynthSource(rate, frames + rate, k % 3 === 0 ? 2 : 1, 100 + 37 * k),
        mapping: { a: 0.01 * k, b: 1 + (k - 4) * 2e-5 },
        gain: 1,
      }));
      let written = 0;
      let maxSink = 0;
      const stats = await bounceMix(
        { tracks: streamsOf(specs, 0, rate), settings: settingsFor(specs.map((s) => s.id)), frames, rate, chunk },
        (l, r) => {
          written += l.length;
          maxSink = Math.max(maxSink, l.length + r.length);
        },
      );
      return { stats, written, frames, maxSink, maxRead: Math.max(...specs.map((s) => s.source.maxRead)) };
    };
    const short = await run(1);
    const long = await run(10);
    expect(long.written).toBe(long.frames);
    expect(long.stats.chunks).toBe(Math.ceil(long.frames / chunk));
    // Same peak working set for a 10× longer take: it only depends on chunk size and track count.
    expect(long.stats.maxBufferedSamples).toBe(short.stats.maxBufferedSamples);
    expect(long.maxRead).toBe(short.maxRead);
    expect(long.maxSink).toBe(2 * chunk);
    // ≤ 8 tracks × 2 channels × (chunk + source window) + stereo out: ~0.3 M samples
    // (~1.2 MB as float32), whatever the length; a 1 h × 8 bounce at 48 kHz with
    // the default 16k chunk stays around 1 MB of samples (≈4 MB).
    expect(long.stats.maxBufferedSamples).toBeLessThanOrEqual(8 * 2 * (2 * chunk + 64) + 2 * chunk);
  }, 120_000);

  it("renders the master chain (EQ, compressor, width, polarity) like the preview", async () => {
    const rate = 8000;
    const frames = 2 * rate;
    const specs = (): Spec[] => [
      { id: "a", source: new SynthSource(rate, frames, 1, 220), mapping: { a: 0, b: 1 }, gain: 1 },
      { id: "b", source: new SynthSource(rate, frames, 2, 330), mapping: { a: 0, b: 1 }, gain: 1 },
    ];
    const bounce = async (master: Partial<MixSettings["master"]>) => {
      const settings = settingsFor(["a", "b"]);
      settings.master = { ...settings.master, ...master };
      // The worker receives the settings through postMessage and sanitizes them.
      const sanitized = sanitizeMix(JSON.parse(JSON.stringify(settings)));
      expect(sanitized.master).toEqual(settings.master);
      const outL = new Float32Array(frames);
      const outR = new Float32Array(frames);
      await bounceMix({ tracks: streamsOf(specs(), 0, rate), settings: sanitized, frames, rate, chunk: 1000 }, (l, r, offset) => {
        outL.set(l, offset);
        outR.set(r, offset);
      });
      return [outL, outR];
    };
    const chain = defaultMix().master;
    const [l, r] = await bounce({});
    const [ml, mr] = await bounce({ width: 0 });
    expect(ml).toEqual(mr);
    const [il, ir] = await bounce({ invert: true });
    for (let i = 0; i < frames; i++) {
      expect(il[i]).toBeCloseTo(-l[i], 6);
      expect(ir[i]).toBeCloseTo(-r[i], 6);
    }
    const loudest = (x: Float32Array) => x.reduce((p, v) => Math.max(p, Math.abs(v)), 0);
    const [cl] = await bounce({
      compressor: { ...chain.compressor, on: true, thresholdDb: -40, ratio: 20 },
      eq: chain.eq.map((band, i) => (i === 3 ? { ...band, on: true, freq: 1000, gainDb: -12 } : band)),
    });
    expect(loudest(cl)).toBeLessThan(loudest(l) / 2);
  });

  it("stops when aborted", async () => {
    const controller = new AbortController();
    const source = new SynthSource(8000, 80_000, 1, 200);
    const tracks = [Object.assign(new PlacedStream(source, { a: 0, b: 1 }, { start: 0, rate: 8000, gain: 1 }), { id: "a" })];
    let chunks = 0;
    const run = bounceMix({ tracks, settings: defaultMix(), frames: 80_000, rate: 8000, chunk: 1000, signal: controller.signal }, () => {
      if (++chunks === 3) controller.abort();
    });
    await expect(run).rejects.toMatchObject({ name: "AbortError" });
    expect(chunks).toBe(3);
  });
});

describe("wavSink", () => {
  it("writes a stereo 24-bit header and interleaved PCM", async () => {
    const parts: Uint8Array[] = [];
    const { header, sink } = wavSink(44_100, 3, (bytes) => void parts.push(bytes));
    const view = new DataView(header.buffer);
    const text = (at: number) => String.fromCharCode(...header.subarray(at, at + 4));
    expect([text(0), text(8), text(12), text(36)]).toEqual(["RIFF", "WAVE", "fmt ", "data"]);
    expect(view.getUint16(20, true)).toBe(1);
    expect(view.getUint16(22, true)).toBe(2);
    expect(view.getUint32(24, true)).toBe(44_100);
    expect(view.getUint32(28, true)).toBe(44_100 * 6);
    expect(view.getUint16(32, true)).toBe(6);
    expect(view.getUint16(34, true)).toBe(24);
    expect(view.getUint32(40, true)).toBe(18);
    expect(view.getUint32(4, true)).toBe(36 + 18);
    await sink(new Float32Array([0.5, -1, 0]), new Float32Array([-0.5, 1, 2]), 0);
    expect(parts).toHaveLength(1);
    const pcm = parts[0];
    expect(pcm.length).toBe(18);
    const sample = (i: number) => ((pcm[i * 3] | (pcm[i * 3 + 1] << 8) | (pcm[i * 3 + 2] << 16)) << 8) >> 8;
    expect([0, 1, 2, 3, 4, 5].map(sample)).toEqual([Math.round(0.5 * 0x7fffff), -0.5 * 0x800000, -0x800000, 0x7fffff, 0, 0x7fffff]);
  });
});
