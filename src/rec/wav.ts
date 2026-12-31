import { BYTES_PER_SAMPLE, WAV_HEADER_BYTES } from "./types";

// 44-byte PCM WAVE header. Sizes are clamped to the 32-bit RIFF limit
// (~4 GiB, over 7 hours of 48 kHz stereo 24-bit).
export function wavHeader(sampleRate: number, channels: number, frames: number): Uint8Array {
  const blockAlign = channels * BYTES_PER_SAMPLE;
  const dataBytes = Math.min(frames * blockAlign, 0xffffffff - WAV_HEADER_BYTES);
  const header = new ArrayBuffer(WAV_HEADER_BYTES);
  const view = new DataView(header);
  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, BYTES_PER_SAMPLE * 8, true);
  ascii(36, "data");
  view.setUint32(40, dataBytes, true);
  return new Uint8Array(header);
}

// Interleaves planar float samples into little-endian signed 24-bit PCM.
export function toPcm24(planes: Float32Array[]): Uint8Array {
  const channels = planes.length;
  const frames = planes[0]?.length ?? 0;
  const out = new Uint8Array(frames * channels * BYTES_PER_SAMPLE);
  let offset = 0;
  for (let frame = 0; frame < frames; frame++) {
    for (let channel = 0; channel < channels; channel++) {
      const sample = Math.max(-1, Math.min(1, planes[channel][frame]));
      const value = Math.round(sample < 0 ? sample * 0x800000 : sample * 0x7fffff);
      out[offset++] = value & 0xff;
      out[offset++] = (value >> 8) & 0xff;
      out[offset++] = (value >> 16) & 0xff;
    }
  }
  return out;
}
