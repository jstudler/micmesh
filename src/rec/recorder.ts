import workletUrl from "./capture.worklet.ts?worker&url";
import RecorderWorker from "./recorder.worker.ts?worker";
import { resumeWithin } from "../audio/context";
import { crc32 } from "../store/crc32";
import { directory, entries, isStorageSupported, readFile, removePath } from "../store/opfs";
import { writeFile } from "../store/writer";
import {
  BYTES_PER_SAMPLE,
  MANIFEST_FILE,
  TRACKS_DIR,
  segmentName,
  trackLockName,
  type MarkKind,
  type MarkMessage,
  type SegmentInfo,
  type StartMessage,
  type TrackBase,
  type TrackManifest,
  type TrackRoot,
  type WorkerEvent,
} from "./types";
import { wavHeader } from "./wav";

const loadedContexts = new WeakSet<BaseAudioContext>();
// Tracks recorded by this page; used when the Web Locks API is unavailable.
const activeTracks = new Set<string>();

async function ensureWorklet(context: AudioContext) {
  if (loadedContexts.has(context)) return;
  await context.audioWorklet.addModule(workletUrl);
  loadedContexts.add(context);
}

export type RecordingOptions = {
  context: AudioContext;
  // The channel's input bus; it stays connected while the mic is swapped or recovered.
  input: AudioNode;
  // Track layout; the bus can drop to one silent channel while the mic recovers.
  channels?: 1 | 2;
  base: Omit<TrackBase, "userAgent">;
  onProgress: (frames: number, sampleRate: number) => void;
  onSegment: (trackId: string, seq: number) => void;
};

export type ActiveRecording = {
  trackId: string;
  channelId: string;
  mark: (kind: MarkKind) => void;
  stop: () => Promise<TrackManifest>;
};

export function isRecordingSupported(): boolean {
  return typeof AudioWorkletNode !== "undefined" && isStorageSupported();
}

export async function startRecording(options: RecordingOptions): Promise<ActiveRecording> {
  const { context, input, base } = options;
  if (!isRecordingSupported()) throw new Error("This browser cannot record to on-device storage.");
  await ensureWorklet(context);
  if (!(await resumeWithin(context))) {
    throw new Error("Audio is paused on this device. Tap its screen, then record again.");
  }

  const worker = new RecorderWorker();
  const pipe = new MessageChannel();
  let finish: ((manifest: TrackManifest) => void) | undefined;
  let fail: ((error: Error) => void) | undefined;

  const started = new Promise<void>((resolve, reject) => {
    worker.onmessage = (event: MessageEvent<WorkerEvent>) => {
      const message = event.data;
      if (message.type === "started") resolve();
      else if (message.type === "progress") options.onProgress(message.frames, message.sampleRate);
      else if (message.type === "segment") options.onSegment(base.trackId, message.seq);
      else if (message.type === "done") finish?.(message.manifest);
      else if (message.type === "error") {
        const error = new Error(message.message);
        reject(error);
        fail?.(error);
      }
    };
    worker.onerror = (event) => {
      const error = new Error(event.message || "Recorder worker failed.");
      reject(error);
      fail?.(error);
    };
  });

  const start: StartMessage = {
    type: "start",
    port: pipe.port2,
    base: { ...base, userAgent: navigator.userAgent },
    channels: options.channels,
  };
  worker.postMessage(start, [pipe.port2]);
  try {
    await started;
  } catch (error) {
    worker.terminate();
    throw error;
  }
  activeTracks.add(base.trackId);

  // "max" lets the node take the bus's channel count (mono or stereo).
  const node = new AudioWorkletNode(context, "micmesh-capture", {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [1],
    channelCountMode: "max",
    channelInterpretation: "discrete",
    processorOptions: { channels: options.channels },
  });
  const silent = context.createGain();
  silent.gain.value = 0;
  input.connect(node).connect(silent).connect(context.destination);
  node.port.postMessage({ type: "port", port: pipe.port1 }, [pipe.port1]);

  let stopping: Promise<TrackManifest> | undefined;
  return {
    trackId: base.trackId,
    channelId: base.channelId,
    mark: (kind) => worker.postMessage({ type: "mark", kind } satisfies MarkMessage),
    stop: () => {
      stopping ??= new Promise<TrackManifest>((resolve, reject) => {
        finish = resolve;
        fail = reject;
        node.port.postMessage({ type: "stop" });
      }).finally(() => {
        try {
          input.disconnect(node);
        } catch {
          // Already gone with its context.
        }
        node.disconnect();
        silent.disconnect();
        worker.terminate();
        activeTracks.delete(base.trackId);
      });
      return stopping;
    },
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// The recorder rewrites the manifest every segment; a read can hit its lock
// or a half-written file, so retry briefly.
export async function readManifest(root: TrackRoot, trackId: string): Promise<TrackManifest | undefined> {
  const dir = await directory([root, trackId]);
  if (!dir) return undefined;
  let lastError: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const file = await readFile(dir, MANIFEST_FILE);
      if (!file) return undefined;
      const manifest = JSON.parse(await file.text()) as TrackManifest;
      if (manifest.v === 1 && manifest.trackId === trackId) return manifest;
      return undefined;
    } catch (error) {
      lastError = error;
      await sleep(100 * (attempt + 1));
    }
  }
  // A manifest that stays unreadable as JSON is damaged; anything else is a storage failure.
  if (lastError instanceof SyntaxError) return undefined;
  throw lastError;
}

export async function listTracks(root: TrackRoot): Promise<TrackManifest[]> {
  if (!isStorageSupported()) return [];
  const dir = await directory([root]);
  if (!dir) return [];
  const tracks: TrackManifest[] = [];
  for (const entry of await entries(dir)) {
    if (entry.kind !== "directory") continue;
    const manifest = await readManifest(root, entry.name);
    if (manifest) tracks.push(manifest);
  }
  return tracks.sort((a, b) => b.startedAt - a.startedAt || a.trackId.localeCompare(b.trackId));
}

export function saveManifest(root: TrackRoot, manifest: TrackManifest): Promise<void> {
  return writeFile([root, manifest.trackId, MANIFEST_FILE], JSON.stringify(manifest));
}

export function deleteTrack(root: TrackRoot, trackId: string): Promise<void> {
  return removePath([root, trackId]);
}

async function isLive(trackId: string): Promise<boolean> {
  if (activeTracks.has(trackId)) return true;
  const locks = (navigator as Navigator & { locks?: LockManager }).locks;
  if (!locks) return false;
  return locks.request(trackLockName(trackId), { ifAvailable: true }, (lock) => lock === null);
}

// A track still marked "recording" with no live recorder was cut off by a
// reload or crash. Close it at the last whole frame on disk.
export async function finalizeStaleTracks(): Promise<TrackManifest[]> {
  const finalized: TrackManifest[] = [];
  for (const manifest of await listTracks(TRACKS_DIR)) {
    if (manifest.state !== "recording" || (await isLive(manifest.trackId))) continue;
    const dir = await directory([TRACKS_DIR, manifest.trackId]);
    if (!dir) continue;
    const blockAlign = manifest.channels * BYTES_PER_SAMPLE;
    const segments: SegmentInfo[] = [...manifest.segments];
    let startFrame = segments.reduce((sum, segment) => sum + segment.frames, 0);
    for (let seq = segments.length; ; seq++) {
      const file = await readFile(dir, segmentName(seq));
      if (!file) break;
      const bytes = file.size - (file.size % blockAlign);
      if (bytes === 0) break;
      const data = new Uint8Array(await file.slice(0, bytes).arrayBuffer());
      const frames = bytes / blockAlign;
      segments.push({ seq, startFrame, frames, bytes, crc: crc32(data) });
      startFrame += frames;
    }
    const last = manifest.timing[manifest.timing.length - 1];
    const next: TrackManifest = {
      ...manifest,
      segments,
      frames: startFrame,
      bytes: segments.reduce((sum, segment) => sum + segment.bytes, 0),
      state: "interrupted",
      stoppedAt: last ? last[1] : manifest.startedAt,
    };
    await saveManifest(TRACKS_DIR, next);
    finalized.push(next);
  }
  return finalized;
}

// A WAV file assembled lazily from the segment files (nothing is loaded into
// memory). Missing segments become silence so the timeline stays intact.
export async function trackWav(root: TrackRoot, manifest: TrackManifest): Promise<Blob> {
  const dir = await directory([root, manifest.trackId]);
  const parts: BlobPart[] = [];
  let frames = 0;
  for (const segment of manifest.segments) {
    const file = dir ? await readFile(dir, segmentName(segment.seq)) : undefined;
    parts.push(file && file.size >= segment.bytes ? file.slice(0, segment.bytes) : new Uint8Array(segment.bytes));
    frames += segment.frames;
  }
  return new Blob([wavHeader(manifest.sampleRate, manifest.channels, frames) as BlobPart, ...parts], { type: "audio/wav" });
}

export function safeFileName(name: string): string {
  return name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim() || "untitled";
}

export function trackFileName(manifest: TrackManifest): string {
  return safeFileName(`${manifest.takeName} - ${manifest.deviceName} - ${manifest.channelName}.wav`);
}

export function downloadBlob(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
