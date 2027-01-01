import type { Mapping } from "../align/model";
import type { TrackManifest, TrackRoot } from "../rec/types";
import type { CompMeter, TrackInput } from "./engine";
import type { MixSettings } from "./params";

export type MixTrackRef = { root: TrackRoot; manifest: TrackManifest; mapping: Mapping; gain: number };
export type Timeline = { start: number; frames: number; rate: number };

// Main thread → mix worker.
export type MixWorkerRequest =
  | ({ type: "open"; tracks: MixTrackRef[]; port: MessagePort } & Timeline)
  | { type: "seek"; gen: number; frame: number }
  | { type: "loop"; loop: boolean }
  | ({ type: "bounce"; file: string; tracks: MixTrackRef[]; settings: MixSettings } & Timeline)
  | { type: "cancel" };

export type MixWorkerReply =
  { type: "progress"; fraction: number } | { type: "done"; file: string } | { type: "error"; message: string; aborted?: boolean };

// Feeder (worker) ↔ worklet, over a MessagePort.
export type FeedMessage =
  { type: "chunk"; gen: number; frame: number; frames: number; planes: Float32Array[][] } | { type: "end"; gen: number };
export type ConsumedMessage = { type: "consumed"; gen: number; frames: number };

// Main thread ↔ worklet.
export type WorkletRequest =
  | { type: "feeder"; port: MessagePort }
  | { type: "settings"; settings: MixSettings; order: TrackInput[] }
  | { type: "transport"; playing: boolean }
  | { type: "flush"; gen: number }
  | { type: "tap"; id: string | null };

export type WorkletReply =
  | {
      type: "meters";
      frame: number;
      playing: boolean;
      tracks: Record<string, number>;
      master: number;
      // Compressors that are on: deepest gain reduction and loudest detector level since the last message.
      dynamics: Record<string, CompMeter>;
      masterDynamics: CompMeter | null;
    }
  | { type: "ended"; gen: number }
  | { type: "spectrum"; id: string; samples: Float32Array };

export const MIXDOWN_DIR = "mixdowns";
export const FEED_CHUNK = 4096;
