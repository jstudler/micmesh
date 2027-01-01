import type { EqBand } from "./params";

export type FilterType = "lowpass" | "highpass" | "lowshelf" | "highshelf" | "peaking" | "notch";
export type Coefficients = { b0: number; b1: number; b2: number; a1: number; a2: number };
export type FloatArray = Float32Array | Float64Array;

// Below this the filter state is flushed to zero, avoiding denormal slowdowns.
const DENORMAL = 1e-20;
// Qs of the four 2nd-order sections of an 8th-order Butterworth: 1 / (2 cos((2k - 1)π / 16)).
export const BUTTERWORTH8_Q = [1, 3, 5, 7].map((k) => 1 / (2 * Math.cos((k * Math.PI) / 16)));

// RBJ Audio-EQ-Cookbook, normalised so a0 = 1. Shelves take Q like the cookbook's Q form.
export function cookbook(type: FilterType, freq: number, q: number, gainDb: number, sampleRate: number): Coefficients {
  const w0 = (2 * Math.PI * Math.min(freq, sampleRate * 0.4999)) / sampleRate;
  const cos = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  const A = Math.pow(10, gainDb / 40);
  let b0: number, b1: number, b2: number, a0: number, a1: number, a2: number;
  switch (type) {
    case "lowpass":
      b1 = 1 - cos;
      b0 = b2 = b1 / 2;
      a0 = 1 + alpha;
      a1 = -2 * cos;
      a2 = 1 - alpha;
      break;
    case "highpass":
      b1 = -(1 + cos);
      b0 = b2 = (1 + cos) / 2;
      a0 = 1 + alpha;
      a1 = -2 * cos;
      a2 = 1 - alpha;
      break;
    case "peaking":
      b0 = 1 + alpha * A;
      b1 = -2 * cos;
      b2 = 1 - alpha * A;
      a0 = 1 + alpha / A;
      a1 = -2 * cos;
      a2 = 1 - alpha / A;
      break;
    case "notch":
      b0 = b2 = 1;
      b1 = -2 * cos;
      a0 = 1 + alpha;
      a1 = -2 * cos;
      a2 = 1 - alpha;
      break;
    case "lowshelf": {
      const s = 2 * Math.sqrt(A) * alpha;
      b0 = A * (A + 1 - (A - 1) * cos + s);
      b1 = 2 * A * (A - 1 - (A + 1) * cos);
      b2 = A * (A + 1 - (A - 1) * cos - s);
      a0 = A + 1 + (A - 1) * cos + s;
      a1 = -2 * (A - 1 + (A + 1) * cos);
      a2 = A + 1 + (A - 1) * cos - s;
      break;
    }
    case "highshelf": {
      const s = 2 * Math.sqrt(A) * alpha;
      b0 = A * (A + 1 + (A - 1) * cos + s);
      b1 = -2 * A * (A - 1 + (A + 1) * cos);
      b2 = A * (A + 1 + (A - 1) * cos - s);
      a0 = A + 1 - (A - 1) * cos + s;
      a1 = 2 * (A - 1 - (A + 1) * cos);
      a2 = A + 1 - (A - 1) * cos - s;
      break;
    }
  }
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
}

export function bandSections(band: EqBand, sampleRate: number): Coefficients[] {
  if (!band.on) return [];
  const { freq, q, gainDb } = band;
  const cut = (type: FilterType) => BUTTERWORTH8_Q.map((bq) => cookbook(type, freq, bq, 0, sampleRate));
  switch (band.type) {
    case "lowcut48":
      return cut("highpass");
    case "highcut48":
      return cut("lowpass");
    case "lowcut12":
      return [cookbook("highpass", freq, q, 0, sampleRate)];
    case "highcut12":
      return [cookbook("lowpass", freq, q, 0, sampleRate)];
    case "lowshelf":
      return [cookbook("lowshelf", freq, q, gainDb, sampleRate)];
    case "highshelf":
      return [cookbook("highshelf", freq, q, gainDb, sampleRate)];
    case "bell":
      return gainDb === 0 ? [] : [cookbook("peaking", freq, q, gainDb, sampleRate)];
    case "notch":
      return [cookbook("notch", freq, q, 0, sampleRate)];
  }
}

export function magnitudeDb(sections: readonly Coefficients[], freq: number, sampleRate: number): number {
  const w = (2 * Math.PI * freq) / sampleRate;
  const c1 = Math.cos(w);
  const s1 = Math.sin(w);
  const c2 = Math.cos(2 * w);
  const s2 = Math.sin(2 * w);
  let db = 0;
  for (const { b0, b1, b2, a1, a2 } of sections) {
    const nr = b0 + b1 * c1 + b2 * c2;
    const ni = b1 * s1 + b2 * s2;
    const dr = 1 + a1 * c1 + a2 * c2;
    const di = a1 * s1 + a2 * s2;
    db += 10 * Math.log10((nr * nr + ni * ni) / (dr * dr + di * di));
  }
  return db;
}

// Transposed direct form II with independent state per channel.
export class Biquad {
  private b0 = 1;
  private b1 = 0;
  private b2 = 0;
  private a1 = 0;
  private a2 = 0;
  private readonly z1: Float64Array;
  private readonly z2: Float64Array;

  constructor(channels = 2) {
    this.z1 = new Float64Array(channels);
    this.z2 = new Float64Array(channels);
  }

  setCoefficients(c: Coefficients) {
    this.b0 = c.b0;
    this.b1 = c.b1;
    this.b2 = c.b2;
    this.a1 = c.a1;
    this.a2 = c.a2;
  }

  reset() {
    this.z1.fill(0);
    this.z2.fill(0);
  }

  process(buffer: FloatArray, offset: number, count: number, channel = 0) {
    const { b0, b1, b2, a1, a2 } = this;
    let z1 = this.z1[channel];
    let z2 = this.z2[channel];
    const end = offset + count;
    for (let i = offset; i < end; i++) {
      const x = buffer[i];
      const y = b0 * x + z1;
      z1 = b1 * x - a1 * y + z2;
      z2 = b2 * x - a2 * y;
      buffer[i] = y;
    }
    if (!(Math.abs(z1) > DENORMAL)) z1 = 0;
    if (!(Math.abs(z2) > DENORMAL)) z2 = 0;
    this.z1[channel] = z1;
    this.z2[channel] = z2;
  }
}
