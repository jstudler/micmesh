import workletUrl from "./mix.worklet.ts?worker&url";
import MixWorker from "./mix.worker.ts?worker";
import { MASTER_ID, type CompMeter } from "./engine";
import type { MixSettings } from "./params";
import type { MixPlan } from "./plan";
import type { MixTrackRef, MixWorkerReply, MixWorkerRequest, WorkletReply, WorkletRequest } from "./protocol";

// Peaks accumulate (max) until the UI marks them `read`, so short transients survive a slow UI frame rate.
export type LiveMeters = {
  tracks: Record<string, number>;
  master: number;
  // Compressor meters by track id; MASTER_ID holds the master bus.
  dynamics: Record<string, CompMeter>;
  at: number;
  read: boolean;
};
// Latest post-EQ block of the tapped track, replaced ~20 times a second while playing.
export type SpectrumTap = {
  id: string;
  samples: Float32Array;
  rate: number;
  at: number;
};
export type Transport = { playing: boolean; seconds: number };

export const trackRefs = (plan: MixPlan): MixTrackRef[] =>
  plan.tracks.map(({ root, manifest, mapping, gain }) => ({
    root,
    manifest,
    mapping,
    gain,
  }));

// Realtime preview: a worker renders aligned chunks ahead of the playhead and
// hands them straight to the AudioWorklet that runs the MixEngine.
export class MixPlayer {
  // Read by the meter animation every frame, never through React state.
  readonly meters: LiveMeters = {
    tracks: Object.create(null),
    master: 0,
    dynamics: Object.create(null),
    at: 0,
    read: true,
  };
  spectrum: SpectrumTap | undefined;
  private tap: string | undefined;
  private context: AudioContext | undefined;
  private node: AudioWorkletNode | undefined;
  private worker: Worker | undefined;
  private ready: Promise<void> | undefined;
  private rate: number;
  private frames: number;
  private gen = 0;
  private frame = 0;
  private playing = false;
  private loop = false;
  private closed = false;
  private settings: MixSettings | undefined;

  constructor(
    private readonly plan: MixPlan,
    private readonly onTransport: (transport: Transport) => void,
    private readonly onError: (message: string) => void,
  ) {
    this.rate = plan.rate;
    this.frames = plan.frames;
  }

  get duration() {
    return this.plan.frames / this.plan.rate;
  }

  private emit() {
    this.onTransport({
      playing: this.playing,
      seconds: this.frame / this.rate,
    });
  }

  private post(message: WorkletRequest, transfer: Transferable[] = []) {
    this.node?.port.postMessage(message, transfer);
  }

  private send(message: MixWorkerRequest, transfer: Transferable[] = []) {
    this.worker?.postMessage(message, transfer);
  }

  private ensure(): Promise<void> {
    this.ready ??= this.start();
    return this.ready;
  }

  private async start() {
    let context: AudioContext;
    try {
      context = new AudioContext({
        sampleRate: this.plan.rate,
        latencyHint: "playback",
      });
    } catch {
      context = new AudioContext({ latencyHint: "playback" });
    }
    this.context = context;
    await context.audioWorklet.addModule(workletUrl);
    if (this.closed) return;
    const seconds = this.frame / this.rate;
    this.rate = context.sampleRate;
    this.frames = Math.ceil((this.plan.frames * this.rate) / this.plan.rate);
    this.frame = Math.round(seconds * this.rate);
    const node = new AudioWorkletNode(context, "micmesh-mix", {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
    });
    node.connect(context.destination);
    node.onprocessorerror = () => this.onError("Audio preview stopped: the mix processor failed.");
    node.port.onmessage = (event: MessageEvent<WorkletReply>) => this.fromWorklet(event.data);
    this.node = node;
    const channel = new MessageChannel();
    this.post({ type: "feeder", port: channel.port1 }, [channel.port1]);
    if (this.settings) this.pushSettings();
    this.post({ type: "tap", id: this.tap ?? null });
    const worker = new MixWorker();
    worker.onmessage = (event: MessageEvent<MixWorkerReply>) => {
      if (event.data.type === "error") this.onError(event.data.message);
    };
    worker.onerror = (event) => this.onError(event.message || "Mix worker failed.");
    this.worker = worker;
    this.send({ type: "loop", loop: this.loop });
    this.send(
      {
        type: "open",
        tracks: trackRefs(this.plan),
        start: this.plan.start,
        frames: this.frames,
        rate: this.rate,
        port: channel.port2,
      },
      [channel.port2],
    );
  }

  private fromWorklet(message: WorkletReply) {
    if (message.type === "meters") {
      const meters = this.meters;
      const dynamics: Record<string, CompMeter> = Object.assign(Object.create(null), message.dynamics);
      if (message.masterDynamics) dynamics[MASTER_ID] = message.masterDynamics;
      if (meters.read) {
        meters.tracks = message.tracks;
        meters.master = message.master;
        meters.dynamics = dynamics;
      } else {
        for (const [id, peak] of Object.entries(message.tracks)) meters.tracks[id] = Math.max(meters.tracks[id] ?? 0, peak);
        meters.master = Math.max(meters.master, message.master);
        for (const [id, m] of Object.entries(dynamics)) {
          const held = meters.dynamics[id];
          meters.dynamics[id] = held
            ? { reductionDb: Math.min(held.reductionDb, m.reductionDb), levelDb: Math.max(held.levelDb, m.levelDb) }
            : m;
        }
      }
      meters.read = false;
      meters.at = performance.now();
      if (this.playing && message.playing) {
        this.frame = message.frame;
        this.emit();
      }
    } else if (message.type === "spectrum") {
      if (message.samples instanceof Float32Array && message.id === this.tap)
        this.spectrum = { id: message.id, samples: message.samples, rate: this.rate, at: performance.now() };
    } else if (message.type === "ended" && message.gen === this.gen) {
      this.playing = false;
      this.frame = this.frames;
      this.emit();
    }
  }

  private pushSettings() {
    if (!this.settings) return;
    this.post({
      type: "settings",
      settings: this.settings,
      order: this.plan.tracks.map(({ id, channels }) => ({ id, channels })),
    });
  }

  setSettings(settings: MixSettings) {
    this.settings = settings;
    this.pushSettings();
  }

  // Which track's post-EQ signal feeds `spectrum`.
  setTap(id: string | undefined) {
    if (id === this.tap) return;
    this.tap = id;
    this.spectrum = undefined;
    this.post({ type: "tap", id: id ?? null });
  }

  private restart() {
    this.gen++;
    this.post({ type: "flush", gen: this.gen });
    this.send({ type: "seek", gen: this.gen, frame: this.frame });
  }

  async play() {
    if (this.playing) return;
    await this.ensure();
    if (this.closed || !this.context) return;
    await this.context.resume();
    if (this.frame >= this.frames) this.frame = 0;
    this.playing = true;
    this.restart();
    this.post({ type: "transport", playing: true });
    this.emit();
  }

  pause() {
    this.playing = false;
    this.post({ type: "transport", playing: false });
    this.emit();
  }

  stop() {
    this.pause();
    this.seek(0);
  }

  seek(seconds: number) {
    this.frame = Math.max(0, Math.min(this.frames, Math.round(seconds * this.rate)));
    if (this.playing) this.restart();
    this.emit();
  }

  setLoop(loop: boolean) {
    this.loop = loop;
    this.send({ type: "loop", loop });
  }

  close() {
    this.closed = true;
    this.playing = false;
    this.node?.disconnect();
    this.worker?.terminate();
    void this.context?.close().catch(() => undefined);
  }
}
