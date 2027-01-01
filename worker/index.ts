import { DurableObject } from "cloudflare:workers";
import { TokenBucket, parseLimit } from "./limit";
import { crossOrigin } from "./origin";
import {
  CLOSE_REJECTED,
  CLOSE_REPLACED,
  CODE_ALPHABET,
  CODE_LENGTH,
  HOST_ID,
  MAX_LABEL_LENGTH,
  MAX_NAME_LENGTH,
  cleanText,
  isValidCode,
  parseSignal,
  type ClientMessage,
  type ErrorCode,
  type IceConfig,
  type IceServer,
  type PeerSummary,
  type ServerMessage,
} from "../shared/protocol";
import { PUBLIC_KEY_PATTERN, importPublicKey, keyIdOf, socketChallenge, toBase64Url, verifySignature } from "../shared/identity";

// TURN secrets are optional, so they are not declared in cloudflare.config.ts
// (declared secrets must exist at deploy time). Without them, ICE is STUN-only.
export interface Env {
  TURN_KEY_ID?: string;
  TURN_KEY_API_TOKEN?: string;
  // "<burst>/<seconds per attempt>", e.g. "5/10": five quick attempts, then
  // one every 10 s, per IP address.
  JOIN_LIMIT?: string;
}

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const AUTH_TIMEOUT_MS = 20_000;
const MAX_MESSAGE_BYTES = 64 * 1024;
// Sockets per session (the host is never refused) and of those, ones still
// owing their challenge answer.
const MAX_SOCKETS = 48;
const MAX_PENDING = 16;
// Messages per socket: a guest gets a burst of 120 (ICE gathering,
// renegotiation), then 20/s; the host talks to every guest, so it gets 5x that.
const MESSAGE_BURST = 120;
const MESSAGE_SECONDS = 0.05;
const HOST_BUDGET_FACTOR = 5;
const MAX_CREATE_BODY = 2048;
const STUN_ONLY: IceConfig = { iceServers: [{ urls: ["stun:stun.cloudflare.com:3478"] }], turn: false };
const OUTCOME_HEADER = "x-micmesh-join";
// Set by the Worker (never by clients) on host sockets from an address over its join limit.
const LIMITED_HEADER = "x-micmesh-limited";

type Attachment = {
  role: "host" | "guest";
  peerId: string;
  name: string;
  key?: string;
  nonce: string;
  authed: boolean;
  at: number;
  // Seconds to report if this over-limit socket fails its challenge.
  limitedFor?: number;
};

// "miss": unknown session; "new": a device this session has not seen before;
// "known": a returning device or the host.
type JoinOutcome = "miss" | "new" | "known";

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

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers },
  });
}

// Token bucket per client address, one object per address.
export class Limiter extends DurableObject<Env> {
  private bucket = new TokenBucket();

  async allowed(burst: number, seconds: number): Promise<{ ok: boolean; retryAfter: number }> {
    return this.bucket.allowed(burst, seconds);
  }

  async take(burst: number, seconds: number): Promise<void> {
    this.bucket.take(burst, seconds);
  }
}

export class Session extends DurableObject<Env> {
  // Per-socket message budget. Kept in memory: it resets if the object
  // hibernates, which only happens once every socket has gone quiet.
  private budgets = new WeakMap<WebSocket, TokenBucket>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Answered by the runtime without waking a hibernated object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async init(code: string, hostKey: string, label: string): Promise<boolean> {
    if (await this.ctx.storage.get("hostKey")) return false;
    await this.ctx.storage.put({ code, hostKey, label, createdAt: Date.now(), expiresAt: Date.now() + SESSION_TTL_MS });
    await this.scheduleAlarm();
    return true;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const role = url.searchParams.get("role") === "host" ? "host" : "guest";
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    const respond = (outcome: JoinOutcome) =>
      new Response(null, { status: 101, webSocket: client, headers: { [OUTCOME_HEADER]: outcome } });

    const reject = (code: ErrorCode, message: string, outcome: JoinOutcome) => {
      server.accept();
      this.send(server, { type: "error", code, message });
      server.close(CLOSE_REJECTED, code);
      return respond(outcome);
    };

    const limited = Number(request.headers.get(LIMITED_HEADER)) || undefined;
    const hostKey = await this.ctx.storage.get<string>("hostKey");
    // An over-limit host gets a challenge whether or not the session exists, so
    // the answer can't be used to probe codes; only the real host passes it.
    if (!hostKey && !(limited && role === "host")) {
      return reject("session-not-found", "This session does not exist or has expired.", "miss");
    }

    // Bounded connections. The host always gets in, at the cost of the oldest
    // socket that hasn't proven its key yet.
    this.closeStale();
    const sockets = this.openSockets();
    const pending = sockets.filter(([, info]) => !info.authed).sort(([, a], [, b]) => a.at - b.at);
    if (role === "host") {
      if (sockets.length >= MAX_SOCKETS || pending.length >= MAX_PENDING) pending[0]?.[0].close(CLOSE_REJECTED, "session-full");
    } else if (sockets.length >= MAX_SOCKETS || pending.length >= MAX_PENDING) {
      return reject("session-full", "This session is full. Try again in a moment.", "known");
    }

    let attachment: Attachment;
    const nonce = toBase64Url(crypto.getRandomValues(new Uint8Array(24)));
    let outcome: JoinOutcome = "known";
    if (role === "host") {
      attachment = { role, peerId: HOST_ID, name: "Host", nonce, authed: false, at: Date.now(), limitedFor: limited };
    } else {
      const key = url.searchParams.get("key") ?? "";
      if (!PUBLIC_KEY_PATTERN.test(key) || !(await importPublicKey(key))) {
        return reject("bad-request", "Invalid device key.", "new");
      }
      const peerId = await keyIdOf(key);
      const name = cleanText(url.searchParams.get("name"), MAX_NAME_LENGTH) || "Device";
      attachment = { role, peerId, name, key, nonce, authed: false, at: Date.now() };
      if (!(await this.ctx.storage.get(`guest:${peerId}`))) outcome = "new";
    }

    this.ctx.acceptWebSocket(server, [attachment.peerId]);
    server.serializeAttachment(attachment);
    this.send(server, { type: "challenge", nonce });
    // Closes the socket on time if it never answers, even when nobody else connects.
    await this.scheduleAlarm(attachment.at + AUTH_TIMEOUT_MS);
    return respond(outcome);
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
    if (typeof message !== "object" || message === null) return;

    let budget = this.budgets.get(ws);
    if (!budget) this.budgets.set(ws, (budget = new TokenBucket()));
    const factor = sender.role === "host" ? HOST_BUDGET_FACTOR : 1;
    const [burst, seconds] = [MESSAGE_BURST * factor, MESSAGE_SECONDS / factor];
    if (!budget.allowed(burst, seconds).ok) {
      this.send(ws, { type: "error", code: "rate-limited", message: "Too many messages." });
      ws.close(CLOSE_REJECTED, "rate-limited");
      return;
    }
    budget.take(burst, seconds);

    if (!sender.authed) {
      if (message.type === "auth") await this.authenticate(ws, sender, message.sig);
      return;
    }

    if (message.type === "signal" && typeof message.to === "string") {
      // Guests may only talk to the host; the host may talk to any guest.
      if (sender.role === "guest" && message.to !== HOST_ID) return;
      if (message.to === sender.peerId) return;
      const data = parseSignal(message.data);
      if (data) this.sendTo(message.to, { type: "signal", from: sender.peerId, data });
    } else if (message.type === "rename" && sender.role === "guest") {
      sender.name = cleanText(message.name, MAX_NAME_LENGTH) || "Device";
      ws.serializeAttachment(sender);
      this.sendTo(HOST_ID, { type: "peer-updated", peer: { peerId: sender.peerId, name: sender.name } });
    } else if (message.type === "label" && sender.role === "host") {
      const label = cleanText(message.label, MAX_LABEL_LENGTH);
      await this.ctx.storage.put("label", label);
      for (const socket of this.authedSockets()) this.send(socket, { type: "label", label });
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    this.handleGone(ws);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.handleGone(ws);
  }

  // One alarm serves two deadlines: closing sockets that never answered their
  // challenge, and deleting the session once it expired with nobody connected.
  async alarm(): Promise<void> {
    this.closeStale();
    const expiresAt = await this.expiry();
    if (expiresAt !== undefined && Date.now() >= expiresAt) {
      if (this.openSockets().length === 0) {
        await this.ctx.storage.deleteAll();
        return;
      }
      await this.ctx.storage.put("expiresAt", Date.now() + SESSION_TTL_MS);
    }
    await this.scheduleAlarm();
  }

  private openSockets(): [WebSocket, Attachment][] {
    return this.ctx
      .getWebSockets()
      .filter((ws) => ws.readyState === WebSocket.OPEN)
      .map((ws) => [ws, ws.deserializeAttachment() as Attachment | null] as const)
      .filter((pair): pair is [WebSocket, Attachment] => pair[1] !== null);
  }

  // Sessions from before `expiresAt` was stored expire a TTL after creation.
  private async expiry(): Promise<number | undefined> {
    const { expiresAt, createdAt } = Object.fromEntries(await this.ctx.storage.get<number>(["expiresAt", "createdAt"]));
    return expiresAt ?? (createdAt !== undefined ? createdAt + SESSION_TTL_MS : undefined);
  }

  // Sockets that never answered their challenge.
  private closeStale() {
    for (const [ws, info] of this.openSockets()) {
      if (!info.authed && Date.now() - info.at >= AUTH_TIMEOUT_MS) ws.close(CLOSE_REJECTED, "auth-timeout");
    }
  }

  // Next alarm: the earliest pending challenge deadline or the expiry.
  private async scheduleAlarm(deadline?: number) {
    const times = this.openSockets()
      .filter(([, info]) => !info.authed)
      .map(([, info]) => info.at + AUTH_TIMEOUT_MS);
    if (deadline !== undefined) times.push(deadline);
    const expiresAt = await this.expiry();
    if (expiresAt !== undefined) times.push(expiresAt);
    if (!times.length) return;
    const next = Math.max(Date.now() + 1, Math.min(...times));
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > next || current < Date.now()) await this.ctx.storage.setAlarm(next);
  }

  private async authenticate(ws: WebSocket, sender: Attachment, sig: unknown) {
    const code = (await this.ctx.storage.get<string>("code")) ?? "";
    const key = sender.role === "host" ? await this.ctx.storage.get<string>("hostKey") : sender.key;
    const ok =
      typeof sig === "string" && Boolean(key) && (await verifySignature(key!, socketChallenge(code, sender.role, sender.nonce), sig));
    if (!ok && sender.limitedFor) {
      this.send(ws, { type: "error", code: "rate-limited", message: `Too many attempts. Try again in ${sender.limitedFor} s.` });
      ws.close(CLOSE_REJECTED, "rate-limited");
      return;
    }
    if (!ok) {
      this.send(ws, {
        type: "error",
        code: sender.role === "host" ? "not-host" : "auth-failed",
        message: sender.role === "host" ? "Only the device that created this session can host it." : "This device could not be verified.",
      });
      ws.close(CLOSE_REJECTED, "auth-failed");
      return;
    }

    sender.authed = true;
    ws.serializeAttachment(sender);
    // A reconnecting device replaces its previous socket.
    for (const existing of this.ctx.getWebSockets(sender.peerId)) {
      if (existing !== ws) existing.close(CLOSE_REPLACED, "replaced");
    }

    if (sender.role === "host") {
      await this.ctx.storage.put("expiresAt", Date.now() + SESSION_TTL_MS);
      await this.scheduleAlarm();
    } else {
      await this.ctx.storage.put(`guest:${sender.peerId}`, 1);
    }

    const label = (await this.ctx.storage.get<string>("label")) ?? "";
    const guests = this.guests().filter((peer) => peer.peerId !== sender.peerId);
    this.send(ws, {
      type: "welcome",
      peerId: sender.peerId,
      peers: sender.role === "host" ? guests : [],
      hostOnline: sender.role === "host" || this.isOnline(HOST_ID),
      label,
      ice: await iceServers(this.env),
    });

    if (sender.role === "host") {
      this.broadcastToGuests({ type: "host-online" });
    } else {
      this.sendTo(HOST_ID, { type: "peer-joined", peer: { peerId: sender.peerId, name: sender.name } });
    }
  }

  private handleGone(ws: WebSocket) {
    const gone = ws.deserializeAttachment() as Attachment | null;
    if (!gone?.authed || this.isOnline(gone.peerId, ws)) return;
    if (gone.role === "host") {
      this.broadcastToGuests({ type: "host-offline" });
    } else {
      this.sendTo(HOST_ID, { type: "peer-left", peerId: gone.peerId });
    }
  }

  private authedSockets(peerId?: string): WebSocket[] {
    return this.ctx.getWebSockets(peerId).filter((ws) => (ws.deserializeAttachment() as Attachment | null)?.authed);
  }

  private isOnline(peerId: string, except?: WebSocket): boolean {
    return this.authedSockets(peerId).some((ws) => ws !== except && ws.readyState === WebSocket.OPEN);
  }

  private guests(): PeerSummary[] {
    const seen = new Map<string, PeerSummary>();
    for (const ws of this.authedSockets()) {
      const info = ws.deserializeAttachment() as Attachment;
      if (info.role === "guest" && ws.readyState === WebSocket.OPEN) {
        seen.set(info.peerId, { peerId: info.peerId, name: info.name });
      }
    }
    return [...seen.values()];
  }

  private sendTo(peerId: string, message: ServerMessage) {
    for (const ws of this.authedSockets(peerId)) this.send(ws, message);
  }

  private broadcastToGuests(message: ServerMessage) {
    for (const ws of this.authedSockets()) {
      if ((ws.deserializeAttachment() as Attachment).role === "guest") this.send(ws, message);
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

// Short-lived TURN credentials, only handed to authenticated devices.
async function iceServers(env: Env): Promise<IceConfig> {
  if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) return STUN_ONLY;
  try {
    const response = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_KEY_ID}/credentials/generate-ice-servers`, {
      method: "POST",
      headers: { authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ ttl: 86_400 }),
    });
    if (!response.ok) return STUN_ONLY;
    const body = (await response.json()) as { iceServers: IceServer[] };
    return { iceServers: body.iceServers, turn: true };
  } catch {
    return STUN_ONLY;
  }
}

function clientAddress(request: Request): string {
  return request.headers.get("cf-connecting-ip") ?? "local";
}

async function createSession(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const limit = parseLimit(env.JOIN_LIMIT);
  const limiter = ctx.exports.Limiter.getByName(`create:${clientAddress(request)}`);
  const check = await limiter.allowed(limit.burst, limit.seconds);
  if (!check.ok) return json({ error: "Too many new sessions. Try again shortly." }, 429, { "retry-after": String(check.retryAfter) });
  await limiter.take(limit.burst, limit.seconds);

  const text = await request.text();
  if (text.length > MAX_CREATE_BODY) return json({ error: "Request too large." }, 413);
  let body: { hostKey?: unknown; label?: unknown };
  try {
    body = JSON.parse(text) as typeof body;
  } catch {
    return json({ error: "Invalid request." }, 400);
  }
  const hostKey = typeof body?.hostKey === "string" ? body.hostKey : "";
  if (!(await importPublicKey(hostKey))) return json({ error: "Invalid host key." }, 400);
  const label = cleanText(body.label, MAX_LABEL_LENGTH);

  for (let attempt = 0; attempt < 5; attempt++) {
    const code = randomCode();
    if (await ctx.exports.Session.getByName(code).init(code, hostKey, label)) return json({ code }, 201);
  }
  return json({ error: "Could not allocate a session code." }, 503);
}

async function openSocket(request: Request, env: Env, ctx: ExecutionContext, code: string): Promise<Response> {
  const limit = parseLimit(env.JOIN_LIMIT);
  const limiter = ctx.exports.Limiter.getByName(`join:${clientAddress(request)}`);
  const check = await limiter.allowed(limit.burst, limit.seconds);
  const reject = (errorCode: ErrorCode, message: string) => {
    const pair = new WebSocketPair();
    pair[1].accept();
    pair[1].send(JSON.stringify({ type: "error", code: errorCode, message } satisfies ServerMessage));
    pair[1].close(CLOSE_REJECTED, errorCode);
    return new Response(null, { status: 101, webSocket: pair[0] });
  };
  const limited = () => reject("rate-limited", `Too many attempts. Try again in ${check.retryAfter} s.`);
  // The host of an existing session is never locked out of it.
  const host = new URL(request.url).searchParams.get("role") === "host";
  if (!check.ok && !host) return limited();
  if (!isValidCode(code)) {
    await limiter.take(limit.burst, limit.seconds);
    return check.ok ? reject("session-not-found", "This session does not exist or has expired.") : limited();
  }
  const headers = new Headers(request.headers);
  headers.delete(LIMITED_HEADER);
  if (!check.ok) headers.set(LIMITED_HEADER, String(Math.max(1, check.retryAfter)));
  const response = await ctx.exports.Session.getByName(code).fetch(new Request(request, { headers }));
  const outcome = response.headers.get(OUTCOME_HEADER);
  if (outcome === "miss" || outcome === "new") await limiter.take(limit.burst, limit.seconds);
  if (!check.ok && outcome === "miss") return limited();
  return new Response(null, { status: 101, webSocket: response.webSocket });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (crossOrigin(request)) return json({ error: "Cross-origin requests are not allowed." }, 403);

    if (url.pathname === "/api/sessions" && request.method === "POST") {
      return createSession(request, env, ctx);
    }

    const socketMatch = url.pathname.match(/^\/api\/sessions\/([A-Za-z0-9]{1,16})\/ws$/);
    if (socketMatch) {
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
        return json({ error: "Expected a WebSocket upgrade." }, 426);
      }
      return openSocket(request, env, ctx, socketMatch[1]);
    }

    return json({ error: "Not found." }, 404);
  },
} satisfies ExportedHandler<Env>;
