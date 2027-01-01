import type { Mapping } from "../align/model";
import { SincKernel } from "../align/resample";
import type { PlanarSource } from "../align/source";

// One track placed on the project timeline, rendered in arbitrary consecutive
// or random chunks: timeline frame n is reference second `start + n / rate`,
// read from track second a + b·r (same arithmetic as align/render.ts).
export class PlacedStream {
  readonly channels: 1 | 2;
  // Source samples read by the last render call (for memory accounting).
  lastReadSamples = 0;
  private readonly step: number;
  private readonly kernel: SincKernel;

  constructor(
    private readonly source: PlanarSource,
    private readonly mapping: Mapping,
    private readonly placement: { start: number; rate: number; gain: number },
  ) {
    this.channels = source.channels >= 2 ? 2 : 1;
    this.step = (mapping.b * source.sampleRate) / placement.rate;
    this.kernel = new SincKernel(this.step);
  }

  async render(offset: number, count: number): Promise<Float32Array[]> {
    const { source, mapping, step, kernel } = this;
    const { start, rate, gain } = this.placement;
    const out = Array.from({ length: this.channels }, () => new Float32Array(count));
    const exact = (mapping.a + mapping.b * (start + offset / rate)) * source.sampleRate;
    // Rounding noise must not move a whole-sample position across an integer:
    // the kernel's phase table is not continuous there (edge taps), which would
    // make the output depend on where chunks start.
    const nearest = Math.round(exact);
    const position = Math.abs(exact - nearest) < 1e-7 ? nearest : exact;
    const [from, to] = kernel.span(position, step, count);
    const lo = Math.max(0, from);
    const hi = Math.min(source.frames, to);
    this.lastReadSamples = 0;
    if (hi > lo && count > 0) {
      const planes = await source.read(lo, hi - lo);
      this.lastReadSamples = planes.reduce((sum, plane) => sum + plane.length, 0);
      for (let c = 0; c < this.channels; c++) kernel.render(planes[c] ?? planes[0], lo, position, step, out[c], gain);
    }
    return out;
  }
}
