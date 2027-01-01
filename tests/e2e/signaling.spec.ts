import { expect, test } from "@playwright/test";
import { E2E_ORIGIN as ORIGIN } from "./fixture";
import * as raw from "./ws";
import { newKey, type Key } from "./ws";

// Talks to the signaling Worker (Session Durable Object) directly over WebSockets.

const open = (code: string, params: Record<string, string>) => raw.open(ORIGIN, code, params);
const connect = (...args: Parameters<typeof raw.connect> extends [string, ...infer R] ? R : never) => raw.connect(ORIGIN, ...args);
const createSession = (host: Key, label?: string) => raw.createSession(ORIGIN, host, label);

test("sessions only accept devices that prove their key", async () => {
  const hostKey = await newKey();
  const code = await createSession(hostKey, "Band <b>practice</b>\u202e");
  expect(code).toMatch(/^[A-Z0-9]{6}$/);

  // Another key can't take over the host slot.
  const impostor = await connect(code, "host", await newKey());
  expect(await impostor.next("error")).toMatchObject({ code: "not-host" });
  expect(await impostor.closed).toBe(4400);

  // A signature for another session's challenge doesn't count.
  const replay = await connect(code, "host", hostKey, undefined, undefined, "ZZZZZZ");
  expect(await replay.next("error")).toMatchObject({ code: "not-host" });

  // Guests must sign with the key they claim.
  const guestKey = await newKey();
  const forged = await connect(code, "guest", guestKey, "x", await newKey());
  expect(await forged.next("error")).toMatchObject({ code: "auth-failed" });

  // Nothing is relayed before the challenge is answered.
  const silent = await open(code, { role: "guest", key: guestKey.publicKey, name: "x" });
  await silent.next("challenge");
  silent.ws.send(JSON.stringify({ type: "signal", to: "host", data: { restart: true } }));

  const unknown = await open("ZZZZZZ", { role: "guest", key: guestKey.publicKey, name: "x" });
  expect(await unknown.next("error")).toMatchObject({ code: "session-not-found" });

  const badKey = await open(code, { role: "guest", key: "../x", name: "x" });
  expect(await badKey.next("error")).toMatchObject({ code: "bad-request" });

  const host = await connect(code, "host", hostKey);
  const welcome = await host.next("welcome");
  expect(welcome).toMatchObject({ peerId: "host", peers: [], label: "Band <b>practice</b>" });
  expect(welcome.type === "welcome" && welcome.ice.iceServers.length).toBeGreaterThan(0);
  expect(host.messages.filter((message) => message.type === "signal")).toEqual([]);
  for (const socket of [host, silent]) socket.ws.close();
});

test("relays signals between host and guests, and tracks presence, names and the label", async () => {
  const hostKey = await newKey();
  const code = await createSession(hostKey);
  const host = await connect(code, "host", hostKey);
  expect(await host.next("welcome")).toMatchObject({ peerId: "host", peers: [] });

  const peterKey = await newKey();
  const peter = peterKey.keyId;
  const guest = await connect(code, "guest", peterKey, "  Peter's   iPhone ");
  expect(await guest.next("welcome")).toMatchObject({ peerId: peter, hostOnline: true, peers: [] });
  expect(await host.next("peer-joined")).toMatchObject({ peer: { peerId: peter, name: "Peter's iPhone" } });

  const tabletKey = await newKey();
  const other = await connect(code, "guest", tabletKey, "Tablet");
  await host.next("peer-joined");

  guest.ws.send(JSON.stringify({ type: "signal", to: "host", data: { restart: true } }));
  expect(await host.next("signal")).toMatchObject({ from: peter, data: { restart: true } });
  host.ws.send(JSON.stringify({ type: "signal", to: peter, data: { restart: true } }));
  expect(await guest.next("signal")).toMatchObject({ from: "host" });

  // Guests can't signal each other or set the label.
  guest.ws.send(JSON.stringify({ type: "signal", to: tabletKey.keyId, data: { restart: true } }));
  guest.ws.send(JSON.stringify({ type: "label", label: "Hijacked" }));
  guest.ws.send(JSON.stringify({ type: "rename", name: "Drums" }));
  expect(await host.next("peer-updated")).toMatchObject({ peer: { peerId: peter, name: "Drums" } });
  expect(other.messages.filter((message) => message.type === "signal" || message.type === "label")).toEqual([]);

  host.ws.send(JSON.stringify({ type: "label", label: "Live\u0000 set" }));
  expect(await other.next("label")).toMatchObject({ label: "Live set" });

  host.ws.close();
  await guest.next("host-offline");
  const back = await connect(code, "host", hostKey);
  const welcome = await back.next("welcome");
  expect(welcome.type === "welcome" && welcome.peers.map((peer) => peer.peerId).sort()).toEqual([peter, tabletKey.keyId].sort());
  expect(welcome).toMatchObject({ label: "Live set" });
  await guest.next("host-online");

  other.ws.close();
  expect(await back.next("peer-left")).toMatchObject({ peerId: tabletKey.keyId });

  // A second connection for the same device replaces the first.
  const again = await connect(code, "guest", peterKey, "Drums");
  await again.next("welcome");
  expect(await guest.closed).toBe(4000);
  for (const socket of [again, back]) socket.ws.close();
});

test("other sites cannot create sessions or open sockets from a visitor's browser", async ({ request, page }) => {
  const evil = { origin: "https://evil.example" };
  expect((await request.post(`${ORIGIN}/api/sessions`, { headers: evil, data: {} })).status()).toBe(403);
  expect((await request.get(`${ORIGIN}/api/sessions/ABCDEF/ws`, { headers: evil })).status()).toBe(403);
  // Same-site requests still pass the check (and fail later for their own reasons).
  expect((await request.get(`${ORIGIN}/api/sessions/ABCDEF/ws`, { headers: { origin: ORIGIN } })).status()).toBe(426);

  // A page on another site can't reach the socket. The page is served by interception, so the
  // test doesn't depend on which addresses the dev server listens on (CI binds ::1 only).
  const code = await createSession(await newKey());
  await page.route("http://evil.example/", (route) =>
    route.fulfill({ contentType: "text/html", body: "<!doctype html><title>evil</title>" }),
  );
  const socket = `${ORIGIN.replace("http", "ws")}/api/sessions/${code}/ws?role=guest`;
  const attempt = () =>
    page.evaluate(
      (url) =>
        new Promise<string>((resolve) => {
          const ws = new WebSocket(url);
          ws.onopen = () => {
            resolve("open");
            ws.close();
          };
          ws.onerror = () => resolve("refused");
        }),
      socket,
    );
  await page.goto("http://evil.example/");
  expect(await attempt()).toBe("refused");
  // Control: the app's own pages reach the same socket.
  await page.goto(ORIGIN);
  expect(await attempt()).toBe("open");
});

test("the origin check compares port and scheme, and allows https pages behind a TLS proxy", async ({ request }) => {
  const url = new URL(ORIGIN);
  const otherPort = `${url.protocol}//${url.hostname}:${Number(url.port) + 1}`;
  for (const origin of [otherPort, `ftp://${url.host}`, "null"]) {
    expect((await request.post(`${ORIGIN}/api/sessions`, { headers: { origin }, data: {} })).status(), origin).toBe(403);
  }
  // `npm run dev:lan` serves https but hands the Worker plain-http WebSocket upgrades.
  const https = await request.get(`${ORIGIN}/api/sessions/ABCDEF/ws`, { headers: { origin: `https://${url.host}` } });
  expect(https.status()).toBe(426);
});

test("malformed signals are dropped and floods close the socket", async () => {
  const hostKey = await newKey();
  const code = await createSession(hostKey);
  const host = await connect(code, "host", hostKey);
  await host.next("welcome");
  const guestKey = await newKey();
  const guest = await connect(code, "guest", guestKey);
  await guest.next("welcome");
  await host.next("peer-joined");

  for (const data of ["text", null, { linkId: "x", description: { type: "offer", sdp: 1 } }, { linkId: "bad id!", candidate: null }]) {
    guest.ws.send(JSON.stringify({ type: "signal", to: "host", data }));
  }
  guest.ws.send(JSON.stringify({ type: "signal", to: "host", data: { linkId: "l1", candidate: null, junk: "x".repeat(500) } }));
  // Only the valid signal arrives, stripped of unknown fields.
  expect(await host.next("signal")).toEqual({ type: "signal", from: guestKey.keyId, data: { linkId: "l1", candidate: null } });
  expect(host.messages.filter((message) => message.type === "signal")).toHaveLength(1);

  for (let i = 0; i < 200; i++) guest.ws.send(JSON.stringify({ type: "rename", name: `n${i}` }));
  expect(await guest.closed).toBe(4400);
  expect(guest.messages.some((message) => message.type === "error" && message.code === "rate-limited")).toBe(true);
  host.ws.close();
});

test("sessions bound unauthenticated sockets", async () => {
  const hostKey = await newKey();
  const code = await createSession(hostKey);
  const idle: raw.Socket[] = [];
  for (let i = 0; i < 16; i++) idle.push(await raw.open(ORIGIN, code, { role: "guest", key: (await newKey()).publicKey }));
  const extra = await raw.open(ORIGIN, code, { role: "guest", key: (await newKey()).publicKey });
  expect(await extra.next("error")).toMatchObject({ code: "session-full" });
  // The host always gets in, closing the oldest socket that never answered.
  const host = await connect(code, "host", hostKey);
  await host.next("welcome");
  expect(await idle[0].closed).toBe(4400);
  for (const socket of [...idle, host]) socket.ws.close();
});

test("a socket that never answers its challenge is closed on time", async () => {
  test.setTimeout(60_000);
  const code = await createSession(await newKey());
  const started = Date.now();
  const silent = await raw.open(ORIGIN, code, { role: "guest", key: (await newKey()).publicKey });
  expect(await silent.closed).toBe(4400);
  expect(Date.now() - started).toBeGreaterThanOrEqual(19_000);
  expect(Date.now() - started).toBeLessThan(40_000);
});
