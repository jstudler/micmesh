import { Biquad, bandSections } from "./biquad";
import { Compressor, Saturator } from "./dynamics";
import { EQ_BANDS, dbToGain, defaultTrackMix, faderGain, type EqType, type MixSettings } from "./params";

export type TrackInput = { id: string; channels: 1 | 2 };
export type Meters = { tracks: Record<string, number>; master: number };

const RAMP_SECONDS = 0.01;
const MAX_SECTIONS = 4;
// Samples of the tapped track kept for the spectrum display (power of two).
export const TAP_SIZE = 2048;

// Linear ramp to the latest target, sample-accurate regardless of block size.
class Ramp {
  value = 0;
  private target = 0;
  private step = 0;
  private left = 0;

  constructor(private readonly length: number) {}

  set(target: number, immediate: boolean) {
    if (immediate) {
      this.value = this.target = target;
      this.left = 0;
    } else if (target !== this.target) {
      this.target = target;
      this.left = this.length;
      this.step = (target - this.value) / this.length;
    }
  }

  get silent() {
    return this.left === 0 && this.value === 0;
  }

  fill(dst: Float64Array, n: number) {
    let i = 0;
    for (; i < n && this.left > 0; i++) {
      this.value = --this.left === 0 ? this.target : this.value + this.step;
      dst[i] = this.value;
    }
    if (i < n) dst.fill(this.value, i, n);
  }

  skip(n: number) {
    if (this.left === 0) return;
    const k = Math.min(n, this.left);
    this.left -= k;
    this.value = this.left === 0 ? this.target : this.value + k * this.step;
  }
}

class EqSlot {
  key = "";
  type: EqType | "" = "";
  count = 0;
  readonly sections = Array.from({ length: MAX_SECTIONS }, () => new Biquad(2));
}

class Track {
  channels: 1 | 2 = 1;
  readonly eq = Array.from({ length: EQ_BANDS }, () => new EqSlot());
  readonly compressor: Compressor;
  readonly saturator = new Saturator();
  eqOn = true;
  compressorOn = false;
  saturatorOn = false;
  dirty = false;
  peak = 0;
  readonly pre: Ramp;
  readonly width: Ramp;
  readonly left: Ramp;
  readonly right: Ramp;

  constructor(sampleRate: number, ramp: number) {
    this.compressor = new Compressor(sampleRate);
    this.pre = new Ramp(ramp);
    this.width = new Ramp(ramp);
    this.left = new Ramp(ramp);
    this.right = new Ramp(ramp);
  }

  reset() {
    for (const slot of this.eq) for (const s of slot.sections) s.reset();
    this.compressor.reset();
    this.dirty = false;
  }
}

// Mono: constant-power pan, -3 dB each side at centre. Stereo: balance.
export function panGains(pan: number, channels: 1 | 2): [left: number, right: number] {
  if (channels === 2) return [pan > 0 ? 1 - pan : 1, pan < 0 ? 1 + pan : 1];
  const theta = ((pan + 1) * Math.PI) / 4;
  return [Math.cos(theta), Math.sin(theta)];
}

export class MixEngine {
  private readonly rampLength: number;
  private readonly a: Float64Array;
  private readonly b: Float64Array;
  private readonly g0: Float64Array;
  private readonly g1: Float64Array;
  private readonly g2: Float64Array;
  private tracks = new Map<string, Track>();
  private order: Track[] = [];
  private ids: string[] = [];
  private readonly master: Ramp;
  private masterPeak = 0;
  private initialised = false;
  private tapId: string | undefined;
  private tapIndex = -1;
  private readonly tapRing = new Float32Array(TAP_SIZE);
  private tapPos = 0;

  constructor(
    private readonly sampleRate: number,
    private readonly maxBlock: number,
  ) {
    this.rampLength = Math.max(1, Math.round(sampleRate * RAMP_SECONDS));
    this.a = new Float64Array(maxBlock);
    this.b = new Float64Array(maxBlock);
    this.g0 = new Float64Array(maxBlock);
    this.g1 = new Float64Array(maxBlock);
    this.g2 = new Float64Array(maxBlock);
    this.master = new Ramp(this.rampLength);
  }

  setSettings(settings: MixSettings, trackOrder: readonly TrackInput[]) {
    const anySolo = trackOrder.some((t) => settings.tracks[t.id]?.solo);
    const next = new Map<string, Track>();
    this.order = trackOrder.map(({ id, channels }) => {
      const existing = next.get(id) ?? this.tracks.get(id);
      const track = existing ?? new Track(this.sampleRate, this.rampLength);
      next.set(id, track);
      const mix = settings.tracks[id] ?? defaultTrackMix("");
      if (track.channels !== channels) {
        track.channels = channels;
        track.reset();
      }
      mix.eq.slice(0, EQ_BANDS).forEach((band, i) => {
        const slot = track.eq[i];
        const key = band.on ? `${band.type}|${band.freq}|${band.q}|${band.gainDb}` : "";
        if (key === slot.key) return;
        const sections = bandSections(band, this.sampleRate);
        if (slot.type !== band.type || slot.count === 0) for (const s of slot.sections) s.reset();
        sections.forEach((c, k) => slot.sections[k].setCoefficients(c));
        slot.key = key;
        slot.type = band.type;
        slot.count = sections.length;
      });
      if (mix.eqOn !== false && !track.eqOn) for (const slot of track.eq) for (const s of slot.sections) s.reset();
      track.eqOn = mix.eqOn !== false;
      if (mix.compressor.on && !track.compressorOn) track.compressor.reset();
      track.compressorOn = mix.compressor.on;
      track.compressor.setParams(mix.compressor);
      track.saturatorOn = mix.saturator.on;
      track.saturator.setParams(mix.saturator);
      const audible = !mix.mute && (!anySolo || mix.solo) ? 1 : 0;
      const [l, r] = panGains(mix.pan, channels);
      const immediate = !existing;
      track.pre.set(faderGain(mix.gainDb) * dbToGain(mix.normalizeDb), immediate);
      track.width.set(mix.width, immediate);
      track.left.set(audible * l, immediate);
      track.right.set(audible * r, immediate);
      return track;
    });
    this.ids = trackOrder.map((t) => t.id);
    this.tapIndex = this.tapId === undefined ? -1 : this.ids.indexOf(this.tapId);
    this.tracks = next;
    this.master.set(faderGain(settings.master.gainDb), !this.initialised);
    this.initialised = true;
  }

  // inputs[k] holds the planar channels of trackOrder[k]; outL/outR are overwritten.
  process(inputs: readonly (readonly Float32Array[])[], frames: number, outL: Float32Array, outR: Float32Array) {
    for (let pos = 0; pos < frames; pos += this.maxBlock) this.chunk(inputs, pos, Math.min(this.maxBlock, frames - pos), outL, outR);
  }

  // Taps one track's post-EQ (pre-dynamics, mono-summed) signal for the spectrum analyser.
  setTap(id: string | undefined) {
    this.tapId = id;
    this.tapIndex = id === undefined ? -1 : this.ids.indexOf(id);
    this.tapRing.fill(0);
  }

  // The latest TAP_SIZE tapped samples, oldest first; undefined when nothing is tapped.
  readTap(dst: Float32Array = new Float32Array(TAP_SIZE)): Float32Array | undefined {
    if (this.tapIndex < 0) return undefined;
    const ring = this.tapRing;
    dst.set(ring.subarray(this.tapPos), 0);
    dst.set(ring.subarray(0, this.tapPos), TAP_SIZE - this.tapPos);
    return dst;
  }

  private writeTap(a: Float64Array | null, b: Float64Array | null, n: number) {
    const ring = this.tapRing;
    let pos = this.tapPos;
    for (let i = 0; i < n; i++) {
      ring[pos] = a && b ? (a[i] + b[i]) * 0.5 : 0;
      pos = (pos + 1) & (TAP_SIZE - 1);
    }
    this.tapPos = pos;
  }

  // Peak (linear) per track and of the master since the last call.
  meters(): Meters {
    const tracks: Record<string, number> = Object.create(null);
    this.order.forEach((track, k) => {
      tracks[this.ids[k]] = track.peak;
      track.peak = 0;
    });
    const master = this.masterPeak;
    this.masterPeak = 0;
    return { tracks, master };
  }

  // Current compressor gain reduction (dB, ≤ 0) per track; 0 when bypassed.
  reductions(): Record<string, number> {
    const out: Record<string, number> = Object.create(null);
    this.order.forEach((track, k) => {
      out[this.ids[k]] = track.compressorOn ? track.compressor.reductionDb : 0;
    });
    return out;
  }

  private chunk(inputs: readonly (readonly Float32Array[])[], pos: number, n: number, outL: Float32Array, outR: Float32Array) {
    const { a, b, g0, g1, g2 } = this;
    outL.fill(0, pos, pos + n);
    outR.fill(0, pos, pos + n);
    for (let k = 0; k < this.order.length; k++) {
      const track = this.order[k];
      const input = inputs[k];
      if (!input || input.length === 0 || (track.left.silent && track.right.silent)) {
        if (track.dirty) track.reset();
        if (k === this.tapIndex) this.writeTap(null, null, n);
        track.pre.skip(n);
        track.width.skip(n);
        track.left.skip(n);
        track.right.skip(n);
        continue;
      }
      track.dirty = true;
      const stereo = track.channels === 2;
      const inL = input[0];
      const inR = input[1] ?? inL;
      track.pre.fill(g0, n);
      for (let i = 0; i < n; i++) a[i] = inL[pos + i] * g0[i];
      if (stereo) for (let i = 0; i < n; i++) b[i] = inR[pos + i] * g0[i];

      if (track.eqOn)
        for (const slot of track.eq) {
          for (let s = 0; s < slot.count; s++) {
            slot.sections[s].process(a, 0, n, 0);
            if (stereo) slot.sections[s].process(b, 0, n, 1);
          }
        }
      if (k === this.tapIndex) this.writeTap(a, stereo ? b : a, n);
      if (track.compressorOn) track.compressor.process(a, stereo ? b : null, 0, n);
      if (track.saturatorOn) {
        track.saturator.process(a, 0, n);
        if (stereo) track.saturator.process(b, 0, n);
      }

      track.left.fill(g1, n);
      track.right.fill(g2, n);
      let peak = track.peak;
      if (stereo) {
        track.width.fill(g0, n);
        for (let i = 0; i < n; i++) {
          const mid = (a[i] + b[i]) * 0.5;
          const side = (a[i] - b[i]) * 0.5 * g0[i];
          const l = (mid + side) * g1[i];
          const r = (mid - side) * g2[i];
          outL[pos + i] += l;
          outR[pos + i] += r;
          peak = Math.max(peak, Math.abs(l), Math.abs(r));
        }
      } else {
        track.width.skip(n);
        for (let i = 0; i < n; i++) {
          const l = a[i] * g1[i];
          const r = a[i] * g2[i];
          outL[pos + i] += l;
          outR[pos + i] += r;
          peak = Math.max(peak, Math.abs(l), Math.abs(r));
        }
      }
      track.peak = peak;
    }
    this.master.fill(g0, n);
    let peak = this.masterPeak;
    for (let i = 0; i < n; i++) {
      const l = (outL[pos + i] *= g0[i]);
      const r = (outR[pos + i] *= g0[i]);
      peak = Math.max(peak, Math.abs(l), Math.abs(r));
    }
    this.masterPeak = peak;
  }
}
