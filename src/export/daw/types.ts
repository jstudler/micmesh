import type { Chain } from "../../mix/params";

// Mix processing a DAW can rebuild with its own devices: EQ → compressor →
// saturator → width/polarity, in that order.
export type DawChain = Chain;

export type DawStem = {
  // Relative path inside the project folder, forward slashes.
  file: string;
  name: string;
  channels: 1 | 2;
  frames: number;
  // Fader level; at or below SILENCE_DB the track is silent.
  gainDb: number;
  // -1 (left) … 1 (right).
  pan: number;
  mute: boolean;
  solo?: boolean;
  // Ableton colour index 0–69.
  colour?: number;
  // The track's mix chain, when exporting a mix.
  chain?: DawChain;
};

export type DawMaster = { gainDb: number; chain?: DawChain };

export type DawProject = {
  name: string;
  sampleRate: number;
  frames: number;
  // Beats per minute, default 120.
  tempo?: number;
  stems: DawStem[];
  master?: DawMaster;
};

export const DEFAULT_TEMPO = 120;
// Matches the mixer: at or below this fader level a track is silent.
export const SILENCE_DB = -60;

export function dbToGain(db: number): number {
  return Number.isFinite(db) ? 10 ** (db / 20) : 0;
}

export function faderGain(db: number): number {
  return db <= SILENCE_DB ? 0 : dbToGain(db);
}

export function clamp(value: number, min: number, max: number): number {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : min;
}

// Plain decimal (no exponent), at most 12 significant digits.
export function num(value: number): string {
  if (!Number.isFinite(value) || Math.abs(value) < 1e-9) return "0";
  const fixed = Number(value.toPrecision(12)).toFixed(10);
  return fixed.replace(/\.?0+$/, "");
}
