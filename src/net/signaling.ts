import { CLOSE_REPLACED, parseSignal, type ClientMessage, type ServerMessage } from "../../shared/protocol";

export type SignalingStatus = "connecting" | "open" | "reconnecting" | "rejected" | "replaced" | "closed";

type Options = {
  code: string;
  params: Record<string, string>;
  // Signs the Worker's challenge with this device's key.
  authenticate: (nonce: string) => Promise<string>;
  onMessage: (message: ServerMessage) => void;
  onStatus: (status: SignalingStatus) => void;
};

const KEEPALIVE_MS = 20_000;
const MAX_BACKOFF_MS = 10_000;

export class SignalingClient {
  private socket: WebSocket | undefined;
  private keepalive: number | undefined;
  private retryTimer: number | undefined;
  private attempt = 0;
  private stopped = false;
  private rejected = false;
  private readonly options: Options;

  constructor(options: Options) {
    this.options = options;
  }

  connect() {
    this.stopped = false;
    this.open();
  }

  send(message: ClientMessage) {
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify(message));
    }
  }

  close() {
    this.stopped = true;
    window.clearTimeout(this.retryTimer);
    window.clearInterval(this.keepalive);
    this.socket?.close();
    this.socket = undefined;
    this.options.onStatus("closed");
  }

  private open() {
    const { code, params } = this.options;
    const scheme = location.protocol === "https:" ? "wss" : "ws";
    const query = new URLSearchParams(params).toString();
    const socket = new WebSocket(`${scheme}://${location.host}/api/sessions/${code}/ws?${query}`);
    this.socket = socket;
    this.options.onStatus(this.attempt === 0 ? "connecting" : "reconnecting");

    socket.addEventListener("open", () => {
      this.attempt = 0;
      this.options.onStatus("open");
      window.clearInterval(this.keepalive);
      this.keepalive = window.setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) socket.send("ping");
      }, KEEPALIVE_MS);
    });

    socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string" || event.data === "pong") return;
      let message: ServerMessage;
      try {
        message = JSON.parse(event.data) as ServerMessage;
      } catch {
        return;
      }
      // Rate limits and a full session clear by themselves; every other error is final.
      if (message.type === "error") this.rejected = message.code !== "rate-limited" && message.code !== "session-full";
      if (message.type === "signal") {
        // The Worker checks signals too; never hand a malformed one to WebRTC.
        const data = parseSignal(message.data);
        if (!data || typeof message.from !== "string") return;
        message = { ...message, data };
      }
      if (message.type === "challenge") {
        void this.options.authenticate(String(message.nonce)).then((sig) => {
          if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "auth", sig } satisfies ClientMessage));
        });
        return;
      }
      this.options.onMessage(message);
    });

    socket.addEventListener("close", (event) => {
      window.clearInterval(this.keepalive);
      if (this.socket !== socket || this.stopped) return;
      // Another tab joined with the same device id; don't fight over the slot.
      if (event.code === CLOSE_REPLACED) {
        this.options.onStatus("replaced");
        return;
      }
      if (this.rejected) {
        this.options.onStatus("rejected");
        return;
      }
      this.attempt += 1;
      this.options.onStatus("reconnecting");
      const delay = Math.min(MAX_BACKOFF_MS, 500 * 2 ** this.attempt);
      this.retryTimer = window.setTimeout(() => this.open(), delay);
    });
  }
}
