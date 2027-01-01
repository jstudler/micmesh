import { BYTES_PER_SAMPLE, type TrackManifest } from "../rec/types";
import { MAX_FILE_BYTES } from "./frames";

// Bounds for manifests from guests: 48 hours of 10-second segments, one timing
// point a second, and short text fields.
export const MAX_SEGMENTS = 17_280;
export const MAX_TIMING_POINTS = 200_000;
export const MAX_MARKS = 10_000;
export const MAX_TEXT = 256;
export const MAX_USER_AGENT = 1024;
const TEXT_FIELDS = ["takeId", "takeName", "deviceId", "deviceName", "channelId", "channelName"] as const;
const OPTIONAL_TEXT = ["sessionCode", "inputLabel"] as const;

const isCount = (value: unknown, max = Number.MAX_SAFE_INTEGER): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max;

// Checks the fields the host relies on to store, verify, read and export a
// guest's track. Returns the problem, or undefined when the manifest is usable.
export function manifestProblem(value: unknown, trackId: string): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "Bad manifest.";
  const manifest = value as Partial<TrackManifest>;
  if (manifest.v !== 1 || manifest.trackId !== trackId) return "Bad manifest.";
  const { channels, sampleRate, segments, liveChannels, inputs } = manifest;
  if (channels !== 1 && channels !== 2) return "Unsupported channel count.";
  if (!isCount(sampleRate, 768_000) || sampleRate < 8_000) return "Unsupported sample rate.";
  if (!Array.isArray(segments) || segments.length > MAX_SEGMENTS) return "Bad segment list.";
  for (const field of TEXT_FIELDS) {
    const text = manifest[field];
    if (typeof text !== "string" || text.length > MAX_TEXT) return "Bad manifest.";
  }
  for (const field of OPTIONAL_TEXT) {
    const text = manifest[field];
    if (text !== undefined && (typeof text !== "string" || text.length > MAX_TEXT)) return "Bad manifest.";
  }
  const { userAgent } = manifest;
  if (userAgent !== undefined && (typeof userAgent !== "string" || userAgent.length > MAX_USER_AGENT)) return "Bad manifest.";
  // Older recordings may lack these lists.
  const { timing, marks } = manifest;
  if (timing !== undefined && (!Array.isArray(timing) || timing.length > MAX_TIMING_POINTS)) return "Bad timing list.";
  if (marks !== undefined && (!Array.isArray(marks) || marks.length > MAX_MARKS)) return "Bad mark list.";
  const blockAlign = channels * BYTES_PER_SAMPLE;
  for (const [index, segment] of segments.entries()) {
    if (typeof segment !== "object" || segment === null) return "Bad segment list.";
    const { seq, frames, bytes, startFrame } = segment;
    if (seq !== index || !isCount(frames) || !isCount(startFrame) || bytes !== frames * blockAlign || bytes > MAX_FILE_BYTES) {
      return "Bad segment list.";
    }
  }
  if (liveChannels !== undefined) {
    const sorted =
      Array.isArray(liveChannels) &&
      liveChannels.every((channel, i) => isCount(channel, channels - 1) && (i === 0 || channel > liveChannels[i - 1]));
    if (!sorted || !liveChannels.length || liveChannels.length >= channels) return "Bad live channel list.";
  }
  if (inputs !== undefined && (!Array.isArray(inputs) || inputs.length > channels || !inputs.every((input) => isCount(input, 63)))) {
    return "Bad input list.";
  }
  return undefined;
}
