import workletUrl from "./capture.worklet.ts?worker&url";
import RecorderWorker from "./recorder.worker.ts?worker";
import { resumeWithin } from "../mic/useMicrophone";
import { TAKES_DIR, type MarkKind, type MarkMessage, type StartMessage, type TakeMeta, type WorkerEvent } from "./types";

const loadedContexts = new WeakSet<BaseAudioContext>();

async function ensureWorklet(context: AudioContext) {
  if (loadedContexts.has(context)) return;
  await context.audioWorklet.addModule(workletUrl);
  loadedContexts.add(context);
}

export type RecordingOptions = {
  context: AudioContext;
  // The mic hook's input bus; it stays connected while the mic is swapped or recovered.
  input: AudioNode;
  trackSampleRate?: number;
  takeId: string;
  name: string;
  deviceLabel: string;
  micLabel?: string;
  onProgress: (frames: number, sampleRate: number) => void;
};

export type ActiveRecording = {
  takeId: string;
  mark: (kind: MarkKind) => void;
  stop: () => Promise<TakeMeta>;
};

export function isRecordingSupported(): boolean {
  return (
    typeof AudioWorkletNode !== "undefined" &&
    typeof Worker !== "undefined" &&
    typeof navigator.storage?.getDirectory === "function"
  );
}

export async function startRecording(options: RecordingOptions): Promise<ActiveRecording> {
  const { context, input } = options;
  if (!isRecordingSupported()) throw new Error("This browser cannot record to on-device storage.");
  await ensureWorklet(context);
  if (!(await resumeWithin(context))) {
    throw new Error("Audio is paused on this device. Tap its screen, then record again.");
  }

  const worker = new RecorderWorker();
  const pipe = new MessageChannel();
  let finish: ((meta: TakeMeta) => void) | undefined;
  let fail: ((error: Error) => void) | undefined;

  const started = new Promise<void>((resolve, reject) => {
    worker.onmessage = (event: MessageEvent<WorkerEvent>) => {
      const message = event.data;
      if (message.type === "started") resolve();
      else if (message.type === "progress") options.onProgress(message.frames, message.sampleRate);
      else if (message.type === "done") finish?.(message.meta);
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
    meta: {
      takeId: options.takeId,
      fileId: `${options.takeId}.${crypto.randomUUID().slice(0, 8)}`,
      name: options.name,
      deviceLabel: options.deviceLabel,
      micLabel: options.micLabel,
      trackSampleRate: options.trackSampleRate,
      userAgent: navigator.userAgent,
    },
  };
  worker.postMessage(start, [pipe.port2]);
  try {
    await started;
  } catch (error) {
    worker.terminate();
    throw error;
  }

  // "max" lets the node take the source's real channel count (mono or stereo).
  const node = new AudioWorkletNode(context, "micmesh-capture", {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [1],
    channelCountMode: "max",
  });
  const silent = context.createGain();
  silent.gain.value = 0;
  input.connect(node).connect(silent).connect(context.destination);
  node.port.postMessage({ type: "port", port: pipe.port1 }, [pipe.port1]);

  let stopping: Promise<TakeMeta> | undefined;
  return {
    takeId: options.takeId,
    mark: (kind) => worker.postMessage({ type: "mark", kind } satisfies MarkMessage),
    stop: () => {
      stopping ??= new Promise<TakeMeta>((resolve, reject) => {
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
      });
      return stopping;
    },
  };
}

async function takesDir(): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(TAKES_DIR, { create: true });
}

type IterableDir = FileSystemDirectoryHandle & {
  values(): AsyncIterable<FileSystemHandle>;
};

export async function listTakes(): Promise<TakeMeta[]> {
  if (!isRecordingSupported()) return [];
  const dir = (await takesDir()) as IterableDir;
  const takes: TakeMeta[] = [];
  for await (const entry of dir.values()) {
    if (entry.kind !== "file" || !entry.name.endsWith(".json")) continue;
    try {
      const file = await (entry as FileSystemFileHandle).getFile();
      const meta = JSON.parse(await file.text()) as TakeMeta;
      takes.push({ ...meta, fileId: meta.fileId ?? entry.name.slice(0, -".json".length) });
    } catch {
      // Skip unreadable metadata.
    }
  }
  return takes.sort((a, b) => b.startedAt - a.startedAt);
}

export async function takeFile(fileId: string): Promise<File> {
  const dir = await takesDir();
  return (await dir.getFileHandle(`${fileId}.wav`)).getFile();
}

export async function deleteTake(fileId: string): Promise<void> {
  const dir = await takesDir();
  for (const name of [`${fileId}.wav`, `${fileId}.json`]) {
    await dir.removeEntry(name).catch(() => undefined);
  }
}

export async function downloadTake(take: TakeMeta): Promise<void> {
  const file = await takeFile(take.fileId);
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${take.name} - ${take.deviceLabel}.wav`.replace(/[\\/:*?"<>|]/g, "_");
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
