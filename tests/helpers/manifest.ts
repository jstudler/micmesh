import type { SegmentInfo, TrackManifest } from "../../src/rec/types";

// A plausible track manifest; segments of `segmentFrames` mono frames each.
export function makeManifest(overrides: Partial<TrackManifest> = {}, segmentFrames: number[] = []): TrackManifest {
  let startFrame = 0;
  const segments: SegmentInfo[] = segmentFrames.map((frames, seq) => {
    const segment = { seq, startFrame, frames, bytes: frames * 3, crc: seq };
    startFrame += frames;
    return segment;
  });
  return {
    v: 1,
    trackId: "take-1.abcdef12.ch1.xyz123",
    sessionCode: "ABCDEF",
    takeId: "take-1",
    takeName: "Take 1",
    deviceId: "host",
    deviceName: "Mac",
    channelId: "ch1",
    channelName: "Mic 1",
    format: "pcm-s24le",
    sampleRate: 48_000,
    channels: 1,
    segments,
    frames: startFrame,
    bytes: startFrame * 3,
    state: "complete",
    startedAt: 1_000,
    stoppedAt: 2_000,
    gaps: 0,
    timing: [],
    marks: [],
    userAgent: "test",
    ...overrides,
  };
}
