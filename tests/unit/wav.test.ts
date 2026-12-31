import { describe, expect, it } from "vitest";
import { toPcm24, wavHeader } from "../../src/rec/wav";

describe("wav", () => {
  it("writes a 24-bit PCM header", () => {
    const view = new DataView(wavHeader(48_000, 2, 1000).buffer);
    const text = (offset: number) => String.fromCharCode(...new Uint8Array(view.buffer, offset, 4));
    expect(text(0)).toBe("RIFF");
    expect(text(8)).toBe("WAVE");
    expect(view.getUint16(22, true)).toBe(2);
    expect(view.getUint32(24, true)).toBe(48_000);
    expect(view.getUint16(32, true)).toBe(6);
    expect(view.getUint16(34, true)).toBe(24);
    expect(view.getUint32(40, true)).toBe(6000);
    expect(view.getUint32(4, true)).toBe(6036);
  });

  it("interleaves and clamps samples", () => {
    const pcm = toPcm24([new Float32Array([1, -1]), new Float32Array([0, 2])]);
    expect(pcm).toHaveLength(12);
    const sample = (index: number) => {
      const value = pcm[index * 3] | (pcm[index * 3 + 1] << 8) | (pcm[index * 3 + 2] << 16);
      return value & 0x800000 ? value - 0x1000000 : value;
    };
    expect([sample(0), sample(1), sample(2), sample(3)]).toEqual([0x7fffff, 0, -0x800000, 0x7fffff]);
  });
});
