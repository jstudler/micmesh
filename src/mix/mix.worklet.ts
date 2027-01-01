// Runs on the audio rendering thread: plays the aligned PCM chunks the mix
// worker renders ahead of the playhead through the MixEngine.

import { MixEngine, type TrackInput } from "./engine";
import { sanitizeMix } from "./params";
import type { ConsumedMessage, FeedMessage, WorkletReply, WorkletRequest } from "./protocol";

declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: unknown): void;

type Chunk = { frame: number; frames: number; planes: Float32Array[][] };

// Audio buffered before playback starts (or resumes after an underrun).
const PREBUFFER_SECONDS = 0.25;
const METER_HZ = 30;
const SPECTRUM_HZ = 20;

class MixProcessor extends AudioWorkletProcessor {
  private readonly engine = new MixEngine(sampleRate, 128);
  private order: TrackInput[] = [];
  private scratch: Float32Array[][] = [];
  private scratchFrames = 0;
  private feeder: MessagePort | undefined;
  private queue: Chunk[] = [];
  private offset = 0;
  private buffered = 0;
  private gen = -1;
  private endGen = -1;
  private consumed = 0;
  private frame = 0;
  private playing = false;
  private started = false;
  private sinceMeter = 0;
  private sinceSpectrum = 0;
  private tap: string | undefined;
  private readonly prebuffer = Math.round(PREBUFFER_SECONDS * sampleRate);
  private readonly meterFrames = Math.round(sampleRate / METER_HZ);
  private readonly spectrumFrames = Math.round(sampleRate / SPECTRUM_HZ);

  constructor() {
    super();
    this.port.onmessage = (event: MessageEvent<WorkletRequest>) => this.control(event.data);
  }

  private control(message: WorkletRequest) {
    switch (message.type) {
      case "feeder":
        this.feeder = message.port;
        this.feeder.onmessage = (event: MessageEvent<FeedMessage>) => this.feed(event.data);
        break;
      case "settings":
        this.order = message.order.map(({ id, channels }) => ({ id: String(id), channels: channels === 2 ? 2 : 1 }));
        this.engine.setSettings(sanitizeMix(message.settings), this.order);
        this.allocate(Math.max(128, this.scratchFrames));
        break;
      case "transport":
        this.playing = message.playing;
        break;
      case "tap":
        this.tap = typeof message.id === "string" ? message.id : undefined;
        this.engine.setTap(this.tap);
        break;
      case "flush":
        this.gen = message.gen;
        this.queue = [];
        this.offset = 0;
        this.buffered = 0;
        this.consumed = 0;
        this.started = false;
        break;
    }
  }

  private feed(message: FeedMessage) {
    if (message.gen !== this.gen) return;
    if (message.type === "end") {
      this.endGen = message.gen;
      return;
    }
    this.endGen = -1;
    if (!this.queue.length) this.frame = message.frame;
    this.queue.push({ frame: message.frame, frames: message.frames, planes: message.planes });
    this.buffered += message.frames;
  }

  private allocate(frames: number) {
    this.scratchFrames = frames;
    this.scratch = this.order.map((track) => Array.from({ length: track.channels }, () => new Float32Array(frames)));
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const out = outputs[0];
    const left = out[0];
    const right = out[1] ?? new Float32Array(left.length);
    const n = left.length;
    const ended = this.endGen === this.gen;
    if (!this.started && this.playing && (this.buffered >= this.prebuffer || (ended && this.buffered > 0))) this.started = true;
    if (this.playing && ended && !this.queue.length) {
      this.playing = false;
      this.post({ type: "ended", gen: this.gen });
    }
    if (!this.playing || !this.started) {
      left.fill(0);
      right.fill(0);
    } else {
      if (n > this.scratchFrames) this.allocate(n);
      this.fill(n);
      this.engine.process(this.scratch, n, left, right);
      this.sinceSpectrum += n;
      if (this.tap !== undefined && this.sinceSpectrum >= this.spectrumFrames) {
        this.sinceSpectrum = 0;
        const samples = this.engine.readTap();
        if (samples) this.port.postMessage({ type: "spectrum", id: this.tap, samples } satisfies WorkletReply, [samples.buffer]);
      }
      if (!this.queue.length) {
        this.started = false;
        if (ended) {
          this.playing = false;
          this.post({ type: "ended", gen: this.gen });
        }
      }
    }
    this.sinceMeter += n;
    if (this.sinceMeter >= this.meterFrames) {
      this.sinceMeter = 0;
      const { tracks, master } = this.engine.meters();
      const dynamics = this.engine.dynamics();
      this.post({
        type: "meters",
        frame: this.frame,
        playing: this.playing,
        tracks,
        master,
        dynamics: dynamics.tracks,
        masterDynamics: dynamics.master,
      });
    }
    return true;
  }

  // Copies the next n frames of the queue into the per-track scratch buffers.
  private fill(n: number) {
    let filled = 0;
    let finished = false;
    while (filled < n && this.queue.length) {
      const chunk = this.queue[0];
      const take = Math.min(n - filled, chunk.frames - this.offset);
      for (let k = 0; k < this.scratch.length; k++) {
        const planes = chunk.planes[k];
        const dst = this.scratch[k];
        for (let c = 0; c < dst.length; c++) {
          const src = planes?.[c] ?? planes?.[0];
          if (src) dst[c].set(src.subarray(this.offset, this.offset + take), filled);
          else dst[c].fill(0, filled, filled + take);
        }
      }
      filled += take;
      this.offset += take;
      this.buffered -= take;
      this.consumed += take;
      this.frame = chunk.frame + this.offset;
      if (this.offset >= chunk.frames) {
        this.queue.shift();
        this.offset = 0;
        finished = true;
        if (this.queue.length) this.frame = this.queue[0].frame;
      }
    }
    if (filled < n) for (const planes of this.scratch) for (const plane of planes) plane.fill(0, filled, n);
    if (finished) this.feeder?.postMessage({ type: "consumed", gen: this.gen, frames: this.consumed } satisfies ConsumedMessage);
  }

  private post(message: WorkletReply) {
    this.port.postMessage(message);
  }
}

registerProcessor("micmesh-mix", MixProcessor);
