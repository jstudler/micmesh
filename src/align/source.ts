import { directory, readFile } from "../store/opfs";
import { BYTES_PER_SAMPLE, liveChannelsOf, segmentName, type SegmentInfo, type TrackManifest, type TrackRoot } from "../rec/types";
import type { MonoSource } from "./align";

export interface PlanarSource extends MonoSource {
  readonly channels: number;
  read(start: number, count: number): Promise<Float32Array[]>;
}

// Random access to a stored track's 24-bit PCM segments. Works on the main
// thread and in workers; missing segments read as silence. Only live
// channels are exposed: an auto-mono stereo track (see
// TrackManifest.liveChannels) reads as mono from its live side.
export class OpfsTrackSource implements PlanarSource {
  readonly sampleRate: number;
  readonly frames: number;
  readonly channels: number;
  // Channels in the stored files, and which of them are read.
  private readonly stored: number;
  private readonly live: number[];
  private readonly segments: SegmentInfo[];
  private readonly files = new Map<number, Promise<File | undefined>>();

  private constructor(
    private readonly dir: FileSystemDirectoryHandle | undefined,
    manifest: TrackManifest,
  ) {
    this.sampleRate = manifest.sampleRate;
    this.stored = Math.max(1, manifest.channels | 0);
    this.live = liveChannelsOf(manifest);
    this.channels = this.live.length;
    this.segments = [...manifest.segments].sort((a, b) => a.startFrame - b.startFrame);
    this.frames = this.segments.reduce((end, segment) => Math.max(end, segment.startFrame + segment.frames), 0);
  }

  static async open(root: TrackRoot, manifest: TrackManifest): Promise<OpfsTrackSource> {
    return new OpfsTrackSource(await directory([root, manifest.trackId]), manifest);
  }

  private file(seq: number): Promise<File | undefined> {
    let file = this.files.get(seq);
    if (!file) {
      file = this.dir ? readFile(this.dir, segmentName(seq)) : Promise.resolve(undefined);
      this.files.set(seq, file);
    }
    return file;
  }

  async read(start: number, count: number): Promise<Float32Array[]> {
    const planes = Array.from({ length: this.channels }, () => new Float32Array(count));
    const end = start + count;
    const blockAlign = this.stored * BYTES_PER_SAMPLE;
    for (const segment of this.segments) {
      const from = Math.max(start, segment.startFrame);
      const to = Math.min(end, segment.startFrame + segment.frames);
      if (to <= from) continue;
      const file = await this.file(segment.seq);
      if (!file) continue;
      const byteStart = (from - segment.startFrame) * blockAlign;
      const byteEnd = Math.min(file.size, (to - segment.startFrame) * blockAlign);
      if (byteEnd <= byteStart) continue;
      const bytes = new Uint8Array(await file.slice(byteStart, byteEnd).arrayBuffer());
      const frames = Math.floor(bytes.length / blockAlign);
      for (let f = 0; f < frames; f++) {
        for (let c = 0; c < this.channels; c++) {
          const i = f * blockAlign + this.live[c] * BYTES_PER_SAMPLE;
          const value = (bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16)) << 8 >> 8;
          planes[c][from - start + f] = value / 8_388_608;
        }
      }
    }
    return planes;
  }

  // Mean of the live channels.
  async readMono(start: number, count: number): Promise<Float32Array> {
    const planes = await this.read(start, count);
    if (planes.length === 1) return planes[0];
    const mono = new Float32Array(count);
    for (const plane of planes) for (let i = 0; i < count; i++) mono[i] += plane[i] / planes.length;
    return mono;
  }
}
