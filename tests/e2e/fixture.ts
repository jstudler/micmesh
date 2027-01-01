import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { performance, record } from "../helpers/synth";

// The e2e dev server has its own port so it never collides with `npm run dev`.
// Override with E2E_PORT to run several suites side by side.
export const E2E_PORT = Number(process.env.E2E_PORT ?? 5183);
export const E2E_ORIGIN = `http://localhost:${E2E_PORT}`;
// A second server with a tight join limit, for the rate-limit tests.
export const LIMITED_PORT = E2E_PORT + 100;
export const LIMITED_ORIGIN = `http://localhost:${LIMITED_PORT}`;
// The production build behind `vite preview`.
export const PROD_PORT = E2E_PORT + 200;
export const PROD_ORIGIN = `http://localhost:${PROD_PORT}`;

// Played by Chromium as the microphone of every device in the "align"
// project: irregular hits that never repeat, so there is exactly one way to
// line two recordings up.
export const PERFORMANCE_WAV = resolve(dirname(fileURLToPath(import.meta.url)), "../../test-results/fixtures/performance.wav");

const RATE = 48_000;
const SECONDS = 120;

export function ensurePerformanceWav() {
  if (existsSync(PERFORMANCE_WAV)) return;
  const samples = record(performance(SECONDS, 2024), { sampleRate: RATE, seconds: SECONDS, mapping: { a: 0, b: 1 }, noise: 0.002 });
  const wav = Buffer.alloc(44 + samples.length * 2);
  wav.write("RIFF", 0, "ascii");
  wav.writeUInt32LE(36 + samples.length * 2, 4);
  wav.write("WAVEfmt ", 8, "ascii");
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(RATE, 24);
  wav.writeUInt32LE(RATE * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36, "ascii");
  wav.writeUInt32LE(samples.length * 2, 40);
  samples.forEach((value, i) => wav.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(value * 32767))), 44 + i * 2));
  mkdirSync(dirname(PERFORMANCE_WAV), { recursive: true });
  writeFileSync(PERFORMANCE_WAV, wav);
}
