import { crossCorrelate, gccPhat, pickPeak, windowCorrelate, type Peak } from "./correlate";
import { leastSquares, median, theilSen } from "./fit";
import type { AutoAlignment, Mapping } from "./model";
import { ENVELOPE_RATE, OnsetTracker, whiten } from "./onset";
import { SincKernel } from "./resample";

// A track's audio, mono, read by frame range. Frames outside [0, frames) are silence.
export interface MonoSource {
  readonly sampleRate: number;
  readonly frames: number;
  readMono(start: number, count: number): Promise<Float32Array>;
}

export type AlignOptions = {
  // Search half-width around the clock estimate, seconds.
  priorRange?: number;
  onProgress?: (fraction: number) => void;
};

const F = ENVELOPE_RATE;
const READ_CHUNK = 1 << 18;
// Accept thresholds for an envelope window match.
const MIN_WINDOW_SCORE = 0.25;
const MIN_PEAK_RATIO = 1.25;
const INLIER_SECONDS = 0.004;
const MIN_DRIFT_SPAN = 10;
// Largest standard error of a fitted drift that is still trusted.
const MAX_DRIFT_ERROR = 5e-6;
const MAX_DRIFT = 1e-3;
const EXCERPT_SECONDS = 0.5;
const GCC_MAX_LAG_SECONDS = 0.015;
const MIN_GCC_SHARPNESS = 8;

export async function envelopeOf(source: MonoSource, onProgress?: (fraction: number) => void): Promise<Float32Array> {
  const tracker = new OnsetTracker(source.sampleRate);
  for (let start = 0; start < source.frames; start += READ_CHUNK) {
    tracker.push(await source.readMono(start, Math.min(READ_CHUNK, source.frames - start)));
    onProgress?.(Math.min(1, (start + READ_CHUNK) / source.frames));
  }
  return tracker.finish();
}

type Match = { r: number; s: number; score: number; refined: boolean };

const ratio = (peak: Peak) => (peak.second > 0 ? peak.value / peak.second : Infinity);

// Track seconds of the coarse match, assuming no drift near rc.
function coarseMatch(
  ref: Float32Array,
  trk: Float32Array,
  prior: Mapping | undefined,
  priorRange: number,
): { lag: number; centre: number; confident: boolean; outsidePrior: boolean } | undefined {
  // A chunk of at most two minutes keeps drift from smearing the peak.
  const length = Math.min(ref.length, 120 * F);
  const from = Math.max(0, Math.floor((ref.length - length) / 2));
  const chunk = ref.subarray(from, from + length);
  const centre = (from + length / 2) / F;
  const minOverlap = Math.min(length, trk.length, 5 * F) >> 1;
  const lagMin = -from - length + minOverlap;
  const lagMax = trk.length - from - minOverlap;
  if (lagMax < lagMin) return undefined;
  const values = crossCorrelate(chunk, trk, lagMin + from, lagMax + from, minOverlap);
  const exclusion = Math.round(0.05 * F);
  const global = pickPeak(values, lagMin, exclusion);
  if (!global) return undefined;
  if (prior) {
    const expected = (prior.a + (prior.b - 1) * centre) * F;
    const lo = Math.max(lagMin, Math.floor(expected - priorRange * F));
    const hi = Math.min(lagMax, Math.ceil(expected + priorRange * F));
    if (hi >= lo) {
      const near = pickPeak(values.subarray(lo - lagMin, hi - lagMin + 1), lo, exclusion);
      // Prefer the match near the clock estimate unless a far one is clearly stronger.
      if (near && near.value > 0 && (ratio(near) >= MIN_PEAK_RATIO || near.value >= global.value * 0.8)) {
        return { lag: near.lag, centre, confident: ratio(near) >= MIN_PEAK_RATIO, outsidePrior: false };
      }
    }
  }
  return { lag: global.lag, centre, confident: ratio(global) >= MIN_PEAK_RATIO, outsidePrior: Boolean(prior) };
}

// Track excerpt resampled onto the reference rate, starting at track second s0.
async function trackExcerpt(source: MonoSource, s0: number, count: number, rate: number): Promise<Float32Array> {
  const step = source.sampleRate / rate;
  const kernel = kernels(step);
  const startPos = s0 * source.sampleRate;
  const [from, to] = kernel.span(startPos, step, count);
  const src = await source.readMono(from, to - from);
  const out = new Float32Array(count);
  kernel.render(src, from, startPos, step, out);
  return out;
}

const kernelCache = new Map<number, SincKernel>();
function kernels(step: number): SincKernel {
  const key = Math.max(1, Math.round(step * 1000) / 1000);
  let kernel = kernelCache.get(key);
  if (!kernel) {
    kernel = new SincKernel(key, 8);
    kernelCache.set(key, kernel);
  }
  return kernel;
}

async function refine(ref: MonoSource, trk: MonoSource, refEnv: Float32Array, window: { start: number; length: number }, r: number, s: number) {
  // The strongest onset in the window anchors the excerpt.
  let peak = window.start;
  for (let i = window.start; i < window.start + window.length; i++) if (refEnv[i] > refEnv[peak]) peak = i;
  const rp = peak / F;
  const sp = rp + (s - r);
  const rate = ref.sampleRate;
  const count = Math.round(EXCERPT_SECONDS * rate);
  const refStart = Math.round(rp * rate) - (count >> 1);
  const refAudio = await ref.readMono(refStart, count);
  const trkAudio = await trackExcerpt(trk, sp - (rp - refStart / rate), count, rate);
  const result = gccPhat(refAudio, trkAudio, Math.round(GCC_MAX_LAG_SECONDS * rate));
  if (!result || result.sharpness < MIN_GCC_SHARPNESS) return undefined;
  return { r: rp, s: sp + result.lag / rate };
}

// Places `trk` on the reference timeline: s = a + b·r in seconds.
export async function alignTrack(
  ref: { source: MonoSource; envelope: Float32Array },
  trk: { source: MonoSource; envelope: Float32Array },
  prior: Mapping | undefined,
  options: AlignOptions = {},
): Promise<AutoAlignment> {
  const metadataDriftPpm = prior ? (prior.b - 1) * 1e6 : undefined;
  const fallback = (warning: string, windows = 0): AutoAlignment =>
    prior
      ? { ...prior, source: "metadata", confidence: 0, matches: 0, windows, metadataDriftPpm, warning }
      : { a: 0, b: 1, source: "none", confidence: 0, matches: 0, windows, warning };

  const refEnv = whiten(ref.envelope);
  const trkEnv = whiten(trk.envelope);
  const coarse = coarseMatch(refEnv, trkEnv, prior, options.priorRange ?? 0.5);
  if (!coarse || !coarse.confident) return fallback("No clear shared sound with the reference track.");

  const slope = prior && Math.abs(prior.b - 1) < MAX_DRIFT ? prior.b : 1;
  const base = coarse.lag / F - (slope - 1) * coarse.centre;
  const duration = refEnv.length / F;
  const windowSeconds = Math.min(20, Math.max(4, duration / 6));
  const length = Math.round(windowSeconds * F);
  const stepFrames = Math.max(1, length >> 1);
  const radius = Math.round(0.15 * F);

  const starts: number[] = [];
  for (let start = 0; start + length <= refEnv.length; start += stepFrames) starts.push(start);
  if (!starts.length && refEnv.length > F) starts.push(0);

  const matches: Match[] = [];
  // Envelope-level estimate of every accepted window, for the confidence score.
  const windowMatches: { r: number; s: number }[] = [];
  let windows = 0;
  for (const [index, start] of starts.entries()) {
    options.onProgress?.(index / starts.length);
    const windowLength = Math.min(length, refEnv.length - start);
    let energy = 0;
    for (let i = start; i < start + windowLength; i++) energy += refEnv[i];
    if (energy < 1e-6) continue;
    const centre = (start + windowLength / 2) / F;
    const expected = Math.round((base + (slope - 1) * centre) * F);
    const values = windowCorrelate(refEnv, trkEnv, start, windowLength, expected - radius, expected + radius);
    if (!values.some(Number.isFinite)) continue;
    windows++;
    const peak = pickPeak(values, expected - radius, Math.round(0.05 * F));
    if (!peak || peak.value < MIN_WINDOW_SCORE || ratio(peak) < MIN_PEAK_RATIO) continue;
    const r = centre;
    const s = centre + peak.lag / F;
    windowMatches.push({ r, s });
    const refined = await refine(ref.source, trk.source, refEnv, { start, length: windowLength }, r, s);
    // Overlapping windows often anchor on the same onset; keep it once.
    if (refined && Math.abs(refined.s - refined.r - (s - r)) < 2 / F) {
      if (!matches.some((match) => match.refined && Math.abs(match.r - refined.r) < 1 / F)) matches.push({ ...refined, score: peak.value, refined: true });
    } else matches.push({ r, s, score: peak.value, refined: false });
  }
  options.onProgress?.(1);
  if (!matches.length) return fallback("No clear shared sound with the reference track.", windows);

  // Refined matches are far more precise; use only them when there are enough.
  const precise = matches.filter((match) => match.refined);
  const used = precise.length >= Math.max(2, matches.length / 3) ? precise : matches;
  const rs = used.map((match) => match.r);
  const ss = used.map((match) => match.s);
  const span = Math.max(...rs) - Math.min(...rs);

  let b = slope;
  if (span >= MIN_DRIFT_SPAN) {
    const fitted = theilSen(rs, ss, MIN_DRIFT_SPAN / 3);
    if (fitted !== undefined && Math.abs(fitted - 1) < MAX_DRIFT) b = fitted;
  }
  let a = median(ss.map((s, i) => s - b * rs[i]));
  const tolerance = used === precise ? INLIER_SECONDS : 2.5 / F;
  const inliers = used.filter((match) => Math.abs(match.s - (a + b * match.r)) < tolerance);
  let fitted = false;
  if (span >= MIN_DRIFT_SPAN && inliers.length >= 3) {
    const xs = inliers.map((m) => m.r);
    const ys = inliers.map((m) => m.s);
    const fit = leastSquares(xs, ys);
    if (fit && Math.abs(fit.b - 1) < MAX_DRIFT && slopeError(xs, ys, fit) < MAX_DRIFT_ERROR) {
      ({ a, b } = fit);
      fitted = true;
    }
  }
  if (!fitted) {
    b = slope;
    if (inliers.length) a = inliers.reduce((sum, m) => sum + m.s - b * m.r, 0) / inliers.length;
  }
  const residuals = inliers.map((m) => m.s - (a + b * m.r));
  const residualMs = residuals.length ? Math.sqrt(residuals.reduce((sum, v) => sum + v * v, 0) / residuals.length) * 1000 : undefined;
  const agreeing = windowMatches.filter((m) => Math.abs(m.s - (a + b * m.r)) < 2.5 / F).length;
  const confidence = windows ? agreeing / windows : 0;
  const audioDriftPpm = fitted ? (b - 1) * 1e6 : undefined;

  const warnings: string[] = [];
  if (coarse.outsidePrior) warnings.push("Audio match is far from the clock estimate.");
  if (audioDriftPpm !== undefined && metadataDriftPpm !== undefined && Math.abs(audioDriftPpm - metadataDriftPpm) > 20) {
    warnings.push("Drift from audio and from clock timing disagree.");
  }
  if (inliers.length < 2 && windows > 2) warnings.push("Few matching passages; check by ear.");

  return {
    a,
    b,
    source: "audio",
    confidence,
    matches: inliers.length,
    windows,
    residualMs,
    audioDriftPpm,
    metadataDriftPpm,
    warning: warnings.length ? warnings.join(" ") : undefined,
  };
}

function slopeError(xs: number[], ys: number[], fit: Mapping): number {
  const n = xs.length;
  if (n < 3) return Infinity;
  const mean = xs.reduce((sum, x) => sum + x, 0) / n;
  let sxx = 0;
  let sse = 0;
  for (let i = 0; i < n; i++) {
    sxx += (xs[i] - mean) ** 2;
    sse += (ys[i] - fit.a - fit.b * xs[i]) ** 2;
  }
  return sxx > 0 ? Math.sqrt(sse / (n - 2) / sxx) : Infinity;
}
