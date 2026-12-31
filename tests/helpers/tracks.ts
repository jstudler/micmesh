import { saveManifest } from "../../src/rec/recorder";
import { TRACKS_DIR, segmentName, type TrackManifest } from "../../src/rec/types";
import { toPcm24 } from "../../src/rec/wav";
import { crc32 } from "../../src/store/crc32";
import { writeFile } from "../../src/store/writer";
import { makeManifest } from "./manifest";

// A sine of `frequency` Hz, so every sample is predictable.
export function sine(frames: number, sampleRate: number, frequency = 440, startFrame = 0): Float32Array {
  const data = new Float32Array(frames);
  for (let i = 0; i < frames; i++) data[i] = 0.5 * Math.sin((2 * Math.PI * frequency * (startFrame + i)) / sampleRate);
  return data;
}

// Writes a finished mono track to tracks/ as the recorder would.
export async function writeTrack(
  overrides: Partial<TrackManifest>,
  segmentFrames: number[],
  sampleRate = 8000,
  audio?: Float32Array,
) {
  const base = makeManifest({ sampleRate, ...overrides }, segmentFrames);
  for (const segment of base.segments) {
    const plane = audio ? audio.slice(segment.startFrame, segment.startFrame + segment.frames) : sine(segment.frames, sampleRate, 440, segment.startFrame);
    const pcm = toPcm24([plane]);
    segment.crc = crc32(pcm);
    await writeFile([TRACKS_DIR, base.trackId, segmentName(segment.seq)], pcm);
  }
  await saveManifest(TRACKS_DIR, base);
  return base;
}

export async function until<T>(check: () => T | undefined | null | false | Promise<T | undefined | null | false>, timeoutMs = 10_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error("Timed out waiting for condition.");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
