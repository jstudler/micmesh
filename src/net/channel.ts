import type { InputDevice, MicStatus } from "../mic/useMicrophone";

// A guest's microphone state as shown (and controlled) on the host.
export type MicInfo = {
  status: MicStatus;
  sampleRate?: number;
  channels?: number;
  deviceId?: string;
  devices: InputDevice[];
  // Audio is suspended until someone taps the guest's screen.
  blocked?: boolean;
  muted?: boolean;
  message?: string;
  // The guest is recording, so it ignores mic changes.
  locked?: boolean;
};

// Messages on the host <-> guest data channels.
export type ChannelMessage =
  | { t: "ping"; id: number; t0: number }
  | { t: "pong"; id: number; t0: number; tg: number }
  | ({ t: "info" } & MicInfo)
  // Peak levels per channel (linear 0..1), sent ~16×/s on the lossy channel.
  | { t: "lv"; p: number[] }
  | { t: "mic"; action: "select"; deviceId: string }
  | { t: "mic"; action: "on" | "off" }
  | { t: "rec"; action: "start"; takeId: string; name: string }
  | { t: "rec"; action: "stop"; takeId: string }
  | {
      t: "rec-state";
      state: "recording" | "stopped" | "error";
      takeId?: string;
      frames?: number;
      sampleRate?: number;
      message?: string;
    };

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
