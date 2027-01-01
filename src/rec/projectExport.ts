import { DEFAULT_PROJECT_RATE, effectiveMapping, IDENTITY, loadAlignment, timeline, type TakeAlignment } from "../align/model";
import type { MixSettings } from "../mix/params";
import { exportAlignedZip, type ExportTrack } from "./exporter";

export type ExportSelection = {
  alignment: TakeAlignment;
  tracks: ExportTrack[];
  // Lane index of each selected track in the full track list.
  lanes: number[];
  window: { start: number; frames: number };
};

// The tracks the Mix tab plays: everything not excluded in Align. An unaligned
// take gets an identity alignment, so every track starts at 0:00.
export function exportSelection(tracks: ExportTrack[], saved: TakeAlignment | undefined, takeId: string): ExportSelection {
  const alignment: TakeAlignment = saved ?? {
    v: 1,
    takeId,
    referenceTrackId: tracks[0]?.manifest.trackId ?? "",
    projectRate: DEFAULT_PROJECT_RATE,
    tracks: {},
  };
  const lanes: number[] = [];
  const selected = tracks.filter((track, index) => {
    const keep = alignment.tracks[track.manifest.trackId]?.include !== false;
    if (keep) lanes.push(index);
    return keep;
  });
  const window = timeline(
    selected.map(({ manifest }) => ({
      trackId: manifest.trackId,
      frames: manifest.frames,
      sampleRate: manifest.sampleRate,
      mapping: manifest.trackId === alignment.referenceTrackId ? IDENTITY : effectiveMapping(alignment.tracks[manifest.trackId]),
    })),
    alignment.projectRate,
  );
  return { alignment, tracks: selected, lanes, window };
}

// Exports the take as a DAW project folder with the saved alignment (if any)
// and, when given, the mix rebuilt in each DAW.
export async function exportTakeProject(opts: {
  takeId: string;
  takeName: string;
  tracks: ExportTrack[];
  extra: Record<string, unknown>;
  mix?: MixSettings;
  onProgress?: (fraction: number, label: string) => void;
}): Promise<void> {
  const { takeId, takeName, tracks, extra, mix, onProgress } = opts;
  const selection = exportSelection(tracks, loadAlignment(takeId), takeId);
  if (!selection.tracks.length) throw new Error("No tracks to export.");
  await exportAlignedZip(takeName, selection.tracks, selection.alignment, selection.window, extra, onProgress, selection.lanes, mix);
}
