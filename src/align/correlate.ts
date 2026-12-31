import { fft, nextPow2 } from "./fft";

export type Peak = {
  // Fractional lag (parabolic interpolation): track index = reference index + lag.
  lag: number;
  value: number;
  // Best value outside the main peak's neighbourhood.
  second: number;
};

// Peak and runner-up of `values` (index 0 = lagMin), ignoring -Infinity.
export function pickPeak(values: Float64Array, lagMin: number, exclusion: number): Peak | undefined {
  let best = -1;
  for (let i = 0; i < values.length; i++) if (values[i] > -Infinity && (best < 0 || values[i] > values[best])) best = i;
  if (best < 0) return undefined;
  let second = 0;
  for (let i = 0; i < values.length; i++) {
    if (Math.abs(i - best) > exclusion && values[i] > second) second = values[i];
  }
  return { lag: lagMin + best + parabolic(values, best), value: values[best], second };
}

function parabolic(values: Float64Array, i: number): number {
  if (i <= 0 || i >= values.length - 1) return 0;
  const a = values[i - 1];
  const b = values[i];
  const c = values[i + 1];
  if (!Number.isFinite(a) || !Number.isFinite(c)) return 0;
  const denominator = a - 2 * b + c;
  if (denominator >= 0) return 0;
  return Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / denominator));
}

// Normalised cross-correlation of two whole signals for lags in
// [lagMin, lagMax]: Σ ref[i]·trk[i+lag] / √(energies of the overlap).
// Lags with less than `minOverlap` samples in common are -Infinity.
export function crossCorrelate(ref: Float32Array, trk: Float32Array, lagMin: number, lagMax: number, minOverlap: number): Float64Array {
  const n = nextPow2(ref.length + trk.length);
  const rr = new Float64Array(n);
  const ri = new Float64Array(n);
  const tr = new Float64Array(n);
  const ti = new Float64Array(n);
  rr.set(ref);
  tr.set(trk);
  fft(rr, ri);
  fft(tr, ti);
  for (let k = 0; k < n; k++) {
    const re = rr[k] * tr[k] + ri[k] * ti[k];
    const im = rr[k] * ti[k] - ri[k] * tr[k];
    rr[k] = re;
    ri[k] = im;
  }
  fft(rr, ri, true);
  const refEnergy = prefixSquares(ref);
  const trkEnergy = prefixSquares(trk);
  const out = new Float64Array(lagMax - lagMin + 1);
  for (let lag = lagMin; lag <= lagMax; lag++) {
    const lo = Math.max(0, -lag);
    const hi = Math.min(ref.length, trk.length - lag);
    const index = lag - lagMin;
    if (hi - lo < minOverlap) {
      out[index] = -Infinity;
      continue;
    }
    const energy = (refEnergy[hi] - refEnergy[lo]) * (trkEnergy[hi + lag] - trkEnergy[lo + lag]);
    out[index] = energy > 0 ? rr[(lag + n) % n] / Math.sqrt(energy) : 0;
  }
  return out;
}

function prefixSquares(values: Float32Array): Float64Array {
  const prefix = new Float64Array(values.length + 1);
  for (let i = 0; i < values.length; i++) prefix[i + 1] = prefix[i] + values[i] * values[i];
  return prefix;
}

// Direct normalised correlation of ref[start, start+length) against the track
// for lags in [lagMin, lagMax]; cheap for short windows and small ranges.
export function windowCorrelate(
  ref: Float32Array,
  trk: Float32Array,
  start: number,
  length: number,
  lagMin: number,
  lagMax: number,
): Float64Array {
  let refEnergy = 0;
  for (let i = start; i < start + length; i++) refEnergy += ref[i] * ref[i];
  const out = new Float64Array(lagMax - lagMin + 1).fill(-Infinity);
  if (refEnergy <= 0) return out;
  for (let lag = lagMin; lag <= lagMax; lag++) {
    const from = start + lag;
    if (from < 0 || from + length > trk.length) continue;
    let dot = 0;
    let energy = 0;
    for (let i = 0; i < length; i++) {
      const t = trk[from + i];
      dot += ref[start + i] * t;
      energy += t * t;
    }
    out[lag - lagMin] = energy > 0 ? dot / Math.sqrt(refEnergy * energy) : 0;
  }
  return out;
}

export type GccResult = { lag: number; sharpness: number };

// Generalised cross-correlation with phase transform: whitens the cross
// spectrum so the peak is sharp regardless of each mic's colouring.
// `lag` is in samples, positive when the track is later.
export function gccPhat(ref: Float32Array, trk: Float32Array, maxLag: number): GccResult | undefined {
  const n = nextPow2(ref.length + trk.length);
  const rr = new Float64Array(n);
  const ri = new Float64Array(n);
  const tr = new Float64Array(n);
  const ti = new Float64Array(n);
  taper(ref, rr);
  taper(trk, tr);
  fft(rr, ri);
  fft(tr, ti);
  for (let k = 0; k < n; k++) {
    const re = rr[k] * tr[k] + ri[k] * ti[k];
    const im = rr[k] * ti[k] - ri[k] * tr[k];
    const magnitude = Math.hypot(re, im);
    rr[k] = magnitude > 1e-12 ? re / magnitude : 0;
    ri[k] = magnitude > 1e-12 ? im / magnitude : 0;
  }
  fft(rr, ri, true);
  const values = new Float64Array(2 * maxLag + 1);
  for (let lag = -maxLag; lag <= maxLag; lag++) values[lag + maxLag] = rr[(lag + n) % n];
  const peak = pickPeak(values, -maxLag, 0);
  if (!peak) return undefined;
  let sum = 0;
  for (const value of values) sum += Math.abs(value);
  const mean = sum / values.length;
  return { lag: peak.lag, sharpness: mean > 0 ? peak.value / mean : 0 };
}

function taper(source: Float32Array, target: Float64Array) {
  const n = source.length;
  const edge = Math.max(1, Math.floor(n / 10));
  for (let i = 0; i < n; i++) {
    const d = Math.min(i, n - 1 - i);
    target[i] = source[i] * (d < edge ? 0.5 - 0.5 * Math.cos((Math.PI * d) / edge) : 1);
  }
}
