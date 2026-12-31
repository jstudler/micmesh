import type { TimingPoint } from "../rec/types";
import { leastSquares } from "./fit";
import type { Mapping } from "./model";

export type ClockSnapshot = { offsetMs: number; rttMs: number };

export type TrackTiming = {
  sampleRate: number;
  timing: TimingPoint[];
  // Device clock minus host clock, measured at take start and stop.
  clockAtStart?: ClockSnapshot;
  clockAtStop?: ClockSnapshot;
  // Host clock times of the two measurements.
  takeStartedAt?: number;
  takeStoppedAt?: number;
};

// Host-clock milliseconds of frame f: alpha + beta · f.
export type HostClockLine = { alpha: number; beta: number };

// Timing points are taken when the recorder receives audio, so they are only
// ever late: fit the slope over all points, then lay the line along their
// lower edge.
export function deviceClockLine(timing: TimingPoint[], sampleRate: number): HostClockLine | undefined {
  if (!timing.length) return undefined;
  let points = timing;
  let beta = 1000 / sampleRate;
  // Refit on the earliest half of the points a few times: converges on the
  // lower edge, where delivery delay was smallest.
  for (let round = 0; round < 4 && points.length >= 2; round++) {
    const fit = leastSquares(points.map(([f]) => f), points.map(([, ms]) => ms));
    if (!fit || fit.b <= 0) break;
    beta = fit.b;
    const residuals = points.map(([f, ms]) => ms - fit.a - fit.b * f);
    const cut = [...residuals].sort((x, y) => x - y)[Math.floor(residuals.length / 2)];
    const lower = points.filter((_, i) => residuals[i] <= cut);
    if (lower.length < 8) break;
    points = lower;
  }
  let alpha = Infinity;
  for (const [frame, ms] of timing) alpha = Math.min(alpha, ms - beta * frame);
  return { alpha, beta };
}

// Converts the device line to host time with the clock offset interpolated
// between the take's start and stop measurements.
export function hostClockLine(track: TrackTiming): HostClockLine | undefined {
  const device = deviceClockLine(track.timing, track.sampleRate);
  if (!device) return undefined;
  const start = track.clockAtStart;
  const stop = track.clockAtStop;
  if (!start && !stop) return device;
  const o1 = (start ?? stop)!.offsetMs;
  const o2 = (stop ?? start)!.offsetMs;
  const t1 = track.takeStartedAt;
  const t2 = track.takeStoppedAt;
  // offset(d) = o1 + g·(d − t1) with d in device time ≈ host time.
  const g = start && stop && t1 !== undefined && t2 !== undefined && t2 > t1 ? (o2 - o1) / (t2 - t1) : 0;
  const anchor = t1 ?? 0;
  // host = d − offset(d) = d·(1 − g) − o1 + g·anchor
  return { alpha: device.alpha * (1 - g) - o1 + g * anchor, beta: device.beta * (1 - g) };
}

// Track seconds as a function of reference seconds from the two clock lines.
export function metadataMapping(reference: TrackTiming, track: TrackTiming): Mapping | undefined {
  const ref = hostClockLine(reference);
  const trk = hostClockLine(track);
  if (!ref || !trk) return undefined;
  const refPerSecond = ref.beta * reference.sampleRate;
  const trkPerSecond = trk.beta * track.sampleRate;
  return { a: (ref.alpha - trk.alpha) / trkPerSecond, b: refPerSecond / trkPerSecond };
}

export type TakeClocks = {
  startedAt?: number;
  stoppedAt?: number;
  devices: Record<string, { clockAtStart?: ClockSnapshot; clockAtStop?: ClockSnapshot }>;
};

export function trackTiming(
  manifest: { deviceId: string; sampleRate: number; timing: TimingPoint[] },
  take: TakeClocks | undefined,
): TrackTiming {
  const device = take?.devices[manifest.deviceId];
  return {
    sampleRate: manifest.sampleRate,
    timing: manifest.timing,
    clockAtStart: device?.clockAtStart,
    clockAtStop: device?.clockAtStop,
    takeStartedAt: take?.startedAt,
    takeStoppedAt: take?.stoppedAt,
  };
}
