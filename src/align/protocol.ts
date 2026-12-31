import type { TrackManifest, TrackRoot } from "../rec/types";
import type { AutoAlignment, Mapping } from "./model";

export type TrackRef = { root: TrackRoot; manifest: TrackManifest };
export type PlacedTrack = TrackRef & { mapping: Mapping; gain: number };

export type AlignRequest =
  | { type: "analyze"; reference: TrackRef; tracks: TrackRef[]; priors: Record<string, Mapping | undefined> }
  // Mono excerpt of each track on the reference timeline (waveform view, preview).
  | { type: "excerpt"; tracks: PlacedTrack[]; start: number; frames: number; rate: number }
  // Writes one 24-bit WAV per track to OPFS exports/<takeId>/<file>.
  | { type: "render"; takeId: string; tracks: (PlacedTrack & { file: string })[]; start: number; frames: number; rate: number };

export type AlignResults = {
  analyze: Record<string, AutoAlignment>;
  excerpt: Float32Array[];
  render: string[];
};

export type WorkerRequest = AlignRequest & { id: number };

export type WorkerReply =
  | { id: number; type: "progress"; fraction: number; label: string }
  | { id: number; type: "result"; value: unknown }
  | { id: number; type: "error"; message: string };

export const EXPORTS_DIR = "exports";
