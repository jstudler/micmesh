import { describe, expect, it } from "vitest";
import { crc32 } from "../../src/store/crc32";

const bytes = (text: string) => new TextEncoder().encode(text);

describe("crc32", () => {
  it("matches the standard check value", () => {
    expect(crc32(bytes("123456789"))).toBe(0xcbf43926);
  });

  it("continues across chunks", () => {
    const data = bytes("The quick brown fox jumps over the lazy dog");
    expect(crc32(data.subarray(10), crc32(data.subarray(0, 10)))).toBe(crc32(data));
  });
});
