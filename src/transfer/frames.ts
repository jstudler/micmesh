import { crc32 } from "../store/crc32";

// A file travels as a run of binary frames on the ordered "files" channel:
//   u16 header length (big-endian) | JSON header | payload chunk
// Every frame carries the whole-file size and CRC, so the receiver needs no
// separate "begin" message and can reject a file that arrives damaged.
export type FrameHeader = {
  // Track id.
  k: string;
  // File name within the track.
  n: string;
  // Offset of this chunk in the file.
  o: number;
  // Total file size.
  s: number;
  // CRC32 of the whole file.
  c: number;
};

// Small enough for every browser's SCTP message limit.
export const CHUNK_BYTES = 16 * 1024;
export const MAX_FILE_BYTES = 16 * 1024 * 1024;

const TRACK_ID = /^[A-Za-z0-9._-]{1,100}$/;
const FILE_NAME = /^(\d{6}\.pcm|manifest\.json)$/;

export function isValidTrackId(trackId: string): boolean {
  return TRACK_ID.test(trackId) && trackId !== "." && trackId !== "..";
}

export function isValidFileName(name: string): boolean {
  return FILE_NAME.test(name);
}

export function encodeFrame(header: FrameHeader, payload: Uint8Array): Uint8Array<ArrayBuffer> {
  const json = new TextEncoder().encode(JSON.stringify(header));
  const frame = new Uint8Array(2 + json.length + payload.length);
  new DataView(frame.buffer).setUint16(0, json.length);
  frame.set(json, 2);
  frame.set(payload, 2 + json.length);
  return frame;
}

export function decodeFrame(data: ArrayBuffer): { header: FrameHeader; payload: Uint8Array } {
  if (data.byteLength < 2) throw new Error("Frame too short.");
  const length = new DataView(data).getUint16(0);
  if (2 + length > data.byteLength) throw new Error("Frame header truncated.");
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(data, 2, length))) as FrameHeader;
  if (
    typeof header?.k !== "string" ||
    typeof header.n !== "string" ||
    !Number.isInteger(header.o) ||
    !Number.isInteger(header.s) ||
    !Number.isInteger(header.c)
  ) {
    throw new Error("Bad frame header.");
  }
  return { header, payload: new Uint8Array(data, 2 + length) };
}

// Splits a file into frames.
export function* fileFrames(trackId: string, name: string, data: Uint8Array, crc = crc32(data)) {
  const header = { k: trackId, n: name, s: data.length, c: crc };
  if (data.length === 0) {
    yield encodeFrame({ ...header, o: 0 }, data);
    return;
  }
  for (let offset = 0; offset < data.length; offset += CHUNK_BYTES) {
    yield encodeFrame({ ...header, o: offset }, data.subarray(offset, offset + CHUNK_BYTES));
  }
}

export type AssembledFile = { trackId: string; name: string; data: Uint8Array; ok: boolean; error?: string };

// Rebuilds files from frames. Chunks must arrive in order (the channel is
// ordered). A sender transfers one file at a time, so starting a file drops
// any unfinished one; this caps memory per peer at one file.
export class FileAssembler {
  private files = new Map<string, { header: FrameHeader; data: Uint8Array; received: number }>();

  push(frame: ArrayBuffer): AssembledFile | undefined {
    const { header, payload } = decodeFrame(frame);
    const key = `${header.k}/${header.n}`;
    const fail = (error: string): AssembledFile => {
      this.files.delete(key);
      return { trackId: header.k, name: header.n, data: new Uint8Array(), ok: false, error };
    };
    if (!isValidTrackId(header.k) || !isValidFileName(header.n)) return fail("Bad file name.");
    if (header.s < 0 || header.s > MAX_FILE_BYTES) return fail("File too large.");

    let file = this.files.get(key);
    if (header.o === 0 || !file || file.header.s !== header.s || file.header.c !== header.c) {
      if (header.o !== 0) return fail("Missing start of file.");
      this.files.clear();
      file = { header, data: new Uint8Array(header.s), received: 0 };
      this.files.set(key, file);
    }
    if (header.o !== file.received) return fail("Chunk out of order.");
    if (header.o + payload.length > header.s) return fail("Chunk past end of file.");
    file.data.set(payload, header.o);
    file.received += payload.length;
    if (file.received < header.s) return undefined;

    this.files.delete(key);
    if (crc32(file.data) !== (header.c >>> 0)) return fail("Checksum mismatch.");
    return { trackId: header.k, name: header.n, data: file.data, ok: true };
  }

  clear() {
    this.files.clear();
  }
}
