import type { Mapping } from "./model";
import { SincKernel } from "./resample";
import type { PlanarSource } from "./source";

const CHUNK = 1 << 15;

// Renders a track onto the project timeline: output frame n is reference
// second `start + n / rate`, read from track second a + b·r. One resampler
// pass covers rate conversion, drift and sub-sample offset.
export async function renderTrack(
  source: PlanarSource,
  mapping: Mapping,
  { start, frames, rate, gain = 1 }: { start: number; frames: number; rate: number; gain?: number },
  write: (planes: Float32Array[], offset: number) => void | Promise<void>,
  onProgress?: (fraction: number) => void,
) {
  const step = (mapping.b * source.sampleRate) / rate;
  const kernel = new SincKernel(step);
  for (let offset = 0; offset < frames; offset += CHUNK) {
    const count = Math.min(CHUNK, frames - offset);
    const position = (mapping.a + mapping.b * (start + offset / rate)) * source.sampleRate;
    const [from, to] = kernel.span(position, step, count);
    const out = Array.from({ length: source.channels }, () => new Float32Array(count));
    if (to > 0 && from < source.frames) {
      const planes = await source.read(from, to - from);
      planes.forEach((plane, c) => kernel.render(plane, from, position, step, out[c], gain));
    }
    await write(out, offset);
    onProgress?.(Math.min(1, (offset + count) / frames));
  }
}

export async function renderMono(
  source: PlanarSource,
  mapping: Mapping,
  options: { start: number; frames: number; rate: number; gain?: number },
): Promise<Float32Array> {
  const mono = new Float32Array(options.frames);
  await renderTrack(source, mapping, options, (planes, offset) => {
    for (const plane of planes) for (let i = 0; i < plane.length; i++) mono[offset + i] += plane[i] / planes.length;
  });
  return mono;
}
