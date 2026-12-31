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
};

export type TrackAlignment = {
  auto?: AutoAlignment;
  manual?: Mapping;
  polarity: 1 | -1;
  include: boolean;
};

export type TakeAlignment = {
  v: 1;
  takeId: string;
  referenceTrackId: string;
  projectRate: number;
  analyzedAt?: number;
  tracks: Record<string, TrackAlignment>;
};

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

const key = (takeId: string) => `micmesh.align.${takeId}`;

export function loadAlignment(takeId: string): TakeAlignment | undefined {
  try {
    const value = JSON.parse(localStorage.getItem(key(takeId)) ?? "null") as TakeAlignment | null;
    return value?.v === 1 && value.takeId === takeId ? value : undefined;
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
