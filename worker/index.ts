import { DurableObject } from "cloudflare:workers";
import {
  CLOSE_REJECTED,
  CLOSE_REPLACED,
  CODE_ALPHABET,
  CODE_LENGTH,
  HOST_ID,
  isValidCode,
  type ClientMessage,
  type ErrorCode,
  type PeerSummary,
  type ServerMessage,
} from "../shared/protocol";

// TURN secrets are optional, so they are not declared in cloudflare.config.ts
// (declared secrets must exist at deploy time). Without them, /api/ice is STUN-only.
export interface Env {
  TURN_KEY_ID?: string;
  TURN_KEY_API_TOKEN?: string;
}

const ROOM_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_MESSAGE_BYTES = 64 * 1024;
const MAX_NAME_LENGTH = 40;
const PEER_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const STUN_ONLY = { iceServers: [{ urls: ["stun:stun.cloudflare.com:3478"] }] };

type Attachment = { role: "host" | "guest"; peerId: string; name: string };

function randomCode(): string {
  let code = "";
  const limit = 256 - (256 % CODE_ALPHABET.length);
  while (code.length < CODE_LENGTH) {
    for (const byte of crypto.getRandomValues(new Uint8Array(CODE_LENGTH * 2))) {
      if (byte < limit && code.length < CODE_LENGTH) {
        code += CODE_ALPHABET[byte % CODE_ALPHABET.length];
      }
    }
  }
  return code;
}

function cleanName(name: string | null): string {
  const trimmed = (name ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_NAME_LENGTH);
  return trimmed || "Device";
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

export class Room extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Answered by the runtime without waking a hibernated object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async init(hostToken: string): Promise<boolean> {
    if (await this.ctx.storage.get("hostToken")) return false;
    await this.ctx.storage.put("hostToken", hostToken);
    await this.ctx.storage.setAlarm(Date.now() + ROOM_TTL_MS);
    return true;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const role = url.searchParams.get("role") === "host" ? "host" : "guest";
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];

    const reject = (code: ErrorCode, message: string) => {
      server.accept();
      this.send(server, { type: "error", code, message });
      server.close(CLOSE_REJECTED, code);
      return new Response(null, { status: 101, webSocket: client });
    };

    const hostToken = await this.ctx.storage.get<string>("hostToken");
    if (!hostToken) return reject("room-not-found", "This session does not exist or has expired.");

    let attachment: Attachment;
    if (role === "host") {
      if (url.searchParams.get("token") !== hostToken) {
        return reject("not-host", "Only the device that created this session can host it.");
      }
      attachment = { role, peerId: HOST_ID, name: "Host" };
      await this.ctx.storage.setAlarm(Date.now() + ROOM_TTL_MS);
    } else {
      const peerId = url.searchParams.get("peerId") ?? "";
      if (!PEER_ID_PATTERN.test(peerId)) return reject("bad-request", "Invalid device id.");
      attachment = { role, peerId, name: cleanName(url.searchParams.get("name")) };
    }

    // A reconnecting device replaces its previous socket.
    for (const existing of this.ctx.getWebSockets(attachment.peerId)) {
      existing.close(CLOSE_REPLACED, "replaced");
    }

    this.ctx.acceptWebSocket(server, [attachment.peerId]);
    server.serializeAttachment(attachment);

    const guests = this.guests().filter((peer) => peer.peerId !== attachment.peerId);
    this.send(server, {
      type: "welcome",
      peerId: attachment.peerId,
      peers: role === "host" ? guests : [],
      hostOnline: role === "host" || this.isOnline(HOST_ID),
    });

    if (role === "host") {
      this.broadcastToGuests({ type: "host-online" });
    } else {
      this.sendTo(HOST_ID, {
        type: "peer-joined",
        peer: { peerId: attachment.peerId, name: attachment.name },
      });
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    if (typeof raw !== "string" || raw.length > MAX_MESSAGE_BYTES) return;
    const sender = ws.deserializeAttachment() as Attachment | null;
    if (!sender) return;

    let message: ClientMessage;
    try {
      message = JSON.parse(raw) as ClientMessage;
    } catch {
      return;
    }

    if (message.type === "signal" && typeof message.to === "string") {
      // Guests may only talk to the host; the host may talk to any guest.
      if (sender.role === "guest" && message.to !== HOST_ID) return;
      this.sendTo(message.to, { type: "signal", from: sender.peerId, data: message.data });
    } else if (message.type === "rename" && sender.role === "guest") {
      sender.name = cleanName(message.name);
      ws.serializeAttachment(sender);
      this.sendTo(HOST_ID, {
        type: "peer-updated",
        peer: { peerId: sender.peerId, name: sender.name },
      });
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    this.handleGone(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.handleGone(ws);
  }

  async alarm(): Promise<void> {
    if (this.ctx.getWebSockets().length > 0) {
      await this.ctx.storage.setAlarm(Date.now() + ROOM_TTL_MS);
      return;
    }
    await this.ctx.storage.deleteAll();
  }

  private handleGone(ws: WebSocket) {
    const gone = ws.deserializeAttachment() as Attachment | null;
    if (!gone || this.isOnline(gone.peerId, ws)) return;
    if (gone.role === "host") {
      this.broadcastToGuests({ type: "host-offline" });
    } else {
      this.sendTo(HOST_ID, { type: "peer-left", peerId: gone.peerId });
    }
  }

  private isOnline(peerId: string, except?: WebSocket): boolean {
    return this.ctx
      .getWebSockets(peerId)
      .some((ws) => ws !== except && ws.readyState === WebSocket.OPEN);
  }

  private guests(): PeerSummary[] {
    const seen = new Map<string, PeerSummary>();
    for (const ws of this.ctx.getWebSockets()) {
      const info = ws.deserializeAttachment() as Attachment | null;
      if (info?.role === "guest" && ws.readyState === WebSocket.OPEN) {
        seen.set(info.peerId, { peerId: info.peerId, name: info.name });
      }
    }
    return [...seen.values()];
  }

  private sendTo(peerId: string, message: ServerMessage) {
    for (const ws of this.ctx.getWebSockets(peerId)) this.send(ws, message);
  }

  private broadcastToGuests(message: ServerMessage) {
    for (const ws of this.ctx.getWebSockets()) {
      const info = ws.deserializeAttachment() as Attachment | null;
      if (info?.role === "guest") this.send(ws, message);
    }
  }

  private send(ws: WebSocket, message: ServerMessage) {
    try {
      ws.send(JSON.stringify(message));
    } catch {
      // Socket already closing; its close handler cleans up.
    }
  }
}

async function iceServers(env: Env): Promise<Response> {
  if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) return json({ ...STUN_ONLY, turn: false });
  const response = await fetch(
    `https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_KEY_ID}/credentials/generate-ice-servers`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ ttl: 86_400 }),
    },
  );
  if (!response.ok) return json({ ...STUN_ONLY, turn: false });
  const body = (await response.json()) as { iceServers: unknown };
  return json({ iceServers: body.iceServers, turn: true });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // ctx.exports gives each Worker Preview its own isolated Room namespace.
    const rooms = ctx.exports.Room;
    const url = new URL(request.url);

    if (url.pathname === "/api/rooms" && request.method === "POST") {
      for (let attempt = 0; attempt < 5; attempt++) {
        const code = randomCode();
        const hostToken = crypto.randomUUID();
        if (await rooms.getByName(code).init(hostToken)) {
          return json({ code, hostToken }, 201);
        }
      }
      return json({ error: "Could not allocate a session code." }, 503);
    }

    const socketMatch = url.pathname.match(/^\/api\/rooms\/([A-Z0-9]+)\/ws$/);
    if (socketMatch) {
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
        return json({ error: "Expected a WebSocket upgrade." }, 426);
      }
      const code = socketMatch[1];
      if (!isValidCode(code)) return json({ error: "Invalid session code." }, 404);
      return rooms.getByName(code).fetch(request);
    }

    if (url.pathname === "/api/ice" && request.method === "GET") {
      return iceServers(env);
    }

    return json({ error: "Not found." }, 404);
  },
} satisfies ExportedHandler<Env>;
