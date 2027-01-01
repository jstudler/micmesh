import { expect } from "@playwright/test";
import type { ServerMessage } from "../../shared/protocol";
import { KEY_ALGORITHM, keyIdOf, signWith, socketChallenge, toBase64Url } from "../../shared/identity";

// Raw clients of the signaling Worker (Session Durable Object), for the server's own tests.

export type Key = { publicKey: string; keyId: string; privateKey: CryptoKey };
export type Socket = {
  ws: WebSocket;
  messages: ServerMessage[];
  closed: Promise<number>;
  next: (type: ServerMessage["type"]) => Promise<ServerMessage>;
};

export async function newKey(): Promise<Key> {
  const pair = (await crypto.subtle.generateKey(KEY_ALGORITHM, true, ["sign", "verify"])) as CryptoKeyPair;
  const publicKey = toBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
  return { publicKey, keyId: await keyIdOf(publicKey), privateKey: pair.privateKey };
}

export function open(ORIGIN: string, code: string, params: Record<string, string>): Promise<Socket> {
  const url = `${ORIGIN.replace("http", "ws")}/api/sessions/${code}/ws?${new URLSearchParams(params)}`;
  const ws = new WebSocket(url);
  const messages: ServerMessage[] = [];
  const waiters: { type: string; resolve: (message: ServerMessage) => void }[] = [];
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data)) as ServerMessage;
    messages.push(message);
    const index = waiters.findIndex((waiter) => waiter.type === message.type);
    if (index >= 0) waiters.splice(index, 1)[0].resolve(message);
  });
  const closed = new Promise<number>((resolve) => ws.addEventListener("close", (event) => resolve(event.code)));
  const next = (type: ServerMessage["type"]) => {
    const seen = messages.findIndex((message) => message.type === type);
    if (seen >= 0) return Promise.resolve(messages.splice(seen, 1)[0]);
    return new Promise<ServerMessage>((resolve) => waiters.push({ type, resolve }));
  };
  return new Promise((resolve, reject) => {
    ws.addEventListener("open", () => resolve({ ws, messages, closed, next }));
    ws.addEventListener("error", () => reject(new Error("WebSocket failed")));
  });
}

// Opens a socket and answers the challenge with `signer` (default: the right key).
export async function connect(ORIGIN: string, code: string, role: "host" | "guest", key: Key, name = "Device", signer?: Key, signCode = code) {
  const params: Record<string, string> = role === "host" ? { role } : { role, key: key.publicKey, name };
  const socket = await open(ORIGIN, code, params);
  const challenge = await socket.next("challenge");
  if (challenge.type !== "challenge") throw new Error("no challenge");
  const sig = await signWith((signer ?? key).privateKey, socketChallenge(signCode, role, challenge.nonce));
  socket.ws.send(JSON.stringify({ type: "auth", sig }));
  return socket;
}

export async function createSession(ORIGIN: string, host: Key, label = ""): Promise<string> {
  const response = await fetch(`${ORIGIN}/api/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ hostKey: host.publicKey, label }),
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { code: string }).code;
}
