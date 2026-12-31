import { fft, nextPow2 } from "./fft";

// Onset-strength envelope (spectral flux of log magnitudes) at a fixed frame
// rate, independent of the source sample rate. Peaks mark note attacks,
// claps and hits: the features shared by every mic in the room.
export const ENVELOPE_RATE = 200;
const MAX_FREQ = 10_000;
const COMPRESSION = 100;

export class OnsetTracker {
  readonly size: number;
  private readonly hop: number;
  private readonly window: Float64Array;
  private readonly bins: number;
  private readonly re: Float64Array;
  private readonly im: Float64Array;
  private previous: Float64Array;
  private buffer = new Float32Array(0);
  // Absolute sample index of buffer[0].
  private bufferStart = 0;
  private total = 0;
  private frame = 0;
  private readonly out: number[] = [];

  constructor(
    readonly sampleRate: number,
    readonly rate = ENVELOPE_RATE,
  ) {
    this.size = nextPow2(Math.max(64, sampleRate / 100));
    this.hop = sampleRate / rate;
    this.window = new Float64Array(this.size);
    for (let i = 0; i < this.size; i++) this.window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * (i + 0.5)) / this.size);
    this.bins = Math.max(2, Math.min(this.size / 2, Math.floor((MAX_FREQ * this.size) / sampleRate)));
    this.re = new Float64Array(this.size);
    this.im = new Float64Array(this.size);
    this.previous = new Float64Array(this.bins);
  }

  private frameStart(k: number): number {
    return Math.round(k * this.hop) - this.size / 2;
  }

  push(samples: Float32Array) {
    const next = new Float32Array(this.buffer.length + samples.length);
    next.set(this.buffer);
    next.set(samples, this.buffer.length);
    this.buffer = next;
    this.total += samples.length;
    while (this.frameStart(this.frame) + this.size <= this.total) this.compute();
    const drop = Math.min(this.frameStart(this.frame) - this.bufferStart, this.buffer.length);
    if (drop > 0) {
      this.buffer = this.buffer.slice(drop);
      this.bufferStart += drop;
    }
  }

  // Frames whose centre lies inside the signal; the tail is zero-padded.
  finish(): Float32Array {
    const frames = Math.ceil((this.total * this.rate) / this.sampleRate);
    while (this.frame < frames) this.compute();
    return Float32Array.from(this.out);
  }

  private compute() {
    const start = this.frameStart(this.frame);
    for (let i = 0; i < this.size; i++) {
      const index = start + i - this.bufferStart;
      this.re[i] = index >= 0 && index < this.buffer.length ? this.buffer[index] * this.window[i] : 0;
      this.im[i] = 0;
    }
    fft(this.re, this.im);
    let flux = 0;
    for (let b = 1; b < this.bins; b++) {
      const magnitude = Math.log1p(COMPRESSION * Math.hypot(this.re[b], this.im[b]));
      const rise = magnitude - this.previous[b];
      if (rise > 0) flux += rise;
      this.previous[b] = magnitude;
    }
    this.out.push(this.frame === 0 ? 0 : flux);
    this.frame++;
  }
}

export function onsetEnvelope(samples: Float32Array, sampleRate: number, rate = ENVELOPE_RATE): Float32Array {
  const tracker = new OnsetTracker(sampleRate, rate);
  tracker.push(samples);
  return tracker.finish();
}

// Removes the slowly varying part (overall loudness) so correlation follows
// the onsets themselves.
export function whiten(envelope: Float32Array, radius = 50): Float32Array {
  const n = envelope.length;
  const prefix = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) prefix[i + 1] = prefix[i] + envelope[i];
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const lo = Math.max(0, i - radius);
    const hi = Math.min(n, i + radius + 1);
    out[i] = Math.max(0, envelope[i] - (prefix[hi] - prefix[lo]) / (hi - lo));
  }
  return out;
}
