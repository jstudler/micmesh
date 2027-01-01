import type { ChannelCommand, DeviceInputs } from "../audio/channels";

export type RecState = {
  state: "recording" | "stopped" | "error";
  takeId?: string;
  frames?: number;
  sampleRate?: number;
  // Number of channels being recorded.
  tracks?: number;
  message?: string;
};

// What the host knows about one track it is collecting (reply to "have?").
export type HaveReply = {
  t: "have";
  trackId: string;
  // Segment file name → size held.
  files: Record<string, number>;
  // Segment count and state of the manifest the host holds, if any.
  segments?: number;
  state?: string;
  complete: boolean;
};

// Messages on the host <-> guest data channels.
export type ChannelMessage =
  // Each side proves its key over the link transcript (see shared/identity.ts).
  | { t: "hello"; key: string; sig: string }
  // Host → guest: whether the host let this device in.
  | { t: "approval"; state: "pending" | "accepted" | "declined" }
  | { t: "ping"; id: number; t0: number }
  | { t: "pong"; id: number; t0: number; tg: number }
  // The guest's channels and inputs.
  | ({ t: "info" } & DeviceInputs)
  // Peak levels per channel id (linear 0..1), sent ~16×/s on the lossy channel.
  | { t: "lv"; c: Record<string, number[]> }
  // Host → guest: change a channel, or the device name.
  | { t: "ch"; cmd: ChannelCommand }
  | { t: "rename"; name: string }
  // `resume`: the device (re)joined while this take runs; it starts a new part if it isn't recording it.
  | { t: "rec"; action: "start"; takeId: string; name: string; resume?: boolean }
  | { t: "rec"; action: "stop"; takeId: string }
  | ({ t: "rec-state" } & RecState)
  // Upload: guest asks what the host has, sends files on the binary channel,
  // and the host acknowledges each verified file.
  | { t: "have?"; trackId: string }
  | HaveReply
  | { t: "got"; trackId: string; name: string; ok: boolean; complete?: boolean; error?: string };

export function isChannelMessage(value: unknown): value is ChannelMessage {
  return typeof value === "object" && value !== null && typeof (value as { t?: unknown }).t === "string";
}

// High-resolution wall clock in milliseconds. Comparable across devices only
// after subtracting the estimated clock offset.
export function nowMs(): number {
  return performance.timeOrigin + performance.now();
}

export type ClockEstimate = { rttMs: number; offsetMs: number; jitterMs: number; samples: number };

const WINDOW = 30;

// NTP-style estimate: the sample with the smallest round trip has the least
// queueing asymmetry, so its midpoint gives the best clock offset.
export class ClockEstimator {
  private samples: { rtt: number; offset: number }[] = [];

  add(t0: number, tg: number, t1: number) {
    const rtt = t1 - t0;
    if (rtt < 0) return;
    this.samples.push({ rtt, offset: tg - (t0 + t1) / 2 });
    if (this.samples.length > WINDOW) this.samples.shift();
  }

  estimate(): ClockEstimate | undefined {
    if (!this.samples.length) return undefined;
    const rtts = this.samples.map((sample) => sample.rtt).sort((a, b) => a - b);
    const best = this.samples.reduce((a, b) => (b.rtt < a.rtt ? b : a));
    const median = rtts[Math.floor(rtts.length / 2)];
    return {
      rttMs: median,
      offsetMs: best.offset,
      jitterMs: rtts[Math.floor(rtts.length * 0.9)] - rtts[0],
      samples: this.samples.length,
    };
  }

  reset() {
    this.samples = [];
  }
}
