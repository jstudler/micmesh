// Shared between the main thread and the recorder worker.
//
// Each channel of each take is one track: a directory holding ~10 s segment
// files of raw little-endian 24-bit PCM (interleaved when stereo) and a
// manifest. Segments are closed and listed in the manifest before they are
// uploaded, so a crash loses at most the open segment's last few seconds.

export type TimingPoint = [frame: number, wallMs: number];

export type MarkKind = "mic-lost" | "mic-back" | "mic-muted" | "mic-unmuted";

export type TakeMark = [frame: number, kind: MarkKind, wallMs: number];

export type SegmentInfo = { seq: number; startFrame: number; frames: number; bytes: number; crc: number };

// "interrupted": the page closed mid-take; the track ends at the last data on disk.
export type TrackState = "recording" | "complete" | "interrupted";

export type TrackManifest = {
  v: 1;
  // Unique per recorded channel; names the track directory.
  trackId: string;
  sessionCode?: string;
  // Shared by every track of the same take, on every device.
  takeId: string;
  takeName: string;
  deviceId: string;
  deviceName: string;
  channelId: string;
  channelName: string;
  inputLabel?: string;
  format: "pcm-s24le";
  sampleRate: number;
  trackSampleRate?: number;
  channels: number;
  segments: SegmentInfo[];
  frames: number;
  bytes: number;
  state: TrackState;
  startedAt: number;
  stoppedAt?: number;
  // Skipped render quanta (dropouts) counted by the capture worklet.
  gaps: number;
  // Wall clock (performance.timeOrigin + now) roughly every second, for drift analysis.
  timing: TimingPoint[];
  // Mic interruptions; the track holds silence between "mic-lost" and "mic-back".
  marks: TakeMark[];
  userAgent: string;
  // Set on the recording device once the host has verified the complete track.
  confirmedAt?: number;
};

export type TrackBase = Pick<
  TrackManifest,
  | "trackId"
  | "sessionCode"
  | "takeId"
  | "takeName"
  | "deviceId"
  | "deviceName"
  | "channelId"
  | "channelName"
  | "inputLabel"
  | "trackSampleRate"
  | "userAgent"
>;

export type StartMessage = { type: "start"; port: MessagePort; base: TrackBase };

export type MarkMessage = { type: "mark"; kind: MarkKind };

export type WorkerEvent =
  | { type: "started" }
  | { type: "progress"; frames: number; sampleRate: number }
  | { type: "segment"; seq: number }
  | { type: "done"; manifest: TrackManifest }
  | { type: "error"; message: string };

// Own recordings, and tracks received from guests (host only).
export type TrackRoot = "tracks" | "inbox";
export const TRACKS_DIR: TrackRoot = "tracks";
export const INBOX_DIR: TrackRoot = "inbox";
export const MANIFEST_FILE = "manifest.json";
export const SEGMENT_SECONDS = 10;
export const WAV_HEADER_BYTES = 44;
export const BYTES_PER_SAMPLE = 3;

export function segmentName(seq: number): string {
  return `${String(seq).padStart(6, "0")}.pcm`;
}

export function trackLockName(trackId: string): string {
  return `micmesh-track-${trackId}`;
}
