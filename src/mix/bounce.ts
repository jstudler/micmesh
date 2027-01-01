import { toPcm24, wavHeader } from "../rec/wav";
import { MixEngine, type TrackInput } from "./engine";
import type { MixSettings } from "./params";

export type BounceTrack = TrackInput & { render(offset: number, count: number): Promise<Float32Array[]>; lastReadSamples?: number };

export type BounceSink = (left: Float32Array, right: Float32Array, offset: number) => void | Promise<void>;

export type BounceOptions = {
  tracks: BounceTrack[];
  settings: MixSettings;
  frames: number;
  rate: number;
  chunk?: number;
  signal?: AbortSignal;
  onProgress?: (fraction: number) => void;
};

export type BounceStats = { frames: number; chunks: number; maxBufferedSamples: number };

export const BOUNCE_CHUNK = 16_384;
const ENGINE_BLOCK = 1024;

// Streams the whole timeline through a fresh MixEngine chunk by chunk. Only one
// chunk per track is ever alive, so memory does not grow with the take length.
export async function bounceMix(options: BounceOptions, sink: BounceSink): Promise<BounceStats> {
  const { tracks, settings, frames, rate, signal, onProgress } = options;
  const chunk = Math.max(1, Math.floor(options.chunk ?? BOUNCE_CHUNK));
  const engine = new MixEngine(rate, ENGINE_BLOCK);
  engine.setSettings(settings, tracks);
  const stats: BounceStats = { frames: 0, chunks: 0, maxBufferedSamples: 0 };
  for (let offset = 0; offset < frames; offset += chunk) {
    signal?.throwIfAborted();
    const count = Math.min(chunk, frames - offset);
    const inputs = await Promise.all(tracks.map((track) => track.render(offset, count)));
    signal?.throwIfAborted();
    const left = new Float32Array(count);
    const right = new Float32Array(count);
    engine.process(inputs, count, left, right);
    const buffered =
      inputs.reduce((sum, planes) => sum + planes.reduce((s, p) => s + p.length, 0), 0) +
      tracks.reduce((sum, track) => sum + (track.lastReadSamples ?? 0), 0) +
      2 * count;
    stats.maxBufferedSamples = Math.max(stats.maxBufferedSamples, buffered);
    await sink(left, right, offset);
    stats.frames += count;
    stats.chunks++;
    onProgress?.((offset + count) / frames);
  }
  return stats;
}

// Stereo 24-bit WAV: header first, then interleaved PCM per chunk.
export function wavSink(
  rate: number,
  frames: number,
  write: (bytes: Uint8Array) => void | Promise<void>,
): { header: Uint8Array; sink: BounceSink } {
  return { header: wavHeader(rate, 2, frames), sink: (left, right) => write(toPcm24([left, right])) };
}
