import { SAMPLES_DIR } from "../export/daw";
import type { DawChain, DawProject } from "../export/daw/types";
import { defaultTrackMix, type Chain, type MixSettings } from "../mix/params";
import { trackName, type TakeAlignment } from "./model";

// Lane colours with the nearest Ableton Live palette index.
export const LANE_COLOURS = [
  { hex: "#c6f36b", ableton: 4 },
  { hex: "#6bd3f3", ableton: 7 },
  { hex: "#f3a76b", ableton: 1 },
  { hex: "#d36bf3", ableton: 11 },
  { hex: "#f36b8a", ableton: 0 },
  { hex: "#f3e16b", ableton: 3 },
] as const;

export const laneColour = (index: number) => LANE_COLOURS[((index % LANE_COLOURS.length) + LANE_COLOURS.length) % LANE_COLOURS.length];

export const STEMS_DIR = SAMPLES_DIR;

// Numbered, file-system safe stem names; the number keeps them unique and in lane order.
export function stemFileNames(names: string[]): string[] {
  const width = Math.max(2, String(names.length).length);
  return names.map((name, index) => {
    const clean =
      name
        .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, "_")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 80) || "Track";
    return `${String(index + 1).padStart(width, "0")} ${clean}.wav`;
  });
}

export type DawTrackInput = {
  trackId: string;
  // "device · channel", used when the track has not been renamed.
  label: string;
  channels: number;
  // Stem file name inside STEMS_DIR.
  file: string;
  // Lane index, picks the colour.
  lane: number;
};

function chainOf(chain: Chain): DawChain {
  const { eqOn, eq, compressor, saturator, width, invert } = chain;
  return { eqOn, eq, compressor, saturator, width, invert };
}

// gainInStems: the stems were rendered with the virtual gain already applied,
// so the DAW faders stay at 0 dB instead of applying it a second time.
// mix: the Mix tab's settings (keyed by track id), rebuilt with DAW mixers and
// devices on top of the raw stems. The mix's normalize gain is the alignment
// trim, which is already in the stems, so only the fader is used.
export function alignmentToDaw(
  takeName: string,
  tracks: DawTrackInput[],
  alignment: TakeAlignment,
  frames: number,
  { gainInStems = true, mix }: { gainInStems?: boolean; mix?: MixSettings } = {},
): DawProject {
  return {
    name: takeName.trim() || "micmesh take",
    sampleRate: alignment.projectRate,
    frames,
    stems: tracks.map(({ trackId, label, channels, file, lane }) => {
      const entry = Object.hasOwn(alignment.tracks, trackId) ? alignment.tracks[trackId] : undefined;
      const gainDb = entry?.gainDb;
      const common = {
        file: `${STEMS_DIR}/${file}`,
        channels: channels >= 2 ? (2 as const) : (1 as const),
        frames,
        colour: laneColour(lane).ableton,
      };
      if (mix) {
        const track = (Object.hasOwn(mix.tracks, trackId) ? mix.tracks[trackId] : undefined) ?? defaultTrackMix("");
        return {
          ...common,
          name: track.name.trim() || trackName(alignment, trackId, label),
          gainDb: track.gainDb,
          pan: track.pan,
          mute: track.mute,
          solo: track.solo,
          chain: chainOf(track),
        };
      }
      return {
        ...common,
        name: trackName(alignment, trackId, label),
        gainDb: !gainInStems && gainDb !== undefined && Number.isFinite(gainDb) ? gainDb : 0,
        pan: 0,
        mute: entry?.mute === true,
      };
    }),
    ...(mix && { master: { gainDb: mix.master.gainDb, chain: chainOf(mix.master) } }),
  };
}
