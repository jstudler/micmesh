// Shared between the main thread and the recorder worker.

export type TimingPoint = [frame: number, wallMs: number];

export type TakeMeta = {
  // Shared by all devices recording the same take.
  takeId: string;
  // Unique per device; names the local files (tabs on one origin share storage).
  fileId: string;
  name: string;
  deviceLabel: string;
  micLabel?: string;
  sampleRate: number;
  trackSampleRate?: number;
  channels: number;
  frames: number;
  bytes: number;
  startedAt: number;
  stoppedAt: number;
  gaps: number;
  // Wall clock (performance.timeOrigin + now) roughly every second, for drift analysis.
  timing: TimingPoint[];
  // Mic interruptions; the file holds silence between "mic-lost" and "mic-back".
  marks?: TakeMark[];
  userAgent: string;
};

export type StartMessage = {
  type: "start";
  port: MessagePort;
  meta: Pick<TakeMeta, "takeId" | "fileId" | "name" | "deviceLabel" | "micLabel" | "trackSampleRate" | "userAgent">;
};

export type MarkKind = "mic-lost" | "mic-back" | "mic-muted" | "mic-unmuted";

export type TakeMark = [frame: number, kind: MarkKind, wallMs: number];

export type MarkMessage = { type: "mark"; kind: MarkKind };

export type WorkerEvent =
  | { type: "started" }
  | { type: "progress"; frames: number; sampleRate: number }
  | { type: "done"; meta: TakeMeta }
  | { type: "error"; message: string };

export const TAKES_DIR = "takes";
export const WAV_HEADER_BYTES = 44;
export const BYTES_PER_SAMPLE = 3;
