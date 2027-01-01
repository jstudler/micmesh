import { ErrorBoundary } from "../ErrorBoundary";
import { parseDeviceInputs, parseLevels, parseRecState } from "../net/validate";
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import QRCode from "qrcode";
import { Layout } from "../Layout";
import { DeviceCard } from "../audio/ChannelsPanel";
import { applyChannelCommand, describeInputs, type DeviceInputs } from "../audio/channels";
import { LevelBus } from "../audio/levels";
import { useInputs } from "../audio/useInputs";
import { ClockEstimator, isChannelMessage, nowMs, type ChannelMessage, type ClockEstimate, type RecState } from "../net/channel";
import { FALLBACK_ICE } from "../net/ice";
import { getIdentity, shortKeyId, type Identity } from "../net/identity";
import { PeerLink, type LinkState, type Route } from "../net/peer";
import { SignalingClient, type SignalingStatus } from "../net/signaling";
import {
  approveDevice,
  createSession,
  defaultDeviceName,
  forgetHostSession,
  hostedSessions,
  isApprovedDevice,
  loadHostSession,
  loadSessionTakes,
  saveDeviceName,
  saveHostSession,
  saveSessionTakes,
  selectHostSession,
  type HostSession,
  type SessionTake,
} from "../net/storage";
import { checkHello, makeHello } from "../net/trust";
import {
  HOST_ID,
  MAX_LABEL_LENGTH,
  cleanText,
  formatCode,
  type IceConfig,
  type ServerMessage,
  type SignalPayload,
} from "../../shared/protocol";
import { socketChallenge } from "../../shared/identity";
import { LINK_TEXT, ROUTE_TEXT, SIGNALING_TEXT, formatMs, stateClass } from "./format";
import { clearAlignments, removeAlignment } from "../align/model";
import { AlignPanel } from "../rec/AlignPanel";
import { CollectionPanel, collectionTakes, takeRows } from "../rec/CollectionPanel";
import { MixPanel } from "../mix/MixPanel";
import { StoragePanel } from "../rec/StoragePanel";
import { TakeNameField } from "../rec/TakeNameField";
import { cleanTakeName, nextTakeName } from "../rec/takeName";
import { formatDuration } from "../rec/TakesPanel";
import { deleteTrack } from "../rec/recorder";
import { INBOX_DIR } from "../rec/types";
import { useRecorder } from "../rec/useRecorder";
import type { Shortcut } from "../help/shortcuts";
import type { TourStep } from "../help/Tour";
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
  // Set once the guest proved its key over this link.
  safety?: string;
  approval?: Approval;
};

type Approval = "pending" | "accepted" | "declined";
type LinkEntry = {
  link: PeerLink;
  clock: ClockEstimator;
  nextPing: number;
  accepted: boolean;
};

const PING_INTERVAL_MS = 1000;
const TABS = ["Session", "Record", "Align", "Mix"] as const;
type Tab = (typeof TABS)[number];
// Per browser tab, so a reload lands where the user was.
const TAB_KEY = "micmesh.host.tab";
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

function joinOrigin(): string {
  if (LOCAL_HOSTS.has(location.hostname) && __LAN_ORIGINS__.length) return __LAN_ORIGINS__[0];
  return location.origin;
}

function clockSnapshot(clock: ClockEstimate | undefined) {
  return clock ? { offsetMs: clock.offsetMs, rttMs: clock.rttMs } : undefined;
}

export function HostPage() {
  const [identity, setIdentity] = useState<Identity | undefined>(undefined);
  const [failure, setFailure] = useState("");
  useEffect(() => {
    getIdentity().then(setIdentity, () => setFailure("This browser can’t store a device key (private mode?), so it can’t host."));
  }, []);
  if (!identity) {
    return (
      <Layout note="HOST">
        <section className="workspace">
          <p className={failure ? "notice notice-error" : "level-description"} role={failure ? "alert" : "status"}>
            {failure || "Preparing this device…"}
          </p>
        </section>
      </Layout>
    );
  }
  return <HostConsole identity={identity} />;
}

function HostConsole({ identity }: { identity: Identity }) {
  const inputs = useInputs();
  const [hostName, setHostName] = useState(defaultDeviceName);
  const [session, setSession] = useState<HostSession | undefined>(loadHostSession);
  const recorder = useRecorder(inputs, {
    sessionCode: session?.code,
    deviceId: HOST_ID,
    deviceName: hostName,
  });
  const [receiver] = useState(() => new Receiver());
  const [, receiverChanged] = useReducer((count: number) => count + 1, 0);
  const [take, setTake] = useState<SessionTake | undefined>(undefined);
  const takeRef = useRef(take);
  takeRef.current = take;
  const [takes, setTakes] = useState<SessionTake[]>(() => (session ? loadSessionTakes(session.code) : []));
  const [transportError, setTransportError] = useState("");
  const [now, setNow] = useState(Date.now());
  const [error, setError] = useState("");
  const [signaling, setSignaling] = useState<SignalingStatus>("connecting");
  const [guests, setGuests] = useState<Record<string, GuestView>>({});
  const [qrSvg, setQrSvg] = useState("");
  const [copied, setCopied] = useState(false);
  const [ice, setIce] = useState<IceConfig | undefined>(undefined);
  const creatingRef = useRef(false);
  const declinedRef = useRef(new Set<string>());
  const clientRef = useRef<SignalingClient | undefined>(undefined);
  const [tab, setTabState] = useState<Tab>(() => {
    const saved = sessionStorage.getItem(TAB_KEY);
    return TABS.includes(saved as Tab) ? (saved as Tab) : "Session";
  });
  const setTab = (next: Tab) => {
    sessionStorage.setItem(TAB_KEY, next);
    setTabState(next);
  };
  const [workTakeId, setWorkTakeId] = useState<string | undefined>(undefined);
  // Name for the next take, when the host changed the suggested one.
  const [nextName, setNextName] = useState<string | undefined>(undefined);
  const [labelDraft, setLabelDraft] = useState(session?.label ?? "");
  const [previousSessions, setPreviousSessions] = useState(hostedSessions);
  const decideRef = useRef<((peerId: string, approval: Approval) => void) | undefined>(undefined);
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
    receiver.sessionCode = session?.code;
    setTakes(session ? loadSessionTakes(session.code) : []);
  }, [receiver, session]);

  const updateTakes = useCallback(
    (update: (takes: SessionTake[]) => SessionTake[]) => {
      setTakes((current) => {
        const next = update(current);
        if (session) saveSessionTakes(session.code, next);
        return next;
      });
    },
    [session],
  );

  // Records each guest's answer to a start/stop in the session take.
  const noteRecState = useCallback(
    (peerId: string, rec: RecState) => {
      if (!rec.takeId) return;
      updateTakes((current) =>
        current.map((item) => {
          if (item.takeId !== rec.takeId) return item;
          const device = item.devices[peerId] ?? {
            name: guestsRef.current[peerId]?.name ?? "Device",
          };
          return {
            ...item,
            devices: {
              ...item.devices,
              [peerId]: {
                ...device,
                state: rec.state,
                tracks: rec.tracks ?? device.tracks,
                message: rec.message,
              },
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
        ...(current[peerId] ?? {
          peerId,
          name: "Device",
          online: true,
          link: "waiting",
        }),
        ...patch,
      },
    }));
  }, []);

  const startNewSession = useCallback(async () => {
    if (creatingRef.current) return;
    creatingRef.current = true;
    setError("");
    try {
      setGuests({});
      declinedRef.current.clear();
      const created = await createSession();
      setSession(created);
      setLabelDraft(created.label);
      setPreviousSessions(hostedSessions());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not create a session.");
    } finally {
      creatingRef.current = false;
    }
  }, []);

  useEffect(() => {
    if (!session) void startNewSession();
  }, [session, startNewSession]);

  const switchSession = (next: HostSession) => {
    selectHostSession(next.code);
    setGuests({});
    declinedRef.current.clear();
    setWorkTakeId(undefined);
    setSession(next);
    setLabelDraft(next.label);
  };

  const commitLabel = (value: string) => {
    if (!session) return;
    const label = cleanText(value, MAX_LABEL_LENGTH);
    setLabelDraft(label);
    if (label === session.label) return;
    const next = { ...session, label };
    saveHostSession(next);
    setSession(next);
    setPreviousSessions(hostedSessions());
    clientRef.current?.send({ type: "label", label });
  };

  // The fragment pins this host's key on the guest; browsers never send it.
  const joinUrl = session ? `${joinOrigin()}/join/${session.code}#h=${identity.keyId}` : "";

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
    if (!session) return;
    const links = linksRef.current;

    const closeLink = (peerId: string) => {
      links.get(peerId)?.link.close();
      links.delete(peerId);
      receiver.dropPeer(peerId);
    };

    let config: IceConfig = FALLBACK_ICE;
    const code = session.code;

    const acceptOffer = (peerId: string, data: SignalPayload) => {
      if (!("description" in data) || data.description.type !== "offer") return;
      closeLink(peerId);
      const clock = new ClockEstimator();
      const isCurrent = () => links.get(peerId)?.link === link;
      const accepted = () => links.get(peerId)?.accepted === true && isCurrent();
      const link: PeerLink = new PeerLink(
        {
          iceServers: config.iceServers,
          sendSignal: (payload) => client?.send({ type: "signal", to: peerId, data: payload }),
          onState: (state) => {
            if (isCurrent()) updateGuest(peerId, { link: state });
          },
          onOpen: () => {
            void makeHello(identity, link, code, "host").then((hello) => hello && link.send(hello));
          },
          onBinary: (data) => {
            if (accepted()) receiver.binary(peerId, data, (reply) => void link.send(reply));
          },
          onMessage: (message) => {
            if (!isChannelMessage(message) || !isCurrent()) return;
            if (message.t === "hello") {
              void checkHello(message, link, code, "guest").then((proof) => {
                if (!isCurrent()) return;
                // The signaling server named this peer after its key; the link must prove the same key.
                if (!proof || proof.keyId !== peerId) {
                  closeLink(peerId);
                  updateGuest(peerId, {
                    approval: undefined,
                    safety: undefined,
                  });
                  return;
                }
                const approval: Approval = declinedRef.current.has(peerId) ? "declined" : isApprovedDevice(peerId) ? "accepted" : "pending";
                decide(peerId, approval);
                updateGuest(peerId, { safety: proof.safety });
              });
              return;
            }
            if (!accepted()) return;
            if (receiver.handle(message, (reply) => void link.send(reply))) return;
            if (message.t === "pong") {
              clock.add(message.t0, message.tg, nowMs());
            } else if (message.t === "rec-state") {
              const rec = parseRecState(message);
              if (!rec) return;
              setGuests((current) => {
                const guest = current[peerId];
                if (!guest) return current;
                const previous = guest.rec?.takeId === rec.takeId ? guest.rec : undefined;
                noteRecState(peerId, rec);
                return {
                  ...current,
                  [peerId]: {
                    ...guest,
                    rec: {
                      ...previous,
                      ...rec,
                      frames: rec.frames ?? previous?.frames,
                    },
                  },
                };
              });
            } else if (message.t === "lv") {
              for (const [channelId, peaks] of parseLevels(message.c)) busFor(peerId, channelId).push(peaks);
            } else if (message.t === "info") {
              const info = parseDeviceInputs(message);
              if (info) updateGuest(peerId, { inputs: info });
            }
          },
        },
        data.linkId,
      );
      links.set(peerId, { link, clock, nextPing: 1, accepted: false });
      updateGuest(peerId, {
        link: "connecting",
        route: undefined,
        clock: undefined,
        approval: undefined,
        safety: undefined,
      });
      void link.handleSignal(data);
    };

    decideRef.current = (peerId: string, approval: Approval) => decide(peerId, approval);
    const decide = (peerId: string, approval: Approval) => {
      const entry = links.get(peerId);
      if (approval === "declined") declinedRef.current.add(peerId);
      if (approval === "accepted") {
        declinedRef.current.delete(peerId);
        approveDevice(peerId, guestsRef.current[peerId]?.name ?? "Device");
      }
      updateGuest(peerId, { approval });
      if (!entry) return;
      entry.accepted = approval === "accepted";
      entry.link.send({ t: "approval", state: approval });
      const running = takeRef.current;
      if (entry.accepted && running) {
        // Back during a take: the device records the rest of it as a new part.
        entry.link.send({
          t: "rec",
          action: "start",
          takeId: running.takeId,
          name: running.name,
          resume: true,
        });
        updateTakes((current) =>
          current.map((item) =>
            item.takeId !== running.takeId || item.devices[peerId]
              ? item
              : {
                  ...item,
                  devices: {
                    ...item.devices,
                    [peerId]: {
                      name: guestsRef.current[peerId]?.name ?? "Device",
                      clockAtStart: clockSnapshot(entry.clock.estimate()),
                    },
                  },
                },
          ),
        );
      }
      if (approval === "declined") window.setTimeout(() => entry.link === links.get(peerId)?.link && closeLink(peerId), 300);
    };

    const onMessage = (message: ServerMessage) => {
      switch (message.type) {
        case "welcome":
          if (message.ice?.iceServers?.length) config = message.ice;
          setIce(config);
          // A label set while offline is pushed now; otherwise take the server's.
          if (session.label && message.label !== session.label) client?.send({ type: "label", label: session.label });
          // Ask already-present guests to re-offer, e.g. after a host reload.
          for (const peer of message.peers) {
            if (links.get(peer.peerId)?.link.state !== "connected") {
              client?.send({
                type: "signal",
                to: peer.peerId,
                data: { restart: true },
              });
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
          if (declinedRef.current.has(message.from)) break;
          if ("description" in message.data) acceptOffer(message.from, message.data);
          else void links.get(message.from)?.link.handleSignal(message.data);
          break;
        case "error":
          setError(message.message);
          if (message.code === "session-not-found" || message.code === "not-host") forgetHostSession(code);
          break;
      }
    };

    const client = new SignalingClient({
      code,
      params: { role: "host" },
      authenticate: (nonce) => identity.sign(socketChallenge(code, "host", nonce)),
      onMessage,
      onStatus: setSignaling,
    });
    client.connect();
    clientRef.current = client;

    return () => {
      clientRef.current = undefined;
      decideRef.current = undefined;
      client?.close();
      for (const peerId of [...links.keys()]) closeLink(peerId);
    };
  }, [session, identity, updateGuest, busFor, receiver, noteRecState, updateTakes]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      for (const [peerId, entry] of linksRef.current) {
        if (entry.link.state !== "connected" || !entry.accepted) continue;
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

  const defaultTakeName = nextTakeName(takes.map((item) => item.name));

  // Stored in the session's take list; tracks on disk keep their original name.
  const renameTake = (takeId: string, raw: string) => {
    const known = takes.find((item) => item.takeId === takeId) ?? collection.find((item) => item.takeId === takeId);
    if (!known) return;
    const name = cleanTakeName(raw, known.name);
    setTake((current) => (current?.takeId === takeId ? { ...current, name } : current));
    updateTakes((current) =>
      current.some((item) => item.takeId === takeId)
        ? current.map((item) => (item.takeId === takeId ? { ...item, name } : item))
        : [...current, { takeId, name, startedAt: known.startedAt, devices: {} }],
    );
  };

  const hostLive = inputs.channels.some((channel) => channel.status === "ready" && channel.input);

  const startTake = async () => {
    setTransportError("");
    const takeId = `take-${Date.now().toString(36)}`;
    const name = cleanTakeName(nextName, defaultTakeName);
    setNextName(undefined);
    const devices: SessionTake["devices"] = {};
    for (const [peerId, entry] of linksRef.current) {
      if (!entry.accepted) continue;
      if (
        !entry.link.send({
          t: "rec",
          action: "start",
          takeId,
          name,
        } satisfies ChannelMessage)
      )
        continue;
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
      if (!entry.accepted) continue;
      entry.link.send({
        t: "rec",
        action: "stop",
        takeId: take.takeId,
      } satisfies ChannelMessage);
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
      let removed = await recorder.remove(trackIds.own);
      for (const trackId of trackIds.inbox) {
        try {
          await deleteTrack(INBOX_DIR, trackId);
          receiver.forget(trackId);
        } catch {
          removed = false;
        }
      }
      if (!removed) {
        setError("Some recordings of this take could not be deleted. They are still listed; try again.");
        return;
      }
      updateTakes((current) => current.filter((item) => item.takeId !== takeId));
      removeAlignment(takeId);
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
  const totalInputs = inputs.channels.length + guestList.reduce((sum, guest) => sum + (guest.inputs?.channels.length ?? 1), 0);

  const sessionCode = session?.code;
  const ownTracks = recorder.tracks.filter((track) => track.sessionCode === sessionCode);
  const inboxTracks = [...receiver.all().values()].filter((track) => track.manifest?.sessionCode === sessionCode);
  const deviceNames: Record<string, string> = { [HOST_ID]: hostName };
  for (const guest of guestList) deviceNames[guest.peerId] = guest.name;
  const collection = collectionTakes(takes, ownTracks, inboxTracks);

  const unreachableOrigin = LOCAL_HOSTS.has(location.hostname) && !__LAN_ORIGINS__.length;
  const pending = guestList.filter((guest) => guest.approval === "pending" && guest.link === "connected");
  const firstHostChannel = inputs.channels[0];
  const recording = Boolean(take || recorder.active);
  const takeTracks = (takeId: string | undefined) =>
    takeId
      ? takeRows(
          collection.find((item) => item.takeId === takeId) ?? {
            takeId,
            name: "",
            startedAt: 0,
          },
          ownTracks,
          inboxTracks,
          deviceNames,
        )
          .filter((row) => row.export && row.manifest?.state !== "recording")
          .map((row) => row.export!)
      : [];
  const choosable = collection.filter((item) => item.takeId !== take?.takeId);
  // With a single take there is nothing to choose.
  const workTake = choosable.find((item) => item.takeId === workTakeId) ?? (choosable.length === 1 ? choosable[0] : undefined);
  const workTracks = takeTracks(workTake?.takeId);

  // AirDrop / system share sheet where the browser has one; otherwise the link is copied.
  const share = async () => {
    const data = { title: "Join my micmesh session", text: `Session ${formatCode(session!.code)}`, url: joinUrl };
    if (typeof navigator.share === "function" && (!navigator.canShare || navigator.canShare(data))) {
      try {
        await navigator.share(data);
        return;
      } catch (cause) {
        if (cause instanceof DOMException && cause.name === "AbortError") return;
      }
    }
    await copyLink();
  };

  const takePicker = (purpose: string) =>
    choosable.length === 0 ? (
      <p className="level-description">No collected takes yet. Record one on the Record tab.</p>
    ) : choosable.length === 1 ? (
      <p className="take-picker take-single" data-testid={`single-take-${purpose}`}>
        <span className="card-kicker">TAKE</span> <strong>{choosable[0].name}</strong>
      </p>
    ) : (
      <label className="select-label take-picker">
        Take
        <select
          aria-label={`Take to ${purpose}`}
          value={workTake?.takeId ?? ""}
          onChange={(event) => setWorkTakeId(event.target.value || undefined)}
        >
          <option value="">Choose a take…</option>
          {choosable.map((item) => (
            <option key={item.takeId} value={item.takeId}>
              {item.name}
            </option>
          ))}
        </select>
      </label>
    );

  const shortcuts: Shortcut[] = [
    {
      keys: ["1", "2", "3", "4"],
      label: "1–4",
      description: "Switch to Session, Record, Align, Mix",
      run: (key) => setTab(TABS[Number(key) - 1]),
    },
    { keys: ["r"], label: "R", description: "Start or stop recording", run: () => void (take ? stopTake() : startTake()) },
  ];
  const tour: TourStep[] = [
    {
      target: "tabs",
      title: "Four views",
      body: "Session invites devices, Record runs the takes, Align lines the tracks up and Mix turns them into a stereo file. Keys 1–4 switch between them.",
    },
    {
      target: "invite",
      title: "Invite devices",
      body: "Guests scan this QR code or open the link. The link proves to them that they reached this host; a typed code shows a safety code to compare instead.",
      before: () => setTab("Session"),
    },
    {
      target: "devices",
      title: "Accept who joins",
      body: "New devices ask to join here. Accept the ones you know; devices you accepted once come back without asking.",
      before: () => setTab("Session"),
    },
    {
      target: "transport",
      title: "Record on every device",
      body: "Starts and stops recording on all connected devices at once (key R). Each device records to its own storage, so a lost connection loses nothing.",
      before: () => setTab("Record"),
    },
    {
      target: "channels",
      title: "Channels and inputs",
      body: "Every device has at least one channel. Turn channels on, pick the audio interface and input, or add channels for more microphones. You can control guests' channels from here.",
      before: () => setTab("Record"),
    },
    {
      target: "takes",
      title: "Collected takes",
      body: "After a take, guests send their tracks here. Download single WAVs or a ZIP, or open the take in Align.",
      before: () => setTab("Record"),
    },
    {
      target: "tab-Align",
      title: "Align",
      body: "Lines up the tracks of a take by their sound, lets you drag and nudge clips, and exports aligned stems with projects for Ableton Live, REAPER, Audition and Audacity.",
    },
    {
      target: "tab-Mix",
      title: "Mix",
      body: "Volume, pan, EQ (drag the points on the curve), compressor and a stereo bounce of the aligned take.",
    },
    {
      target: "help",
      title: "Help is always here",
      body: "The full guide and all keyboard shortcuts. Press ? at any time, or T to see this tour again.",
    },
  ];

  return (
    <Layout note="HOST" shortcuts={shortcuts} tour={tour}>
      <section className="workspace host-workspace" aria-labelledby="session-title">
        <div className="workspace-heading host-heading">
          <div>
            <p className="eyebrow">SESSION</p>
            <h2 className="session-heading">
              <span id="session-title">{session ? formatCode(session.code) : "Creating session…"}</span>
              {session?.label && (
                <span className="session-name" data-testid="session-name">
                  {" "}
                  · {session.label}
                </span>
              )}
            </h2>
          </div>
          <span className={`connection-state ${stateClass(signaling)}`}>
            <span className="state-indicator" />
            Signaling · {SIGNALING_TEXT[signaling]}
          </span>
        </div>

        <div className="tab-bar" role="tablist" aria-label="Host views" data-tour="tabs">
          {TABS.map((name) => (
            <button
              key={name}
              type="button"
              role="tab"
              id={`tab-${name}`}
              aria-selected={tab === name}
              aria-controls={`panel-${name}`}
              className="tab"
              data-tour={`tab-${name}`}
              onClick={() => setTab(name)}
            >
              {name}
              {name === "Session" && pending.length > 0 && <span className="tab-badge">{pending.length}</span>}
              {name === "Record" && take && <span className="tab-badge tab-badge-rec">REC</span>}
            </button>
          ))}
        </div>

        {error && (
          <div className="notice notice-error" role="alert">
            <p>{error}</p>
            <button className="button button-secondary button-inline" type="button" onClick={() => void startNewSession()}>
              Start a new session
            </button>
          </div>
        )}
        {pending.length > 0 && tab !== "Session" && (
          <div className="overlay-bar" role="status">
            <p>{pending.length === 1 ? `${pending[0].name} wants to join.` : `${pending.length} devices want to join.`}</p>
            <button className="button button-inline" type="button" onClick={() => setTab("Session")}>
              Review
            </button>
          </div>
        )}

        {tab === "Session" && (
          <div role="tabpanel" id="panel-Session" aria-labelledby="tab-Session">
            {unreachableOrigin && (
              <div className="notice" role="status">
                <p>
                  Other devices can’t open a <code>localhost</code> link. Restart with <code>npm run dev:lan</code> to get a link phones can
                  use.
                </p>
              </div>
            )}
            <div className="session-grid">
              <div className="device-card invite-card" data-tour="invite">
                <p className="card-kicker">INVITE DEVICES</p>
                <h3>Scan to join</h3>
                <div className="qr-frame" aria-label="QR code with the join link">
                  {qrSvg ? <div className="qr" dangerouslySetInnerHTML={{ __html: qrSvg }} /> : <div className="qr qr-empty" />}
                </div>
                <p className="select-label">Or enter this code on the device</p>
                <p className="code-display">{session ? formatCode(session.code) : "———-———"}</p>
                <div className="link-row">
                  <code title={joinUrl}>{joinUrl || "…"}</code>
                  <button
                    className="button button-secondary button-inline"
                    type="button"
                    onClick={() => void copyLink()}
                    disabled={!joinUrl}
                  >
                    {copied ? "Copied" : "Copy"}
                  </button>
                  <button
                    className="button button-secondary button-inline"
                    type="button"
                    onClick={() => void share()}
                    disabled={!joinUrl}
                    title="Share the join link (AirDrop, Messages, …); copies it where the browser has no share sheet"
                  >
                    Share
                  </button>
                </div>
                <p className="mic-message">
                  The link also proves to guests that they reached this host. A typed code works, but shows a safety code to compare.
                </p>
                <form
                  className="label-form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    commitLabel(labelDraft);
                  }}
                >
                  <label className="select-label section-gap-sm" htmlFor="session-label">
                    Session name
                  </label>
                  <input
                    id="session-label"
                    className="text-input"
                    value={labelDraft}
                    maxLength={MAX_LABEL_LENGTH}
                    placeholder="e.g. Band practice"
                    onChange={(event) => setLabelDraft(event.target.value)}
                    onBlur={() => commitLabel(labelDraft)}
                    autoComplete="off"
                  />
                </form>
              </div>

              <div className="level-card devices-card" data-tour="devices">
                <div className="level-heading">
                  <div>
                    <p className="card-kicker">DEVICES</p>
                    <h3>{guestList.length ? `${guestList.length} joined` : "Waiting for devices…"}</h3>
                  </div>
                  <span className="live-tag">ICE · {ice ? (ice.turn ? "STUN + TURN" : "STUN ONLY") : "…"}</span>
                </div>
                {guestList.length === 0 ? (
                  <p className="level-description">Open the link or scan the QR code on a phone. Devices appear here as they join.</p>
                ) : (
                  <ul className="peer-list">
                    {guestList.map((guest) => {
                      const state = guest.online || guest.link === "connected" ? guest.link : "closed";
                      return (
                        <li key={guest.peerId} className="peer-row" data-testid={`peer-${guest.peerId}`}>
                          <div className="peer-main">
                            <span className={`connection-state ${stateClass(state)}`}>
                              <span className="state-indicator" />
                              {guest.online || guest.link === "connected" ? LINK_TEXT[guest.link] : "Left"}
                            </span>
                            <strong>{guest.name}</strong>
                            <span className="key-id" title={`Device key ${guest.peerId}`}>
                              {shortKeyId(guest.peerId)}
                            </span>
                          </div>
                          {guest.approval === "pending" && guest.link === "connected" && (
                            <div className="approval-prompt" role="group" aria-label={`${guest.name} wants to join`}>
                              <p>
                                Wants to join · safety code <strong className="safety-code">{guest.safety}</strong>
                              </p>
                              <div className="button-row">
                                <button
                                  className="button button-inline"
                                  type="button"
                                  onClick={() => decideRef.current?.(guest.peerId, "accepted")}
                                >
                                  Accept
                                </button>
                                <button
                                  className="button button-secondary button-inline"
                                  type="button"
                                  onClick={() => decideRef.current?.(guest.peerId, "declined")}
                                >
                                  Decline
                                </button>
                              </div>
                            </div>
                          )}
                          {guest.approval === "declined" && <p className="mic-message message-error">Declined</p>}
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
                          </dl>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            </div>

            <div className="device-card section-gap" data-testid="previous-sessions">
              <p className="card-kicker">SESSIONS ON THIS DEVICE</p>
              <ul className="session-list">
                {previousSessions.map((item) => (
                  <li key={item.code} className="take-row">
                    <div className="take-main">
                      <strong>
                        {formatCode(item.code)}
                        {item.label ? ` · ${item.label}` : ""}
                      </strong>
                      <span>Started {new Date(item.createdAt).toLocaleString()}</span>
                    </div>
                    <div className="take-actions">
                      {item.code === session?.code ? (
                        <span className="track-state track-state-done">Current</span>
                      ) : (
                        <button
                          className="button button-secondary button-inline"
                          type="button"
                          disabled={recording}
                          onClick={() => switchSession(item)}
                        >
                          Resume
                        </button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
              <button className="button-text" type="button" disabled={recording} onClick={() => setSession(undefined)}>
                Start a new session (current guests are disconnected)
              </button>
            </div>
          </div>
        )}

        {tab === "Record" && (
          <div role="tabpanel" id="panel-Record" aria-labelledby="tab-Record">
            {liveInputs === 0 && !take && (
              <div className="overlay-bar" role="status" data-testid="no-live-channel">
                <p>No channel is on. Turn on a microphone to record.</p>
                {firstHostChannel && (
                  <button
                    className="button button-inline"
                    type="button"
                    onClick={() => applyChannelCommand(inputs.manager, { a: "on", id: firstHostChannel.id }, hostInputs.locked, true)}
                  >
                    Turn on this device’s mic
                  </button>
                )}
              </div>
            )}
            <div className={`transport ${take ? "transport-live" : ""}`} data-tour="transport">
              <button
                className={take ? "record-button record-button-stop" : "record-button"}
                type="button"
                onClick={() => void (take ? stopTake() : startTake())}
                aria-label={take ? "Stop recording" : "Start recording"}
              >
                <span className="record-glyph" />
              </button>
              <div className="transport-text">
                <p className="card-kicker">{take ? "RECORDING" : "TRANSPORT"}</p>
                <TakeNameField
                  key={take ? take.takeId : "next"}
                  className="transport-take-name"
                  label={take ? "Take name" : "Next take name"}
                  testId="next-take-name"
                  value={take ? take.name : cleanTakeName(nextName, defaultTakeName)}
                  onCommit={(name) => (take ? renameTake(take.takeId, name) : setNextName(name === defaultTakeName ? undefined : name))}
                />
                <h3>{take ? formatDuration(now - take.startedAt, 1000) : "Record on every connected device"}</h3>
                <p className="mic-message message-error">{transportError}</p>
              </div>
              <p className="transport-note">
                {liveInputs} of {totalInputs} channels live. Each device records locally; stopping here stops every connected device.
              </p>
            </div>

            <ul className="device-list section-gap" data-tour="channels">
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
              {guestList
                .filter((guest) => guest.approval === "accepted")
                .map((guest) => {
                  const connected = guest.link === "connected";
                  const send = (message: ChannelMessage) => void linksRef.current.get(guest.peerId)?.link.send(message);
                  return (
                    <ErrorBoundary
                      key={guest.peerId}
                      fallback={<li className="device-card">{guest.name}: this device sent data the console can’t show.</li>}
                    >
                      <DeviceCard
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
                    </ErrorBoundary>
                  );
                })}
            </ul>

            <div className="workspace-heading section-gap" data-tour="takes">
              <div>
                <p className="eyebrow">RECORDINGS</p>
                <h2>Collected takes in this session</h2>
              </div>
            </div>
            {receiver.loadError && (
              <p className="notice notice-error" role="alert" data-testid="inbox-error">
                {receiver.loadError} Reload the page to try again; files already received are kept.
              </p>
            )}
            <CollectionPanel
              takes={collection}
              own={ownTracks}
              inbox={inboxTracks}
              deviceNames={deviceNames}
              onDelete={deleteTake}
              onRename={renameTake}
              onAlign={(takeId) => {
                setWorkTakeId(takeId);
                setTab("Align");
              }}
              recordingTakeId={take?.takeId}
            />
            <StoragePanel
              disabled={recording}
              onCleared={() => {
                receiver.clear();
                clearAlignments();
                updateTakes(() => []);
                void recorder.refresh();
              }}
            />
          </div>
        )}

        {tab === "Align" && (
          <div role="tabpanel" id="panel-Align" aria-labelledby="tab-Align">
            <div className="align-toolbar">{takePicker("align")}</div>
            {!workTake ? (
              choosable.length > 1 && <p className="level-description">Choose a take with at least two collected tracks.</p>
            ) : workTracks.length < 2 ? (
              <p className="level-description">This take needs at least two collected tracks to align.</p>
            ) : (
              <AlignPanel
                key={`${workTake.takeId}:${workTracks.map((track) => track.manifest.trackId).join(",")}`}
                takeId={workTake.takeId}
                takeName={workTake.name}
                onRename={(name) => renameTake(workTake.takeId, name)}
                tracks={workTracks}
                clocks={workTake.session}
                extra={workTake.session ? { session: workTake.session } : {}}
                onClose={() => setWorkTakeId(undefined)}
              />
            )}
          </div>
        )}

        {tab === "Mix" && (
          <div role="tabpanel" id="panel-Mix" aria-labelledby="tab-Mix">
            <div className="align-toolbar">{takePicker("mix")}</div>
            {!workTake || !workTracks.length ? (
              choosable.length > 0 && <p className="level-description">Choose a collected take. Align it first so the tracks line up.</p>
            ) : (
              <MixPanel
                key={`${workTake.takeId}:${workTracks.map((track) => track.manifest.trackId).join(",")}`}
                takeId={workTake.takeId}
                takeName={workTake.name}
                onRename={(name) => renameTake(workTake.takeId, name)}
                tracks={workTracks}
                extra={workTake.session ? { session: workTake.session } : {}}
              />
            )}
          </div>
        )}
      </section>
    </Layout>
  );
}

function recText(guest: GuestView): string {
  const rec = guest.rec;
  if (!rec) return "—";
  const length = rec.frames !== undefined && rec.sampleRate ? formatDuration(rec.frames, rec.sampleRate) : "";
  if (rec.state === "recording") return `● REC ${length}${rec.tracks && rec.tracks > 1 ? ` · ${rec.tracks} ch` : ""}`.trim();
  if (rec.state === "error") return "Failed";
  return length ? `Saved ${length}` : "Idle";
}
