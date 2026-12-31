import { useCallback, useEffect, useRef, useState } from "react";
import { Layout } from "../Layout";
import { MicPanel, MicStatusPill } from "../mic/MicPanel";
import { useMicrophone, type Microphone } from "../mic/useMicrophone";
import { useWakeLock } from "../mic/useWakeLock";
import { isChannelMessage, nowMs, type ChannelMessage } from "../net/channel";
import { fetchIceServers } from "../net/ice";
import { PeerLink, type LinkState, type Route } from "../net/peer";
import { SignalingClient, type SignalingStatus } from "../net/signaling";
import { defaultDeviceName, guestPeerId, saveDeviceName } from "../net/storage";
import { navigate } from "../router";
import { HOST_ID, formatCode, isValidCode, type ServerMessage } from "../../shared/protocol";
import { LINK_TEXT, ROUTE_TEXT, SIGNALING_TEXT, stateClass } from "./format";
import { TakesPanel, formatDuration } from "../rec/TakesPanel";
import { useRecorder, type Recorder } from "../rec/useRecorder";

const RETRY_MS = 2000;

export function JoinPage({ code }: { code: string }) {
  const mic = useMicrophone();
  const valid = isValidCode(code);
  const [name, setName] = useState(defaultDeviceName);
  const [signaling, setSignaling] = useState<SignalingStatus>("connecting");
  const [hostOnline, setHostOnline] = useState(false);
  const [link, setLink] = useState<LinkState | "waiting">("waiting");
  const [route, setRoute] = useState<Route | undefined>(undefined);
  const [error, setError] = useState(valid ? "" : "This is not a valid session code.");
  const clientRef = useRef<SignalingClient | undefined>(undefined);
  const linkRef = useRef<PeerLink | undefined>(undefined);
  const nameRef = useRef(name);
  const infoRef = useRef<ChannelMessage>({ t: "info", status: "idle", devices: [] });
  const recorder = useRecorder(mic, name);
  const recorderRef = useRef<Recorder>(recorder);
  recorderRef.current = recorder;
  const micRef = useRef<Microphone>(mic);
  micRef.current = mic;

  // Phones dim and lock quickly; keep the screen on while this device is a live input.
  useWakeLock(mic.status === "ready" || mic.status === "recovering");

  useEffect(() => {
    if (!valid) return;
    const peerId = guestPeerId(code);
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
          if (state !== "connected") setRoute(undefined);
          if (state === "failed") {
            retryTimer = window.setTimeout(() => {
              if (hostIsOnline && linkRef.current === peer && !disposed) startLink(iceServers);
            }, RETRY_MS);
          }
        },
        onOpen: () => {
          peer.send(infoRef.current);
          peer.send(recStateMessage(recorderRef.current));
        },
        onMessage: (message) => {
          if (!isChannelMessage(message)) return;
          if (message.t === "ping") {
            peer.send({ t: "pong", id: message.id, t0: message.t0, tg: nowMs() });
          } else if (message.t === "rec") {
            void handleRecCommand(message, recorderRef.current, (reply) => linkRef.current?.send(reply));
          } else if (message.t === "mic") {
            handleMicCommand(message, micRef.current, Boolean(recorderRef.current.active));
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
  }, [code, valid]);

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
  useEffect(() => {
    infoRef.current = {
      t: "info",
      status: mic.status,
      sampleRate: mic.sampleRate,
      channels: mic.channels,
      deviceId: mic.selectedId || undefined,
      devices: mic.devices.filter((device) => device.deviceId),
      blocked: mic.blocked,
      muted: mic.muted,
      message: mic.message,
      locked,
    };
    linkRef.current?.send(infoRef.current);
  }, [mic.status, mic.sampleRate, mic.channels, mic.selectedId, mic.devices, mic.blocked, mic.muted, mic.message, locked]);

  // The meter worklet reports ~50×/s even in a background tab; forward every third report.
  useEffect(() => {
    let count = 0;
    return mic.levels.subscribe(() => {
      if (++count % 3) return;
      const peaks = mic.levels.takeHeld().map((peak) => Math.round(peak * 1000) / 1000);
      linkRef.current?.sendLossy({ t: "lv", p: peaks } satisfies ChannelMessage);
    });
  }, [mic.levels]);

  const commitName = useCallback(() => {
    const trimmed = name.trim() || defaultDeviceName();
    setName(trimmed);
    if (trimmed === nameRef.current) return;
    nameRef.current = trimmed;
    saveDeviceName(trimmed);
    clientRef.current?.send({ type: "rename", name: trimmed });
  }, [name]);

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
              commitName();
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
              onBlur={commitName}
              autoComplete="off"
            />
            <p className="mic-message">Shown as the track name on the host. You can change it any time.</p>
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
            <p className="eyebrow">YOUR TRACK</p>
            <h2>Your microphone</h2>
          </div>
          <MicStatusPill mic={mic} />
        </div>
        <MicPanel mic={mic} locked={Boolean(recorder.active)} />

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
        <TakesPanel recorder={recorder} />
      </section>
    </Layout>
  );
}

function recStateMessage(recorder: Recorder, override?: "stopped"): ChannelMessage {
  const active = override ? undefined : recorder.active;
  return active
    ? { t: "rec-state", state: "recording", takeId: active.takeId, frames: active.frames, sampleRate: active.sampleRate }
    : { t: "rec-state", state: "stopped" };
}

function handleMicCommand(message: Extract<ChannelMessage, { t: "mic" }>, mic: Microphone, recording: boolean) {
  if (recording) return;
  if (message.action === "select") mic.select(message.deviceId);
  else if (message.action === "on") void mic.start(mic.selectedId || undefined, { auto: true });
  else mic.release();
}

async function handleRecCommand(
  message: Extract<ChannelMessage, { t: "rec" }>,
  recorder: Recorder,
  reply: (message: ChannelMessage) => void,
) {
  try {
    if (message.action === "start") {
      await recorder.start(message.takeId, message.name);
      reply({ t: "rec-state", state: "recording", takeId: message.takeId, frames: 0 });
    } else if (recorder.active?.takeId === message.takeId) {
      const meta = await recorder.stop();
      reply({
        t: "rec-state",
        state: "stopped",
        takeId: message.takeId,
        frames: meta?.frames,
        sampleRate: meta?.sampleRate,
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
