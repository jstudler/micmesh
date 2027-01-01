import { useCallback, useEffect, useRef, useState } from "react";
import type { TourStep } from "../help/Tour";
import { Layout } from "../Layout";
import { DeviceCard } from "../audio/ChannelsPanel";
import { applyChannelCommand, describeInputs } from "../audio/channels";
import { useInputs } from "../audio/useInputs";
import { useWakeLock } from "../audio/useWakeLock";
import { isChannelMessage, nowMs, type ChannelMessage } from "../net/channel";
import { FALLBACK_ICE } from "../net/ice";
import { getIdentity, type Identity } from "../net/identity";
import { PeerLink, type LinkState, type Route } from "../net/peer";
import { SignalingClient, type SignalingStatus } from "../net/signaling";
import { defaultDeviceName, isTrustedHost, pinHost, pinnedHost, saveDeviceName, trustHost } from "../net/storage";
import { checkHello, judgeHost, makeHello, type HostTrust } from "../net/trust";
import { navigate } from "../router";
import { HOST_ID, formatCode, isValidCode, type IceServer, type ServerMessage } from "../../shared/protocol";
import { KEY_ID_PATTERN, socketChallenge } from "../../shared/identity";
import { LINK_TEXT, ROUTE_TEXT, SIGNALING_TEXT, stateClass } from "./format";
import { StoragePanel } from "../rec/StoragePanel";
import { TakesPanel, formatDuration } from "../rec/TakesPanel";
import { useRecorder, type Recorder } from "../rec/useRecorder";
import { Uploader, type UploadStatus } from "../transfer/uploader";

const RETRY_MS = 2000;
// Levels go out at most this often (~16×/s).
const LEVEL_INTERVAL_MS = 60;

const TRUST_TEXT: Record<HostTrust, string> = {
  checking: "—",
  verified: "Verified",
  unverified: "Not verified",
  failed: "Failed",
};

type Approval = "waiting" | "pending" | "accepted" | "declined";

// The QR link carries the host's key id in its fragment (never sent to any
// server): `/join/CODE#h=<key id>`. It pins which host this session must have.
function pinFromFragment(code: string) {
  const match = /^#h=([A-Za-z0-9_-]+)$/.exec(location.hash);
  if (match && KEY_ID_PATTERN.test(match[1])) pinHost(code, match[1]);
}

const GUEST_TOUR: TourStep[] = [
  {
    target: "name",
    title: "Name this device",
    body: "Give it a name the host recognises, like “Peter’s iPhone”. It appears on the host and in the track names.",
  },
  {
    target: "connection",
    title: "Connection to the host",
    body: "Shows whether this device is linked to the host and whether the host is verified. If it isn't, compare the safety code with the host's screen.",
  },
  {
    target: "channels",
    title: "Your microphone",
    body: "Turn the channel on and allow the microphone. Pick another input or add channels for more microphones; the host can change these too.",
  },
  {
    target: "takes",
    title: "Recordings",
    body: "The host starts and stops recording. Takes are saved on this device first and sent to the host afterwards, so keep this page open until they are collected.",
  },
  {
    target: "help",
    title: "Help",
    body: "The full guide and the keyboard shortcuts. Press ? at any time, or T to see this tour again.",
  },
];

export function JoinPage({ code }: { code: string }) {
  const valid = isValidCode(code);
  const [identity, setIdentity] = useState<Identity | undefined>(undefined);
  const [failure, setFailure] = useState("");
  useEffect(() => {
    if (!valid) return;
    pinFromFragment(code);
    getIdentity().then(setIdentity, () => setFailure("This browser can’t store a device key (private mode?)."));
  }, [code, valid]);
  if (valid && !identity) {
    return (
      <Layout note="GUEST">
        <section className="workspace">
          <p className={failure ? "notice notice-error" : "level-description"} role={failure ? "alert" : "status"}>
            {failure || "Preparing this device…"}
          </p>
        </section>
      </Layout>
    );
  }
  return <JoinSession code={code} valid={valid} identity={identity} />;
}

function JoinSession({ code, valid, identity }: { code: string; valid: boolean; identity: Identity | undefined }) {
  const inputs = useInputs();
  const peerId = identity?.keyId ?? "";
  const [hostTrust, setHostTrust] = useState<HostTrust>("checking");
  const [safety, setSafety] = useState("");
  const [approval, setApproval] = useState<Approval>("waiting");
  const [label, setLabel] = useState("");
  const approvedRef = useRef(false);
  const trustRef = useRef<HostTrust>("checking");
  const [name, setName] = useState(defaultDeviceName);
  const [savedName, setSavedName] = useState(name);
  const [upload, setUpload] = useState<Record<string, UploadStatus>>({});
  const uploaderRef = useRef<Uploader | undefined>(undefined);
  const [signaling, setSignaling] = useState<SignalingStatus>("connecting");
  const [hostOnline, setHostOnline] = useState(false);
  const [link, setLink] = useState<LinkState | "waiting">("waiting");
  const [everConnected, setEverConnected] = useState(false);
  useEffect(() => {
    if (link === "connected") setEverConnected(true);
  }, [link]);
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
    // Nothing is uploaded until the host is checked and has let this device in.
    const uploader = new Uploader({
      sessionCode: code,
      link: () => (approvedRef.current ? linkRef.current : undefined),
      onStatus: setUpload,
    });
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

    const setTrust = (trust: HostTrust) => {
      trustRef.current = trust;
      setHostTrust(trust);
    };
    const setApproved = (state: Approval) => {
      const wasApproved = approvedRef.current;
      approvedRef.current = state === "accepted" && trustRef.current !== "failed";
      setApproval(state);
      const peer = linkRef.current;
      if (approvedRef.current && !wasApproved && peer) {
        if (infoRef.current) peer.send(infoRef.current);
        peer.send(recStateMessage(recorderRef.current));
        uploaderRef.current?.kick();
      }
    };

    const startLink = (iceServers: IceServer[]) => {
      window.clearTimeout(retryTimer);
      linkRef.current?.close();
      setTrust("checking");
      setSafety("");
      approvedRef.current = false;
      setApproval("waiting");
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
          void makeHello(identity!, peer, code, "guest").then((hello) => hello && peer.send(hello));
        },
        onFilesOpen: () => uploaderRef.current?.kick(),
        onMessage: (message) => {
          if (!isChannelMessage(message) || linkRef.current !== peer) return;
          if (message.t === "hello") {
            void checkHello(message, peer, code, "host").then((proof) => {
              if (linkRef.current !== peer) return;
              const trust = proof ? judgeHost(proof.keyId, pinnedHost(code), isTrustedHost(proof.keyId)) : "failed";
              setTrust(trust);
              if (trust === "failed" || !proof) {
                setError("This host could not be verified, so this device did not connect. Scan the host’s QR code again.");
                peer.close();
                return;
              }
              setSafety(proof.safety);
              if (!pinnedHost(code)) pinHost(code, proof.keyId);
              if (trust === "verified") trustHost(proof.keyId);
              if (approvalRef.current) setApproved(approvalRef.current);
            });
            return;
          }
          if (message.t === "approval") {
            // Applied once the host's hello checked out.
            approvalRef.current = message.state;
            if (trustRef.current === "verified" || trustRef.current === "unverified") setApproved(message.state);
            if (message.state === "declined") peer.close();
            return;
          }
          if (!approvedRef.current) return;
          if (uploaderRef.current?.handle(message)) return;
          if (message.t === "ping") {
            peer.send({ t: "pong", id: message.id, t0: message.t0, tg: nowMs() });
          } else if (message.t === "rec") {
            void handleRecCommand(message, () => recorderRef.current, (reply) => linkRef.current?.send(reply));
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

    const approvalRef = { current: undefined as Approval | undefined };
    let iceServers: IceServer[] = FALLBACK_ICE.iceServers;

    const onMessage = (message: ServerMessage) => {
      const connected = linkRef.current?.state === "connected";
      switch (message.type) {
        case "welcome":
        case "host-online":
          if (message.type === "welcome") {
            iceServers = message.ice?.iceServers?.length ? message.ice.iceServers : FALLBACK_ICE.iceServers;
            setLabel(message.label ?? "");
          }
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
        case "label":
          setLabel(message.label);
          break;
        case "error":
          setError(message.message);
          break;
      }
    };

    const client = new SignalingClient({
      code,
      params: { role: "guest", key: identity!.publicKey, name: nameRef.current },
      authenticate: (nonce) => identity!.sign(socketChallenge(code, "guest", nonce)),
      onMessage,
      onStatus: setSignaling,
    });
    clientRef.current = client;
    client.connect();

    return () => {
      disposed = true;
      window.clearTimeout(retryTimer);
      clientRef.current?.close();
      clientRef.current = undefined;
      linkRef.current?.close();
      linkRef.current = undefined;
    };
  }, [code, valid, identity]);

  useEffect(() => {
    if (link !== "connected") return;
    const update = () => void linkRef.current?.route().then(setRoute);
    update();
    const timer = window.setInterval(update, 2000);
    return () => window.clearInterval(timer);
  }, [link]);

  // Progress updates let the host show each device's running take length.
  useEffect(() => {
    if (approvedRef.current) linkRef.current?.send(recStateMessage(recorder));
  }, [recorder.active?.frames, recorder.active?.takeId]); // eslint-disable-line react-hooks/exhaustive-deps

  const locked = Boolean(recorder.active);
  const deviceInputs = describeInputs(inputs, inputs.manager, locked);
  const infoJson = JSON.stringify(deviceInputs);
  useEffect(() => {
    infoRef.current = { t: "info", ...(JSON.parse(infoJson) as typeof deviceInputs) };
    if (approvedRef.current) linkRef.current?.send(infoRef.current);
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
      if (Object.keys(levels).length && approvedRef.current) linkRef.current?.sendLossy({ t: "lv", c: levels } satisfies ChannelMessage);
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
    <Layout note="GUEST" tour={GUEST_TOUR}>
      <section className="workspace" aria-labelledby="join-title">
        <div className="workspace-heading">
          <div>
            <p className="eyebrow">JOINING SESSION</p>
            <h2 className="session-heading">
              <span id="join-title">{valid ? formatCode(code) : code || "No code"}</span>
              {label && (
                <span className="session-name" data-testid="session-name">
                  {" "}
                  · {label}
                </span>
              )}
            </h2>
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
        {link === "connected" && approval !== "accepted" && approval !== "declined" && (
          <div className="notice" role="status" data-testid="approval-wait">
            <p>Waiting for the host to let this device in…</p>
            {safety && <p className="mic-message">Safety code <strong className="safety-code">{safety}</strong> — it should match the one on the host.</p>}
          </div>
        )}
        {approval === "declined" && (
          <div className="notice notice-error" role="alert">
            <p>The host declined this device.</p>
          </div>
        )}
        {approval === "accepted" && hostTrust === "unverified" && (
          <div className="notice" role="status" data-testid="host-unverified">
            <p>
              Host not verified — you joined by typing the code. Check that the host shows safety code{" "}
              <strong className="safety-code">{safety}</strong>. Scanning the QR code verifies it automatically.
            </p>
          </div>
        )}
        {everConnected && link !== "connected" && approval !== "declined" && !error && signaling !== "replaced" && (
          <div className="overlay-bar overlay-bar-warn" role="status" data-testid="disconnected">
            <p>
              Disconnected from the host — reconnecting…
              {recorder.active ? " Recording continues on this device." : ""}
            </p>
          </div>
        )}
        {approval === "accepted" && !inputs.channels.some((channel) => channel.status === "ready") && inputs.channels[0] && (
          <div className="overlay-bar" role="status" data-testid="no-live-channel">
            <p>Your microphone is off, so this device can’t record.</p>
            <button
              className="button button-inline"
              type="button"
              disabled={locked}
              onClick={() => applyChannelCommand(inputs.manager, { a: "on", id: inputs.channels[0].id }, locked, true)}
            >
              Turn on microphone
            </button>
          </div>
        )}
        {signaling === "replaced" && (
          <div className="notice" role="status">
            <p>This session is open in another tab on this device. Use that tab, or reload this one to take over.</p>
          </div>
        )}

        <div className="setup-grid">
          <form data-tour="name"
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

          <div className="level-card" data-tour="connection">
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
              <div>
                <dt>Host identity</dt>
                <dd data-testid="host-trust">{TRUST_TEXT[hostTrust]}</dd>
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
        <ul className="device-list" data-tour="channels">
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
            <p className="eyebrow" data-testid="takes-session">
              RECORDINGS · SESSION {valid ? formatCode(code) : code}
              {label ? ` · ${label}` : ""}
            </p>
            <h2>Takes started by the host</h2>
          </div>
          {recorder.active && (
            <button className="button button-secondary button-inline" type="button" onClick={() => void recorder.stop().then(() => linkRef.current?.send(recStateMessage(recorderRef.current, "stopped")))}>
              Stop locally · {formatDuration(recorder.active.frames, recorder.active.sampleRate)}
            </button>
          )}
        </div>
        <div data-tour="takes">
          <TakesPanel recorder={recorder} upload={upload} sessionCode={code} />
        </div>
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

// A take the host is resuming on this device while its mic is still coming back.
let pendingResume: string | undefined;
const RESUME_WAIT_MS = 15_000;

async function handleRecCommand(
  message: Extract<ChannelMessage, { t: "rec" }>,
  getRecorder: () => Recorder,
  reply: (message: ChannelMessage) => void,
) {
  const recorder = getRecorder();
  try {
    if (message.action === "start") {
      if (recorder.active?.takeId === message.takeId) {
        reply({ t: "rec-state", state: "recording", takeId: message.takeId, frames: recorder.active.frames, sampleRate: recorder.active.sampleRate });
        return;
      }
      if (message.resume && recorder.active) return;
      if (!message.resume) {
        const tracks = await recorder.start(message.takeId, message.name);
        reply({ t: "rec-state", state: "recording", takeId: message.takeId, frames: 0, tracks });
        return;
      }
      // After a reload the mic restarts on its own; give it a moment before giving up.
      pendingResume = message.takeId;
      const deadline = Date.now() + RESUME_WAIT_MS;
      for (;;) {
        if (pendingResume !== message.takeId) return;
        try {
          const tracks = await getRecorder().start(message.takeId, message.name);
          pendingResume = undefined;
          reply({ t: "rec-state", state: "recording", takeId: message.takeId, frames: 0, tracks });
          return;
        } catch (error) {
          if (Date.now() > deadline || getRecorder().active) {
            pendingResume = undefined;
            throw error;
          }
          await new Promise((resolve) => setTimeout(resolve, 400));
        }
      }
    } else if (pendingResume === message.takeId) {
      pendingResume = undefined;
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
