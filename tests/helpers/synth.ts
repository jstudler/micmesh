import type { MonoSource } from "../../src/align/align";
import type { Mapping } from "../../src/align/model";

// Deterministic PRNG so failures reproduce.
export function rng(seed: number) {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 2 ** 32;
  };
}

type Burst = { at: number; partials: [freq: number, phase: number, amp: number][]; decay: number };

// A "performance": irregular decaying multi-partial hits, like plucked notes
// or percussion, so onsets are shared but nothing repeats exactly.
export function performance(seconds: number, seed: number, rate = 2.5): Burst[] {
  const random = rng(seed);
  const bursts: Burst[] = [];
  for (let t = random() * 0.3; t < seconds; t += (0.3 + random() * 1.4) / rate) {
    const partials: Burst["partials"] = [];
    const root = 80 + random() * 900;
    for (let k = 1; k <= 4; k++) partials.push([root * k * (1 + (random() - 0.5) * 0.01), random() * 2 * Math.PI, (0.5 / k) * (0.5 + random())]);
    bursts.push({ at: t, partials, decay: 0.05 + random() * 0.25 });
  }
  return bursts;
}

// Records `bursts` on a device whose clock maps reference second r to track
// second a + b·r, with its own noise and a one-pole "mic" colouring.
export function record(
  bursts: Burst[],
  { sampleRate, seconds, mapping, noise = 0.003, seed = 1, colour = 0, gain = 1 }: {
    sampleRate: number;
    seconds: number;
    mapping: Mapping;
    noise?: number;
    seed?: number;
    colour?: number;
    gain?: number;
  },
): Float32Array {
  const frames = Math.round(seconds * sampleRate);
  const out = new Float32Array(frames);
  for (const burst of bursts) {
    // Track time when the burst starts.
    const start = mapping.a + mapping.b * burst.at;
    const length = burst.decay * 6;
    const from = Math.max(0, Math.ceil(start * sampleRate));
    const to = Math.min(frames, Math.floor((start + length * mapping.b) * sampleRate));
    for (let n = from; n < to; n++) {
      const t = (n / sampleRate - mapping.a) / mapping.b - burst.at;
      if (t < 0) continue;
      const env = Math.exp(-t / burst.decay) * Math.min(1, t / 0.002);
      let value = 0;
      for (const [freq, phase, amp] of burst.partials) value += amp * Math.sin(2 * Math.PI * freq * t + phase);
      out[n] += 0.3 * env * value * gain;
    }
  }
  const random = rng(seed);
  let state = 0;
  for (let n = 0; n < frames; n++) {
    const value = out[n] + noise * (random() * 2 - 1);
    state = colour ? state + (1 - colour) * (value - state) : value;
    out[n] = state;
  }
  return out;
}

export class MemorySource implements MonoSource {
  readonly frames: number;
  constructor(
    readonly samples: Float32Array,
    readonly sampleRate: number,
  ) {
    this.frames = samples.length;
  }

  async readMono(start: number, count: number): Promise<Float32Array> {
    const out = new Float32Array(count);
    const from = Math.max(0, start);
    const to = Math.min(this.frames, start + count);
    if (to > from) out.set(this.samples.subarray(from, to), from - start);
    return out;
  }
}

// Largest timeline error over [0, seconds] between two mappings, in ms.
export function maxErrorMs(estimate: Mapping, truth: Mapping, seconds: number): number {
  const at = (r: number) => Math.abs(estimate.a + estimate.b * r - (truth.a + truth.b * r));
  return Math.max(at(0), at(seconds)) * 1000;
}
