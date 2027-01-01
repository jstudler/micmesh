# Micmesh architecture

This document describes how the host, the guests and the Cloudflare Worker
work together, and exactly which data moves over which connection. It reflects
the code in [`worker/`](../worker/index.ts), [`shared/`](../shared/protocol.ts)
and [`src/`](../src).

## 1. Summary

- **One Cloudflare Worker** (`micmesh`) serves the web app and a small API.
  Each session is a **`Session` Durable Object** that only relays signaling
  messages. **No audio, level data or recordings pass through the Worker.**
  A **`Limiter` Durable Object** per IP address rate-limits new sessions and
  join attempts.
- **Every browser has its own key pair** (ECDSA P-256). Devices prove their
  key to the Worker when they open the signaling socket, and to each other
  over the WebRTC link, so the Worker cannot pretend to be the host.
- **The host** is the browser that creates the session. It approves which
  devices may join, controls recording and collects the guests' recordings.
- **Guests** are browsers (usually phones) that join with a 6-character code
  or a QR link. Each guest has one **direct WebRTC connection to the host**.
  Guests never connect to each other, so the network is a star with the host
  in the middle.
- **Every device records locally** to its own on-device storage (OPFS). Guests
  upload their recordings to the host over WebRTC in 10-second segments, while
  recording and after.

## 2. Components

```mermaid
flowchart LR
    subgraph CF["Cloudflare"]
        direction TB
        Assets["Static assets<br/>(HTML, JS, CSS)"]
        Worker["Worker 'micmesh'<br/>/api/* routes"]
        SessionDO[("Session Durable Object<br/>one per session code")]
        LimiterDO[("Limiter Durable Object<br/>one per IP address")]
        Worker --> SessionDO
        Worker --> LimiterDO
    end

    TURN["Cloudflare Realtime<br/>STUN / TURN"]

    Host["Host browser<br/>(creates session, approves<br/>devices, records, collects)"]
    G1["Guest browser 1"]
    G2["Guest browser 2"]
    GN["Guest browser N"]

    Host -. "HTTPS + WebSocket<br/>(signaling only)" .-> Worker
    G1 -. "WebSocket" .-> Worker
    G2 -. "WebSocket" .-> Worker
    GN -. "WebSocket" .-> Worker

    G1 == "WebRTC data channels<br/>(control, levels, files)" ==> Host
    G2 == "WebRTC" ==> Host
    GN == "WebRTC" ==> Host

    Host -. "ICE address discovery<br/>(all browsers)" .- TURN
```

Dotted lines carry small control messages. Thick lines carry all real-time
and bulk data. Every browser uses STUN/TURN to find a path; only the host link
is drawn to keep the diagram readable.

| Component | Runs where | Responsibility | Code |
| --- | --- | --- | --- |
| Worker | Cloudflare edge | Serves the app; routes `/api/*`; creates sessions; applies rate limits | [worker/index.ts](../worker/index.ts) |
| `Session` Durable Object | Cloudflare, one instance per code | Stores the host's public key and the session name; checks each socket's signature; tracks who is online; relays signaling; hands out ICE servers | [worker/index.ts](../worker/index.ts) |
| `Limiter` Durable Object | Cloudflare, one instance per IP address and purpose | Token bucket for session creation and join attempts | [worker/index.ts](../worker/index.ts), [worker/limit.ts](../worker/limit.ts) |
| Cloudflare Realtime STUN/TURN | Cloudflare | Lets browsers find a network path to each other; relays WebRTC traffic only when a direct path fails | [worker/index.ts](../worker/index.ts), [src/net/ice.ts](../src/net/ice.ts) |
| Host page (`/host`) | Host browser | Creates the session, verifies and approves guests, starts and stops takes, stores received tracks | [src/pages/HostPage.tsx](../src/pages/HostPage.tsx) |
| Guest page (`/join/<CODE>`) | Guest browser | Connects to the host, verifies it, follows recording commands, records locally, uploads tracks | [src/pages/JoinPage.tsx](../src/pages/JoinPage.tsx) |
| Service worker (`/sw.js`) | Every browser, production builds | Caches the app and its workers so Align, Mix and Bounce work offline (§8.1) | [src/offline/](../src/offline/) |

The `Session` class was called `Room` before; a Durable Object migration in
[cloudflare.config.ts](../cloudflare.config.ts) renames `Room` to `Session`
so existing sessions keep their storage.

## 3. Communication channels at a glance

| # | Channel | Between | Transport | Format | What it carries |
| --- | --- | --- | --- | --- | --- |
| A | `POST /api/sessions` | Host → Worker | HTTPS | JSON | Session creation: sends the host's public key and name, returns `code` |
| B | `/api/sessions/<CODE>/ws` | Host and guests ↔ Session | WebSocket (`wss://`) | JSON text, plus `ping`/`pong` | Challenge and signature, ICE servers, session name, presence and WebRTC signaling (SDP offers/answers, ICE candidates) |
| C | `control` data channel | Guest ↔ Host | WebRTC (SCTP over DTLS), reliable, ordered | JSON text | Link proof (`hello`), approval, clock pings, device info, recording commands and state, upload handshake |
| D | `levels` data channel | Guest → Host | WebRTC, unordered, no retransmits | JSON text | Live peak meter levels |
| E | `files` data channel | Guest → Host | WebRTC, reliable, ordered | Binary frames | Recorded audio segments and track manifests |

Channels A and B go through the Worker. Channels C–E go peer-to-peer, or
through a TURN relay that only forwards encrypted packets and cannot read them.

## 4. Session lifecycle

```mermaid
sequenceDiagram
    autonumber
    participant H as Host browser
    participant W as Worker
    participant S as Session (Durable Object)
    participant G as Guest browser

    Note over H,S: Phase 1: create the session
    H->>W: POST /api/sessions { hostKey, label }
    Note over W: Limiter check per IP
    W->>S: init(code, hostKey, label)
    S-->>W: true (code was free)
    W-->>H: 201 { code }
    Note over H: Saves code + name in localStorage.<br/>QR code: /join/CODE with the host key id

    Note over H,G: Phase 2: everyone opens a signed socket
    H->>S: WebSocket ?role=host
    S-->>H: challenge { nonce }
    H->>S: auth { sig }
    S-->>H: welcome { peers, hostOnline, label, ice }
    G->>S: WebSocket ?role=guest&key=...&name=...
    S-->>G: challenge { nonce }
    G->>S: auth { sig }
    S-->>G: welcome { hostOnline: true, label, ice }
    S-->>H: peer-joined { peerId, name }

    Note over H,G: Phase 3: WebRTC handshake (relayed by the session)
    G->>S: signal to=host { offer SDP }
    S->>H: signal from=guest { offer SDP }
    H->>S: signal to=guest { answer SDP }
    S->>G: signal from=host { answer SDP }
    G->>S: signal { ICE candidates }
    S->>H: signal { ICE candidates }
    H->>S: signal { ICE candidates }
    S->>G: signal { ICE candidates }

    Note over H,G: Phase 4: verify the link, then approve
    G->>H: control: hello { key, sig }
    H->>G: control: hello { key, sig }
    Note over H,G: Both check the signature over the DTLS fingerprints<br/>and show the same 6-digit safety code
    H->>G: control: approval { pending }
    Note over H: Host taps Accept (known devices: automatic)
    H->>G: control: approval { accepted }

    Note over H,G: Phase 5: the device takes part
    G->>H: control: info (channels, inputs)
    G->>H: control: rec-state
    H->>G: control: ping (every 1 s)
    G->>H: control: pong
    G-)H: levels: lv (about 16 per second)
```

The requests in phases 1 and 2 go to the Worker, which checks the rate limit
and forwards them to the Durable Object for that code; the diagram shows the
sockets going straight to the session for readability.

### 4.1 Device identity

Each browser creates one ECDSA P-256 key pair on first use
([src/net/identity.ts](../src/net/identity.ts)). The private key is
**non-extractable** and kept in IndexedDB (`micmesh` database, `keys` store),
so not even the app's own code can read it out. If the browser cannot store
it (for example some private modes), the page cannot host or join.

| Value | Format | Used as |
| --- | --- | --- |
| Public key | base64url of the raw P-256 point (87 chars) | Sent to the Worker and over the link |
| Key id | base64url SHA-256 of the raw public key (43 chars) | A guest's `peerId`; the host's id in the QR link |

The same key is used for every session, in both roles. The helpers shared by
browser and Worker are in [shared/identity.ts](../shared/identity.ts).

### 4.2 Creating a session (channel A)

`POST /api/sessions` takes the host's public key and an optional session
name. It picks a random 6-character code from
`ABCDEFGHJKMNPQRSTUVWXYZ23456789` (no look-alike characters) and calls
`init()` on the Durable Object named after the code. If that session already
exists, it tries another code, up to 5 times.

| Direction | Data |
| --- | --- |
| Request | `{ "hostKey": "<public key>", "label": "Band practice" }`, at most 2 KB |
| Response `201` | `{ "code": "K7MQ2D" }` |
| Response `400` / `413` | Invalid JSON or host key / body too large |
| Response `429` | Too many new sessions from this address (`retry-after` header) |
| Response `503` | No free code after 5 attempts |

The name is cleaned with `cleanText` (control and bidi-override characters
removed, whitespace collapsed) and cut to `MAX_LABEL_LENGTH` (60) characters.
There is no secret: the session stores only the host's **public** key, and
the host proves itself later by signing with its private key.

The session stores `code`, `hostKey`, `label`, `createdAt`, a marker per
guest key id that has joined, and an alarm. The alarm deletes the session 30
days after the host last connected, unless sockets are still open.

The host keeps `{ code, label, createdAt }` in `localStorage` (the last 50
sessions, plus which one is current), so a reloaded host page reconnects to
the same session.

### 4.3 Opening the socket (channel B)

Both roles open `/api/sessions/<CODE>/ws`. The query string decides the role:

| Role | Query parameters | Signs with | Session checks |
| --- | --- | --- | --- |
| Host | `role=host` | Its private key | Signature must verify against the stored `hostKey` |
| Guest | `role=guest&key=<public key>&name=<name>` | The private key for `key` | Key must be a valid P-256 key; signature must verify against it |

The session sends `challenge { nonce }` (24 random bytes). The client
answers `auth { sig }`, its signature over
`socketChallenge(code, role, nonce)`:

```text
micmesh-signaling/1
<CODE>
<host|guest>
<nonce>
```

Until a socket has authenticated, the session ignores everything else it
sends and sends it nothing but the challenge. A socket that has not answered
within 20 s is closed the next time another socket connects. On success the
session sends `welcome`, which carries the ICE servers (see 4.5) and the
session name.

The host's peer id is always the constant `"host"`. A guest's `peerId` is its
key id, computed by the session from the key it signs with, so a guest cannot
claim another device's id. The name is cleaned and cut to 40 characters.

If a device authenticates again with the same peer id (for example from a
second tab, or after a reload), the session closes the older socket with code
`4000` (`replaced`). If the session rejects a connection, it sends an `error`
message and closes with code `4400`.

### 4.4 Rate limits

`JOIN_LIMIT` (in [cloudflare.config.ts](../cloudflare.config.ts)) is
`"<burst>/<seconds per attempt>"`. Production uses `"5/10"`: 5 quick
attempts, then one more every 10 s, per IP address. The e2e build uses
`"1000/0"`, which turns the limit off. Each IP address has two `Limiter`
objects ([worker/limit.ts](../worker/limit.ts), a `TokenBucket`):

| Bucket | Charged for | When empty |
| --- | --- | --- |
| `create:<ip>` | Every `POST /api/sessions` | `429` with `retry-after` |
| `join:<ip>` | Socket attempts with an invalid or unknown code, and first joins of a device the session has not seen before | `error { code: "rate-limited" }`, then close |

Returning devices are not charged, and the host of an existing session is
never locked out of it. An over-limit **guest** is rejected by the Worker
before the session is asked. An over-limit **host** request is still
forwarded, with the internal header `x-micmesh-limited: <retry seconds>` (the
Worker strips this header from client requests, so only it can set it). The
session then sends a `challenge` even if the code does not exist, and answers
any failed `auth` on that socket with `rate-limited` instead of
`session-not-found` or `not-host`. So existing and missing codes look the same
until the host key is proven, and the real host still gets in.

The client retries after a `rate-limited` or `session-full` error; every
other error is final.

Each session also bounds its sockets
([worker/index.ts](../worker/index.ts)):

| Limit | Value | When exceeded |
| --- | --- | --- |
| Open sockets | 48 | A guest gets `session-full`; the host closes the oldest unauthenticated socket instead |
| Sockets still owing their challenge answer | 16 | Same as above |
| Challenge answer | within 20 s | Closed with `auth-timeout`, by a Durable Object alarm, even if nobody else connects |
| Messages per socket | guest: burst 120, then 20/s; host: 5x | `error { code: "rate-limited" }`, then close |
| Message size | 64 KiB | Ignored |

Signal payloads are checked against their exact shape before relaying
(`parseSignal` in [shared/protocol.ts](../shared/protocol.ts): link id,
offer/answer with SDP up to 32 KiB, ICE candidate fields with length limits,
or `{ restart: true }`); anything else is dropped, and only the known fields
are forwarded. Clients run the same check on what they receive, and a signal
that fails to apply is ignored rather than breaking the link.

### 4.5 ICE servers

There is no separate ICE endpoint. The `welcome` message carries the servers
used to find a network path:

```json
{ "iceServers": [{ "urls": ["stun:stun.cloudflare.com:3478"] }], "turn": false }
```

When `TURN_KEY_ID` and `TURN_KEY_API_TOKEN` are set, the session asks
Cloudflare Realtime for TURN credentials (`ttl` 86 400 s, 24 h) and returns
them with `"turn": true`. Only authenticated sockets get them. If that call
fails, everything falls back to STUN only, which is also what the browser
uses until `welcome` arrives ([src/net/ice.ts](../src/net/ice.ts)).

### 4.6 Verifying the link and host approval

The Worker relays the SDP, so it could in principle put itself in the middle
of the WebRTC connection. To rule that out, both sides sign what they
actually negotiated ([src/net/trust.ts](../src/net/trust.ts)):

1. When the `control` channel opens, each side sends `hello { key, sig }`.
   `sig` signs `linkStatement(role, transcript)`, where the transcript is
   `linkTranscript(code, offerFingerprints, answerFingerprints)`: the DTLS
   certificate fingerprints from the offer (guest) and the answer (host) SDP,
   as this side applied them. A man in the middle has to swap fingerprints,
   so both sides would sign different transcripts and the check fails.
2. Each side derives a **6-digit safety code** from the transcript. Both
   screens show it, so people can compare them.
3. The **host** checks that the guest's key id equals the `peerId` the
   session announced; otherwise it closes the link.
4. The **guest** judges the host's key id against its pin for this code:

| Guest's pin for this code | Host key id | Result |
| --- | --- | --- |
| Pinned, same key | Match | **Verified** |
| Pinned, other key | Mismatch | **Failed**: the guest closes the link and shows an error |
| No pin, key trusted before (verified via a QR link) | — | **Verified**, pinned |
| No pin, unknown key | — | **Not verified**: pinned on first use; the guest shows the safety code to compare |

The QR code and join link are `/join/<CODE>#h=<host key id>`. The fragment
is never sent to any server; the guest page stores it as the pin
(`micmesh.hostPins`). Host keys verified this way are kept in
`micmesh.trustedHosts`.

After the guest's `hello` checks out, the host sends
`approval { state }`:

| State | When |
| --- | --- |
| `accepted` | The host taps Accept, or the device's key id is in `micmesh.approvedDevices` (accepted before, in any session) |
| `pending` | Unknown device: the host sees "wants to join" with the safety code and Accept / Decline |
| `declined` | The host taps Decline, or the device was declined earlier in this host page's session. The host closes the link and ignores the device's signals. |

The guest applies `approval` only after the host's `hello` verified. **Until
a device is accepted, neither side sends or handles anything else**: no
audio, levels, device info, recording commands or uploads. If a take is
running when a device is accepted (again), the host sends it a resume start
(see 6.4).

## 5. Signaling protocol (channel B)

All messages are JSON text frames of at most 64 KB. The types are defined in
[shared/protocol.ts](../shared/protocol.ts) and the client is
[src/net/signaling.ts](../src/net/signaling.ts).

### 5.1 Client → Session

| Message | Sent by | Meaning |
| --- | --- | --- |
| `{ type: "auth", sig }` | Host or guest | Answer to `challenge` (see 4.3). The only message accepted before authentication. |
| `{ type: "signal", to, data }` | Host or guest | Forward `data` to peer `to`. Guests may only send to `"host"`; the session drops anything else. |
| `{ type: "rename", name }` | Guest | Change the display name |
| `{ type: "label", label }` | Host | Set the session name; stored and sent to everyone |
| `"ping"` (plain text) | Both, every 20 s | Keep-alive. The Cloudflare runtime answers `"pong"` without waking the Durable Object. |

### 5.2 Session → Client

| Message | Sent to | When |
| --- | --- | --- |
| `challenge { nonce }` | The new socket | Right after connecting |
| `welcome { peerId, peers, hostOnline, label, ice }` | The new socket | After a valid `auth`. `peers` lists online guests for the host; empty for guests. `ice` is the ICE server list. |
| `label { label }` | Everyone | The host changed the session name |
| `peer-joined { peer }` | Host | A guest authenticated |
| `peer-updated { peer }` | Host | A guest renamed itself |
| `peer-left { peerId }` | Host | A guest's last socket closed |
| `host-online` | All guests | The host authenticated |
| `host-offline` | All guests | The host's last socket closed |
| `signal { from, data }` | Addressed peer | Forwarded signaling payload |
| `error { code, message }` | The rejected socket | `session-not-found`, `not-host`, `auth-failed`, `bad-request` or `rate-limited` |

### 5.3 Signal payloads

The `data` of a `signal` message is opaque to the session. It is one of:

| Payload | Meaning |
| --- | --- |
| `{ linkId, description: { type: "offer", sdp } }` | Guest starts a WebRTC connection |
| `{ linkId, description: { type: "answer", sdp } }` | Host accepts it |
| `{ linkId, candidate: { candidate, sdpMid, sdpMLineIndex, usernameFragment } }` | One ICE candidate (a possible network address) |
| `{ linkId, candidate: null }` | No more candidates |
| `{ restart: true }` | Host asks a guest to send a fresh offer |

`linkId` is a random UUID per connection attempt. Each side ignores signals
with an old `linkId`, so late messages from a previous attempt cannot break a
new one. Candidates that arrive before the offer or answer are queued.

The **guest is always the offerer** and the host only answers. This avoids
both sides sending an offer at the same time.

### 5.4 Who starts a connection

```mermaid
flowchart TD
    A["Guest receives welcome<br/>or host-online"] --> B{"Host online and<br/>no open link?"}
    B -- yes --> C["Guest creates a new link<br/>and sends an offer"]
    B -- no --> D["Wait"]
    E["Host receives welcome<br/>(e.g. after a reload)"] --> F["For each listed guest<br/>without an open link:<br/>send restart"]
    F --> C
    G["Link state = failed"] --> H["Guest waits 2 s"] --> B
    C --> I["Link opens:<br/>hello, then approval"]
```

## 6. Peer-to-peer data (channels C, D, E)

Each guest–host pair has one `RTCPeerConnection` with three data channels,
all created by the guest ([src/net/peer.ts](../src/net/peer.ts)):

```mermaid
flowchart LR
    subgraph Guest
        GC["control"]
        GL["levels"]
        GF["files"]
    end
    subgraph Host
        HC["control"]
        HL["levels"]
        HF["files"]
    end
    GC <-- "JSON, reliable, ordered" --> HC
    GL -- "JSON, unordered,<br/>no retransmits" --> HL
    GF -- "binary frames,<br/>reliable, ordered" --> HF
```

File acknowledgements (`have`, `got`) come back on `control`, not on `files`.

| Channel | Settings | Why |
| --- | --- | --- |
| `control` | `ordered: true`, reliable | Commands and state must arrive, in order |
| `levels` | `ordered: false, maxRetransmits: 0` | A late meter reading is useless, so it is dropped rather than delaying newer ones. Skipped when more than 16 KB is buffered. |
| `files` | `ordered: true`, reliable, `binaryType = "arraybuffer"` | Audio must arrive complete. Back-pressure: the sender pauses above 1 MB buffered and resumes below 256 KB. |

WebRTC data channels are always encrypted (DTLS); section 4.6 binds that
encryption to the devices' keys. The UI shows the route as `lan`, `internet`
or `relayed`, based on the selected ICE candidate pair.

### 6.1 Control messages (channel C)

All messages are JSON objects with a `t` field, defined in
[src/net/channel.ts](../src/net/channel.ts). Apart from `hello` and
`approval`, they are only sent and handled once the host has accepted the
device. The host does not trust what an accepted guest reports: `info`, `lv`
and `rec-state` go through strict parsers (`parseDeviceInputs`,
`parseLevels`, `parseRecState` in [src/net/validate.ts](../src/net/validate.ts))
that check types and ranges and cap list and text lengths. Malformed messages
are dropped (bad level values are clamped). Each guest card on the host is
wrapped in an `ErrorBoundary` ([src/ErrorBoundary.tsx](../src/ErrorBoundary.tsx)),
so data that still breaks rendering replaces only that card with a short
notice instead of unmounting the host page.

| Message | Direction | When | Content |
| --- | --- | --- | --- |
| `hello { key, sig }` | Both | When the channel opens | Public key and signature over the link transcript (see 4.6) |
| `approval { state }` | Host → guest | After the guest's `hello` verified, and on each decision | `pending`, `accepted` or `declined` |
| `ping { id, t0 }` | Host → guest | Every 1 s per accepted guest | `t0` = host wall clock (ms, high resolution) |
| `pong { id, t0, tg }` | Guest → host | Immediately | Echoes `t0` and adds `tg` = guest wall clock |
| `info { channels, devices, blocked, permissionGranted, canAddChannel, locked, hint }` | Guest → host | When accepted and on any input change | The guest's recording channels (id, name, mic status, sample rate, mode, first input, width) and available microphones with their input counts |
| `ch { cmd }` | Host → guest | Host changes a guest channel | See the table below. Ignored while recording, except `rename`. |
| `rename { name }` | Host → guest | Host renames the device | The guest applies it and reports the new name to the session with a signaling `rename` |
| `rec { action: "start", takeId, name, resume? }` | Host → guest | Host presses Record, or with `resume: true` when a device is accepted during a take | Same `takeId` for every device in the take |
| `rec { action: "stop", takeId }` | Host → guest | Host presses Stop | |
| `rec-state { state, takeId, frames, sampleRate, tracks, message }` | Guest → host | When accepted, after start/stop, and about twice per second while recording | `recording`, `stopped` or `error` |
| `have? { trackId }` | Guest → host | Start of each track upload | See section 7.4 |
| `have { trackId, files, segments, state, complete }` | Host → guest | Reply to `have?` | See section 7.4 |
| `got { trackId, name, ok, complete, error }` | Host → guest | After each received file | See section 7.4 |

Channel commands (`ch.cmd`) come from the network, so the guest accepts only
these exact shapes (`parseChannelCommand` in
[src/audio/channels.ts](../src/audio/channels.ts)):

| Command | Effect |
| --- | --- |
| `{ a: "add" }` | Add a channel |
| `{ a: "on" \| "off" \| "remove", id }` | Start, release or remove a channel |
| `{ a: "select", id, deviceId }` | Choose the microphone or interface |
| `{ a: "rename", id, name }` | Rename a channel (also while recording) |
| `{ a: "mode", id, mode }` | `mono` or `stereo` |
| `{ a: "input", id, index }` | First interface input (0-based) the channel records |

A channel records one input (mono) or a pair of inputs (stereo) of the chosen
interface ([src/audio/routing.ts](../src/audio/routing.ts)). Stereo falls back
to mono when the input delivers only one channel.

### 6.2 Clock estimation

Each device records with its own clock. To line up tracks later, the host
estimates each guest's clock offset from the ping/pong exchange:

```text
 host clock   t0 ─────────────────────────────────▶ t1
                 \                               ↗
                  ping                       pong
                    \                       /
 guest clock         ▶──────── tg ─────────

 round trip   rtt    = t1 - t0
 offset       offset = tg - (t0 + t1) / 2
```

The host keeps the last 30 samples. It uses the offset of the sample with the
smallest round trip (least queueing delay), and reports the median round trip
and jitter. When a take starts and when it stops, the host stores each guest's
`{ offsetMs, rttMs }` with the take (`clockAtStart`, `clockAtStop`).

### 6.3 Levels (channel D)

```json
{ "t": "lv", "c": { "<channelId>": [0.123, 0.456] } }
```

Peak levels (linear 0..1, rounded to 3 decimals) for each active channel,
sent at most every 60 ms (about 16 times per second). Each message is a few
hundred bytes.

### 6.4 Recording a take

```mermaid
sequenceDiagram
    autonumber
    actor U as User
    participant H as Host
    participant G1 as Guest 1
    participant G2 as Guest 2

    U->>H: Press Record
    Note over H: takeId = "take-<time>"<br/>Saves clockAtStart per guest
    par to every accepted guest
        H->>G1: rec start { takeId, name }
    and
        H->>G2: rec start { takeId, name }
    end
    Note over H: Host starts its own recorder
    G1-->>H: rec-state recording { takeId, tracks }
    G2-->>H: rec-state recording { takeId, tracks }

    loop while recording
        G1-->>H: rec-state recording { frames }
        G1-)H: files: each closed 10 s segment
    end

    U->>H: Press Stop
    Note over H: Saves clockAtStop per guest
    par to every accepted guest
        H->>G1: rec stop { takeId }
    and
        H->>G2: rec stop { takeId }
    end
    G1-->>H: rec-state stopped { frames, sampleRate, tracks }
    G2-->>H: rec-state stopped { frames, sampleRate, tracks }
    G1-)H: files: last segment + final manifest
    G2-)H: files: last segment + final manifest
```

The loop is drawn for Guest 1 only; every guest does the same. Commands go
over each guest's own link, so devices start a few milliseconds apart (about
half a round trip each). Alignment relies on the clock estimates and the
per-track timing data, not on when the command arrived.

**Resuming.** When a device is accepted while a take is running (it joined
late, reloaded, or its link dropped), the host sends
`rec start { takeId, name, resume: true }` and adds the device to the take
with its current clock estimate. A guest that is already recording that take
just reports its state. Otherwise it records the rest of the take as a new
part: new tracks with the same `takeId`. After a reload the microphone needs a
moment to come back, so the guest retries for up to 15 s before it reports
`error`. A `rec stop` for that take cancels the wait.

## 7. Recording and upload pipeline

### 7.1 On each device

```mermaid
flowchart LR
    Mic["Microphone"] --> WL["Capture worklet<br/>(audio thread)"]
    WL -- "Float32 batches<br/>of 4096 frames<br/>(MessagePort)" --> RW["Recorder worker"]
    RW -- "24-bit PCM,<br/>synchronous writes" --> OPFS[("OPFS<br/>tracks/trackId/")]
```

- One **track** per recorded channel (mono or stereo). A **take** has one
  track per channel per device, all sharing the same `takeId`. A device that
  resumes a take adds another part: new tracks with the same `takeId`.
- Stereo samples are interleaved (left, right).
- The worker writes raw little-endian 24-bit PCM into **10-second segment
  files** (`000000.pcm`, `000001.pcm`, ...) plus a `manifest.json`.
- A segment is closed and its size and CRC32 are written into the manifest
  before it can be uploaded. A crash loses at most the open segment.
- The main thread (UI and network) is never on the audio path.

OPFS layout:

```text
tracks/                     this device's own recordings
  <trackId>/
    manifest.json
    000000.pcm              about 10 s of audio
    000001.pcm
    ...
inbox/                      host only: tracks received from guests
  <trackId>/
    manifest.json
    000000.pcm
    ...
```

### 7.2 The track manifest

`manifest.json` ([src/rec/types.ts](../src/rec/types.ts)) is the metadata that
travels with the audio:

| Field | Meaning |
| --- | --- |
| `trackId`, `takeId`, `takeName`, `sessionCode` | Identity of the track, its take and its session |
| `deviceId`, `deviceName`, `channelId`, `channelName`, `inputLabel` | Which device and microphone recorded it |
| `format`, `sampleRate`, `channels` | Always `pcm-s24le`; usually 48 000 Hz; 1 (mono) or 2 (stereo) channels |
| `inputs[]` | Interface inputs (0-based) the recorded channels came from |
| `liveChannels[]` | Auto-mono: set when one side of a stereo track stayed silent for the whole take. The file stays stereo; analysis and aligned export use only these channels. |
| `segments[]` | `{ seq, startFrame, frames, bytes, crc }` for each closed segment |
| `frames`, `bytes`, `state` | Totals, and `recording`, `complete` or `interrupted` |
| `startedAt`, `stoppedAt` | Wall clock at start and stop |
| `timing[]` | `[frame, wallMs]` about once per second, for clock-drift analysis |
| `marks[]` | Mic lost/back/muted/unmuted events with frame and time |
| `gaps` | Number of audio dropouts counted by the worklet |
| `userAgent` | Browser that recorded the track |
| `confirmedAt` | Guest only: set once the host confirmed the full track. Never sent. |

### 7.3 Binary frame format (channel E)

A file is split into chunks of up to 16 KB. Each chunk is one binary message
([src/transfer/frames.ts](../src/transfer/frames.ts)):

```text
┌───────────────┬───────────────────────────┬──────────────────────┐
│ header length │ JSON header               │ payload (file chunk) │
│ u16 big-endian│ (header-length bytes)     │ up to 16 384 bytes   │
│ 2 bytes       │                           │                      │
└───────────────┴───────────────────────────┴──────────────────────┘

JSON header: { "k": trackId, "n": fileName, "o": offset, "s": fileSize, "c": crc32 }
```

Every frame repeats the total file size and the whole-file CRC32, so no
separate "begin file" message is needed. The host:

1. Accepts only file names `NNNNNN.pcm` or `manifest.json`, valid track ids,
   and files up to 16 MB.
2. Requires chunks in order (`o` equals the bytes received so far). A frame
   with `o = 0` restarts the file.
3. Checks the CRC32 of the assembled file.
4. For manifests, checks the fields it relies on (`manifestProblem` in
   [src/transfer/manifest.ts](../src/transfer/manifest.ts): 1 or 2 channels,
   sample rate, segment list, `liveChannels`, `inputs`), that the layout did
   not change, and that the track belongs to the sending guest and the host's
   current session.
5. Writes the file to `inbox/<trackId>/` and replies with `got`.

### 7.4 Upload handshake

The guest's [Uploader](../src/transfer/uploader.ts) runs a pass every 5 s,
when the `files` channel opens, and each time a segment closes. A pass is
idempotent: it first asks the host what it already has, then sends only the
rest.

```mermaid
sequenceDiagram
    autonumber
    participant G as Guest uploader
    participant H as Host receiver
    participant D as Host OPFS inbox/

    G->>H: control: have? { trackId }
    H-->>G: control: have { files, segments, state, complete }
    Note over G: files = name → size the host holds,<br/>e.g. { "000000.pcm": 1440000 }

    loop each segment the host is missing
        G->>H: files: frame o = 0
        G->>H: files: frame o = 16384
        G->>H: files: ... last frame
        Note over H: Reassemble and check CRC32
        H->>D: write inbox/trackId/00000N.pcm
        H-->>G: control: got { name, ok: true }
    end

    opt manifest changed (segment count or state)
        G->>H: files: manifest.json frames
        H->>D: write inbox/trackId/manifest.json
        H-->>G: control: got { name: "manifest.json", ok, complete }
    end

    Note over G: If complete and not recording:<br/>set confirmedAt, skip this track from now on
```

Failure handling:

| Situation | Behaviour |
| --- | --- |
| Link drops mid-file | Waiting requests are cancelled. The next pass asks `have?` again and resends missing files from the start. |
| No reply within 60 s | The request is dropped; the next pass retries. |
| CRC or validation error | Host replies `got { ok: false, error }`; the guest shows the error and retries on a later pass. |
| Host reloads | The receiver rebuilds its index from `inbox/` on disk, so `have` replies stay correct. |
| Guest reloads | Tracks are on disk and the uploader resumes with `have?`. Tracks left in `recording` state by a closed page are finalized as `interrupted`. |

### 7.5 Data volume

| Item | Size |
| --- | --- |
| Audio, mono, 48 kHz, 24-bit | 144 KB/s (about 8.6 MB per minute) |
| One 10 s mono segment | about 1.44 MB, sent as about 88 frames of 16 KB |
| One 10 s stereo segment | about 2.88 MB |
| Levels | a few hundred bytes, about 16 times per second |
| Ping/pong | under 100 bytes each, once per second |
| Signaling, per connection | a few KB of SDP and ICE candidates |

### 7.6 DAW project export

The aligned export ([src/rec/exporter.ts](../src/rec/exporter.ts),
[src/rec/projectExport.ts](../src/rec/projectExport.ts)) renders every included
track onto one timeline in the align worker (OPFS `exports/`), then streams a
ZIP laid out as an Ableton Live project, so saving the set in Live keeps it in
place instead of creating a new project folder:

```text
<Take> Project/
  <Take>.als  .rpp  .sesx  .lof   project files (src/export/daw)
  README.txt  project.json
  Ableton Project Info/About.txt  marks the folder as a Live project
  Samples/Recorded/NN <track>.wav
```

Stems carry the alignment's gain and polarity. With mix settings (export from
the Mix tab) they stay the same; the mix is rebuilt per DAW instead: Live gets
mixer volume/pan/mute/solo plus EQ Eight, Compressor, Saturator and Utility on
every track and the Main track; REAPER gets volume, pan, mute, solo, polarity
and width (no plug-ins: ReaEQ/ReaComp state is binary); Audition gets volume,
pan, mute and solo. Like the DAWs, the Mix tab applies the fader after the
inserts, so levels into the compressor and saturator match. The generated files are checked for well-formedness in unit tests
but not in the programs themselves.

## 8. Where data lives

```mermaid
flowchart TB
    subgraph CF["Cloudflare"]
        T["Session storage:<br/>code, host public key, name,<br/>key ids of joined guests, expiry alarm"]
        M["Session memory only:<br/>open WebSockets with role,<br/>peerId, name, key, nonce"]
        L["Limiter memory only:<br/>token count per IP address"]
    end
    subgraph HB["Host browser"]
        HK[("IndexedDB:<br/>device key pair")]
        HLS["localStorage:<br/>hosted sessions, current session,<br/>approved devices,<br/>takes with clock estimates"]
        HSS["sessionStorage:<br/>open host tab"]
        HO[("OPFS:<br/>tracks/ (own)<br/>inbox/ (from guests)")]
    end
    subgraph GB["Guest browser"]
        GK[("IndexedDB:<br/>device key pair")]
        GLS["localStorage:<br/>host pins, trusted hosts,<br/>device name"]
        GO[("OPFS:<br/>tracks/ (own)")]
    end
    CF ~~~ HB ~~~ GB
```

Browser storage keys ([src/net/storage.ts](../src/net/storage.ts)). A browser
can be host and guest at different times, so it may hold both sets.

| Key | Storage | Side | Content |
| --- | --- | --- | --- |
| `micmesh.host.current` | localStorage | Host | Code of the session the host page opens |
| `micmesh.host.sessions` | localStorage | Host | Up to 50 hosted sessions: `{ code, label, createdAt }` |
| `micmesh.approvedDevices` | localStorage | Host | Key id → `{ name, at }` of devices accepted before |
| `micmesh.takes.<CODE>` | localStorage | Host | Takes with their devices and clock estimates |
| `micmesh.host.tab` | sessionStorage | Host | The open host tab |
| `micmesh.hostPins` | localStorage | Guest | Code → host key id this session must present |
| `micmesh.trustedHosts` | localStorage | Guest | Host key ids verified through a QR link |
| `micmesh.deviceName` | localStorage | Both | This device's display name |

| Data | Passes through the Worker? | Stored on Cloudflare? |
| --- | --- | --- |
| Session code, host public key, session name | Yes | Yes |
| Device public keys, key ids and names | Yes | Key ids of joined guests only; names and keys in memory |
| Socket challenges and signatures | Yes | No |
| Host key id in the QR link (`#h=`) | No (URL fragment) | No |
| Client IP address | Yes | No (names the `Limiter` object; the count is kept in memory) |
| TURN credentials | Yes, sent in `welcome` | No |
| SDP and ICE candidates (contain IP addresses) | Yes, relayed unchanged | No |
| `hello`, approval, control messages, levels | No (via TURN only if relayed, encrypted) | No |
| Recorded audio and manifests | No (via TURN only if relayed, encrypted) | No |

### 8.1 Offline cache

The production build includes a service worker, `/sw.js`, built from
[src/offline/sw.ts](../src/offline/sw.ts) by the `micmesh:offline-precache`
plugin in [vite.config.ts](../vite.config.ts). The plugin runs only in the
client build and embeds the list of files to cache, taken from the bundle
(entry chunk, CSS, the Align, Mix, recorder and writer workers, the Mix,
capture and meter worklets, `index.html` as `/`) and the public dir (icons;
not `_headers`). The cache, `micmesh-offline-<hash>`, is named after a hash of
those files, so every build gets its own.

| Step | What happens |
| --- | --- |
| Startup + 3 s | The page registers `/sw.js` (served with `Cache-Control: no-cache`). Dev servers never register it. |
| Install | Fetches every listed file; any failure (or an HTML fallback for a script) deletes the partial cache and fails the install. |
| Activate | Deletes older `micmesh-offline-*` caches and takes control of open pages. |
| Readiness | The page asks the controlling worker over a `MessageChannel`; it shows "Ready for offline editing" only if every file is cached and the list contains the page's own entry chunk. |

Requests: only same-origin `GET`s are handled. `/api/*` (REST and WebSocket
signaling), other methods and other origins always go to the network.
Navigations are network-first and fall back to the cached `/` offline; listed
files are cache-first. Nothing else is cached. Takes stay in OPFS and
localStorage (above), so the host page lists them offline while signaling
reconnects.

## 9. Reconnection and recovery

| Event | What happens |
| --- | --- |
| WebSocket drops | The client reconnects with exponential backoff (1 s, 2 s, 4 s, 8 s, then every 10 s) and answers a new challenge. `rate-limited` errors retry the same way; other rejections and replaced sockets do not retry. |
| Host WebSocket drops | The session sends `host-offline` to guests. Open WebRTC links keep working; signaling is only needed to set up new ones. |
| Host page reloads | The host signs the new challenge with its key, gets `welcome` with the online guests, and sends `restart` to each. Guests send fresh offers, both sides exchange `hello` again, and approved devices are accepted automatically. |
| Guest page reloads | Same key, so the same `peerId`; the session replaces the old socket; the guest sends a new offer once it sees the host online. The host accepts it again automatically; during a take it sends a resume start. |
| WebRTC link fails | The guest waits 2 s and sends a new offer if the host is online. A new link starts unverified and unapproved until `hello` and `approval` arrive again. |
| Second tab for the same device | Same key, same `peerId`: the older socket is closed with `4000`; that tab shows "replaced" and stops. |
| Host key no longer matches | The session rejects the host with `not-host` (for example after clearing site data); the host page forgets that session. |
| Session unused for 30 days | The alarm deletes the session's storage; joining returns `session-not-found`. |

## 10. Security notes

What the design protects against:

- **Only the device that created a session can host it.** The session stores
  the host's public key; the host socket must sign a fresh challenge with the
  matching private key. No secret is stored on the server or in
  `localStorage`, and the private key cannot be exported.
- **Guests cannot impersonate each other.** A guest's `peerId` is the hash of
  the key it signs with, both on the socket and on the link. Guests can send
  signals only to the host; the session drops guest-to-guest messages.
- **The signaling server cannot read or alter the session.** WebRTC traffic is
  encrypted end to end (DTLS), and each side signs the DTLS fingerprints it
  negotiated, so a Worker (or anyone relaying SDP) that inserts itself in the
  middle makes the `hello` check fail. A TURN relay forwards encrypted packets
  without being able to read them.
- **A guest that scanned the QR code knows it reached the right host.** The
  host key id travels in the URL fragment, which is never sent to a server. A
  different host key is a hard failure.
- **Nothing happens without the host's approval.** Anyone with the code can
  ask to join, but the host must accept each new device; until then no audio,
  levels, info, commands or uploads are exchanged. Uploaded tracks must belong
  to the sending device and the current session.
- **Join attempts are rate-limited** per IP address, which makes guessing
  codes slow. Once over the limit, a host socket cannot tell existing from
  missing codes until it proves the host key (see 4.4), so `role=host` is no
  way around the limit, and the real host is never locked out. TURN
  credentials are only handed to authenticated sockets.
- **An approved guest cannot fill the host's disk.** The host's `Receiver`
  ([src/transfer/receiver.ts](../src/transfer/receiver.ts)) allows each
  device at most 256 tracks, 34,560 segments and 16 GiB per session, at most
  64 MiB of files waiting to be written, only segment files that belong to
  the track (numbered below the per-manifest cap and, once the manifest is
  finished, within its segment list), and never lets guest files use the last
  max(512 MiB, 5 % of the quota) of the site's storage estimate. Manifests are
  capped (48 h of segments, 16 MiB per segment, 256-character text fields,
  bounded timing and mark lists). Over a limit, the file is refused with a
  reason the guest shows ("Host storage is full.").
- **A misbehaving guest cannot break the host page.** Its reports are parsed
  strictly and each guest card has its own error boundary (see 6.1). Channel
  commands from the host are parsed just as strictly on the guest.

Remaining limits:

- A guest that **typed the code** (no pin) trusts the first host key it sees
  and shows "Not verified". It is only as safe as comparing the 6-digit safety
  codes on both screens. Later visits to the same code are pinned.
- A new device is identified only by its key and self-chosen name; the host
  should compare the safety code before accepting a device it does not
  recognise. Approved devices are accepted automatically in every later
  session, until the host clears site data.
- Anyone can create a session and get TURN credentials (valid 24 h) by
  generating a key; the rate limits only slow this down. See the
  [README](../README.md#security) before enabling TURN on a public release.
- Losing the browser's storage loses its key: a host can no longer host its
  old sessions, and guests are treated as new devices.
- The Worker still sees who connects to which session, device names, IP
  addresses (in ICE candidates and requests) and the session name.
- Pages carry a strict Content Security Policy and related headers from
  `public/_headers` (only in builds; the dev server omits them for hot
  reload). The Worker answers requests with another site's `Origin` with 403,
  so a foreign page can't open a signaling socket or create a session in a
  visitor's browser. Host and port must match, and `http://` pages can't
  talk to the `https://` API. `https://` pages may reach an `http://` request
  URL, because TLS can end in front of the Worker: under `npm run dev:lan` the
  dev server hands WebSocket upgrades to the Worker as plain `http`. Non-browser
  clients send no `Origin` and are unaffected; they still need a key and a
  signed challenge.
- Per-socket message budgets live in memory, so a session that hibernates
  starts them fresh. Many IP addresses can still open many sessions; the
  per-IP limits only slow that down.
- Storage failures are reported, not hidden: reading recordings or the inbox
  fails loudly (only a missing file counts as "not there"), a crashed
  storage writer fails its pending writes, and deleting reports anything it
  could not remove. Storage numbers are the browser's estimates; the quota is
  the site's limit, not free disk space.
