import type { DawProject } from "../export/daw/types";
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

export const STEMS_DIR = "stems";

// Numbered, file-system safe stem names; the number keeps them unique and in lane order.
export function stemFileNames(names: string[]): string[] {
  const width = Math.max(2, String(names.length).length);
  return names.map((name, index) => {
    const clean = name.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, "_").replace(/\s+/g, " ").trim().slice(0, 80) || "Track";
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

// gainInStems: the stems were rendered with the virtual gain already applied,
// so the DAW faders stay at 0 dB instead of applying it a second time.
export function alignmentToDaw(
  takeName: string,
  tracks: DawTrackInput[],
  alignment: TakeAlignment,
  frames: number,
  { gainInStems = true }: { gainInStems?: boolean } = {},
): DawProject {
  return {
    name: takeName.trim() || "micmesh take",
    sampleRate: alignment.projectRate,
    frames,
    stems: tracks.map(({ trackId, label, channels, file, lane }) => {
      const entry = Object.hasOwn(alignment.tracks, trackId) ? alignment.tracks[trackId] : undefined;
      const gainDb = entry?.gainDb;
      return {
        file: `${STEMS_DIR}/${file}`,
        name: trackName(alignment, trackId, label),
        channels: channels >= 2 ? 2 : 1,
        frames,
        gainDb: !gainInStems && gainDb !== undefined && Number.isFinite(gainDb) ? gainDb : 0,
        pan: 0,
        mute: entry?.mute === true,
        colour: laneColour(lane).ableton,
      };
    }),
  };
}
