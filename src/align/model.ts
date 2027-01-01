// Alignment of one take: every track mapped onto the reference track's
// timeline by a straight line, track seconds = a + b · reference seconds.
// b − 1 is the drift between the two recording clocks.

export type Mapping = { a: number; b: number };

export type AutoAlignment = Mapping & {
  source: "reference" | "audio" | "metadata" | "none";
  // Share of analysed windows that agree with the fit (0–1).
  confidence: number;
  matches: number;
  windows: number;
  residualMs?: number;
  audioDriftPpm?: number;
  metadataDriftPpm?: number;
  warning?: string;
  // Multi-room: the track was aligned to this room reference, which in turn
  // was placed on the global reference by the clock estimate.
  roomReferenceId?: string;
};

export type TrackAlignment = {
  auto?: AutoAlignment;
  manual?: Mapping;
  polarity: 1 | -1;
  include: boolean;
  // Virtual gain (dB) from "Normalize": applied in preview, mix and exports, never to the source files.
  gainDb?: number;
  // Display name used in Mix and DAW exports; defaults to "device · channel".
  name?: string;
  // Muted in preview; exported stems carry the flag into DAW projects.
  mute?: boolean;
};

export type TakeAlignment = {
  v: 1;
  takeId: string;
  referenceTrackId: string;
  projectRate: number;
  analyzedAt?: number;
  tracks: Record<string, TrackAlignment>;
  // Multi-room: room per device id. Fine alignment only runs within a room;
  // other rooms are placed by the clock estimate. Absent = one room.
  rooms?: Record<string, string>;
};

export const DEFAULT_ROOM = "Room 1";
// Normalize target peak.
export const NORMALIZE_DBFS = -3;
export const GAIN_LIMITS = [-60, 40] as const;

export const PROJECT_RATES = [44_100, 48_000, 96_000] as const;
export const DEFAULT_PROJECT_RATE = 48_000;
export const IDENTITY: Mapping = { a: 0, b: 1 };

export function effectiveMapping(track: TrackAlignment | undefined): Mapping {
  return track?.manual ?? track?.auto ?? IDENTITY;
}

// Where the track starts on the reference timeline, in milliseconds.
export function offsetMs({ a, b }: Mapping): number {
  return (-a / b) * 1000;
}

export function driftPpm({ b }: Mapping): number {
  return (b - 1) * 1e6;
}

export function mappingFrom(offset: number, ppm: number): Mapping {
  const b = 1 + ppm / 1e6;
  return { a: (-offset / 1000) * b, b };
}

// Track seconds as a function of global reference seconds, given the track
// mapped onto a room reference (inner) and the room reference mapped onto the
// global reference (outer).
export function composeMapping(inner: Mapping, outer: Mapping): Mapping {
  return { a: inner.a + inner.b * outer.a, b: inner.b * outer.b };
}

export function dbToGain(db: number | undefined): number {
  return db !== undefined && Number.isFinite(db) ? 10 ** (db / 20) : 1;
}

// Virtual gain that puts a track's sample peak at NORMALIZE_DBFS.
export function normalizeGainDb(peak: number): number | undefined {
  if (!(peak > 0) || !Number.isFinite(peak)) return undefined;
  const db = NORMALIZE_DBFS - 20 * Math.log10(peak);
  return Math.round(Math.min(GAIN_LIMITS[1], Math.max(GAIN_LIMITS[0], db)) * 100) / 100;
}

export function roomOf(alignment: Pick<TakeAlignment, "rooms">, deviceId: string): string {
  const rooms = alignment.rooms;
  return rooms && Object.hasOwn(rooms, deviceId) ? rooms[deviceId] : DEFAULT_ROOM;
}

export function trackName(alignment: Pick<TakeAlignment, "tracks">, trackId: string, fallback: string): string {
  const entry = Object.hasOwn(alignment.tracks, trackId) ? alignment.tracks[trackId] : undefined;
  return entry?.name?.trim() || fallback;
}

export function isLowConfidence(auto: AutoAlignment | undefined): boolean {
  return !auto || auto.source === "none" || auto.source === "metadata" || auto.confidence < 0.5;
}

export type Placement = { trackId: string; frames: number; sampleRate: number; mapping: Mapping };

// Timeline covering every included track; reference seconds of output frame 0
// and the length in project-rate frames.
export function timeline(placements: Placement[], projectRate: number): { start: number; frames: number } {
  if (!placements.length) return { start: 0, frames: 0 };
  let start = Infinity;
  let end = -Infinity;
  for (const { frames, sampleRate, mapping } of placements) {
    const first = -mapping.a / mapping.b;
    const last = (frames / sampleRate - mapping.a) / mapping.b;
    start = Math.min(start, first);
    end = Math.max(end, last);
  }
  return { start, frames: Math.max(0, Math.ceil((end - start) * projectRate)) };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

export function cleanName(value: unknown, max = 80): string | undefined {
  if (typeof value !== "string") return undefined;
  const name = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
  return name || undefined;
}

// Stored alignments are untrusted: keep only well-formed fields.
function sanitize(value: TakeAlignment): TakeAlignment {
  const tracks: Record<string, TrackAlignment> = Object.create(null);
  for (const [id, raw] of Object.entries(value.tracks)) {
    if (!isRecord(raw)) continue;
    const entry = raw as TrackAlignment;
    tracks[id] = {
      ...entry,
      polarity: entry.polarity === -1 ? -1 : 1,
      include: entry.include !== false,
      gainDb: finite(entry.gainDb) ? Math.min(GAIN_LIMITS[1], Math.max(GAIN_LIMITS[0], entry.gainDb)) : undefined,
      name: cleanName(entry.name),
      mute: entry.mute === true || undefined,
    };
  }
  let rooms: Record<string, string> | undefined;
  if (isRecord(value.rooms)) {
    rooms = Object.create(null) as Record<string, string>;
    for (const [device, room] of Object.entries(value.rooms)) {
      const name = cleanName(room, 40);
      if (name) rooms[device] = name;
    }
  }
  return { ...value, projectRate: (PROJECT_RATES as readonly number[]).includes(value.projectRate) ? value.projectRate : DEFAULT_PROJECT_RATE, tracks, rooms };
}

const key = (takeId: string) => `micmesh.align.${takeId}`;

export function loadAlignment(takeId: string): TakeAlignment | undefined {
  try {
    const value = JSON.parse(localStorage.getItem(key(takeId)) ?? "null") as TakeAlignment | null;
    return value?.v === 1 && value.takeId === takeId && isRecord(value.tracks) ? sanitize(value) : undefined;
  } catch {
    return undefined;
  }
}

export function saveAlignment(alignment: TakeAlignment) {
  try {
    localStorage.setItem(key(alignment.takeId), JSON.stringify(alignment));
  } catch {
    // Storage full: the alignment can be recomputed.
  }
}

export function removeAlignment(takeId: string) {
  localStorage.removeItem(key(takeId));
}

export function clearAlignments() {
  for (let i = localStorage.length - 1; i >= 0; i--) {
    const name = localStorage.key(i);
    if (name?.startsWith("micmesh.align.")) localStorage.removeItem(name);
  }
}
