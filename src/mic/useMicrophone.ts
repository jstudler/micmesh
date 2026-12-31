import { useCallback, useEffect, useRef, useState } from "react";
import meterUrl from "./meter.worklet.ts?worker&url";
import { LevelBus } from "./levels";
import {
  deniedHint,
  loadMicPrefs,
  queryMicPermission,
  rememberHint,
  saveMicPrefs,
  type MicPermission,
} from "./permission";

export type InputDevice = { deviceId: string; label: string };

export type MicStatus = "idle" | "requesting" | "ready" | "recovering" | "unsupported" | "error";

export const MIN_SAMPLE_RATE = 44_100;

const RECOVER_DELAY_MS = 1500;
const MAX_RECOVER_ATTEMPTS = 20;

type StartOptions = {
  // Not triggered by a click (page load, host command): never escalate to a prompt-blocking error.
  auto?: boolean;
  // Reopening after the OS ended the track; keeps the audio graph and any take running.
  recovering?: boolean;
};

// Audio graph that outlives individual mic streams: source → bus → meter.
// Recorders tap `bus`, so swapping or recovering the mic doesn't end a take.
type Graph = { context: AudioContext; bus: GainNode; meter: AudioWorkletNode };

function reportsLowRate(device: MediaDeviceInfo): boolean {
  const rateRange = (device as InputDeviceInfo).getCapabilities?.()?.sampleRate;
  return (
    typeof rateRange === "object" &&
    rateRange !== null &&
    typeof rateRange.max === "number" &&
    rateRange.max < MIN_SAMPLE_RATE
  );
}

function errorName(error: unknown): string {
  return typeof error === "object" && error !== null ? String((error as { name?: unknown }).name) : "";
}

async function openStream(deviceId: string | undefined, fallback: boolean): Promise<MediaStream> {
  const audio: MediaTrackConstraints = {
    channelCount: { ideal: 2 },
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
  };
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: deviceId ? { ...audio, deviceId: { exact: deviceId } } : audio,
    });
  } catch (error) {
    const missing = ["OverconstrainedError", "NotFoundError"].includes(errorName(error));
    if (!fallback || !deviceId || !missing) throw error;
    return navigator.mediaDevices.getUserMedia({ audio });
  }
}

// resume() never settles while autoplay policy blocks it, so give up after `ms`.
export async function resumeWithin(context: AudioContext, ms = 800): Promise<boolean> {
  if (context.state === "running") return true;
  await Promise.race([
    context.resume().catch(() => undefined),
    new Promise((resolve) => window.setTimeout(resolve, ms)),
  ]);
  return (context.state as string) === "running";
}

export function useMicrophone() {
  const [devices, setDevices] = useState<InputDevice[]>([]);
  const [selectedId, setSelectedIdState] = useState(() => loadMicPrefs().deviceId ?? "");
  const [status, setStatus] = useState<MicStatus>("idle");
  const [message, setMessage] = useState("");
  const [hint, setHint] = useState("");
  const [sampleRate, setSampleRate] = useState<number | undefined>(undefined);
  const [permission, setPermission] = useState<MicPermission>("unknown");
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [context, setContext] = useState<AudioContext | undefined>(undefined);
  const [input, setInput] = useState<AudioNode | undefined>(undefined);
  const [channels, setChannels] = useState<number | undefined>(undefined);
  const [blocked, setBlocked] = useState(false);
  const [muted, setMuted] = useState(false);
  const [levels] = useState(() => new LevelBus());

  const graphRef = useRef<Graph | undefined>(undefined);
  const streamRef = useRef<MediaStream | undefined>(undefined);
  const sourceRef = useRef<MediaStreamAudioSourceNode | undefined>(undefined);
  const wantOnRef = useRef(false);
  const busyRef = useRef(false);
  const attemptRef = useRef(0);
  const recoverRef = useRef<{ timer?: number; attempts: number }>({ attempts: 0 });
  const channelsRef = useRef<number | undefined>(undefined);
  const selectedRef = useRef(selectedId);

  const setSelectedId = useCallback((deviceId: string) => {
    selectedRef.current = deviceId;
    setSelectedIdState(deviceId);
  }, []);

  const dropStream = useCallback(() => {
    const stream = streamRef.current;
    streamRef.current = undefined;
    stream?.getTracks().forEach((track) => {
      track.onended = null;
      track.onmute = null;
      track.onunmute = null;
      track.stop();
    });
    sourceRef.current?.disconnect();
    sourceRef.current = undefined;
    setMuted(false);
  }, []);

  const closeAll = useCallback(() => {
    attemptRef.current += 1;
    busyRef.current = false;
    window.clearTimeout(recoverRef.current.timer);
    dropStream();
    const graph = graphRef.current;
    graphRef.current = undefined;
    if (graph) {
      graph.meter.port.onmessage = null;
      graph.context.onstatechange = null;
      if (graph.context.state !== "closed") void graph.context.close();
    }
    levels.clear();
    channelsRef.current = undefined;
    setContext(undefined);
    setInput(undefined);
    setChannels(undefined);
    setSampleRate(undefined);
    setBlocked(false);
  }, [dropStream, levels]);

  const refreshDevices = useCallback(async () => {
    if (!navigator.mediaDevices?.enumerateDevices) {
      setStatus("error");
      setMessage("This browser does not support microphone selection.");
      return;
    }
    setIsRefreshing(true);
    try {
      const mics = (await navigator.mediaDevices.enumerateDevices())
        .filter((device) => device.kind === "audioinput" && !reportsLowRate(device))
        .map((device, index) => ({
          deviceId: device.deviceId,
          label: device.label || `Microphone ${index + 1}`,
        }));
      setDevices(mics);
      const current = selectedRef.current;
      // Before permission, ids are blank; keep the remembered choice until real ids show up.
      if (!mics.some((device) => device.deviceId === current) && mics.some((device) => device.deviceId)) {
        setSelectedId(mics[0].deviceId);
      }
    } catch (error) {
      setStatus("error");
      setMessage(
        error instanceof Error ? `Could not list microphones: ${error.message}` : "Could not list microphones.",
      );
    } finally {
      setIsRefreshing(false);
    }
  }, [setSelectedId]);

  const buildGraph = useCallback(
    async (ctx: AudioContext): Promise<Graph> => {
      if (graphRef.current?.context === ctx) return graphRef.current;
      await ctx.audioWorklet.addModule(meterUrl);
      if (ctx.state === "closed") throw new Error("Audio was shut down.");
      const bus = ctx.createGain();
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
        levels.push(event.data.peaks);
        const count = event.data.channels;
        if (count && count !== channelsRef.current) {
          channelsRef.current = count;
          setChannels(count);
        }
      };
      ctx.onstatechange = () => setBlocked(ctx.state !== "running" && ctx.state !== "closed");
      const graph = { context: ctx, bus, meter };
      graphRef.current = graph;
      return graph;
    },
    [levels],
  );

  const startRef = useRef<(deviceId?: string, options?: StartOptions) => Promise<void>>(async () => undefined);

  const scheduleRecover = useCallback(() => {
    const state = recoverRef.current;
    window.clearTimeout(state.timer);
    if (!wantOnRef.current) return;
    if (state.attempts >= MAX_RECOVER_ATTEMPTS) {
      wantOnRef.current = false;
      closeAll();
      setStatus("error");
      setMessage("The microphone could not be reopened. Turn it on again.");
      return;
    }
    setStatus("recovering");
    setMessage("Microphone interrupted. Reconnecting…");
    // While hidden, the visibilitychange handler retries instead.
    state.timer = window.setTimeout(() => {
      if (document.visibilityState !== "visible") return;
      state.attempts += 1;
      void startRef.current(selectedRef.current || undefined, { recovering: true });
    }, RECOVER_DELAY_MS);
  }, [closeAll]);

  const start = useCallback(
    async (deviceId?: string, options: StartOptions = {}) => {
      const attempt = ++attemptRef.current;
      window.clearTimeout(recoverRef.current.timer);
      busyRef.current = true;
      const recovering = options.recovering === true;

      // Created synchronously so a click still counts as the gesture that unlocks audio.
      let ctx = graphRef.current?.context;
      if (!ctx || ctx.state === "closed") {
        graphRef.current = undefined;
        ctx = window.AudioContext ? new AudioContext() : undefined;
      }
      void ctx?.resume().catch(() => undefined);
      if (!recovering) {
        setStatus("requesting");
        setMessage("");
      }

      try {
        if (!navigator.mediaDevices?.getUserMedia) {
          throw new Error("Microphone access is unavailable. Open this app over HTTPS.");
        }
        if (!ctx?.audioWorklet) throw new Error("This browser lacks the audio features needed to record.");
        const graph = await buildGraph(ctx);
        // Some devices (iOS) can't hold two captures at once, so release the old one first.
        dropStream();
        const media = await openStream(deviceId, options.auto === true || recovering);
        if (attempt !== attemptRef.current) {
          media.getTracks().forEach((track) => track.stop());
          return;
        }

        const track = media.getAudioTracks()[0];
        const settings = track?.getSettings() ?? {};
        if (typeof settings.sampleRate === "number" && settings.sampleRate < MIN_SAMPLE_RATE) {
          media.getTracks().forEach((item) => item.stop());
          closeAll();
          setSampleRate(settings.sampleRate);
          setStatus("unsupported");
          setMessage(
            `${(settings.sampleRate / 1000).toFixed(1)} kHz is below the 44.1 kHz minimum. Choose another microphone.`,
          );
          await refreshDevices();
          return;
        }

        const source = ctx.createMediaStreamSource(media);
        source.connect(graph.bus);
        streamRef.current = media;
        sourceRef.current = source;
        if (track) {
          track.onended = () => {
            if (!wantOnRef.current || streamRef.current !== media) return;
            dropStream();
            scheduleRecover();
          };
          track.onmute = () => setMuted(true);
          track.onunmute = () => setMuted(false);
          setMuted(track.muted);
        }

        wantOnRef.current = true;
        recoverRef.current.attempts = 0;
        const actualId = settings.deviceId || deviceId || "";
        if (actualId) setSelectedId(actualId);
        saveMicPrefs({ on: true, deviceId: actualId || undefined });
        setPermission("granted");
        setSampleRate(typeof settings.sampleRate === "number" ? settings.sampleRate : undefined);
        setContext(ctx);
        setInput(graph.bus);
        setStatus("ready");
        setMessage(
          typeof settings.sampleRate === "number"
            ? `Input ready at ${(settings.sampleRate / 1000).toFixed(1)} kHz.`
            : "Input ready. This browser does not report the microphone sample rate.",
        );
        busyRef.current = false;
        const running = await resumeWithin(ctx);
        if (attempt === attemptRef.current) setBlocked(!running);
        await refreshDevices();
      } catch (error) {
        if (attempt !== attemptRef.current) return;
        busyRef.current = false;
        const text = error instanceof Error ? error.message : "Could not start the selected microphone.";
        if (errorName(error) === "NotAllowedError" || errorName(error) === "SecurityError") {
          closeAll();
          if (options.auto || recovering) {
            // Without a click the browser may refuse; wait for the user instead of forgetting "on".
            setStatus("idle");
            setMessage("Tap the button to turn the microphone back on.");
            setHint(rememberHint());
          } else {
            wantOnRef.current = false;
            saveMicPrefs({ on: false, deviceId: selectedRef.current || undefined });
            setStatus("error");
            setMessage(deniedHint());
            setPermission((await queryMicPermission()).state);
          }
          return;
        }
        if (recovering && wantOnRef.current) {
          scheduleRecover();
          return;
        }
        closeAll();
        setStatus("error");
        setMessage(text);
      }
    },
    [buildGraph, closeAll, dropStream, refreshDevices, scheduleRecover, setSelectedId],
  );
  startRef.current = start;

  const release = useCallback(() => {
    wantOnRef.current = false;
    saveMicPrefs({ on: false, deviceId: selectedRef.current || undefined });
    closeAll();
    setStatus("idle");
    setMessage("Microphone released.");
    setHint("");
  }, [closeAll]);

  const select = useCallback(
    (deviceId: string) => {
      setSelectedId(deviceId);
      if (wantOnRef.current) void start(deviceId);
      else saveMicPrefs({ on: false, deviceId });
    },
    [setSelectedId, start],
  );

  const resume = useCallback(async () => {
    const ctx = graphRef.current?.context;
    if (ctx) setBlocked(!(await resumeWithin(ctx)));
  }, []);

  // Restore the last on/off choice. Only reopen silently when the browser
  // still holds the grant; otherwise wait for a tap and explain how to persist it.
  useEffect(() => {
    let disposed = false;
    let permissionStatus: PermissionStatus | undefined;
    void refreshDevices();
    void queryMicPermission().then(({ state, status: watched }) => {
      if (disposed) return;
      setPermission(state);
      permissionStatus = watched;
      if (watched) {
        watched.onchange = () => {
          setPermission(watched.state);
          if (watched.state === "granted") void refreshDevices();
          if (watched.state === "denied" && wantOnRef.current) {
            wantOnRef.current = false;
            closeAll();
            setStatus("error");
            setMessage(deniedHint());
          }
        };
      }
      const prefs = loadMicPrefs();
      if (!prefs.on) return;
      if (state === "granted" || state === "unknown") {
        void startRef.current(prefs.deviceId, { auto: true });
      } else if (state === "prompt") {
        setMessage("Tap the button to turn the microphone back on.");
        setHint(rememberHint());
      } else {
        setStatus("error");
        setMessage(deniedHint());
      }
    });
    return () => {
      disposed = true;
      if (permissionStatus) permissionStatus.onchange = null;
      wantOnRef.current = false;
      closeAll();
    };
  }, [closeAll, refreshDevices]);

  // Any tap unlocks a suspended context; returning to the page resumes audio
  // and reopens a mic the OS took away while hidden.
  useEffect(() => {
    const unlock = () => {
      const ctx = graphRef.current?.context;
      if (ctx && ctx.state !== "running" && ctx.state !== "closed") {
        void ctx.resume().then(
          () => setBlocked((ctx.state as string) !== "running"),
          () => undefined,
        );
      }
    };
    const onVisibility = () => {
      if (document.visibilityState !== "visible") return;
      unlock();
      if (wantOnRef.current && !streamRef.current && !busyRef.current) {
        void startRef.current(selectedRef.current || undefined, { recovering: true });
      }
    };
    document.addEventListener("pointerdown", unlock, true);
    document.addEventListener("keydown", unlock, true);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("pointerdown", unlock, true);
      document.removeEventListener("keydown", unlock, true);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  useEffect(() => {
    if (!navigator.mediaDevices?.addEventListener) return;
    const handleDeviceChange = () => void refreshDevices();
    navigator.mediaDevices.addEventListener("devicechange", handleDeviceChange);
    return () => navigator.mediaDevices.removeEventListener("devicechange", handleDeviceChange);
  }, [refreshDevices]);

  return {
    devices,
    selectedId,
    status,
    message,
    hint,
    sampleRate,
    permission,
    permissionGranted: permission === "granted" || status === "ready",
    isRefreshing,
    context,
    input,
    channels,
    blocked,
    muted,
    levels,
    start,
    release,
    select,
    resume,
  };
}

export type Microphone = ReturnType<typeof useMicrophone>;
