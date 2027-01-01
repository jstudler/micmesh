// Dedicated worker: writes one channel's captured audio to the origin private
// file system (OPFS) as segment files, using synchronous access handles, so
// data lands on disk continuously and survives the page closing mid-take.
// It holds a Web Lock for the track while recording, which tells other pages
// that the track is still live (see finalizeStaleTracks).
import { crc32 } from "../store/crc32";
import {
  MANIFEST_FILE,
  SEGMENT_SECONDS,
  TRACKS_DIR,
  autoMonoChannels,
  segmentName,
  trackLockName,
  type MarkKind,
  type MarkMessage,
  type SegmentInfo,
  type StartMessage,
  type TakeMark,
  type TimingPoint,
  type TrackManifest,
  type WorkerEvent,
} from "./types";
import { toPcm24 } from "./wav";

type SyncHandle = {
  write(buffer: Uint8Array, options?: { at: number }): number;
  truncate(size: number): void;
  flush(): void;
  close(): void;
};
type SyncFileHandle = FileSystemFileHandle & { createSyncAccessHandle(): Promise<SyncHandle> };

type AudioMessage =
  | { type: "format"; channels: number; sampleRate: number; startFrame: number }
  | { type: "data"; planes: Float32Array[]; frame: number; gaps: number }
  | { type: "end"; gaps: number };

type OpenSegment = { seq: number; handle: SyncHandle; startFrame: number; frames: number; bytes: number; crc: number };

const scope = self as unknown as {
  postMessage(message: WorkerEvent): void;
  onmessage: ((event: MessageEvent<StartMessage | MarkMessage>) => void) | null;
};

const FLUSH_EVERY_MS = 2000;
const PROGRESS_EVERY_MS = 500;

const wallNow = () => performance.timeOrigin + performance.now();

async function openSync(dir: FileSystemDirectoryHandle, name: string): Promise<SyncHandle> {
  const file = (await dir.getFileHandle(name, { create: true })) as SyncFileHandle;
  return file.createSyncAccessHandle();
}

// Hold the lock until `released` settles; resolves once it is held.
function holdLock(name: string, released: Promise<unknown>): Promise<void> {
  const locks = (navigator as Navigator & { locks?: LockManager }).locks;
  if (!locks) return Promise.resolve();
  return new Promise((resolve) => {
    void locks.request(name, () => {
      resolve();
      return released;
    });
  });
}

let onMark: ((kind: MarkKind) => void) | undefined;

scope.onmessage = async (event) => {
  if (event.data.type === "mark") {
    onMark?.(event.data.kind);
    return;
  }
  if (event.data.type !== "start") return;
  const { port, base } = event.data;
  let releaseLock: () => void = () => undefined;
  try {
    await holdLock(trackLockName(base.trackId), new Promise<void>((resolve) => (releaseLock = resolve)));
    const root = await navigator.storage.getDirectory();
    const tracks = await root.getDirectoryHandle(TRACKS_DIR, { create: true });
    const dir = await tracks.getDirectoryHandle(base.trackId, { create: true });

    const timing: TimingPoint[] = [];
    const marks: TakeMark[] = [];
    const segments: SegmentInfo[] = [];
    const manifest: TrackManifest = {
      v: 1,
      ...base,
      format: "pcm-s24le",
      sampleRate: 48_000,
      channels: event.data.channels === 2 ? 2 : 1,
      segments,
      frames: 0,
      bytes: 0,
      state: "recording",
      startedAt: wallNow(),
      gaps: 0,
      timing,
      marks,
    };

    const writeManifest = async () => {
      const handle = await openSync(dir, MANIFEST_FILE);
      try {
        handle.truncate(0);
        handle.write(new TextEncoder().encode(JSON.stringify(manifest)), { at: 0 });
        handle.flush();
      } finally {
        handle.close();
      }
    };

    let segment: OpenSegment | undefined;
    let segmentFrames = SEGMENT_SECONDS * manifest.sampleRate;
    let lastFlush = wallNow();
    let lastProgress = 0;
    let nextTimingFrame = 0;
    // Highest absolute sample per channel over the take, for auto-mono.
    let peaks: number[] = [];
    // Audio messages are handled one at a time; awaits inside must not interleave.
    let chain = Promise.resolve();

    const closeSegment = async () => {
      const open = segment;
      if (!open) return;
      segment = undefined;
      open.handle.flush();
      open.handle.close();
      if (open.frames === 0) {
        await dir.removeEntry(segmentName(open.seq)).catch(() => undefined);
        return;
      }
      segments.push({ seq: open.seq, startFrame: open.startFrame, frames: open.frames, bytes: open.bytes, crc: open.crc });
      await writeManifest();
      scope.postMessage({ type: "segment", seq: open.seq });
    };

    const handle = async (data: AudioMessage) => {
      if (data.type === "format") {
        manifest.channels = data.channels;
        peaks = new Array<number>(data.channels).fill(0);
        manifest.sampleRate = data.sampleRate;
        segmentFrames = SEGMENT_SECONDS * data.sampleRate;
        await writeManifest();
      } else if (data.type === "data") {
        const now = wallNow();
        if (manifest.frames >= nextTimingFrame) {
          timing.push([manifest.frames, now]);
          nextTimingFrame = manifest.frames + manifest.sampleRate;
        }
        if (!segment) {
          const seq = segments.length;
          segment = { seq, handle: await openSync(dir, segmentName(seq)), startFrame: manifest.frames, frames: 0, bytes: 0, crc: 0 };
          segment.handle.truncate(0);
        }
        const pcm = toPcm24(data.planes);
        data.planes.forEach((plane, channel) => {
          let peak = peaks[channel] ?? 0;
          for (let i = 0; i < plane.length; i++) {
            const value = Math.abs(plane[i]);
            if (value > peak) peak = value;
          }
          peaks[channel] = peak;
        });
        segment.bytes += segment.handle.write(pcm, { at: segment.bytes });
        segment.crc = crc32(pcm, segment.crc);
        segment.frames += data.planes[0].length;
        manifest.frames += data.planes[0].length;
        manifest.bytes += pcm.length;
        manifest.gaps = data.gaps;
        if (segment.frames >= segmentFrames) {
          await closeSegment();
        } else if (now - lastFlush > FLUSH_EVERY_MS) {
          segment.handle.flush();
          lastFlush = now;
        }
        if (now - lastProgress > PROGRESS_EVERY_MS) {
          scope.postMessage({ type: "progress", frames: manifest.frames, sampleRate: manifest.sampleRate });
          lastProgress = now;
        }
      } else if (data.type === "end") {
        manifest.gaps = data.gaps;
        timing.push([manifest.frames, wallNow()]);
        await closeSegment();
        const live = autoMonoChannels(peaks);
        if (live) manifest.liveChannels = live;
        manifest.state = "complete";
        manifest.stoppedAt = wallNow();
        await writeManifest();
        scope.postMessage({ type: "done", manifest });
        releaseLock();
      }
    };

    onMark = (kind) => marks.push([manifest.frames, kind, wallNow()]);
    port.onmessage = (message: MessageEvent<AudioMessage>) => {
      chain = chain.then(() => handle(message.data)).catch((error: unknown) => {
        releaseLock();
        scope.postMessage({
          type: "error",
          message: error instanceof Error ? `Could not write to on-device storage: ${error.message}` : "Could not write to on-device storage.",
        });
      });
    };
    await writeManifest();
    scope.postMessage({ type: "started" });
  } catch (error) {
    releaseLock();
    scope.postMessage({
      type: "error",
      message:
        error instanceof Error
          ? `Could not write to on-device storage: ${error.message}`
          : "Could not write to on-device storage.",
    });
  }
};
