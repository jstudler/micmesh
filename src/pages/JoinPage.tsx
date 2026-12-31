import { useCallback, useEffect, useRef, useState } from "react";
import { Layout } from "../Layout";
import { DeviceCard } from "../audio/ChannelsPanel";
import { applyChannelCommand, describeInputs } from "../audio/channels";
import { useInputs } from "../audio/useInputs";
import { useWakeLock } from "../audio/useWakeLock";
import { isChannelMessage, nowMs, type ChannelMessage } from "../net/channel";
import { fetchIceServers } from "../net/ice";
import { PeerLink, type LinkState, type Route } from "../net/peer";
import { SignalingClient, type SignalingStatus } from "../net/signaling";
import { defaultDeviceName, guestPeerId, saveDeviceName } from "../net/storage";
import { navigate } from "../router";
import { HOST_ID, formatCode, isValidCode, type ServerMessage } from "../../shared/protocol";
import { LINK_TEXT, ROUTE_TEXT, SIGNALING_TEXT, stateClass } from "./format";
import { StoragePanel } from "../rec/StoragePanel";
import { TakesPanel, formatDuration } from "../rec/TakesPanel";
import { useRecorder, type Recorder } from "../rec/useRecorder";
import { Uploader, type UploadStatus } from "../transfer/uploader";

const RETRY_MS = 2000;
// Levels go out at most this often (~16×/s).
const LEVEL_INTERVAL_MS = 60;

export function JoinPage({ code }: { code: string }) {
  const inputs = useInputs();
  const valid = isValidCode(code);
  const [peerId] = useState(() => (valid ? guestPeerId(code) : ""));
  const [name, setName] = useState(defaultDeviceName);
  const [savedName, setSavedName] = useState(name);
  const [upload, setUpload] = useState<Record<string, UploadStatus>>({});
  const uploaderRef = useRef<Uploader | undefined>(undefined);
  const [signaling, setSignaling] = useState<SignalingStatus>("connecting");
  const [hostOnline, setHostOnline] = useState(false);
  const [link, setLink] = useState<LinkState | "waiting">("waiting");
  const [route, setRoute] = useState<Route | undefined>(undefined);
  const [error, setError] = useState(valid ? "" : "This is not a valid session code.");
  const clientRef = useRef<SignalingClient | undefined>(undefined);
  const linkRef = useRef<PeerLink | undefined>(undefined);
  const nameRef = useRef(name);
  const infoRef = useRef<ChannelMessage | undefined>(undefined);
  const recorder = useRecorder(inputs, { sessionCode: code, deviceId: peerId, deviceName: savedName }, () =>
    uploaderRef.current?.kick(),
  );
  const recorderRef = useRef<Recorder>(recorder);
  recorderRef.current = recorder;
  const inputsRef = useRef(inputs);
  inputsRef.current = inputs;
  const commitNameRef = useRef<(value: string) => void>(() => undefined);

  // Phones dim and lock quickly; keep the screen on while this device is a live input.
  useWakeLock(inputs.channels.some((channel) => channel.status === "ready" || channel.status === "recovering"));

  useEffect(() => {
    if (!valid) return;
    const uploader = new Uploader({ sessionCode: code, link: () => linkRef.current, onStatus: setUpload });
    uploaderRef.current = uploader;
    uploader.kick();
    return () => {
      uploader.dispose();
      if (uploaderRef.current === uploader) uploaderRef.current = undefined;
    };
  }, [code, valid]);

  useEffect(() => {
    if (!valid) return;
    let disposed = false;
    let hostIsOnline = false;
    let retryTimer: number | undefined;

    const startLink = (iceServers: RTCIceServer[]) => {
      window.clearTimeout(retryTimer);
      linkRef.current?.close();
      const peer: PeerLink = new PeerLink({
        iceServers,
        sendSignal: (data) => clientRef.current?.send({ type: "signal", to: HOST_ID, data }),
        onState: (state) => {
          if (linkRef.current !== peer) return;
          setLink(state);
          if (state !== "connected") {
            setRoute(undefined);
            uploaderRef.current?.reset();
          }
          if (state === "failed") {
            retryTimer = window.setTimeout(() => {
              if (hostIsOnline && linkRef.current === peer && !disposed) startLink(iceServers);
            }, RETRY_MS);
          }
        },
        onOpen: () => {
          if (infoRef.current) peer.send(infoRef.current);
          peer.send(recStateMessage(recorderRef.current));
        },
        onFilesOpen: () => uploaderRef.current?.kick(),
        onMessage: (message) => {
          if (!isChannelMessage(message)) return;
          if (uploaderRef.current?.handle(message)) return;
          if (message.t === "ping") {
            peer.send({ t: "pong", id: message.id, t0: message.t0, tg: nowMs() });
          } else if (message.t === "rec") {
            void handleRecCommand(message, recorderRef.current, (reply) => linkRef.current?.send(reply));
          } else if (message.t === "ch") {
            const locked = Boolean(recorderRef.current.active);
            applyChannelCommand(inputsRef.current.manager, message.cmd, locked);
          } else if (message.t === "rename") {
            commitNameRef.current(message.name);
          }
        },
      });
      linkRef.current = peer;
      setLink("connecting");
      void peer.startAsOfferer().catch(() => setLink("failed"));
    };

    const onMessage = (message: ServerMessage, iceServers: RTCIceServer[]) => {
      const connected = linkRef.current?.state === "connected";
      switch (message.type) {
        case "welcome":
        case "host-online":
          hostIsOnline = message.type === "host-online" || message.hostOnline;
          setHostOnline(hostIsOnline);
          if (hostIsOnline && !connected) startLink(iceServers);
          break;
        case "host-offline":
          hostIsOnline = false;
          setHostOnline(false);
          break;
        case "signal":
          if ("restart" in message.data) startLink(iceServers);
          else void linkRef.current?.handleSignal(message.data);
          break;
        case "error":
          setError(message.message);
          break;
      }
    };

    void fetchIceServers().then(({ iceServers }) => {
      if (disposed) return;
      const client = new SignalingClient({
        code,
        params: { role: "guest", peerId, name: nameRef.current },
        onMessage: (message) => onMessage(message, iceServers),
        onStatus: setSignaling,
      });
      clientRef.current = client;
      client.connect();
    });

    return () => {
      disposed = true;
      window.clearTimeout(retryTimer);
      clientRef.current?.close();
      clientRef.current = undefined;
      linkRef.current?.close();
      linkRef.current = undefined;
    };
  }, [code, valid, peerId]);

  useEffect(() => {
    if (link !== "connected") return;
    const update = () => void linkRef.current?.route().then(setRoute);
    update();
    const timer = window.setInterval(update, 2000);
    return () => window.clearInterval(timer);
  }, [link]);

  // Progress updates let the host show each device's running take length.
  useEffect(() => {
    linkRef.current?.send(recStateMessage(recorder));
  }, [recorder.active?.frames, recorder.active?.takeId]); // eslint-disable-line react-hooks/exhaustive-deps

  const locked = Boolean(recorder.active);
  const deviceInputs = describeInputs(inputs, inputs.manager, locked);
  const infoJson = JSON.stringify(deviceInputs);
  useEffect(() => {
    infoRef.current = { t: "info", ...(JSON.parse(infoJson) as typeof deviceInputs) };
    linkRef.current?.send(infoRef.current);
  }, [infoJson]);

  // Meter worklets keep reporting in a background tab (timers get throttled),
  // so levels are sent from their callbacks, at most every LEVEL_INTERVAL_MS.
  useEffect(() => {
    let last = 0;
    const send = () => {
      const now = performance.now();
      if (now - last < LEVEL_INTERVAL_MS) return;
      last = now;
      const levels: Record<string, number[]> = {};
      for (const channel of inputs.channels) {
        const held = channel.levels.takeHeld();
        if (held.length) levels[channel.id] = held.map((peak) => Math.round(peak * 1000) / 1000);
      }
      if (Object.keys(levels).length) linkRef.current?.sendLossy({ t: "lv", c: levels } satisfies ChannelMessage);
    };
    const unsubscribe = inputs.channels.map((channel) => channel.levels.subscribe(send));
    return () => unsubscribe.forEach((stop) => stop());
  }, [inputs.channels]);

  const commitName = useCallback((value: string) => {
    const trimmed = value.replace(/\s+/g, " ").trim().slice(0, 40) || defaultDeviceName();
    setName(trimmed);
    if (trimmed === nameRef.current) return;
    nameRef.current = trimmed;
    setSavedName(trimmed);
    saveDeviceName(trimmed);
    clientRef.current?.send({ type: "rename", name: trimmed });
  }, []);
  commitNameRef.current = commitName;

  const status = !hostOnline && link !== "connected" ? "Waiting for host" : LINK_TEXT[link];

  return (
    <Layout note="GUEST">
      <section className="workspace" aria-labelledby="join-title">
        <div className="workspace-heading">
          <div>
            <p className="eyebrow">JOINING SESSION</p>
            <h2 id="join-title">{valid ? formatCode(code) : code || "No code"}</h2>
          </div>
          <span className={`connection-state ${stateClass(link === "connected" ? "connected" : signaling === "open" ? "waiting" : signaling)}`}>
            <span className="state-indicator" />
            {link === "connected" ? "Connected to host" : status}
          </span>
        </div>

        {error && (
          <div className="notice notice-error" role="alert">
            <p>{error}</p>
            <button className="button button-secondary button-inline" type="button" onClick={() => navigate("/")}>
              Enter another code
            </button>
          </div>
        )}
        {signaling === "replaced" && (
          <div className="notice" role="status">
            <p>This session is open in another tab on this device. Use that tab, or reload this one to take over.</p>
          </div>
        )}

        <div className="setup-grid">
          <form
            className="device-card"
            onSubmit={(event) => {
              event.preventDefault();
              commitName(name);
            }}
          >
            <p className="card-kicker">THIS DEVICE</p>
            <h3>How the host sees you</h3>
            <label className="select-label section-gap-sm" htmlFor="device-name">
              Device name
            </label>
            <input
              id="device-name"
              className="text-input"
              value={name}
              maxLength={40}
              onChange={(event) => setName(event.target.value)}
              onBlur={() => commitName(name)}
              autoComplete="off"
            />
            <p className="mic-message">Shown on the host and in track names. The host can change it too.</p>
          </form>

          <div className="level-card">
            <p className="card-kicker">CONNECTION</p>
            <h3>{link === "connected" ? "Linked to the host" : status}</h3>
            <dl className="peer-stats connection-stats">
              <div>
                <dt>Signaling</dt>
                <dd>{SIGNALING_TEXT[signaling]}</dd>
              </div>
              <div>
                <dt>Host</dt>
                <dd>{hostOnline ? "Online" : "Offline"}</dd>
              </div>
              <div>
                <dt>Peer link</dt>
                <dd>{LINK_TEXT[link]}</dd>
              </div>
              <div>
                <dt>Route</dt>
                <dd>{route ? ROUTE_TEXT[route.kind] : "—"}</dd>
              </div>
            </dl>
            <p className="mic-message">
              Recordings are saved on this device first, so they survive a lost connection.
            </p>
          </div>
        </div>

        <div className="workspace-heading section-gap">
          <div>
            <p className="eyebrow">YOUR CHANNELS</p>
            <h2>Inputs on this device</h2>
          </div>
        </div>
        <ul className="device-list">
          <DeviceCard
            id="local"
            name={savedName}
            tag="THIS DEVICE"
            inputs={deviceInputs}
            connected
            local
            levels={(channelId) => inputs.channels.find((channel) => channel.id === channelId)!.levels}
            onCommand={(command) => applyChannelCommand(inputs.manager, command, locked, true)}
            onResume={() => void inputs.manager.resume()}
          />
        </ul>

        <div className="workspace-heading section-gap">
          <div>
            <p className="eyebrow">RECORDINGS</p>
            <h2>Started by the host</h2>
          </div>
          {recorder.active && (
            <button className="button button-secondary button-inline" type="button" onClick={() => void recorder.stop().then(() => linkRef.current?.send(recStateMessage(recorderRef.current, "stopped")))}>
              Stop locally · {formatDuration(recorder.active.frames, recorder.active.sampleRate)}
            </button>
          )}
        </div>
        <TakesPanel recorder={recorder} upload={upload} sessionCode={code} />
        <StoragePanel disabled={locked} onCleared={() => void recorder.refresh()} />
      </section>
    </Layout>
  );
}

function recStateMessage(recorder: Recorder, override?: "stopped"): ChannelMessage {
  const active = override ? undefined : recorder.active;
  return active
    ? {
        t: "rec-state",
        state: "recording",
        takeId: active.takeId,
        frames: active.frames,
        sampleRate: active.sampleRate,
        tracks: active.tracks,
      }
    : { t: "rec-state", state: "stopped" };
}

async function handleRecCommand(
  message: Extract<ChannelMessage, { t: "rec" }>,
  recorder: Recorder,
  reply: (message: ChannelMessage) => void,
) {
  try {
    if (message.action === "start") {
      const tracks = await recorder.start(message.takeId, message.name);
      reply({ t: "rec-state", state: "recording", takeId: message.takeId, frames: 0, tracks });
    } else if (recorder.active?.takeId === message.takeId) {
      const manifests = await recorder.stop();
      reply({
        t: "rec-state",
        state: "stopped",
        takeId: message.takeId,
        frames: manifests[0]?.frames,
        sampleRate: manifests[0]?.sampleRate,
        tracks: manifests.length,
      });
    }
  } catch (error) {
    reply({
      t: "rec-state",
      state: "error",
      takeId: message.takeId,
      message: error instanceof Error ? error.message : "Recording failed.",
    });
  }
}
