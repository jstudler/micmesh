import { describe, expect, it } from "vitest";
import { CHUNK_BYTES, FileAssembler, decodeFrame, encodeFrame, fileFrames } from "../../src/transfer/frames";
import { crc32 } from "../../src/store/crc32";

function sample(length: number): Uint8Array {
  const data = new Uint8Array(length);
  for (let i = 0; i < length; i++) data[i] = (i * 31 + 7) & 0xff;
  return data;
}

const buffer = (frame: Uint8Array) => frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength) as ArrayBuffer;

describe("frames", () => {
  it("round-trips a header and payload", () => {
    const payload = sample(100);
    const frame = encodeFrame({ k: "take-1.abc", n: "000000.pcm", o: 0, s: 100, c: 5 }, payload);
    const decoded = decodeFrame(buffer(frame));
    expect(decoded.header).toEqual({ k: "take-1.abc", n: "000000.pcm", o: 0, s: 100, c: 5 });
    expect([...decoded.payload]).toEqual([...payload]);
  });

  it("reassembles a multi-chunk file and checks its CRC", () => {
    const data = sample(CHUNK_BYTES * 2 + 123);
    const frames = [...fileFrames("track-1", "000003.pcm", data)];
    expect(frames).toHaveLength(3);
    const assembler = new FileAssembler();
    expect(assembler.push(buffer(frames[0]))).toBeUndefined();
    expect(assembler.push(buffer(frames[1]))).toBeUndefined();
    const file = assembler.push(buffer(frames[2]));
    expect(file?.ok).toBe(true);
    expect(file?.name).toBe("000003.pcm");
    expect(crc32(file!.data)).toBe(crc32(data));
  });

  it("delivers an empty file", () => {
    const [frame] = [...fileFrames("track-1", "manifest.json", new Uint8Array())];
    expect(new FileAssembler().push(buffer(frame))).toMatchObject({ ok: true, data: new Uint8Array() });
  });

  it("rejects corrupted data", () => {
    const data = sample(500);
    const frames = [...fileFrames("track-1", "000000.pcm", data, crc32(data) ^ 1)];
    expect(new FileAssembler().push(buffer(frames[0]))).toMatchObject({ ok: false, error: "Checksum mismatch." });
  });

  it("rejects a gap between chunks and recovers on the next file", () => {
    const data = sample(CHUNK_BYTES * 3);
    const frames = [...fileFrames("track-1", "000000.pcm", data)];
    const assembler = new FileAssembler();
    assembler.push(buffer(frames[0]));
    expect(assembler.push(buffer(frames[2]))).toMatchObject({ ok: false, error: "Chunk out of order." });
    const results = frames.map((frame) => assembler.push(buffer(frame)));
    expect(results[2]?.ok).toBe(true);
  });

  it("keeps only one unfinished file per sender", () => {
    const data = sample(CHUNK_BYTES * 2);
    const first = [...fileFrames("track-1", "000000.pcm", data)];
    const second = [...fileFrames("track-1", "000001.pcm", data)];
    const assembler = new FileAssembler();
    assembler.push(buffer(first[0]));
    assembler.push(buffer(second[0]));
    expect(assembler.push(buffer(first[1]))).toMatchObject({ ok: false, error: "Missing start of file." });
    expect(assembler.push(buffer(second[1]))?.ok).toBe(true);
  });

  it("refuses unsafe names", () => {
    const assembler = new FileAssembler();
    for (const [k, n] of [["..", "000000.pcm"], ["a/b", "000000.pcm"], ["track", "../x.pcm"], ["track", "evil.js"]]) {
      const frame = encodeFrame({ k, n, o: 0, s: 0, c: 0 }, new Uint8Array());
      expect(assembler.push(buffer(frame))).toMatchObject({ ok: false, error: "Bad file name." });
    }
  });
});
