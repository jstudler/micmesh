import meterUrl from "./meter.worklet.ts?worker&url";
import { LevelBus } from "./levels";
import {
  MIN_SAMPLE_RATE,
  errorName,
  openStream,
  reportsLowRate,
  resumeWithin,
  type InputDevice,
} from "./context";
import {
  deniedHint,
  loadChannelPrefs,
  queryMicPermission,
  rememberHint,
  saveChannelPrefs,
  type ChannelPrefs,
  type MicPermission,
} from "./permission";
import { freeInput, inputsTaken, isChannelMode, isInputIndex, resolveRoute, type ChannelMode, type Route } from "./routing";

export type MicStatus = "idle" | "requesting" | "ready" | "recovering" | "unsupported" | "error";

export type ChannelState = {
  id: string;
  name: string;
  deviceId: string;
  status: MicStatus;
  message: string;
  sampleRate?: number;
  channelCount?: number;
  // Requested layout and first input (0-based); the effective input while live.
  mode: ChannelMode;
  firstInput: number;
  // Channels the open input delivers.
  inputCount?: number;
  // Recorded channels while live (stereo falls back to 1 on a mono input).
  width?: 1 | 2;
  muted: boolean;
  // The channel's input bus. Recorders tap it, so swapping or recovering the
  // mic doesn't end a take.
  input?: AudioNode;
  levels: LevelBus;
};

export type InputsState = {
  devices: InputDevice[];
  permission: MicPermission;
  isRefreshing: boolean;
  // The shared AudioContext is suspended until the user taps the page.
  blocked: boolean;
  context?: AudioContext;
  hint: string;
  channels: ChannelState[];
};

export type StartOptions = {
  deviceId?: string;
  // Not triggered by a click (page load, host command): never escalate to a prompt-blocking error.
  auto?: boolean;
  // Reopening after the OS ended the track; keeps the audio graph and any take running.
  recovering?: boolean;
};

const RECOVER_DELAY_MS = 1500;
const MAX_RECOVER_ATTEMPTS = 20;
const MAX_NAME_LENGTH = 40;

type Graph = { context: AudioContext; bus: GainNode; meter: AudioWorkletNode; silent: GainNode };
// Picks the chosen inputs out of the stream: source → splitter → merger → bus.
type Picker = { splitter: ChannelSplitterNode; merger: ChannelMergerNode };

class Channel {
  status: MicStatus = "idle";
  message = "";
  sampleRate?: number;
  channelCount?: number;
  muted = false;
  readonly levels = new LevelBus();
  graph?: Graph;
  stream?: MediaStream;
  source?: MediaStreamAudioSourceNode;
  picker?: Picker;
  mode: ChannelMode;
  input: number;
  inputCount?: number;
  route?: Route;
  // Currently meant to be capturing (survives interruptions).
  wantOn = false;
  // Persisted choice; restored on the next page load.
  prefOn: boolean;
  busy = false;
  attempt = 0;
  recover: { timer?: number; attempts: number } = { attempts: 0 };
  id: string;
  name: string;
  deviceId: string;

  constructor(prefs: ChannelPrefs) {
    this.id = prefs.id;
    this.name = prefs.name;
    this.deviceId = prefs.deviceId ?? "";
    this.prefOn = prefs.on;
    this.mode = isChannelMode(prefs.mode) ? prefs.mode : "mono";
    this.input = isInputIndex(prefs.input) ? prefs.input : 0;
  }
}

function randomId(): string {
  return `ch${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}`;
}

// All audio inputs ("channels") of this device. One AudioContext is shared,
// so every channel of a device runs on the same clock. Each channel has its
// own stream, graph (source → bus → meter) and recovery state.
export class InputManager {
  private channels: Channel[];
  private devices: InputDevice[] = [];
  // Channels each interface delivered when opened.
  private inputCounts = new Map<string, number>();
  private permission: MicPermission = "unknown";
  private isRefreshing = false;
  private blocked = false;
  private hint = "";
  private context?: AudioContext;
  private meterLoaded = new WeakMap<AudioContext, Promise<void>>();
  private listeners = new Set<() => void>();
  private snapshot: InputsState;

  constructor() {
    this.channels = loadChannelPrefs().map((prefs) => new Channel(prefs));
    this.snapshot = this.buildSnapshot();
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = () => this.snapshot;

  // Starts device listing, permission tracking and restores channels that
  // were on. Returns a cleanup that releases every input (prefs are kept).
  attach(): () => void {
    let detached = false;
    let permissionStatus: PermissionStatus | undefined;
    const saved = new Map(loadChannelPrefs().map((prefs) => [prefs.id, prefs.on]));
    for (const channel of this.channels) channel.prefOn = saved.get(channel.id) ?? channel.prefOn;

    void this.refreshDevices();
    void queryMicPermission().then(async ({ state, status }) => {
      if (detached) return;
      this.permission = state;
      permissionStatus = status;
      if (status) {
        status.onchange = () => {
          this.permission = status.state;
          if (status.state === "granted") void this.refreshDevices();
          if (status.state === "denied") {
            for (const channel of this.channels) {
              if (!channel.wantOn) continue;
              channel.wantOn = false;
              this.closeChannel(channel);
              channel.status = "error";
              channel.message = deniedHint();
            }
          }
          this.emit();
        };
      }
      const wanted = this.channels.filter((channel) => channel.prefOn);
      if (state === "granted" || state === "unknown") {
        // One at a time: some devices can't open two captures concurrently.
        for (const channel of wanted) {
          if (detached) return;
          await this.start(channel.id, { auto: true });
        }
      } else if (state === "prompt") {
        for (const channel of wanted) channel.message = "Tap the button to turn the microphone back on.";
        if (wanted.length) this.hint = rememberHint();
      } else {
        for (const channel of wanted) {
          channel.status = "error";
          channel.message = deniedHint();
        }
      }
      this.emit();
    });

    // Any tap unlocks a suspended context; returning to the page resumes audio
    // and reopens mics the OS took away while hidden.
    const unlock = () => {
      const ctx = this.context;
      if (ctx && ctx.state !== "running" && ctx.state !== "closed") {
        void ctx.resume().then(
          () => this.setBlocked((ctx.state as string) !== "running"),
          () => undefined,
        );
      }
    };
    const onVisibility = () => {
      if (document.visibilityState !== "visible") return;
      unlock();
      for (const channel of this.channels) {
        if (channel.wantOn && !channel.stream && !channel.busy) {
          void this.start(channel.id, { recovering: true });
        }
      }
    };
    const onDeviceChange = () => void this.refreshDevices();
    document.addEventListener("pointerdown", unlock, true);
    document.addEventListener("keydown", unlock, true);
    document.addEventListener("visibilitychange", onVisibility);
    navigator.mediaDevices?.addEventListener?.("devicechange", onDeviceChange);

    return () => {
      detached = true;
      if (permissionStatus) permissionStatus.onchange = null;
      document.removeEventListener("pointerdown", unlock, true);
      document.removeEventListener("keydown", unlock, true);
      document.removeEventListener("visibilitychange", onVisibility);
      navigator.mediaDevices?.removeEventListener?.("devicechange", onDeviceChange);
      for (const channel of this.channels) {
        channel.wantOn = false;
        this.closeChannel(channel);
      }
    };
  }

  async refreshDevices() {
    if (!navigator.mediaDevices?.enumerateDevices) {
      for (const channel of this.channels) {
        channel.status = "error";
        channel.message = "This browser does not support microphone selection.";
      }
      this.emit();
      return;
    }
    this.isRefreshing = true;
    this.emit();
    try {
      const mics = (await navigator.mediaDevices.enumerateDevices())
        .filter((device) => device.kind === "audioinput" && !reportsLowRate(device))
        .map((device, index) => ({
          deviceId: device.deviceId,
          label: device.label || `Microphone ${index + 1}`,
        }));
      this.devices = mics;
      // Before permission, ids are blank; keep the remembered choice until real ids show up.
      if (mics.some((device) => device.deviceId)) {
        for (const channel of this.channels) {
          if (!mics.some((device) => device.deviceId === channel.deviceId)) {
            channel.deviceId = this.freeDevice(channel.id) ?? mics[0].deviceId;
          }
        }
      }
    } catch (error) {
      for (const channel of this.channels) {
        channel.status = "error";
        channel.message =
          error instanceof Error ? `Could not list microphones: ${error.message}` : "Could not list microphones.";
      }
    } finally {
      this.isRefreshing = false;
      this.emit();
    }
  }

  async start(id: string, options: StartOptions = {}) {
    const channel = this.find(id);
    if (!channel) return;
    const attempt = ++channel.attempt;
    window.clearTimeout(channel.recover.timer);
    channel.busy = true;
    const recovering = options.recovering === true;
    const deviceId = options.deviceId ?? (channel.deviceId || undefined);

    // Created synchronously so a click still counts as the gesture that unlocks audio.
    const ctx = this.ensureContext();
    void ctx?.resume().catch(() => undefined);
    if (!recovering) {
      channel.status = "requesting";
      channel.message = "";
      this.emit();
    }

    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error("Microphone access is unavailable. Open this app over HTTPS.");
      }
      if (!ctx?.audioWorklet) throw new Error("This browser lacks the audio features needed to record.");
      await this.ensureGraph(channel, ctx);
      // Some devices (iOS) can't hold two captures of one mic, so release the old one first.
      this.dropStream(channel);
      const media = await openStream(deviceId, options.auto === true || recovering);
      if (attempt !== channel.attempt) {
        media.getTracks().forEach((track) => track.stop());
        return;
      }

      const track = media.getAudioTracks()[0];
      const settings = track?.getSettings() ?? {};
      if (typeof settings.sampleRate === "number" && settings.sampleRate < MIN_SAMPLE_RATE) {
        media.getTracks().forEach((item) => item.stop());
        this.closeChannel(channel);
        channel.sampleRate = settings.sampleRate;
        channel.status = "unsupported";
        channel.message = `${(settings.sampleRate / 1000).toFixed(1)} kHz is below the 44.1 kHz minimum. Choose another microphone.`;
        this.emit();
        await this.refreshDevices();
        return;
      }

      const source = ctx.createMediaStreamSource(media);
      channel.stream = media;
      channel.source = source;
      channel.inputCount = typeof settings.channelCount === "number" && settings.channelCount > 0 ? settings.channelCount : 1;
      if (track) {
        track.onended = () => {
          if (!channel.wantOn || channel.stream !== media) return;
          this.dropStream(channel);
          this.scheduleRecover(channel);
        };
        track.onmute = () => this.setMuted(channel, true);
        track.onunmute = () => this.setMuted(channel, false);
        channel.muted = track.muted;
      }

      channel.wantOn = true;
      channel.prefOn = true;
      channel.recover.attempts = 0;
      const actualId = settings.deviceId || deviceId || "";
      if (actualId) channel.deviceId = actualId;
      if (channel.deviceId) this.inputCounts.set(channel.deviceId, channel.inputCount);
      // A recovering take keeps its layout; only the inputs are picked again.
      this.applyRoute(channel, recovering ? channel.route?.mode : undefined);
      this.savePrefs();
      this.permission = "granted";
      channel.sampleRate = typeof settings.sampleRate === "number" ? settings.sampleRate : undefined;
      channel.status = "ready";
      channel.message =
        channel.route?.note ??
        (typeof settings.sampleRate === "number"
          ? `Input ready at ${(settings.sampleRate / 1000).toFixed(1)} kHz.`
          : "Input ready. This browser does not report the microphone sample rate.");
      channel.busy = false;
      this.emit();
      const running = await resumeWithin(ctx);
      if (attempt === channel.attempt) this.setBlocked(!running);
      await this.refreshDevices();
    } catch (error) {
      if (attempt !== channel.attempt) return;
      channel.busy = false;
      const text = error instanceof Error ? error.message : "Could not start the selected microphone.";
      if (errorName(error) === "NotAllowedError" || errorName(error) === "SecurityError") {
        this.closeChannel(channel);
        if (options.auto || recovering) {
          // Without a click the browser may refuse; wait for the user instead of forgetting "on".
          channel.status = "idle";
          channel.message = "Tap the button to turn the microphone back on.";
          this.hint = rememberHint();
        } else {
          channel.wantOn = false;
          channel.prefOn = false;
          this.savePrefs();
          channel.status = "error";
          channel.message = deniedHint();
          this.permission = (await queryMicPermission()).state;
        }
        this.emit();
        return;
      }
      if (recovering && channel.wantOn) {
        this.scheduleRecover(channel);
        return;
      }
      this.closeChannel(channel);
      channel.status = "error";
      channel.message = text;
      this.emit();
    }
  }

  release(id: string) {
    const channel = this.find(id);
    if (!channel) return;
    channel.wantOn = false;
    channel.prefOn = false;
    this.savePrefs();
    this.closeChannel(channel);
    channel.status = "idle";
    channel.message = "Microphone released.";
    if (!this.channels.some((item) => item.wantOn)) this.hint = "";
    this.emit();
  }

  select(id: string, deviceId: string) {
    const channel = this.find(id);
    if (!channel || deviceId === channel.deviceId) return;
    channel.deviceId = deviceId;
    channel.input = this.freeInputOn(deviceId, id) ?? 0;
    if (channel.wantOn) void this.start(id, { deviceId });
    else this.savePrefs();
    this.emit();
  }

  // Mono or stereo. Applied right away when live (the stream already has every input).
  setMode(id: string, mode: ChannelMode) {
    const channel = this.find(id);
    if (!channel || channel.mode === mode) return;
    channel.mode = mode;
    if (mode === "stereo") channel.input -= channel.input % 2;
    this.reroute(channel);
  }

  // First input (0-based) of the channel; stereo uses it and the next one.
  setInput(id: string, index: number) {
    const channel = this.find(id);
    if (!channel || !isInputIndex(index)) return;
    channel.input = channel.mode === "stereo" ? index - (index % 2) : index;
    this.reroute(channel);
  }

  private reroute(channel: Channel) {
    if (channel.source) {
      this.applyRoute(channel);
      if (channel.status === "ready") channel.message = channel.route?.note ?? `${channel.route?.mode === "stereo" ? "Stereo" : "Mono"} from ${this.routeText(channel)}.`;
    }
    this.savePrefs();
    this.emit();
  }

  private routeText(channel: Channel): string {
    const picks = channel.route?.picks ?? [];
    return picks.length > 1 ? `inputs ${picks.map((pick) => pick + 1).join("/")}` : `input ${(picks[0] ?? 0) + 1}`;
  }

  // Wires the chosen inputs of the open stream into the bus. `keepMode`
  // holds the bus layout (a take may be running while the mic recovers).
  private applyRoute(channel: Channel, keepMode?: ChannelMode) {
    const { source, graph } = channel;
    this.dropPicker(channel);
    if (!source || !graph) return;
    const route = resolveRoute(channel.mode, channel.input, channel.inputCount ?? 1);
    let picks = route.picks;
    if (keepMode && keepMode !== route.mode) {
      // Pad with silence (a missing input reads as zeros) or drop the second side.
      picks = keepMode === "stereo" ? [route.index, route.index + 1] : [route.index];
    }
    const ctx = graph.context;
    const splitter = ctx.createChannelSplitter(Math.max(channel.inputCount ?? 1, ...picks.map((pick) => pick + 1)));
    const merger = ctx.createChannelMerger(picks.length);
    picks.forEach((pick, output) => splitter.connect(merger, pick, output));
    graph.bus.channelCount = picks.length;
    source.connect(splitter);
    merger.connect(graph.bus);
    channel.picker = { splitter, merger };
    channel.route = { ...route, mode: picks.length > 1 ? "stereo" : "mono", picks };
  }

  private dropPicker(channel: Channel) {
    const picker = channel.picker;
    channel.picker = undefined;
    if (!picker) return;
    channel.source?.disconnect();
    picker.splitter.disconnect();
    picker.merger.disconnect();
  }

  // Adds a channel on an input no other channel uses: a free interface
  // first, else a spare input of a multichannel one. Turns it on when the
  // browser already granted microphone access.
  addChannel(options: { auto?: boolean } = {}): string | undefined {
    const slot = this.freeSlot();
    if (this.devices.length && slot === undefined) return undefined;
    const used = new Set(this.channels.map((channel) => channel.name));
    let number = this.channels.length + 1;
    while (used.has(`Channel ${number}`)) number += 1;
    const channel = new Channel({ id: randomId(), name: `Channel ${number}`, deviceId: slot?.deviceId, on: false, input: slot?.input });
    this.channels.push(channel);
    this.savePrefs();
    this.emit();
    if (this.permission === "granted" || this.channels.some((item) => item.status === "ready")) {
      void this.start(channel.id, { auto: options.auto });
    }
    return channel.id;
  }

  // Every device keeps at least one channel.
  removeChannel(id: string) {
    const channel = this.find(id);
    if (!channel || this.channels.length <= 1) return;
    channel.wantOn = false;
    this.closeChannel(channel);
    this.channels = this.channels.filter((item) => item !== channel);
    this.savePrefs();
    this.emit();
  }

  renameChannel(id: string, name: string) {
    const channel = this.find(id);
    const trimmed = name.replace(/\s+/g, " ").trim().slice(0, MAX_NAME_LENGTH);
    if (!channel || !trimmed || trimmed === channel.name) return;
    channel.name = trimmed;
    this.savePrefs();
    this.emit();
  }

  canAddChannel(): boolean {
    return this.freeSlot() !== undefined;
  }

  // Inputs each interface is known to deliver.
  inputCount(deviceId: string): number | undefined {
    return this.inputCounts.get(deviceId);
  }

  private freeInputOn(deviceId: string, exceptId?: string): number | undefined {
    const taken = this.channels
      .filter((channel) => channel.id !== exceptId && channel.deviceId === deviceId)
      .flatMap((channel) => inputsTaken(channel.mode, channel.input));
    return freeInput(this.inputCounts.get(deviceId) ?? 1, taken);
  }

  private freeSlot(): { deviceId: string; input: number } | undefined {
    const deviceId = this.freeDevice();
    if (deviceId !== undefined) return { deviceId, input: 0 };
    for (const device of this.devices) {
      if (!device.deviceId) continue;
      const input = this.freeInputOn(device.deviceId);
      if (input !== undefined) return { deviceId: device.deviceId, input };
    }
    return undefined;
  }

  async resume() {
    const ctx = this.context;
    if (ctx) this.setBlocked(!(await resumeWithin(ctx)));
  }

  // First listed input not used by another channel.
  private freeDevice(exceptId?: string): string | undefined {
    const used = new Set(this.channels.filter((channel) => channel.id !== exceptId).map((channel) => channel.deviceId));
    return this.devices.find((device) => device.deviceId && !used.has(device.deviceId))?.deviceId;
  }

  private find(id: string): Channel | undefined {
    return this.channels.find((channel) => channel.id === id);
  }

  private ensureContext(): AudioContext | undefined {
    if (this.context && this.context.state !== "closed") return this.context;
    if (!window.AudioContext) return undefined;
    const ctx = new AudioContext();
    ctx.onstatechange = () => this.setBlocked(ctx.state !== "running" && ctx.state !== "closed");
    this.context = ctx;
    return ctx;
  }

  private async ensureGraph(channel: Channel, ctx: AudioContext): Promise<Graph> {
    if (channel.graph?.context === ctx) return channel.graph;
    let loading = this.meterLoaded.get(ctx);
    if (!loading) {
      loading = ctx.audioWorklet.addModule(meterUrl);
      this.meterLoaded.set(ctx, loading);
    }
    await loading;
    if (ctx.state === "closed") throw new Error("Audio was shut down.");
    const bus = ctx.createGain();
    // Exactly the picked inputs: no up- or down-mixing on the way to recorders.
    bus.channelCountMode = "explicit";
    bus.channelInterpretation = "discrete";
    bus.channelCount = 1;
    const meter = new AudioWorkletNode(ctx, "micmesh-meter", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCountMode: "max",
    });
    // Safari only processes nodes that reach the destination; keep it silent.
    const silent = ctx.createGain();
    silent.gain.value = 0;
    bus.connect(meter).connect(silent).connect(ctx.destination);
    meter.port.onmessage = (event: MessageEvent<{ peaks: number[]; channels: number }>) => {
      channel.levels.push(event.data.peaks);
      const count = event.data.channels;
      if (count && count !== channel.channelCount) {
        channel.channelCount = count;
        this.emit();
      }
    };
    channel.graph = { context: ctx, bus, meter, silent };
    return channel.graph;
  }

  private dropStream(channel: Channel) {
    const stream = channel.stream;
    channel.stream = undefined;
    stream?.getTracks().forEach((track) => {
      track.onended = null;
      track.onmute = null;
      track.onunmute = null;
      track.stop();
    });
    this.dropPicker(channel);
    channel.source?.disconnect();
    channel.source = undefined;
    channel.muted = false;
  }

  private closeChannel(channel: Channel) {
    channel.attempt += 1;
    channel.busy = false;
    window.clearTimeout(channel.recover.timer);
    this.dropStream(channel);
    const graph = channel.graph;
    channel.graph = undefined;
    if (graph) {
      graph.meter.port.onmessage = null;
      graph.bus.disconnect();
      graph.meter.disconnect();
      graph.silent.disconnect();
    }
    channel.levels.clear();
    channel.channelCount = undefined;
    channel.sampleRate = undefined;
    channel.route = undefined;
    if (!this.channels.some((item) => item.graph)) {
      const ctx = this.context;
      this.context = undefined;
      this.blocked = false;
      if (ctx) {
        ctx.onstatechange = null;
        if (ctx.state !== "closed") void ctx.close();
      }
    }
  }

  private scheduleRecover(channel: Channel) {
    const state = channel.recover;
    window.clearTimeout(state.timer);
    if (!channel.wantOn) return;
    if (state.attempts >= MAX_RECOVER_ATTEMPTS) {
      channel.wantOn = false;
      this.closeChannel(channel);
      channel.status = "error";
      channel.message = "The microphone could not be reopened. Turn it on again.";
      this.emit();
      return;
    }
    channel.status = "recovering";
    channel.message = "Microphone interrupted. Reconnecting…";
    this.emit();
    // While hidden, the visibilitychange handler retries instead.
    state.timer = window.setTimeout(() => {
      if (document.visibilityState !== "visible") return;
      state.attempts += 1;
      void this.start(channel.id, { recovering: true });
    }, RECOVER_DELAY_MS);
  }

  private setBlocked(blocked: boolean) {
    if (this.blocked === blocked) return;
    this.blocked = blocked;
    this.emit();
  }

  private setMuted(channel: Channel, muted: boolean) {
    channel.muted = muted;
    this.emit();
  }

  private savePrefs() {
    saveChannelPrefs(
      this.channels.map((channel) => ({
        id: channel.id,
        name: channel.name,
        deviceId: channel.deviceId || undefined,
        on: channel.prefOn,
        mode: channel.mode,
        input: channel.input,
      })),
    );
  }

  private buildSnapshot(): InputsState {
    return {
      devices: this.devices,
      permission: this.permission,
      isRefreshing: this.isRefreshing,
      blocked: this.blocked,
      context: this.context,
      hint: this.hint,
      channels: this.channels.map((channel) => ({
        id: channel.id,
        name: channel.name,
        deviceId: channel.deviceId,
        status: channel.status,
        message: channel.message,
        sampleRate: channel.sampleRate,
        channelCount: channel.channelCount,
        mode: channel.mode,
        firstInput: channel.route?.index ?? channel.input,
        inputCount: channel.source ? channel.inputCount : this.inputCounts.get(channel.deviceId),
        width: channel.route ? (channel.route.picks.length > 1 ? 2 : 1) : undefined,
        muted: channel.muted,
        input: channel.status === "ready" || channel.status === "recovering" ? channel.graph?.bus : undefined,
        levels: channel.levels,
      })),
    };
  }

  private emit() {
    this.snapshot = this.buildSnapshot();
    for (const listener of this.listeners) listener();
  }
}
