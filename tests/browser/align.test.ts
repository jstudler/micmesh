import { beforeEach, describe, expect, it } from "vitest";
import { alignRequest } from "../../src/align/client";
import { gccPhat } from "../../src/align/correlate";
import { EXPORTS_DIR } from "../../src/align/protocol";
import { OpfsTrackSource } from "../../src/align/source";
import type { Mapping } from "../../src/align/model";
import { clearAll, directory, readFile } from "../../src/store/opfs";
import { TRACKS_DIR } from "../../src/rec/types";
import { maxErrorMs, performance as hits, record } from "../helpers/synth";
import { writeTrack } from "../helpers/tracks";

const SECONDS = 30;

function segments(frames: number, rate: number) {
  const sizes: number[] = [];
  for (let left = frames; left > 0; left -= rate * 10) sizes.push(Math.min(rate * 10, left));
  return sizes;
}

function decodeWav(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset);
  const rate = view.getUint32(24, true);
  const frames = view.getUint32(40, true) / 3;
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    const o = 44 + i * 3;
    out[i] = (((bytes[o] | (bytes[o + 1] << 8) | (bytes[o + 2] << 16)) << 8) >> 8) / 8_388_608;
  }
  return { rate, samples: out };
}

describe("alignment on stored tracks", () => {
  beforeEach(() => clearAll());

  it("reads PCM across segment boundaries", async () => {
    const audio = Float32Array.from({ length: 30_000 }, (_, i) => Math.sin(i / 50) * 0.5);
    const manifest = await writeTrack({ trackId: "pcm" }, [10_000, 10_000, 10_000], 8000, audio);
    const source = await OpfsTrackSource.open(TRACKS_DIR, manifest);
    expect(source.frames).toBe(30_000);
    const read = await source.readMono(9_990, 30);
    for (let i = 0; i < 30; i++) expect(read[i]).toBeCloseTo(audio[9_990 + i], 5);
    const edge = await source.readMono(29_995, 10);
    expect(edge[4]).toBeCloseTo(audio[29_999], 5);
    expect([...edge.subarray(5)]).toEqual([0, 0, 0, 0, 0]);
  });

  it("analyses in the worker and renders stems that line up", async () => {
    const performance = hits(SECONDS + 5, 4);
    const truth: Mapping = { a: -0.4, b: 1 + 50e-6 };
    const refAudio = record(performance, { sampleRate: 48_000, seconds: SECONDS, mapping: { a: 0, b: 1 }, seed: 1 });
    const trkAudio = record(performance, { sampleRate: 44_100, seconds: SECONDS - 1, mapping: truth, seed: 2, colour: 0.3, gain: 0.5 });
    const reference = { root: TRACKS_DIR, manifest: await writeTrack({ trackId: "ref", deviceId: "host" }, segments(refAudio.length, 48_000), 48_000, refAudio) };
    const track = { root: TRACKS_DIR, manifest: await writeTrack({ trackId: "trk", deviceId: "guest" }, segments(trkAudio.length, 44_100), 44_100, trkAudio) };

    const progress: number[] = [];
    const results = await alignRequest(
      { type: "analyze", reference, tracks: [track], priors: { trk: { a: -0.37, b: 1 } } },
      (fraction) => progress.push(fraction),
    );
    const auto = results.trk;
    expect(auto.source).toBe("audio");
    expect(maxErrorMs(auto, truth, SECONDS)).toBeLessThan(0.1);
    expect(progress.length).toBeGreaterThan(0);

    // Render both from 1 s to 21 s of the reference timeline.
    const rate = 48_000;
    const frames = 20 * rate;
    await alignRequest({
      type: "render",
      takeId: "take",
      tracks: [
        { ...reference, mapping: { a: 0, b: 1 }, gain: 1, file: "ref.wav" },
        { ...track, mapping: auto, gain: -1, file: "trk.wav" },
      ],
      start: 1,
      frames,
      rate,
    });
    const dir = (await directory([EXPORTS_DIR, "take"]))!;
    const ref = decodeWav(new Uint8Array(await (await readFile(dir, "ref.wav"))!.arrayBuffer()));
    const trk = decodeWav(new Uint8Array(await (await readFile(dir, "trk.wav"))!.arrayBuffer()));
    expect(ref.samples.length).toBe(frames);
    expect(trk.samples.length).toBe(frames);
    expect(trk.rate).toBe(rate);

    // Polarity was inverted: undo it, then the stems should match within a sample everywhere.
    for (const at of [2, 10, 18]) {
      const from = at * rate;
      const result = gccPhat(ref.samples.subarray(from, from + rate), trk.samples.subarray(from, from + rate).map((v) => -v), 480)!;
      // Within 0.1 ms everywhere: the render adds no error of its own.
      expect(Math.abs(result.lag)).toBeLessThan(5);
    }
  });
});
