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
  // Interface inputs (0-based) the recorded channels came from.
  inputs?: number[];
  // Auto-mono: set when one side of a stereo track stayed silent (below
  // DEAD_CHANNEL_PEAK) for the whole take while the other had signal. The
  // file stays stereo; analysis and aligned export use only these channels.
  liveChannels?: number[];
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
  | "inputs"
  | "userAgent"
>;

// `channels`: the layout the capture worklet will report, so the first manifest already has it.
export type StartMessage = { type: "start"; port: MessagePort; base: TrackBase; channels?: 1 | 2 };

// −80 dBFS: a channel whose peak never exceeds this is treated as unconnected.
export const DEAD_CHANNEL_PEAK = 1e-4;

// Channels to keep when exactly one side of a stereo take is dead, else undefined.
export function autoMonoChannels(peaks: readonly number[]): number[] | undefined {
  if (peaks.length !== 2) return undefined;
  const live = peaks.flatMap((peak, channel) => (peak > DEAD_CHANNEL_PEAK ? [channel] : []));
  return live.length === 1 ? live : undefined;
}

// The channels downstream should use (validated, since manifests come from peers).
export function liveChannelsOf(manifest: Pick<TrackManifest, "channels" | "liveChannels">): number[] {
  const all = Array.from({ length: Math.max(1, manifest.channels | 0) }, (_, channel) => channel);
  const live = manifest.liveChannels;
  if (!Array.isArray(live) || !live.length || live.length >= all.length) return all;
  if (!live.every((channel, i) => Number.isInteger(channel) && channel >= 0 && channel < all.length && (i === 0 || channel > live[i - 1]))) {
    return all;
  }
  return [...live];
}

// "mono", "stereo" or "auto-mono (L only)".
export function channelLayoutText(manifest: Pick<TrackManifest, "channels" | "liveChannels">): string {
  if (manifest.channels !== 2) return "mono";
  const live = liveChannelsOf(manifest);
  return live.length === 1 ? `auto-mono (${live[0] === 0 ? "L" : "R"} only)` : "stereo";
}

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
