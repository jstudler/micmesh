// Windowed-sinc (Kaiser) interpolation at arbitrary fractional positions.
// One pass handles sample-rate conversion, drift correction and sub-sample
// offset: output n reads the source at position start + n·step.

const PHASES = 512;

function besselI0(x: number): number {
  let sum = 1;
  let term = 1;
  for (let k = 1; k < 50; k++) {
    term *= (x / (2 * k)) ** 2;
    sum += term;
    if (term < sum * 1e-12) break;
  }
  return sum;
}

export class SincKernel {
  // Taps on each side of the interpolation point.
  readonly radius: number;
  private readonly table: Float32Array;

  // `step` > 1 means downsampling; the cutoff drops to avoid aliasing.
  constructor(step = 1, zeroCrossings = 16, beta = 9) {
    const cutoff = 0.97 * Math.min(1, 1 / step);
    this.radius = Math.ceil(zeroCrossings / cutoff);
    const width = 2 * this.radius;
    this.table = new Float32Array((PHASES + 1) * width);
    const norm = besselI0(beta);
    for (let p = 0; p <= PHASES; p++) {
      const frac = p / PHASES;
      let sum = 0;
      const row = p * width;
      for (let t = 0; t < width; t++) {
        const x = t - this.radius + 1 - frac;
        const ratio = x / (this.radius + 1);
        const window = Math.abs(ratio) < 1 ? besselI0(beta * Math.sqrt(1 - ratio * ratio)) / norm : 0;
        const arg = Math.PI * cutoff * x;
        const value = cutoff * (x === 0 ? 1 : Math.sin(arg) / arg) * window;
        this.table[row + t] = value;
        sum += value;
      }
      for (let t = 0; t < width; t++) this.table[row + t] /= sum;
    }
  }

  // Fills `out` with source values at positions start + n·step. `src[0]` is
  // source index `srcOffset`; anything outside `src` counts as silence.
  render(src: Float32Array, srcOffset: number, start: number, step: number, out: Float32Array, gain = 1) {
    const width = 2 * this.radius;
    const table = this.table;
    for (let n = 0; n < out.length; n++) {
      const position = start + n * step - srcOffset;
      const base = Math.floor(position);
      const phase = (position - base) * PHASES;
      const p0 = Math.floor(phase);
      const mix = phase - p0;
      const row0 = p0 * width;
      const row1 = row0 + width;
      const first = base - this.radius + 1;
      let acc = 0;
      const lo = Math.max(0, -first);
      const hi = Math.min(width, src.length - first);
      for (let t = lo; t < hi; t++) {
        const h = table[row0 + t] + mix * (table[row1 + t] - table[row0 + t]);
        acc += src[first + t] * h;
      }
      out[n] = acc * gain;
    }
  }

  // Source index range [from, to) needed to render `count` outputs.
  span(start: number, step: number, count: number): [number, number] {
    const last = start + Math.max(0, count - 1) * step;
    return [Math.floor(start) - this.radius + 1, Math.floor(last) + this.radius + 1];
  }
}
