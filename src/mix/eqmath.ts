import { fft } from "../align/fft";
import { LIMITS } from "./params";

// Pure geometry and stepping for the interactive EQ display.

export const DISPLAY_DB = 18;
const PAD = 6;
export const SPECTRUM_FLOOR_DB = -96;

export const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

export const freqToX = (freq: number, width: number, fmin: number, fmax: number) => (Math.log(freq / fmin) / Math.log(fmax / fmin)) * width;
export const xToFreq = (x: number, width: number, fmin: number, fmax: number) => clamp(fmin * Math.pow(fmax / fmin, x / width), fmin, fmax);

export const dbToY = (db: number, height: number) => height / 2 - (clamp(db, -DISPLAY_DB, DISPLAY_DB) / DISPLAY_DB) * (height / 2 - PAD);
// Unclamped (apart from a finite margin), for lines that may leave the plot and get clipped.
export const dbToYOpen = (db: number, height: number) => {
  const y = height / 2 - (db / DISPLAY_DB) * (height / 2 - PAD);
  return Number.isNaN(y) ? height / 2 : clamp(y, -height, 2 * height);
};
export const yToDb = (y: number, height: number) => ((height / 2 - y) / (height / 2 - PAD)) * DISPLAY_DB;

// Q moves in sixth-octave-like ratios: six steps double it.
export const stepQ = (q: number, steps: number) => clamp(q * Math.pow(2, steps / 6), LIMITS.q[0], LIMITS.q[1]);
export const stepFreq = (freq: number, semitones: number, fmax: number = LIMITS.freq[1]) =>
  clamp(freq * Math.pow(2, semitones / 12), LIMITS.freq[0], Math.min(LIMITS.freq[1], fmax));
export const clampGain = (db: number) => Math.round(clamp(db, LIMITS.eqGainDb[0], LIMITS.eqGainDb[1]) * 10) / 10;

// Wheel notches, positive = up/away; trackpads give fractional notches. Capped so one event never jumps far.
export function wheelSteps(deltaY: number, deltaMode: number): number {
  const pixels = deltaMode === 1 ? deltaY * 33 : deltaMode === 2 ? deltaY * 400 : deltaY;
  return clamp(-pixels / 100, -3, 3);
}

// Index of the nearest point within radius, or -1.
export function nearestPoint(points: readonly ({ x: number; y: number } | undefined)[], x: number, y: number, radius: number): number {
  let best = -1;
  let bestDistance = radius * radius;
  points.forEach((point, index) => {
    if (!point) return;
    const d = (point.x - x) ** 2 + (point.y - y) ** 2;
    if (d <= bestDistance) {
      best = index;
      bestDistance = d;
    }
  });
  return best;
}

// Hann-windowed magnitude spectrum (dBFS, a full-scale sine reads ≈ 0) reduced to log-spaced display columns:
// each column takes the strongest bin it covers, or the nearest bin when narrower than one.
export function spectrumColumns(samples: Float32Array, rate: number, columns: number, fmin: number, fmax: number): Float32Array {
  const n = samples.length;
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  let windowSum = 0;
  for (let i = 0; i < n; i++) {
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
    windowSum += w;
    re[i] = samples[i] * w;
  }
  fft(re, im);
  const half = n / 2;
  const power = new Float64Array(half + 1);
  const scale = 2 / windowSum;
  for (let k = 0; k <= half; k++) power[k] = (re[k] ** 2 + im[k] ** 2) * scale * scale;
  const out = new Float32Array(columns);
  const binHz = rate / n;
  for (let c = 0; c < columns; c++) {
    const lo = (fmin * Math.pow(fmax / fmin, c / columns)) / binHz;
    const hi = (fmin * Math.pow(fmax / fmin, (c + 1) / columns)) / binHz;
    let p = 0;
    const first = Math.max(1, Math.ceil(lo));
    const last = Math.min(half, Math.floor(hi));
    if (last >= first) for (let k = first; k <= last; k++) p = Math.max(p, power[k]);
    else p = power[clamp(Math.round((lo + hi) / 2), 1, half)];
    out[c] = Math.max(SPECTRUM_FLOOR_DB, 10 * Math.log10(p + 1e-20));
  }
  return out;
}
