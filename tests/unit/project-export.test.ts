import { describe, expect, it } from "vitest";
import type { TakeAlignment } from "../../src/align/model";
import { exportSelection } from "../../src/rec/projectExport";
import { makeManifest } from "../helpers/manifest";

const track = (trackId: string, frames: number, sampleRate = 48_000) => ({
  root: "tracks" as const,
  manifest: makeManifest({ trackId, frames, sampleRate }),
});

const tracks = [track("a", 480_000), track("b", 441_000, 44_100), track("c", 96_000)];

describe("exportSelection", () => {
  it("exports every track from 0:00 with an identity alignment when the take was never aligned", () => {
    const selection = exportSelection(tracks, undefined, "take-1");
    expect(selection.alignment).toMatchObject({ takeId: "take-1", referenceTrackId: "a", projectRate: 48_000, tracks: {} });
    expect(selection.tracks.map((t) => t.manifest.trackId)).toEqual(["a", "b", "c"]);
    expect(selection.lanes).toEqual([0, 1, 2]);
    expect(selection.window.start).toBeCloseTo(0);
    expect(selection.window.frames).toBe(480_000);
  });

  it("skips excluded tracks, keeps lanes and spans the aligned placements", () => {
    const alignment: TakeAlignment = {
      v: 1,
      takeId: "take-1",
      referenceTrackId: "a",
      projectRate: 44_100,
      tracks: {
        // The reference is never moved, even with a stale mapping.
        a: { polarity: 1, include: true, manual: { a: 5, b: 1 } },
        b: { polarity: 1, include: false },
        // Starts 2 s before the reference.
        c: { polarity: -1, include: true, manual: { a: 2, b: 1 } },
      },
    };
    const selection = exportSelection(tracks, alignment, "take-1");
    expect(selection.alignment).toBe(alignment);
    expect(selection.tracks.map((t) => t.manifest.trackId)).toEqual(["a", "c"]);
    expect(selection.lanes).toEqual([0, 2]);
    expect(selection.window).toEqual({ start: -2, frames: 12 * 44_100 });
  });
});
