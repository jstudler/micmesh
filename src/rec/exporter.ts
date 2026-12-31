import { downloadZip } from "client-zip";
import { alignRequest } from "../align/client";
import { driftPpm, effectiveMapping, offsetMs, type TakeAlignment } from "../align/model";
import { EXPORTS_DIR } from "../align/protocol";
import { directory, readFile, removePath } from "../store/opfs";
import { downloadBlob, safeFileName, trackFileName, trackWav } from "./recorder";
import type { TrackManifest, TrackRoot } from "./types";

export type ExportTrack = { root: TrackRoot; manifest: TrackManifest };

type SaveFilePicker = (options: {
  suggestedName: string;
  types?: { description: string; accept: Record<string, string[]> }[];
}) => Promise<FileSystemFileHandle>;

// Streams to a file the user picks where supported (Chromium), so takes
// larger than memory still export; otherwise builds a Blob and downloads it.
export async function saveResponse(response: Response, fileName: string, mime: string, extension: string) {
  const picker = (window as Window & { showSaveFilePicker?: SaveFilePicker }).showSaveFilePicker;
  if (picker && response.body) {
    let handle: FileSystemFileHandle;
    try {
      handle = await picker({ suggestedName: fileName, types: [{ description: fileName, accept: { [mime]: [extension] } }] });
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      throw error;
    }
    await response.body.pipeTo(await handle.createWritable());
    return;
  }
  downloadBlob(await response.blob(), fileName);
}

// Unique names inside one archive.
export function uniqueNames(tracks: ExportTrack[]): string[] {
  const seen = new Map<string, number>();
  return tracks.map(({ manifest }) => {
    const base = trackFileName(manifest).replace(/\.wav$/, "");
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    return `${count > 1 ? `${base} (${count})` : base}.wav`;
  });
}

// Everything Phase 2 alignment needs besides the audio.
export function projectJson(takeName: string, tracks: ExportTrack[], names: string[], extra: Record<string, unknown> = {}) {
  return {
    format: "micmesh-take",
    version: 1,
    exportedAt: new Date().toISOString(),
    take: takeName,
    ...extra,
    tracks: tracks.map(({ manifest }, index) => {
      const { segments: _segments, confirmedAt: _confirmed, ...meta } = manifest;
      return { file: names[index], ...meta };
    }),
  };
}

export async function exportTakeZip(takeName: string, tracks: ExportTrack[], extra?: Record<string, unknown>) {
  const names = uniqueNames(tracks);
  const project = JSON.stringify(projectJson(takeName, tracks, names, extra), null, 2);
  async function* files() {
    yield { name: "project.json", input: project, lastModified: new Date() };
    for (const [index, track] of tracks.entries()) {
      const wav = await trackWav(track.root, track.manifest);
      yield { name: names[index], input: wav, lastModified: new Date(track.manifest.stoppedAt ?? track.manifest.startedAt) };
    }
  }
  await saveResponse(downloadZip(files()), safeFileName(`${takeName}.zip`), "application/zip", ".zip");
}

// The WAV Blob is backed by the segment files, so a plain download is cheap.
export async function exportTrackWav(track: ExportTrack) {
  downloadBlob(await trackWav(track.root, track.manifest), trackFileName(track.manifest));
}

// Every included track rendered onto one timeline at the project rate: the
// stems start together and line up in any DAW.
export async function exportAlignedZip(
  takeName: string,
  tracks: ExportTrack[],
  alignment: TakeAlignment,
  window: { start: number; frames: number },
  extra: Record<string, unknown>,
  onProgress?: (fraction: number, label: string) => void,
) {
  const names = uniqueNames(tracks);
  const placed = tracks.map((track, index) => {
    const entry = alignment.tracks[track.manifest.trackId];
    const mapping = track.manifest.trackId === alignment.referenceTrackId ? { a: 0, b: 1 } : effectiveMapping(entry);
    return { ...track, mapping, gain: entry?.polarity ?? 1, file: names[index] };
  });
  const dir = [EXPORTS_DIR, alignment.takeId];
  await removePath(dir);
  try {
    await alignRequest(
      { type: "render", takeId: alignment.takeId, tracks: placed, start: window.start, frames: window.frames, rate: alignment.projectRate },
      onProgress,
    );
    const project = projectJson(takeName, tracks, names, {
      ...extra,
      aligned: {
        projectRate: alignment.projectRate,
        frames: window.frames,
        referenceTrackId: alignment.referenceTrackId,
        // Reference seconds at the first sample of every stem.
        timelineStart: window.start,
        tracks: placed.map(({ manifest, mapping, gain }) => ({
          trackId: manifest.trackId,
          offsetMs: offsetMs(mapping),
          driftPpm: driftPpm(mapping),
          polarity: gain,
          auto: alignment.tracks[manifest.trackId]?.auto,
          manual: Boolean(alignment.tracks[manifest.trackId]?.manual),
        })),
      },
    });
    const folder = await directory(dir);
    async function* files() {
      yield { name: "project.json", input: JSON.stringify(project, null, 2), lastModified: new Date() };
      for (const name of names) {
        const file = folder ? await readFile(folder, name) : undefined;
        if (!file) throw new Error(`Rendered stem ${name} is missing.`);
        yield { name, input: file, lastModified: new Date() };
      }
    }
    await saveResponse(downloadZip(files()), safeFileName(`${takeName} (aligned).zip`), "application/zip", ".zip");
  } finally {
    await removePath(dir);
  }
}
