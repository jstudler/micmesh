/// <reference lib="webworker" />
import { OpfsTrackSource } from "../align/source";
import { bounceMix, wavSink } from "./bounce";
import { sanitizeMix } from "./params";
import {
  FEED_CHUNK,
  MIXDOWN_DIR,
  type ConsumedMessage,
  type FeedMessage,
  type MixTrackRef,
  type MixWorkerReply,
  type MixWorkerRequest,
} from "./protocol";
import { PlacedStream } from "./stream";

declare const self: DedicatedWorkerGlobalScope;

// Seconds rendered ahead of the playhead; bounds the worklet's queue.
const AHEAD_SECONDS = 1.5;

const reply = (message: MixWorkerReply) => self.postMessage(message);

async function streams(tracks: MixTrackRef[], start: number, rate: number) {
  return Promise.all(
    tracks.map(async (track) => {
      const source = await OpfsTrackSource.open(track.root, track.manifest);
      return new PlacedStream(source, track.mapping, { start, rate, gain: track.gain });
    }),
  );
}

// Renders aligned PCM chunks ahead of the worklet's playhead.
class Feeder {
  private gen = -1;
  private next = 0;
  private sent = 0;
  private consumed = 0;
  private ended = false;
  private running = false;
  loop = false;
  private readonly ahead: number;

  constructor(
    private readonly tracks: PlacedStream[],
    private readonly port: MessagePort,
    private readonly frames: number,
    rate: number,
  ) {
    this.ahead = Math.round(AHEAD_SECONDS * rate);
    port.onmessage = (event: MessageEvent<ConsumedMessage>) => {
      const { gen, frames: consumed } = event.data;
      if (gen !== this.gen || typeof consumed !== "number") return;
      this.consumed = consumed;
      void this.pump();
    };
  }

  seek(gen: number, frame: number) {
    this.gen = gen;
    this.next = Math.max(0, Math.min(this.frames, Math.floor(frame)));
    this.sent = 0;
    this.consumed = 0;
    this.ended = false;
    void this.pump();
  }

  setLoop(loop: boolean) {
    this.loop = loop;
    if (loop && this.ended) {
      this.ended = false;
      void this.pump();
    }
  }

  private async pump() {
    if (this.running || this.gen < 0) return;
    this.running = true;
    try {
      while (!this.ended && this.sent - this.consumed < this.ahead) {
        const gen = this.gen;
        let frame = this.next;
        if (frame >= this.frames) {
          if (!this.loop || this.frames === 0) {
            this.ended = true;
            this.port.postMessage({ type: "end", gen } satisfies FeedMessage);
            break;
          }
          frame = 0;
        }
        const count = Math.min(FEED_CHUNK, this.frames - frame);
        const planes = await Promise.all(this.tracks.map((track) => track.render(frame, count)));
        if (gen !== this.gen) continue;
        this.port.postMessage(
          { type: "chunk", gen, frame, frames: count, planes } satisfies FeedMessage,
          planes.flat().map((p) => p.buffer),
        );
        this.next = frame + count;
        this.sent += count;
      }
    } catch (error) {
      reply({ type: "error", message: error instanceof Error ? error.message : String(error) });
    } finally {
      this.running = false;
    }
  }
}

let feeder: Feeder | undefined;
let pendingSeek: { gen: number; frame: number } | undefined;
let pendingLoop = false;
let bounceAbort: AbortController | undefined;

async function bounce(request: Extract<MixWorkerRequest, { type: "bounce" }>) {
  const abort = (bounceAbort = new AbortController());
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle(MIXDOWN_DIR, { create: true });
  const handle = await (await dir.getFileHandle(request.file, { create: true })).createSyncAccessHandle();
  let ok = false;
  try {
    handle.truncate(0);
    const tracks = await streams(request.tracks, request.start, request.rate);
    let at = 0;
    const { header, sink } = wavSink(request.rate, request.frames, (bytes) => {
      at += handle.write(bytes, { at });
    });
    at = handle.write(header, { at: 0 });
    let last = 0;
    await bounceMix(
      {
        tracks: tracks.map((stream, k) => Object.assign(stream, { id: request.tracks[k].manifest.trackId })),
        settings: sanitizeMix(request.settings),
        frames: request.frames,
        rate: request.rate,
        signal: abort.signal,
        onProgress: (fraction) => {
          const now = performance.now();
          if (now - last < 100 && fraction < 1) return;
          last = now;
          reply({ type: "progress", fraction });
        },
      },
      sink,
    );
    handle.flush();
    ok = true;
  } finally {
    handle.close();
    if (!ok) await dir.removeEntry(request.file).catch(() => undefined);
  }
}

self.onmessage = (event: MessageEvent<MixWorkerRequest>) => {
  const request = event.data;
  switch (request.type) {
    case "open":
      streams(request.tracks, request.start, request.rate).then(
        (tracks) => {
          feeder = new Feeder(tracks, request.port, request.frames, request.rate);
          feeder.setLoop(pendingLoop);
          if (pendingSeek) feeder.seek(pendingSeek.gen, pendingSeek.frame);
        },
        (error: unknown) => reply({ type: "error", message: error instanceof Error ? error.message : String(error) }),
      );
      break;
    case "seek":
      pendingSeek = { gen: request.gen, frame: request.frame };
      feeder?.seek(request.gen, request.frame);
      break;
    case "loop":
      pendingLoop = request.loop;
      feeder?.setLoop(request.loop);
      break;
    case "bounce":
      bounce(request).then(
        () => reply({ type: "done", file: request.file }),
        (error: unknown) =>
          reply({
            type: "error",
            message: error instanceof Error ? error.message : String(error),
            aborted: error instanceof DOMException && error.name === "AbortError",
          }),
      );
      break;
    case "cancel":
      bounceAbort?.abort();
      break;
  }
};
