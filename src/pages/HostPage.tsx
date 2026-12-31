import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import QRCode from "qrcode";
import { Layout } from "../Layout";
import { DeviceCard } from "../audio/ChannelsPanel";
import { applyChannelCommand, describeInputs, type DeviceInputs } from "../audio/channels";
import { LevelBus } from "../audio/levels";
import { useInputs } from "../audio/useInputs";
import { ClockEstimator, isChannelMessage, nowMs, type ChannelMessage, type ClockEstimate, type RecState } from "../net/channel";
import { fetchIceServers, type IceConfig } from "../net/ice";
import { PeerLink, type LinkState, type Route } from "../net/peer";
import { SignalingClient, type SignalingStatus } from "../net/signaling";
import {
  clearHostRoom,
  createRoom,
  defaultDeviceName,
  loadHostRoom,
  loadSessionTakes,
  saveDeviceName,
  saveSessionTakes,
  type HostRoom,
  type SessionTake,
} from "../net/storage";
import { HOST_ID, formatCode, type ServerMessage, type SignalPayload } from "../../shared/protocol";
import { LINK_TEXT, ROUTE_TEXT, SIGNALING_TEXT, formatMs, stateClass } from "./format";
import { CollectionPanel, type CollectionTake } from "../rec/CollectionPanel";
import { StoragePanel } from "../rec/StoragePanel";
import { formatDuration } from "../rec/TakesPanel";
import { deleteTrack } from "../rec/recorder";
import { INBOX_DIR } from "../rec/types";
import { useRecorder } from "../rec/useRecorder";
import { Receiver } from "../transfer/receiver";

type GuestView = {
  peerId: string;
  name: string;
  online: boolean;
  link: LinkState | "waiting";
  route?: Route;
  clock?: ClockEstimate;
  inputs?: DeviceInputs;
  rec?: RecState;
};

type LinkEntry = { link: PeerLink; clock: ClockEstimator; nextPing: number };

const PING_INTERVAL_MS = 1000;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

function joinOrigin(): string {
  if (LOCAL_HOSTS.has(location.hostname) && __LAN_ORIGINS__.length) return __LAN_ORIGINS__[0];
  return location.origin;
}

function clockSnapshot(clock: ClockEstimate | undefined) {
  return clock ? { offsetMs: clock.offsetMs, rttMs: clock.rttMs } : undefined;
}

export function HostPage() {
  const inputs = useInputs();
  const [hostName, setHostName] = useState(defaultDeviceName);
  const [room, setRoom] = useState<HostRoom | undefined>(loadHostRoom);
  const recorder = useRecorder(inputs, { sessionCode: room?.code, deviceId: HOST_ID, deviceName: hostName });
  const [receiver] = useState(() => new Receiver());
  const [, receiverChanged] = useReducer((count: number) => count + 1, 0);
  const [take, setTake] = useState<SessionTake | undefined>(undefined);
  const [takes, setTakes] = useState<SessionTake[]>(() => (room ? loadSessionTakes(room.code) : []));
  const [transportError, setTransportError] = useState("");
  const [now, setNow] = useState(Date.now());
  const [error, setError] = useState("");
  const [signaling, setSignaling] = useState<SignalingStatus>("connecting");
  const [guests, setGuests] = useState<Record<string, GuestView>>({});
  const [qrSvg, setQrSvg] = useState("");
  const [copied, setCopied] = useState(false);
  const [ice, setIce] = useState<IceConfig | undefined>(undefined);
  const creatingRef = useRef(false);
  const linksRef = useRef(new Map<string, LinkEntry>());
  const busesRef = useRef(new Map<string, LevelBus>());
  const guestsRef = useRef(guests);
  guestsRef.current = guests;

  // One level bus per remote channel.
  const busFor = useCallback((peerId: string, channelId: string) => {
    const key = `${peerId}/${channelId}`;
    let bus = busesRef.current.get(key);
    if (!bus) {
      bus = new LevelBus();
      busesRef.current.set(key, bus);
    }
    return bus;
  }, []);

  useEffect(() => receiver.subscribe(receiverChanged), [receiver]);
  useEffect(() => {
    receiver.sessionCode = room?.code;
    setTakes(room ? loadSessionTakes(room.code) : []);
  }, [receiver, room]);

  const updateTakes = useCallback(
    (update: (takes: SessionTake[]) => SessionTake[]) => {
      setTakes((current) => {
        const next = update(current);
        if (room) saveSessionTakes(room.code, next);
        return next;
      });
    },
    [room],
  );

  // Records each guest's answer to a start/stop in the session take.
  const noteRecState = useCallback(
    (peerId: string, rec: RecState) => {
      if (!rec.takeId) return;
      updateTakes((current) =>
        current.map((item) => {
          if (item.takeId !== rec.takeId) return item;
          const device = item.devices[peerId] ?? { name: guestsRef.current[peerId]?.name ?? "Device" };
          return {
            ...item,
            devices: {
              ...item.devices,
              [peerId]: { ...device, state: rec.state, tracks: rec.tracks ?? device.tracks, message: rec.message },
            },
          };
        }),
      );
    },
    [updateTakes],
  );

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
      receiver.dropPeer(peerId);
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
          onBinary: (data) => receiver.binary(peerId, data, (reply) => void link.send(reply)),
          onMessage: (message) => {
            if (!isChannelMessage(message)) return;
            if (receiver.handle(message, (reply) => void link.send(reply))) return;
            if (message.t === "pong") {
              clock.add(message.t0, message.tg, nowMs());
            } else if (message.t === "rec-state") {
              setGuests((current) => {
                const guest = current[peerId];
                if (!guest) return current;
                const previous = guest.rec?.takeId === message.takeId ? guest.rec : undefined;
                const { t: _type, ...rec } = message;
                noteRecState(peerId, rec);
                return {
                  ...current,
                  [peerId]: { ...guest, rec: { ...previous, ...rec, frames: rec.frames ?? previous?.frames } },
                };
              });
            } else if (message.t === "lv") {
              for (const [channelId, peaks] of Object.entries(message.c ?? {})) busFor(peerId, channelId).push(peaks);
            } else if (message.t === "info") {
              const { t: _type, ...info } = message;
              updateGuest(peerId, { inputs: info });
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
  }, [room, updateGuest, busFor, receiver, noteRecState]);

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

  const hostLive = inputs.channels.some((channel) => channel.status === "ready" && channel.input);

  const startTake = async () => {
    setTransportError("");
    const takeId = `take-${Date.now().toString(36)}`;
    const names = new Set(takes.map((item) => item.name));
    let number = takes.length + 1;
    while (names.has(`Take ${number}`)) number += 1;
    const name = `Take ${number}`;
    const devices: SessionTake["devices"] = {};
    for (const [peerId, entry] of linksRef.current) {
      if (!entry.link.send({ t: "rec", action: "start", takeId, name } satisfies ChannelMessage)) continue;
      devices[peerId] = {
        name: guestsRef.current[peerId]?.name ?? "Device",
        clockAtStart: clockSnapshot(entry.clock.estimate()),
      };
    }
    if (!hostLive && !Object.keys(devices).length) {
      setTransportError("Nothing to record: turn on a host channel or connect a device.");
      return;
    }
    const next: SessionTake = { takeId, name, startedAt: Date.now(), devices };
    setTake(next);
    updateTakes((current) => [...current, next]);
    if (hostLive) {
      try {
        await recorder.start(takeId, name);
      } catch (cause) {
        setTransportError(cause instanceof Error ? cause.message : "Host recording failed.");
      }
    }
  };

  const stopTake = async () => {
    if (!take) return;
    const stoppedAt = Date.now();
    const clocks: Record<string, ReturnType<typeof clockSnapshot>> = {};
    for (const [peerId, entry] of linksRef.current) {
      entry.link.send({ t: "rec", action: "stop", takeId: take.takeId } satisfies ChannelMessage);
      clocks[peerId] = clockSnapshot(entry.clock.estimate());
    }
    updateTakes((current) =>
      current.map((item) => {
        if (item.takeId !== take.takeId) return item;
        const devices = { ...item.devices };
        for (const [peerId, clock] of Object.entries(clocks)) {
          if (devices[peerId]) devices[peerId] = { ...devices[peerId], clockAtStop: clock };
        }
        return { ...item, stoppedAt, devices };
      }),
    );
    setTake(undefined);
    await recorder.stop();
  };

  const deleteTake = (takeId: string, trackIds: { own: string[]; inbox: string[] }) => {
    void (async () => {
      await recorder.remove(trackIds.own);
      for (const trackId of trackIds.inbox) {
        await deleteTrack(INBOX_DIR, trackId);
        receiver.forget(trackId);
      }
      updateTakes((current) => current.filter((item) => item.takeId !== takeId));
    })();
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
  const hostInputs = describeInputs(inputs, inputs.manager, Boolean(take || recorder.active));
  const liveInputs =
    inputs.channels.filter((channel) => channel.status === "ready").length +
    guestList.reduce(
      (sum, guest) =>
        sum + (guest.link === "connected" ? (guest.inputs?.channels.filter((channel) => channel.status === "ready").length ?? 0) : 0),
      0,
    );
  const totalInputs =
    inputs.channels.length + guestList.reduce((sum, guest) => sum + (guest.inputs?.channels.length ?? 1), 0);

  const sessionCode = room?.code;
  const ownTracks = recorder.tracks.filter((track) => track.sessionCode === sessionCode);
  const inboxTracks = [...receiver.all().values()].filter((track) => track.manifest?.sessionCode === sessionCode);
  const deviceNames: Record<string, string> = { [HOST_ID]: hostName };
  for (const guest of guestList) deviceNames[guest.peerId] = guest.name;
  const collection = collectionTakes(takes, ownTracks, inboxTracks);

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
                          <dt>Channels</dt>
                          <dd>
                            {guest.inputs
                              ? `${guest.inputs.channels.filter((channel) => channel.status === "ready").length} of ${guest.inputs.channels.length} on`
                              : "—"}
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
            <p className="eyebrow">CHANNELS</p>
            <h2>Every device and its inputs</h2>
          </div>
          <span className="connection-state state-ready">
            <span className="state-indicator" />
            {liveInputs} of {totalInputs} live
          </span>
        </div>
        <ul className="device-list">
          <DeviceCard
            id="host"
            name={hostName}
            tag="HOST · THIS DEVICE"
            inputs={hostInputs}
            connected
            local
            levels={(channelId) => inputs.channels.find((channel) => channel.id === channelId)!.levels}
            onCommand={(command) => applyChannelCommand(inputs.manager, command, hostInputs.locked, true)}
            onRename={(name) => {
              setHostName(name);
              saveDeviceName(name);
            }}
            onResume={() => void inputs.manager.resume()}
          />
          {guestList.map((guest) => {
            const connected = guest.link === "connected";
            const send = (message: ChannelMessage) => void linksRef.current.get(guest.peerId)?.link.send(message);
            return (
              <DeviceCard
                key={guest.peerId}
                id={guest.peerId}
                name={guest.name}
                tag="GUEST"
                inputs={guest.inputs}
                connected={connected}
                local={false}
                levels={(channelId) => busFor(guest.peerId, channelId)}
                onCommand={(cmd) => send({ t: "ch", cmd })}
                onRename={(name) => send({ t: "rename", name })}
                note={connected ? recText(guest) : guest.online ? LINK_TEXT[guest.link] : "Left"}
              />
            );
          })}
        </ul>

        <div className="workspace-heading section-gap">
          <div>
            <p className="eyebrow">RECORDINGS</p>
            <h2>Collected takes</h2>
          </div>
        </div>
        <CollectionPanel
          takes={collection}
          own={ownTracks}
          inbox={inboxTracks}
          deviceNames={deviceNames}
          onDelete={deleteTake}
          recordingTakeId={take?.takeId}
        />
        <StoragePanel
          disabled={Boolean(take || recorder.active)}
          onCleared={() => {
            receiver.clear();
            updateTakes(() => []);
            void recorder.refresh();
          }}
        />
      </section>
    </Layout>
  );
}

// Session takes plus any take found only on disk (e.g. the list was cleared).
function collectionTakes(
  takes: SessionTake[],
  own: { takeId: string; takeName: string; startedAt: number }[],
  inbox: { manifest?: { takeId: string; takeName: string; startedAt: number } }[],
): CollectionTake[] {
  const result = new Map<string, CollectionTake>();
  for (const take of takes) result.set(take.takeId, { takeId: take.takeId, name: take.name, startedAt: take.startedAt, session: take });
  for (const manifest of [...own, ...inbox.flatMap((track) => (track.manifest ? [track.manifest] : []))]) {
    if (!result.has(manifest.takeId)) {
      result.set(manifest.takeId, { takeId: manifest.takeId, name: manifest.takeName, startedAt: manifest.startedAt });
    }
  }
  return [...result.values()].sort((a, b) => b.startedAt - a.startedAt);
}

function recText(guest: GuestView): string {
  const rec = guest.rec;
  if (!rec) return "—";
  const length = rec.frames !== undefined && rec.sampleRate ? formatDuration(rec.frames, rec.sampleRate) : "";
  if (rec.state === "recording") return `● REC ${length}${rec.tracks && rec.tracks > 1 ? ` · ${rec.tracks} ch` : ""}`.trim();
  if (rec.state === "error") return "Failed";
  return length ? `Saved ${length}` : "Idle";
}
