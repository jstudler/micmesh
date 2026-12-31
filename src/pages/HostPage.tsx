import { useCallback, useEffect, useRef, useState } from "react";
import QRCode from "qrcode";
import { Layout } from "../Layout";
import { rateText } from "../mic/MicPanel";
import { LevelBus } from "../mic/levels";
import { useMicrophone } from "../mic/useMicrophone";
import { ClockEstimator, isChannelMessage, nowMs, type ClockEstimate } from "../net/channel";
import { fetchIceServers, type IceConfig } from "../net/ice";
import { PeerLink, type LinkState, type Route } from "../net/peer";
import { SignalingClient, type SignalingStatus } from "../net/signaling";
import { clearHostRoom, createRoom, loadHostRoom, type HostRoom } from "../net/storage";
import { formatCode, type ServerMessage, type SignalPayload } from "../../shared/protocol";
import { LINK_TEXT, ROUTE_TEXT, SIGNALING_TEXT, formatMs, stateClass } from "./format";
import { TakesPanel, formatDuration } from "../rec/TakesPanel";
import { useRecorder } from "../rec/useRecorder";
import type { ChannelMessage, MicInfo } from "../net/channel";
import { InputsPanel, type RemoteInput } from "./InputsPanel";

type GuestView = {
  peerId: string;
  name: string;
  online: boolean;
  link: LinkState | "waiting";
  route?: Route;
  clock?: ClockEstimate;
  mic?: MicInfo;
  rec?: { state: "recording" | "stopped" | "error"; takeId?: string; frames?: number; sampleRate?: number; message?: string };
};

type SessionTake = { takeId: string; name: string; startedAt: number };

type LinkEntry = { link: PeerLink; clock: ClockEstimator; nextPing: number };

const PING_INTERVAL_MS = 1000;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

function joinOrigin(): string {
  if (LOCAL_HOSTS.has(location.hostname) && __LAN_ORIGINS__.length) return __LAN_ORIGINS__[0];
  return location.origin;
}

export function HostPage() {
  const mic = useMicrophone();
  const recorder = useRecorder(mic, "Host");
  const [take, setTake] = useState<SessionTake | undefined>(undefined);
  const [transportError, setTransportError] = useState("");
  const [now, setNow] = useState(Date.now());
  const [room, setRoom] = useState<HostRoom | undefined>(loadHostRoom);
  const [error, setError] = useState("");
  const [signaling, setSignaling] = useState<SignalingStatus>("connecting");
  const [guests, setGuests] = useState<Record<string, GuestView>>({});
  const [qrSvg, setQrSvg] = useState("");
  const [copied, setCopied] = useState(false);
  const [ice, setIce] = useState<IceConfig | undefined>(undefined);
  const creatingRef = useRef(false);
  const linksRef = useRef(new Map<string, LinkEntry>());
  const busesRef = useRef(new Map<string, LevelBus>());

  const busFor = useCallback((peerId: string) => {
    let bus = busesRef.current.get(peerId);
    if (!bus) {
      bus = new LevelBus();
      busesRef.current.set(peerId, bus);
    }
    return bus;
  }, []);

  const updateGuest = useCallback((peerId: string, patch: Partial<GuestView>) => {
    setGuests((current) => ({
      ...current,
      [peerId]: {
        ...(current[peerId] ?? { peerId, name: "Device", online: true, link: "waiting" }),
        ...patch,
      },
    }));
  }, []);

  const startNewRoom = useCallback(async () => {
    if (creatingRef.current) return;
    creatingRef.current = true;
    setError("");
    try {
      setGuests({});
      setRoom(await createRoom());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not create a session.");
    } finally {
      creatingRef.current = false;
    }
  }, []);

  useEffect(() => {
    if (!room) void startNewRoom();
  }, [room, startNewRoom]);

  const joinUrl = room ? `${joinOrigin()}/join/${room.code}` : "";

  useEffect(() => {
    if (!joinUrl) return;
    void QRCode.toString(joinUrl, {
      type: "svg",
      margin: 1,
      errorCorrectionLevel: "M",
      color: { dark: "#10120f", light: "#f0f0e9" },
    }).then(setQrSvg);
  }, [joinUrl]);

  useEffect(() => {
    if (!room) return;
    let disposed = false;
    const links = linksRef.current;
    let client: SignalingClient | undefined;

    const closeLink = (peerId: string) => {
      links.get(peerId)?.link.close();
      links.delete(peerId);
    };

    const acceptOffer = (peerId: string, data: SignalPayload, config: IceConfig) => {
      if (!("description" in data) || data.description.type !== "offer") return;
      closeLink(peerId);
      const clock = new ClockEstimator();
      const link: PeerLink = new PeerLink(
        {
          iceServers: config.iceServers,
          sendSignal: (payload) => client?.send({ type: "signal", to: peerId, data: payload }),
          onState: (state) => {
            if (links.get(peerId)?.link === link) updateGuest(peerId, { link: state });
          },
          onMessage: (message) => {
            if (!isChannelMessage(message)) return;
            if (message.t === "pong") {
              clock.add(message.t0, message.tg, nowMs());
            } else if (message.t === "rec-state") {
              setGuests((current) => {
                const guest = current[peerId];
                if (!guest) return current;
                const previous = guest.rec?.takeId === message.takeId ? guest.rec : undefined;
                const { t: _type, ...rec } = message;
                return {
                  ...current,
                  [peerId]: { ...guest, rec: { ...previous, ...rec, frames: rec.frames ?? previous?.frames } },
                };
              });
            } else if (message.t === "lv") {
              busFor(peerId).push(message.p);
            } else if (message.t === "info") {
              const { t: _type, ...info } = message;
              updateGuest(peerId, { mic: info });
            }
          },
        },
        data.linkId,
      );
      links.set(peerId, { link, clock, nextPing: 1 });
      updateGuest(peerId, { link: "connecting", route: undefined, clock: undefined });
      void link.handleSignal(data);
    };

    const onMessage = (message: ServerMessage, config: IceConfig) => {
      switch (message.type) {
        case "welcome":
          // Ask already-present guests to re-offer, e.g. after a host reload.
          for (const peer of message.peers) {
            if (links.get(peer.peerId)?.link.state !== "connected") {
              client?.send({ type: "signal", to: peer.peerId, data: { restart: true } });
            }
          }
          setGuests((current) => {
            const next: Record<string, GuestView> = {};
            for (const [id, guest] of Object.entries(current)) next[id] = { ...guest, online: false };
            for (const peer of message.peers) {
              next[peer.peerId] = {
                ...(next[peer.peerId] ?? { link: "waiting" }),
                ...peer,
                online: true,
              };
            }
            return next;
          });
          break;
        case "peer-joined":
        case "peer-updated":
          updateGuest(message.peer.peerId, { ...message.peer, online: true });
          break;
        case "peer-left":
          updateGuest(message.peerId, { online: false });
          break;
        case "signal":
          if ("description" in message.data) acceptOffer(message.from, message.data, config);
          else void links.get(message.from)?.link.handleSignal(message.data);
          break;
        case "error":
          setError(message.message);
          if (message.code === "room-not-found" || message.code === "not-host") {
            clearHostRoom();
          }
          break;
      }
    };

    void fetchIceServers().then((config) => {
      if (disposed) return;
      setIce(config);
      client = new SignalingClient({
        code: room.code,
        params: { role: "host", token: room.hostToken },
        onMessage: (message) => onMessage(message, config),
        onStatus: setSignaling,
      });
      client.connect();
    });

    return () => {
      disposed = true;
      client?.close();
      for (const peerId of [...links.keys()]) closeLink(peerId);
    };
  }, [room, updateGuest, busFor]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      for (const [peerId, entry] of linksRef.current) {
        if (entry.link.state !== "connected") continue;
        entry.link.send({ t: "ping", id: entry.nextPing++, t0: nowMs() });
        const clock = entry.clock.estimate();
        void entry.link.route().then((route) => updateGuest(peerId, { clock, route }));
      }
    }, PING_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [updateGuest]);

  useEffect(() => {
    if (!take) return;
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [take]);

  const broadcast = (message: ChannelMessage): number => {
    let sent = 0;
    for (const entry of linksRef.current.values()) if (entry.link.send(message)) sent += 1;
    return sent;
  };

  const startTake = async () => {
    setTransportError("");
    const takeId = `take-${Date.now().toString(36)}`;
    const names = new Set(recorder.takes.map((item) => item.name));
    let number = names.size + 1;
    while (names.has(`Take ${number}`)) number += 1;
    const name = `Take ${number}`;
    setTake({ takeId, name, startedAt: Date.now() });
    const devices = broadcast({ t: "rec", action: "start", takeId, name });
    if (mic.status === "ready" && mic.input) {
      try {
        await recorder.start(takeId, name);
      } catch (cause) {
        setTransportError(cause instanceof Error ? cause.message : "Host recording failed.");
      }
    } else if (devices === 0) {
      setTake(undefined);
      setTransportError("Nothing to record: turn on the host microphone or connect a device.");
    }
  };

  const stopTake = async () => {
    if (!take) return;
    broadcast({ t: "rec", action: "stop", takeId: take.takeId });
    setTake(undefined);
    await recorder.stop();
  };

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(joinUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };

  const guestList = Object.values(guests).sort((a, b) => a.name.localeCompare(b.name));
  const remotes: RemoteInput[] = guestList.map((guest) => ({
    peerId: guest.peerId,
    name: guest.name,
    connected: guest.link === "connected",
    mic: guest.mic,
    bus: busFor(guest.peerId),
    send: (message) => void linksRef.current.get(guest.peerId)?.link.send(message),
  }));
  const liveInputs =
    (mic.status === "ready" ? 1 : 0) +
    remotes.filter((remote) => remote.connected && remote.mic?.status === "ready").length;
  const unreachableOrigin = LOCAL_HOSTS.has(location.hostname) && !__LAN_ORIGINS__.length;

  return (
    <Layout note="HOST">
      <section className="workspace" aria-labelledby="session-title">
        <div className="workspace-heading">
          <div>
            <p className="eyebrow">SESSION</p>
            <h2 id="session-title">{room ? formatCode(room.code) : "Creating session…"}</h2>
          </div>
          <span className={`connection-state ${stateClass(signaling)}`}>
            <span className="state-indicator" />
            Signaling · {SIGNALING_TEXT[signaling]}
          </span>
        </div>

        {error && (
          <div className="notice notice-error" role="alert">
            <p>{error}</p>
            <button className="button button-secondary button-inline" type="button" onClick={() => void startNewRoom()}>
              Start a new session
            </button>
          </div>
        )}
        {unreachableOrigin && (
          <div className="notice" role="status">
            <p>
              Other devices can’t open a <code>localhost</code> link. Restart with{" "}
              <code>npm run dev:lan</code> to get a link phones can use.
            </p>
          </div>
        )}

        <div className="session-grid">
          <div className="device-card invite-card">
            <p className="card-kicker">INVITE DEVICES</p>
            <h3>Scan to join</h3>
            <div className="qr-frame" aria-label="QR code with the join link">
              {qrSvg ? <div className="qr" dangerouslySetInnerHTML={{ __html: qrSvg }} /> : <div className="qr qr-empty" />}
            </div>
            <p className="select-label">Or enter this code on the device</p>
            <p className="code-display">{room ? formatCode(room.code) : "———-———"}</p>
            <div className="link-row">
              <code title={joinUrl}>{joinUrl || "…"}</code>
              <button className="button button-secondary button-inline" type="button" onClick={() => void copyLink()} disabled={!joinUrl}>
                {copied ? "Copied" : "Copy"}
              </button>
            </div>
            <button
              className="button-text"
              type="button"
              onClick={() => {
                clearHostRoom();
                void startNewRoom();
              }}
            >
              Start a new session (current guests are disconnected)
            </button>
          </div>

          <div className="level-card devices-card">
            <div className="level-heading">
              <div>
                <p className="card-kicker">DEVICES</p>
                <h3>{guestList.length ? `${guestList.length} joined` : "Waiting for devices…"}</h3>
              </div>
              <span className="live-tag">
                ICE · {ice ? (ice.turn ? "STUN + TURN" : "STUN ONLY") : "…"}
              </span>
            </div>
            {guestList.length === 0 ? (
              <p className="level-description">
                Open the link or scan the QR code on a phone. Devices appear here as they join.
              </p>
            ) : (
              <ul className="peer-list">
                {guestList.map((guest) => {
                  const state = guest.online || guest.link === "connected" ? guest.link : "closed";
                  return (
                    <li key={guest.peerId} className="peer-row">
                      <div className="peer-main">
                        <span className={`connection-state ${stateClass(state)}`}>
                          <span className="state-indicator" />
                          {guest.online || guest.link === "connected" ? LINK_TEXT[guest.link] : "Left"}
                        </span>
                        <strong>{guest.name}</strong>
                      </div>
                      <dl className="peer-stats">
                        <div>
                          <dt>Route</dt>
                          <dd>{guest.route ? ROUTE_TEXT[guest.route.kind] : "—"}</dd>
                        </div>
                        <div>
                          <dt>Round trip</dt>
                          <dd>{formatMs(guest.clock?.rttMs, 1)}</dd>
                        </div>
                        <div>
                          <dt>Clock offset</dt>
                          <dd>{formatMs(guest.clock?.offsetMs, 1)}</dd>
                        </div>
                        <div>
                          <dt>Recording</dt>
                          <dd title={guest.rec?.message}>{recText(guest)}</dd>
                        </div>
                        <div>
                          <dt>Mic</dt>
                          <dd>
                            {guest.mic?.status === "ready"
                              ? guest.mic.sampleRate
                                ? rateText(guest.mic.sampleRate)
                                : "On"
                              : "Off"}
                          </dd>
                        </div>
                      </dl>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>

        <div className={`transport ${take ? "transport-live" : ""}`}>
          <button
            className={take ? "record-button record-button-stop" : "record-button"}
            type="button"
            onClick={() => void (take ? stopTake() : startTake())}
            aria-label={take ? "Stop recording" : "Start recording"}
          >
            <span className="record-glyph" />
          </button>
          <div className="transport-text">
            <p className="card-kicker">{take ? `RECORDING · ${take.name.toUpperCase()}` : "TRANSPORT"}</p>
            <h3>
              {take
                ? formatDuration(now - take.startedAt, 1000)
                : "Record on every connected device"}
            </h3>
            <p className="mic-message message-error">{transportError}</p>
          </div>
          <p className="transport-note">
            Each device records locally. Stopping here stops every device that is still connected.
          </p>
        </div>

        <div className="workspace-heading section-gap">
          <div>
            <p className="eyebrow">INPUTS</p>
            <h2>All microphones</h2>
          </div>
          <span className="connection-state state-ready">
            <span className="state-indicator" />
            {liveInputs} of {remotes.length + 1} live
          </span>
        </div>
        <InputsPanel mic={mic} remotes={remotes} recording={Boolean(take || recorder.active)} />

        <div className="workspace-heading section-gap">
          <div>
            <p className="eyebrow">RECORDINGS</p>
            <h2>Host takes</h2>
          </div>
        </div>
        <TakesPanel recorder={recorder} />
      </section>
    </Layout>
  );
}

function recText(guest: GuestView): string {
  const rec = guest.rec;
  if (!rec) return "—";
  const length = rec.frames !== undefined && rec.sampleRate ? formatDuration(rec.frames, rec.sampleRate) : "";
  if (rec.state === "recording") return `● REC ${length}`.trim();
  if (rec.state === "error") return "Failed";
  return length ? `Saved ${length}` : "Idle";
}
