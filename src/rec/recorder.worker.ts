// Dedicated worker: writes captured audio to the origin private file system
// (OPFS) with a synchronous access handle, so data lands on disk continuously
// and survives the page being closed mid-take (header sizes are patched on stop).
import { TAKES_DIR, WAV_HEADER_BYTES, type MarkKind, type MarkMessage, type StartMessage, type TakeMark, type TakeMeta, type TimingPoint, type WorkerEvent } from "./types";
import { toPcm24, wavHeader } from "./wav";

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

const scope = self as unknown as {
  postMessage(message: WorkerEvent): void;
  onmessage: ((event: MessageEvent<StartMessage | MarkMessage>) => void) | null;
};

const FLUSH_EVERY_MS = 5000;
const PROGRESS_EVERY_MS = 500;

const wallNow = () => performance.timeOrigin + performance.now();

async function openSync(dir: FileSystemDirectoryHandle, name: string): Promise<SyncHandle> {
  const file = (await dir.getFileHandle(name, { create: true })) as SyncFileHandle;
  return file.createSyncAccessHandle();
}

let onMark: ((kind: MarkKind) => void) | undefined;

scope.onmessage = async (event) => {
  if (event.data.type === "mark") {
    onMark?.(event.data.kind);
    return;
  }
  if (event.data.type !== "start") return;
  const { port, meta: base } = event.data;
  try {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle(TAKES_DIR, { create: true });
    const wav = await openSync(dir, `${base.fileId}.wav`);
    wav.truncate(0);

    let channels = 1;
    let sampleRate = 48_000;
    let frames = 0;
    let gaps = 0;
    let offset = WAV_HEADER_BYTES;
    let lastFlush = wallNow();
    let lastProgress = 0;
    let nextTimingFrame = 0;
    const timing: TimingPoint[] = [];
    const marks: TakeMark[] = [];
    onMark = (kind) => marks.push([frames, kind, wallNow()]);
    const startedAt = wallNow();

    wav.write(wavHeader(sampleRate, channels, 0), { at: 0 });
    scope.postMessage({ type: "started" });

    port.onmessage = async (message: MessageEvent<AudioMessage>) => {
      const data = message.data;
      if (data.type === "format") {
        channels = data.channels;
        sampleRate = data.sampleRate;
        wav.write(wavHeader(sampleRate, channels, 0), { at: 0 });
      } else if (data.type === "data") {
        const now = wallNow();
        if (frames >= nextTimingFrame) {
          timing.push([frames, now]);
          nextTimingFrame = frames + sampleRate;
        }
        offset += wav.write(toPcm24(data.planes), { at: offset });
        frames += data.planes[0].length;
        gaps = data.gaps;
        if (now - lastFlush > FLUSH_EVERY_MS) {
          // Keeps the header roughly current so a crashed take stays playable.
          wav.write(wavHeader(sampleRate, channels, frames), { at: 0 });
          wav.flush();
          lastFlush = now;
        }
        if (now - lastProgress > PROGRESS_EVERY_MS) {
          scope.postMessage({ type: "progress", frames, sampleRate });
          lastProgress = now;
        }
      } else if (data.type === "end") {
        gaps = data.gaps;
        timing.push([frames, wallNow()]);
        wav.write(wavHeader(sampleRate, channels, frames), { at: 0 });
        wav.flush();
        wav.close();
        const meta: TakeMeta = {
          ...base,
          sampleRate,
          channels,
          frames,
          bytes: offset,
          startedAt,
          stoppedAt: wallNow(),
          gaps,
          timing,
          marks,
        };
        const json = await openSync(dir, `${base.fileId}.json`);
        json.truncate(0);
        json.write(new TextEncoder().encode(JSON.stringify(meta)), { at: 0 });
        json.flush();
        json.close();
        scope.postMessage({ type: "done", meta });
      }
    };
  } catch (error) {
    scope.postMessage({
      type: "error",
      message:
        error instanceof Error
          ? `Could not write to on-device storage: ${error.message}`
          : "Could not write to on-device storage.",
    });
  }
};
