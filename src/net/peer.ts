import type { SignalPayload } from "../../shared/protocol";
import { sdpFingerprints } from "../../shared/identity";

export type LinkState = "connecting" | "connected" | "disconnected" | "failed" | "closed";

export type RouteKind = "lan" | "internet" | "relayed" | "unknown";

export type Route = { kind: RouteKind; local: string; remote: string; protocol: string };

type Options = {
  iceServers: RTCIceServer[];
  sendSignal: (data: SignalPayload) => void;
  onState: (state: LinkState) => void;
  onMessage: (message: unknown) => void;
  onBinary?: (data: ArrayBuffer) => void;
  onOpen?: () => void;
  onFilesOpen?: () => void;
};

const CHANNEL_LABEL = "control";
// Unordered, no retransmits: a late level reading is worthless.
const LOSSY_LABEL = "levels";
// Reliable and ordered, for recorded audio files.
const FILES_LABEL = "files";
const FILES_HIGH_WATER = 1 << 20;
const FILES_LOW_WATER = 256 * 1024;

function isPrivateAddress(address: string | undefined): boolean {
  if (!address) return false;
  return (
    address.endsWith(".local") || /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(address) || /^f[cd]|^fe80/i.test(address)
  );
}

// One WebRTC peer connection with a reliable control channel, a lossy
// channel for meter levels and a binary channel for file uploads. The guest
// is always the offerer, so there is no offer glare to resolve.
export class PeerLink {
  readonly linkId: string;
  private readonly pc: RTCPeerConnection;
  private channel: RTCDataChannel | undefined;
  private lossy: RTCDataChannel | undefined;
  private files: RTCDataChannel | undefined;
  private pendingCandidates: RTCIceCandidateInit[] = [];
  private closed = false;
  private readonly options: Options;

  constructor(options: Options, linkId: string = crypto.randomUUID()) {
    this.options = options;
    this.linkId = linkId;
    this.pc = new RTCPeerConnection({ iceServers: options.iceServers });

    this.pc.addEventListener("icecandidate", (event) => {
      const json = event.candidate?.toJSON();
      this.options.sendSignal({
        linkId: this.linkId,
        candidate: json?.candidate ? { ...json, candidate: json.candidate } : null,
      });
    });
    this.pc.addEventListener("connectionstatechange", () => this.reportState());
    this.pc.addEventListener("datachannel", (event) => this.attachChannel(event.channel));
  }

  get state(): LinkState {
    if (this.closed) return "closed";
    const state = this.pc.connectionState;
    if (state === "connected") return this.channel?.readyState === "open" ? "connected" : "connecting";
    if (state === "disconnected" || state === "failed" || state === "closed") return state;
    return "connecting";
  }

  async startAsOfferer() {
    this.attachChannel(this.pc.createDataChannel(CHANNEL_LABEL, { ordered: true }));
    this.attachChannel(this.pc.createDataChannel(LOSSY_LABEL, { ordered: false, maxRetransmits: 0 }));
    this.attachChannel(this.pc.createDataChannel(FILES_LABEL, { ordered: true }));
    await this.pc.setLocalDescription(await this.pc.createOffer());
    this.sendDescription();
  }

  // Never rejects: a description WebRTC refuses (or a link closed meanwhile)
  // returns false and the link stays as it was.
  async handleSignal(data: SignalPayload): Promise<boolean> {
    try {
      await this.applySignal(data);
      return true;
    } catch {
      return false;
    }
  }

  private async applySignal(data: SignalPayload) {
    if (this.closed || typeof data !== "object" || data === null || "restart" in data || data.linkId !== this.linkId) return;
    if ("description" in data) {
      await this.pc.setRemoteDescription(data.description);
      for (const candidate of this.pendingCandidates.splice(0)) {
        await this.pc.addIceCandidate(candidate).catch(() => undefined);
      }
      if (data.description.type === "offer") {
        await this.pc.setLocalDescription(await this.pc.createAnswer());
        this.sendDescription();
      }
    } else if (data.candidate) {
      if (this.pc.remoteDescription) {
        await this.pc.addIceCandidate(data.candidate).catch(() => undefined);
      } else {
        this.pendingCandidates.push(data.candidate);
      }
    }
  }

  send(message: unknown): boolean {
    if (this.channel?.readyState !== "open") return false;
    this.channel.send(JSON.stringify(message));
    return true;
  }

  // Best effort; skipped when the lossy channel is missing or backed up.
  sendLossy(message: unknown): boolean {
    const channel = this.lossy;
    if (channel?.readyState !== "open" || channel.bufferedAmount > 16_384) return false;
    channel.send(JSON.stringify(message));
    return true;
  }

  // Waits while the send buffer is full. Resolves false once the channel is gone.
  async sendBinary(data: ArrayBuffer | Uint8Array<ArrayBuffer>): Promise<boolean> {
    const channel = this.files;
    if (channel?.readyState !== "open") return false;
    if (channel.bufferedAmount > FILES_HIGH_WATER) {
      channel.bufferedAmountLowThreshold = FILES_LOW_WATER;
      await new Promise<void>((resolve) => {
        const done = () => {
          channel.removeEventListener("bufferedamountlow", done);
          channel.removeEventListener("close", done);
          resolve();
        };
        channel.addEventListener("bufferedamountlow", done);
        channel.addEventListener("close", done);
      });
      if (channel.readyState !== "open") return false;
    }
    if (data instanceof ArrayBuffer) channel.send(data);
    else channel.send(data);
    return true;
  }

  get canSendBinary(): boolean {
    return this.files?.readyState === "open";
  }

  async route(): Promise<Route | undefined> {
    if (this.closed) return undefined;
    const stats = await this.pc.getStats();
    let pair: RTCIceCandidatePairStats | undefined;
    stats.forEach((report) => {
      if (report.type === "transport" && report.selectedCandidatePairId) {
        pair = stats.get(report.selectedCandidatePairId);
      }
    });
    if (!pair) {
      stats.forEach((report) => {
        // Firefox marks the active pair with `selected` instead of a transport link.
        if (
          report.type === "candidate-pair" &&
          report.state === "succeeded" &&
          (report.nominated || (report as { selected?: boolean }).selected)
        ) {
          pair ??= report as RTCIceCandidatePairStats;
        }
      });
    }
    if (!pair) return undefined;
    const local = stats.get(pair.localCandidateId) as { candidateType?: string; address?: string; protocol?: string } | undefined;
    const remote = stats.get(pair.remoteCandidateId) as { candidateType?: string; address?: string } | undefined;
    const localType = local?.candidateType ?? "?";
    const remoteType = remote?.candidateType ?? "?";
    let kind: RouteKind = "unknown";
    if (localType === "relay" || remoteType === "relay") kind = "relayed";
    else if ((localType === "host" || isPrivateAddress(local?.address)) && (remoteType === "host" || isPrivateAddress(remote?.address)))
      kind = "lan";
    else if (localType !== "?" && remoteType !== "?") kind = "internet";
    return { kind, local: localType, remote: remoteType, protocol: local?.protocol ?? "?" };
  }

  // DTLS fingerprints of the offer and the answer, as this side applied them.
  fingerprints(): { offer: string; answer: string } | undefined {
    const local = this.pc.localDescription;
    const remote = this.pc.remoteDescription;
    if (!local || !remote) return undefined;
    const offer = local.type === "offer" ? local : remote;
    const answer = local.type === "answer" ? local : remote;
    return { offer: sdpFingerprints(offer.sdp), answer: sdpFingerprints(answer.sdp) };
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.channel?.close();
    this.lossy?.close();
    this.files?.close();
    this.pc.close();
    this.options.onState("closed");
  }

  private sendDescription() {
    const description = this.pc.localDescription;
    if (!description || (description.type !== "offer" && description.type !== "answer")) return;
    this.options.sendSignal({
      linkId: this.linkId,
      description: { type: description.type, sdp: description.sdp },
    });
  }

  private attachChannel(channel: RTCDataChannel) {
    if (channel.label === FILES_LABEL) {
      this.files = channel;
      channel.binaryType = "arraybuffer";
      channel.addEventListener("open", () => this.options.onFilesOpen?.());
      channel.addEventListener("message", (event) => {
        if (event.data instanceof ArrayBuffer) this.options.onBinary?.(event.data);
      });
      return;
    }
    if (channel.label === LOSSY_LABEL) {
      this.lossy = channel;
    } else if (channel.label === CHANNEL_LABEL) {
      this.channel = channel;
      channel.addEventListener("open", () => {
        this.reportState();
        this.options.onOpen?.();
      });
      channel.addEventListener("close", () => this.reportState());
    } else {
      return;
    }
    channel.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      try {
        this.options.onMessage(JSON.parse(event.data));
      } catch {
        // Ignore malformed messages.
      }
    });
  }

  private reportState() {
    if (!this.closed) this.options.onState(this.state);
  }
}
