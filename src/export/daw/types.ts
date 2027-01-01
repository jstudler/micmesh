export type DawStem = {
  // Relative path inside the export zip, forward slashes.
  file: string;
  name: string;
  channels: 1 | 2;
  frames: number;
  gainDb: number;
  // -1 (left) … 1 (right).
  pan: number;
  mute: boolean;
  // Ableton colour index 0–69.
  colour?: number;
};

export type DawProject = {
  name: string;
  sampleRate: number;
  frames: number;
  // Beats per minute, default 120.
  tempo?: number;
  stems: DawStem[];
};

export const DEFAULT_TEMPO = 120;

export function dbToGain(db: number): number {
  return Number.isFinite(db) ? 10 ** (db / 20) : 0;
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
