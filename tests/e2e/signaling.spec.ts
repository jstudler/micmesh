import { expect, test } from "@playwright/test";
import type { ServerMessage } from "../../shared/protocol";
import { E2E_ORIGIN as ORIGIN } from "./fixture";

// Talks to the signaling Worker (Room Durable Object) directly over WebSockets.

type Socket = { ws: WebSocket; messages: ServerMessage[]; closed: Promise<number>; next: (type: ServerMessage["type"]) => Promise<ServerMessage> };

function open(code: string, params: Record<string, string>): Promise<Socket> {
  const url = `${ORIGIN.replace("http", "ws")}/api/rooms/${code}/ws?${new URLSearchParams(params)}`;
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

async function createRoom(): Promise<{ code: string; hostToken: string }> {
  const response = await fetch(`${ORIGIN}/api/rooms`, { method: "POST" });
  expect(response.status).toBe(201);
  return (await response.json()) as { code: string; hostToken: string };
}

test("rooms only accept the host with its token", async () => {
  const { code } = await createRoom();
  expect(code).toMatch(/^[A-Z0-9]{6}$/);
  const impostor = await open(code, { role: "host", token: "wrong" });
  expect(await impostor.next("error")).toMatchObject({ code: "not-host" });
  expect(await impostor.closed).toBe(4400);

  const unknown = await open("ZZZZZZ", { role: "guest", peerId: "guest0001", name: "x" });
  expect(await unknown.next("error")).toMatchObject({ code: "room-not-found" });

  const badPeer = await open(code, { role: "guest", peerId: "../x", name: "x" });
  expect(await badPeer.next("error")).toMatchObject({ code: "bad-request" });
});

test("relays signals between host and guests, and tracks presence and names", async () => {
  const { code, hostToken } = await createRoom();
  const host = await open(code, { role: "host", token: hostToken });
  expect(await host.next("welcome")).toMatchObject({ peerId: "host", peers: [] });

  const guest = await open(code, { role: "guest", peerId: "guest0001", name: "  Peter's   iPhone " });
  expect(await guest.next("welcome")).toMatchObject({ hostOnline: true, peers: [] });
  expect(await host.next("peer-joined")).toMatchObject({ peer: { peerId: "guest0001", name: "Peter's iPhone" } });

  const other = await open(code, { role: "guest", peerId: "guest0002", name: "Tablet" });
  await host.next("peer-joined");

  guest.ws.send(JSON.stringify({ type: "signal", to: "host", data: { restart: true } }));
  expect(await host.next("signal")).toMatchObject({ from: "guest0001", data: { restart: true } });
  host.ws.send(JSON.stringify({ type: "signal", to: "guest0001", data: { restart: true } }));
  expect(await guest.next("signal")).toMatchObject({ from: "host" });

  // Guests can't signal each other.
  guest.ws.send(JSON.stringify({ type: "signal", to: "guest0002", data: { restart: true } }));
  guest.ws.send(JSON.stringify({ type: "rename", name: "Drums" }));
  expect(await host.next("peer-updated")).toMatchObject({ peer: { peerId: "guest0001", name: "Drums" } });
  expect(other.messages.filter((message) => message.type === "signal")).toEqual([]);

  host.ws.close();
  await guest.next("host-offline");
  const back = await open(code, { role: "host", token: hostToken });
  const welcome = await back.next("welcome");
  expect(welcome.type === "welcome" && welcome.peers.map((peer) => peer.peerId).sort()).toEqual(["guest0001", "guest0002"]);
  await guest.next("host-online");

  other.ws.close();
  expect(await back.next("peer-left")).toMatchObject({ peerId: "guest0002" });

  // A second connection for the same device replaces the first.
  const again = await open(code, { role: "guest", peerId: "guest0001", name: "Drums" });
  expect(await guest.closed).toBe(4000);
  for (const socket of [again, back]) socket.ws.close();
});
