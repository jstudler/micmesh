import { DEFAULT_PROJECT_RATE, IDENTITY, effectiveMapping, timeline, type Mapping, type TakeAlignment } from "../align/model";
import { liveChannelsOf, type TrackManifest, type TrackRoot } from "../rec/types";
import type { TrackInput } from "./engine";
import { LIMITS, MAX_NAME, defaultTrackMix, type MixSettings } from "./params";

export type PlanTrack = TrackInput & {
  root: TrackRoot;
  manifest: TrackManifest;
  mapping: Mapping;
  // Polarity (±1), applied while rendering.
  gain: number;
  // Alignment "Normalize" gain, a pre-fader trim.
  trimDb: number;
  // Alignment name or "device · channel".
  defaultName: string;
};

export type MixPlan = { aligned: boolean; rate: number; start: number; frames: number; tracks: PlanTrack[] };

const finite = (v: unknown, fallback: number) => (typeof v === "number" && Number.isFinite(v) ? v : fallback);

// The alignment comes from localStorage, so every value is checked again.
function safeMapping(mapping: Mapping): Mapping {
  const b = finite(mapping.b, 1);
  return b > 0.5 && b < 2 ? { a: finite(mapping.a, 0), b } : IDENTITY;
}

export function mixPlan(tracks: readonly { root: TrackRoot; manifest: TrackManifest }[], alignment: TakeAlignment | undefined): MixPlan {
  const rate = alignment && [44_100, 48_000, 96_000].includes(alignment.projectRate) ? alignment.projectRate : DEFAULT_PROJECT_RATE;
  const planned: PlanTrack[] = [];
  for (const { root, manifest } of tracks) {
    const id = manifest.trackId;
    const entry = alignment?.tracks?.[id];
    if (entry?.include === false) continue;
    const mapping = !alignment || id === alignment.referenceTrackId ? IDENTITY : safeMapping(effectiveMapping(entry));
    const name =
      typeof entry?.name === "string" && entry.name.trim() ? entry.name.trim() : `${manifest.deviceName} · ${manifest.channelName}`;
    const trim = finite(entry?.gainDb, 0);
    planned.push({
      id,
      channels: liveChannelsOf(manifest).length >= 2 ? 2 : 1,
      root,
      manifest,
      mapping,
      gain: entry?.polarity === -1 ? -1 : 1,
      trimDb: Math.min(LIMITS.normalizeDb[1], Math.max(LIMITS.normalizeDb[0], trim)),
      defaultName: name.slice(0, MAX_NAME),
    });
  }
  const placements = planned.map((t) => ({
    trackId: t.id,
    frames: t.manifest.frames,
    sampleRate: t.manifest.sampleRate,
    mapping: t.mapping,
  }));
  const { start, frames } = timeline(placements, rate);
  return { aligned: Boolean(alignment), rate, start: Number.isFinite(start) ? start : 0, frames, tracks: planned };
}

export function trackName(mix: MixSettings, track: Pick<PlanTrack, "id" | "defaultName">): string {
  return mix.tracks[track.id]?.name.trim() || track.defaultName;
}

// What the engine runs: the user's mix with the alignment trim as normalize gain.
export function engineSettings(mix: MixSettings, tracks: readonly Pick<PlanTrack, "id" | "trimDb">[]): MixSettings {
  const out: MixSettings = { v: 1, master: { ...mix.master }, tracks: Object.create(null) as MixSettings["tracks"] };
  for (const { id, trimDb } of tracks) out.tracks[id] = { ...(mix.tracks[id] ?? defaultTrackMix("")), normalizeDb: trimDb };
  return out;
}
