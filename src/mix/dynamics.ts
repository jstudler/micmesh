import type { FloatArray } from "./biquad";
import type { CompressorParams, SaturatorParams } from "./params";

const KNEE_DB = 6;
const DB_PER_NEPER = 20 / Math.LN10;
const FLOOR = 1e-9;

const timeCoef = (ms: number, sampleRate: number) => Math.exp(-1000 / (ms * sampleRate));

// Static curve: gain change in dB (≤ 0) for an input level in dB, soft knee.
export function compressorCurve(levelDb: number, thresholdDb: number, ratio: number): number {
  const over = levelDb - thresholdDb;
  const slope = 1 / ratio - 1;
  if (over <= -KNEE_DB / 2) return 0;
  if (over >= KNEE_DB / 2) return slope * over;
  const k = over + KNEE_DB / 2;
  return (slope * k * k) / (2 * KNEE_DB);
}

// Feed-forward, log domain: a peak detector (instant attack, release-time decay)
// feeds the static curve, whose gain is smoothed in dB with attack/release.
// With two channels the detector takes the louder one so the image stays put.
export class Compressor {
  private threshold = -18;
  private ratio = 3;
  private makeup = 1;
  private attack = 0;
  private release = 0;
  private envelope = 0;
  private gainDb = 0;

  constructor(private readonly sampleRate: number) {}

  setParams(p: CompressorParams) {
    this.threshold = p.thresholdDb;
    this.ratio = p.ratio;
    this.makeup = Math.pow(10, p.makeupDb / 20);
    this.attack = timeCoef(p.attackMs, this.sampleRate);
    this.release = timeCoef(p.releaseMs, this.sampleRate);
  }

  reset() {
    this.envelope = 0;
    this.gainDb = 0;
  }

  // Current gain reduction in dB (≤ 0), for metering.
  get reductionDb() {
    return this.gainDb;
  }

  process(left: FloatArray, right: FloatArray | null, offset: number, count: number) {
    const { threshold, ratio, makeup, attack, release } = this;
    let envelope = this.envelope;
    let gainDb = this.gainDb;
    const end = offset + count;
    for (let i = offset; i < end; i++) {
      const l = left[i];
      const r = right ? right[i] : 0;
      const peak = Math.max(Math.abs(l), Math.abs(r));
      envelope = peak > envelope ? peak : peak + release * (envelope - peak);
      const target = compressorCurve(DB_PER_NEPER * Math.log(envelope + FLOOR), threshold, ratio);
      gainDb = target + (target < gainDb ? attack : release) * (gainDb - target);
      const g = makeup * Math.exp(gainDb / DB_PER_NEPER);
      left[i] = l * g;
      if (right) right[i] = r * g;
    }
    // Recover from NaN/Infinity input instead of staying stuck.
    this.envelope = envelope < Infinity ? envelope : 0;
    this.gainDb = gainDb > -Infinity && gainDb <= 0 ? gainDb : 0;
  }
}

// tanh soft clip; dividing by sqrt(drive) keeps loudness roughly level:
// quiet signals gain half the drive in dB, full-scale ones lose as much.
export class Saturator {
  private drive = 1;
  private out = 1;
  private wet = 1;

  setParams(p: SaturatorParams) {
    this.drive = Math.pow(10, p.driveDb / 20);
    this.out = 1 / Math.sqrt(this.drive);
    this.wet = p.mix;
  }

  process(buffer: FloatArray, offset: number, count: number) {
    const { drive, out, wet } = this;
    const dry = 1 - wet;
    const end = offset + count;
    for (let i = offset; i < end; i++) {
      const x = buffer[i];
      buffer[i] = dry * x + wet * out * Math.tanh(drive * x);
    }
  }
}
