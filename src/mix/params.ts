export const EQ_TYPES = ["lowcut48", "lowcut12", "lowshelf", "bell", "notch", "highshelf", "highcut12", "highcut48"] as const;
export type EqType = (typeof EQ_TYPES)[number];

export type EqBand = { on: boolean; type: EqType; freq: number; gainDb: number; q: number };
export type CompressorParams = { on: boolean; thresholdDb: number; ratio: number; attackMs: number; releaseMs: number; makeupDb: number };
export type SaturatorParams = { on: boolean; driveDb: number; mix: number };

export type TrackMix = {
  name: string;
  gainDb: number;
  pan: number;
  width: number;
  mute: boolean;
  solo: boolean;
  normalizeDb: number;
  eqOn: boolean;
  eq: EqBand[];
  compressor: CompressorParams;
  saturator: SaturatorParams;
};

export type MixSettings = { v: 1; master: { gainDb: number }; tracks: Record<string, TrackMix> };

type Range = readonly [min: number, max: number];

export const LIMITS = {
  freq: [20, 20_000],
  eqGainDb: [-15, 15],
  q: [0.1, 18],
  thresholdDb: [-60, 0],
  ratio: [1, 20],
  attackMs: [0.1, 200],
  releaseMs: [5, 2000],
  makeupDb: [0, 24],
  driveDb: [0, 36],
  mix: [0, 1],
  gainDb: [-60, 12],
  pan: [-1, 1],
  width: [0, 2],
  normalizeDb: [-24, 48],
} as const satisfies Record<string, Range>;

// At or below this fader level a track is silent.
export const SILENCE_DB = -60;
export const EQ_BANDS = 8;
export const MAX_NAME = 64;
const MAX_TRACKS = 256;
const MAX_TRACK_ID = 128;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const DEFAULT_FREQS = [80, 160, 400, 1000, 2500, 5000, 10_000, 16_000];

export function defaultBand(index: number): EqBand {
  const type: EqType = index === 0 ? "lowcut48" : index === EQ_BANDS - 1 ? "highcut12" : "bell";
  return { on: false, type, freq: DEFAULT_FREQS[index] ?? 1000, gainDb: 0, q: 0.71 };
}

export function defaultTrackMix(name: string): TrackMix {
  return {
    name: name.slice(0, MAX_NAME),
    gainDb: 0,
    pan: 0,
    width: 1,
    mute: false,
    solo: false,
    normalizeDb: 0,
    eqOn: true,
    eq: Array.from({ length: EQ_BANDS }, (_, i) => defaultBand(i)),
    compressor: { on: false, thresholdDb: -18, ratio: 3, attackMs: 10, releaseMs: 150, makeupDb: 0 },
    saturator: { on: false, driveDb: 6, mix: 1 },
  };
}

// Tracks has no prototype so untrusted ids can never reach Object.prototype.
export function defaultMix(): MixSettings {
  return { v: 1, master: { gainDb: 0 }, tracks: Object.create(null) as Record<string, TrackMix> };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown, [min, max]: Range, fallback: number) =>
  typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;
const bool = (v: unknown, fallback: boolean) => (typeof v === "boolean" ? v : fallback);

export const validTrackId = (id: string) => id.length > 0 && id.length <= MAX_TRACK_ID && !FORBIDDEN_KEYS.has(id);

function sanitizeBand(json: unknown, fallback: EqBand): EqBand {
  const j = isRecord(json) ? json : {};
  return {
    on: bool(j.on, fallback.on),
    type: EQ_TYPES.includes(j.type as EqType) ? (j.type as EqType) : fallback.type,
    freq: num(j.freq, LIMITS.freq, fallback.freq),
    gainDb: num(j.gainDb, LIMITS.eqGainDb, fallback.gainDb),
    q: num(j.q, LIMITS.q, fallback.q),
  };
}

export function sanitizeTrack(json: unknown): TrackMix {
  const j = isRecord(json) ? json : {};
  const d = defaultTrackMix(typeof j.name === "string" ? j.name : "");
  const eq = Array.isArray(j.eq) ? j.eq : [];
  const c = isRecord(j.compressor) ? j.compressor : {};
  const s = isRecord(j.saturator) ? j.saturator : {};
  return {
    name: d.name,
    gainDb: num(j.gainDb, LIMITS.gainDb, d.gainDb),
    pan: num(j.pan, LIMITS.pan, d.pan),
    width: num(j.width, LIMITS.width, d.width),
    mute: bool(j.mute, d.mute),
    solo: bool(j.solo, d.solo),
    normalizeDb: num(j.normalizeDb, LIMITS.normalizeDb, d.normalizeDb),
    eqOn: bool(j.eqOn, d.eqOn),
    eq: d.eq.map((band, i) => sanitizeBand(eq[i], band)),
    compressor: {
      on: bool(c.on, d.compressor.on),
      thresholdDb: num(c.thresholdDb, LIMITS.thresholdDb, d.compressor.thresholdDb),
      ratio: num(c.ratio, LIMITS.ratio, d.compressor.ratio),
      attackMs: num(c.attackMs, LIMITS.attackMs, d.compressor.attackMs),
      releaseMs: num(c.releaseMs, LIMITS.releaseMs, d.compressor.releaseMs),
      makeupDb: num(c.makeupDb, LIMITS.makeupDb, d.compressor.makeupDb),
    },
    saturator: {
      on: bool(s.on, d.saturator.on),
      driveDb: num(s.driveDb, LIMITS.driveDb, d.saturator.driveDb),
      mix: num(s.mix, LIMITS.mix, d.saturator.mix),
    },
  };
}

export function sanitizeMix(json: unknown): MixSettings {
  const mix = defaultMix();
  if (!isRecord(json)) return mix;
  if (isRecord(json.master)) mix.master.gainDb = num(json.master.gainDb, LIMITS.gainDb, 0);
  if (isRecord(json.tracks)) {
    const tracks = json.tracks;
    const ids = Object.keys(tracks).filter(validTrackId).slice(0, MAX_TRACKS);
    for (const id of ids) mix.tracks[id] = sanitizeTrack(tracks[id]);
  }
  return mix;
}

export const dbToGain = (db: number) => Math.pow(10, db / 20);
export const faderGain = (db: number) => (db <= SILENCE_DB ? 0 : dbToGain(db));
