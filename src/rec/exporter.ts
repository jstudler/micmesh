import { downloadZip } from "client-zip";
import { alignRequest } from "../align/client";
import { alignmentToDaw, STEMS_DIR, stemFileNames } from "../align/daw";
import { dbToGain, driftPpm, effectiveMapping, offsetMs, roomOf, trackName, type TakeAlignment } from "../align/model";
import { EXPORTS_DIR } from "../align/protocol";
import { dawFiles, projectFolder } from "../export/daw";
import type { MixSettings } from "../mix/params";
import { directory, readFile, removePath } from "../store/opfs";
import { downloadBlob, safeFileName, trackFileName, trackWav } from "./recorder";
import { liveChannelsOf, type TrackManifest, type TrackRoot } from "./types";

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
// stems start together and line up in any DAW. Virtual gain and polarity are
// applied to the stems; project files for common DAWs reference them. With a
// mix, the stems stay the same and the project files rebuild the mix.
// Everything sits in one "<take> Project" folder, laid out as a Live project.
export async function exportAlignedZip(
  takeName: string,
  tracks: ExportTrack[],
  alignment: TakeAlignment,
  window: { start: number; frames: number },
  extra: Record<string, unknown>,
  onProgress?: (fraction: number, label: string) => void,
  // Lane index of each track (picks its colour).
  lanes: number[] = tracks.map((_, index) => index),
  mix?: MixSettings,
) {
  const label = (manifest: TrackManifest) => `${manifest.deviceName} · ${manifest.channelName}`;
  const displayName = (manifest: TrackManifest) =>
    (mix && Object.hasOwn(mix.tracks, manifest.trackId) ? mix.tracks[manifest.trackId].name.trim() : "") ||
    trackName(alignment, manifest.trackId, label(manifest));
  const names = stemFileNames(tracks.map(({ manifest }) => displayName(manifest)));
  const root = `${projectFolder(takeName.trim() || "micmesh take")}/`;
  const placed = tracks.map((track, index) => {
    const entry = alignment.tracks[track.manifest.trackId];
    const mapping = track.manifest.trackId === alignment.referenceTrackId ? { a: 0, b: 1 } : effectiveMapping(entry);
    return { ...track, mapping, gain: (entry?.polarity ?? 1) * dbToGain(entry?.gainDb), file: names[index] };
  });
  const dir = [EXPORTS_DIR, alignment.takeId];
  await removePath(dir);
  try {
    await alignRequest(
      { type: "render", takeId: alignment.takeId, tracks: placed, start: window.start, frames: window.frames, rate: alignment.projectRate },
      onProgress,
    );
    const paths = names.map((name) => `${STEMS_DIR}/${name}`);
    const project = projectJson(takeName, tracks, paths, {
      ...extra,
      aligned: {
        projectRate: alignment.projectRate,
        frames: window.frames,
        referenceTrackId: alignment.referenceTrackId,
        // Reference seconds at the first sample of every stem.
        timelineStart: window.start,
        rooms: alignment.rooms,
        tracks: placed.map(({ manifest, mapping }) => {
          const entry = alignment.tracks[manifest.trackId];
          return {
            trackId: manifest.trackId,
            name: displayName(manifest),
            offsetMs: offsetMs(mapping),
            driftPpm: driftPpm(mapping),
            polarity: entry?.polarity ?? 1,
            // Already applied to the stem.
            gainDb: entry?.gainDb ?? 0,
            mute: entry?.mute === true,
            room: roomOf(alignment, manifest.deviceId),
            auto: entry?.auto,
            manual: Boolean(entry?.manual),
          };
        }),
      },
      ...(mix && { mix }),
    });
    const daw = dawFiles(
      alignmentToDaw(
        takeName,
        tracks.map(({ manifest }, index) => ({
          trackId: manifest.trackId,
          label: label(manifest),
          // Auto-mono stereo tracks render as mono stems.
          channels: liveChannelsOf(manifest).length,
          file: names[index],
          lane: lanes[index] ?? index,
        })),
        alignment,
        window.frames,
        { mix },
      ),
    );
    const folder = await directory(dir);
    async function* files() {
      yield { name: `${root}project.json`, input: JSON.stringify(project, null, 2), lastModified: new Date() };
      for (const file of daw) yield { name: root + file.path, input: file.data, lastModified: new Date() };
      for (const [index, name] of names.entries()) {
        const file = folder ? await readFile(folder, name) : undefined;
        if (!file) throw new Error(`Rendered stem ${name} is missing.`);
        yield { name: root + paths[index], input: file, lastModified: new Date() };
      }
    }
    await saveResponse(downloadZip(files()), safeFileName(`${takeName} (${mix ? "project" : "aligned"}).zip`), "application/zip", ".zip");
  } finally {
    await removePath(dir);
  }
}
