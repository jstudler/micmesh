/// <reference lib="webworker" />
import { wavHeader } from "../rec/wav";
import { alignTrack, envelopeOf } from "./align";
import type { AlignResults, TrackRef, WorkerReply, WorkerRequest } from "./protocol";
import { EXPORTS_DIR } from "./protocol";
import { renderMono, renderTrack } from "./render";
import { OpfsTrackSource } from "./source";

declare const self: DedicatedWorkerGlobalScope;

const envelopes = new Map<string, Promise<Float32Array>>();

function envelope(track: TrackRef, source: OpfsTrackSource, onProgress?: (fraction: number) => void) {
  const key = `${track.root}/${track.manifest.trackId}/${source.frames}`;
  let value = envelopes.get(key);
  if (!value) {
    value = envelopeOf(source, onProgress);
    envelopes.set(key, value);
    value.catch(() => envelopes.delete(key));
  }
  return value;
}

function toPcm24(planes: Float32Array[]): Uint8Array {
  const channels = planes.length;
  const frames = planes[0]?.length ?? 0;
  const out = new Uint8Array(frames * channels * 3);
  let o = 0;
  for (let f = 0; f < frames; f++) {
    for (let c = 0; c < channels; c++) {
      const v = Math.max(-8_388_608, Math.min(8_388_607, Math.round(planes[c][f] * 8_388_608)));
      out[o++] = v & 0xff;
      out[o++] = (v >> 8) & 0xff;
      out[o++] = (v >> 16) & 0xff;
    }
  }
  return out;
}

async function exportsDir(takeId: string) {
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle(EXPORTS_DIR, { create: true });
  return dir.getDirectoryHandle(takeId, { create: true });
}

async function handle(request: WorkerRequest, progress: (fraction: number, label: string) => void): Promise<AlignResults[keyof AlignResults]> {
  switch (request.type) {
    case "analyze": {
      const total = request.tracks.length + 1;
      const refSource = await OpfsTrackSource.open(request.reference.root, request.reference.manifest);
      const refEnvelope = await envelope(request.reference, refSource, (f) => progress(f / total, "Reading reference"));
      const results: AlignResults["analyze"] = {};
      for (const [index, track] of request.tracks.entries()) {
        const label = `${track.manifest.deviceName} · ${track.manifest.channelName}`;
        const source = await OpfsTrackSource.open(track.root, track.manifest);
        const base = (index + 1) / total;
        const trkEnvelope = await envelope(track, source, (f) => progress(base + (f * 0.5) / total, `Reading ${label}`));
        results[track.manifest.trackId] = await alignTrack(
          { source: refSource, envelope: refEnvelope },
          { source, envelope: trkEnvelope },
          request.priors[track.manifest.trackId],
          { onProgress: (f) => progress(base + (0.5 + f * 0.5) / total, `Matching ${label}`) },
        );
      }
      return results;
    }
    case "excerpt": {
      const out: Float32Array[] = [];
      for (const track of request.tracks) {
        const source = await OpfsTrackSource.open(track.root, track.manifest);
        out.push(await renderMono(source, track.mapping, { start: request.start, frames: request.frames, rate: request.rate, gain: track.gain }));
      }
      return out;
    }
    case "render": {
      const dir = await exportsDir(request.takeId);
      const names: string[] = [];
      for (const [index, track] of request.tracks.entries()) {
        const source = await OpfsTrackSource.open(track.root, track.manifest);
        const handle = await (await dir.getFileHandle(track.file, { create: true })).createSyncAccessHandle();
        try {
          handle.truncate(0);
          let at = handle.write(wavHeader(request.rate, source.channels, request.frames), { at: 0 });
          await renderTrack(
            source,
            track.mapping,
            { start: request.start, frames: request.frames, rate: request.rate, gain: track.gain },
            (planes) => {
              at += handle.write(toPcm24(planes), { at });
            },
            (f) => progress((index + f) / request.tracks.length, `Rendering ${track.file}`),
          );
          handle.flush();
        } finally {
          handle.close();
        }
        names.push(track.file);
      }
      return names;
    }
  }
}

self.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const request = event.data;
  let last = 0;
  const progress = (fraction: number, label: string) => {
    const now = performance.now();
    if (now - last < 100 && fraction < 1) return;
    last = now;
    self.postMessage({ id: request.id, type: "progress", fraction, label } satisfies WorkerReply);
  };
  handle(request, progress).then(
    (value) => {
      const transfer = Array.isArray(value) && value[0] instanceof Float32Array ? (value as Float32Array[]).map((v) => v.buffer) : [];
      self.postMessage({ id: request.id, type: "result", value } satisfies WorkerReply, transfer);
    },
    (error: unknown) => {
      self.postMessage({ id: request.id, type: "error", message: error instanceof Error ? error.message : String(error) } satisfies WorkerReply);
    },
  );
};
