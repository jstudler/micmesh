# Micmesh architecture

This document describes how the host, the guests and the Cloudflare Worker
work together, and exactly which data moves over which connection. It reflects
the code in [`worker/`](../worker/index.ts), [`shared/`](../shared/protocol.ts)
and [`src/`](../src).

## 1. Summary

- **One Cloudflare Worker** (`micmesh`) serves the web app and a small API.
  Each session is a **`Room` Durable Object** that only relays signaling
  messages. **No audio, level data or recordings pass through the Worker.**
- **The host** is the browser that creates the session. It controls
  recording and collects the guests' recordings.
- **Guests** are browsers (usually phones) that join with a 6-character code.
  Each guest has one **direct WebRTC connection to the host**. Guests never
  connect to each other, so the network is a star with the host in the middle.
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
        Room[("Room Durable Object<br/>one per session code")]
        Worker --> Room
    end

    TURN["Cloudflare Realtime<br/>STUN / TURN"]

    Host["Host browser<br/>(creates session,<br/>records, collects)"]
    G1["Guest browser 1"]
    G2["Guest browser 2"]
    GN["Guest browser N"]

    Host -. "HTTPS + WebSocket<br/>(signaling only)" .-> Worker
    G1 -. "HTTPS + WebSocket" .-> Worker
    G2 -. "HTTPS + WebSocket" .-> Worker
    GN -. "HTTPS + WebSocket" .-> Worker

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
| Worker | Cloudflare edge | Serves the app; routes `/api/*`; creates rooms; issues ICE servers | [worker/index.ts](../worker/index.ts) |
| `Room` Durable Object | Cloudflare, one instance per code | Checks the host token; tracks who is online; relays signaling between host and guests | [worker/index.ts](../worker/index.ts) |
| Cloudflare Realtime STUN/TURN | Cloudflare | Lets browsers find a network path to each other; relays WebRTC traffic only when a direct path fails | [worker/index.ts](../worker/index.ts), [src/net/ice.ts](../src/net/ice.ts) |
| Host page (`/host`) | Host browser | Creates the session, accepts guest connections, starts and stops takes, stores received tracks | [src/pages/HostPage.tsx](../src/pages/HostPage.tsx) |
| Guest page (`/join/<CODE>`) | Guest browser | Connects to the host, follows recording commands, records locally, uploads tracks | [src/pages/JoinPage.tsx](../src/pages/JoinPage.tsx) |

## 3. Communication channels at a glance

| # | Channel | Between | Transport | Format | What it carries |
| --- | --- | --- | --- | --- | --- |
| A | `POST /api/rooms` | Host → Worker | HTTPS | JSON | Session creation: returns `code` and `hostToken` |
| B | `GET /api/ice` | Host and guests → Worker | HTTPS | JSON | STUN/TURN server list (TURN credentials if configured) |
| C | `/api/rooms/<CODE>/ws` | Host and guests ↔ Room | WebSocket (`wss://`) | JSON text, plus `ping`/`pong` | Presence and WebRTC signaling (SDP offers/answers, ICE candidates) |
| D | `control` data channel | Guest ↔ Host | WebRTC (SCTP over DTLS), reliable, ordered | JSON text | Clock pings, device info, recording commands and state, upload handshake |
| E | `levels` data channel | Guest → Host | WebRTC, unordered, no retransmits | JSON text | Live peak meter levels |
| F | `files` data channel | Guest → Host | WebRTC, reliable, ordered | Binary frames | Recorded audio segments and track manifests |

Channels A–C go through the Worker. Channels D–F go peer-to-peer, or through a
TURN relay that only forwards encrypted packets and cannot read them.

## 4. Session lifecycle

```mermaid
sequenceDiagram
    autonumber
    participant H as Host browser
    participant W as Worker
    participant R as Room (Durable Object)
    participant G as Guest browser

    Note over H,R: Phase 1: create the session
    H->>W: POST /api/rooms
    W->>R: init(hostToken)
    R-->>W: true (code was free)
    W-->>H: 201 { code, hostToken }
    Note over H: Saves code + token in localStorage.<br/>Shows QR code for /join/CODE

    Note over H,G: Phase 2: everyone connects to the room
    H->>W: GET /api/ice
    W-->>H: { iceServers, turn }
    H->>R: WebSocket ?role=host&token=...
    R-->>H: welcome { peers: [], hostOnline: true }
    G->>W: GET /api/ice
    W-->>G: { iceServers, turn }
    G->>R: WebSocket ?role=guest&peerId=...&name=...
    R-->>G: welcome { hostOnline: true }
    R-->>H: peer-joined { peerId, name }

    Note over H,G: Phase 3: WebRTC handshake (relayed by the room)
    G->>R: signal to=host { offer SDP }
    R->>H: signal from=guest { offer SDP }
    H->>R: signal to=guest { answer SDP }
    R->>G: signal from=host { answer SDP }
    G->>R: signal { ICE candidates }
    R->>H: signal { ICE candidates }
    H->>R: signal { ICE candidates }
    R->>G: signal { ICE candidates }

    Note over H,G: Phase 4: direct link is open
    G->>H: control: info (channels, inputs)
    G->>H: control: rec-state
    H->>G: control: ping (every 1 s)
    G->>H: control: pong
    G-)H: levels: lv (about 16 per second)
```

The WebSocket requests in phase 2 go to the Worker, which forwards them to the
Durable Object for that code; the diagram shows them going straight to the
room for readability.

### 4.1 Creating a session (channel A)

`POST /api/rooms` picks a random 6-character code from
`ABCDEFGHJKMNPQRSTUVWXYZ23456789` (no look-alike characters) and a random
UUID as `hostToken`. It calls `init()` on the Durable Object named after the
code. If that room already exists, it tries another code, up to 5 times.

| Direction | Data |
| --- | --- |
| Request | Empty body |
| Response `201` | `{ "code": "K7MQ2D", "hostToken": "<uuid>" }` |
| Response `503` | No free code after 5 attempts |

The room stores only `hostToken` and an alarm. The alarm deletes the room 30
days after the host last connected, unless sockets are still open.

The host keeps `{ code, hostToken, createdAt }` in `localStorage`, so a
reloaded host page reconnects to the same session. The token proves to the
room that this browser is the host.

### 4.2 Getting ICE servers (channel B)

`GET /api/ice` returns the servers used to find a network path:

```json
{ "iceServers": [{ "urls": ["stun:stun.cloudflare.com:3478"] }], "turn": false }
```

When `TURN_KEY_ID` and `TURN_KEY_API_TOKEN` are set, the Worker asks
Cloudflare Realtime for short-lived TURN credentials (TTL 24 h) and returns
them with `"turn": true`. If that call fails, or the browser's request fails,
everything falls back to STUN only.

### 4.3 Joining a room (channel C)

Both roles open the same WebSocket URL. The query string decides the role:

| Role | Query parameters | Room checks |
| --- | --- | --- |
| Host | `role=host&token=<hostToken>` | Token must match the stored one |
| Guest | `role=guest&peerId=<id>&name=<name>` | `peerId` must be 8–64 chars of `[A-Za-z0-9_-]`; name is trimmed to 40 chars |

The host's peer id is always the constant `"host"`. A guest's `peerId` is a
random UUID stored per session in `localStorage`, so a reloaded phone rejoins
as the same device.

If a device connects again with the same peer id (for example from a second
tab), the room closes the older socket with code `4000` (`replaced`). If the
room rejects a connection, it sends an `error` message and closes with code
`4400`.

## 5. Signaling protocol (channel C)

All messages are JSON text frames of at most 64 KB. The types are defined in
[shared/protocol.ts](../shared/protocol.ts).

### 5.1 Client → Room

| Message | Sent by | Meaning |
| --- | --- | --- |
| `{ type: "signal", to, data }` | Host or guest | Forward `data` to peer `to`. Guests may only send to `"host"`; the room drops anything else. |
| `{ type: "rename", name }` | Guest | Change the display name |
| `"ping"` (plain text) | Both, every 20 s | Keep-alive. The Cloudflare runtime answers `"pong"` without waking the Durable Object. |

### 5.2 Room → Client

| Message | Sent to | When |
| --- | --- | --- |
| `welcome { peerId, peers, hostOnline }` | The new socket | Right after connecting. `peers` lists online guests for the host; empty for guests. |
| `peer-joined { peer }` | Host | A guest connected |
| `peer-updated { peer }` | Host | A guest renamed itself |
| `peer-left { peerId }` | Host | A guest's last socket closed |
| `host-online` | All guests | The host connected |
| `host-offline` | All guests | The host's last socket closed |
| `signal { from, data }` | Addressed peer | Forwarded signaling payload |
| `error { code, message }` | The new socket | `room-not-found`, `not-host` or `bad-request` |

### 5.3 Signal payloads

The `data` of a `signal` message is opaque to the room. It is one of:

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
```

## 6. Peer-to-peer data (channels D, E, F)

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

WebRTC data channels are always encrypted (DTLS). The UI shows the route as
`lan`, `internet` or `relayed`, based on the selected ICE candidate pair.

### 6.1 Control messages (channel D)

All messages are JSON objects with a `t` field, defined in
[src/net/channel.ts](../src/net/channel.ts).

| Message | Direction | When | Content |
| --- | --- | --- | --- |
| `ping { id, t0 }` | Host → guest | Every 1 s per connected guest | `t0` = host wall clock (ms, high resolution) |
| `pong { id, t0, tg }` | Guest → host | Immediately | Echoes `t0` and adds `tg` = guest wall clock |
| `info { channels, devices, blocked, permissionGranted, canAddChannel, locked, hint }` | Guest → host | On link open and on any input change | The guest's recording channels (id, name, mic status, sample rate) and available microphones |
| `ch { cmd }` | Host → guest | Host changes a guest channel | `on`, `off`, `remove`, `select`, `rename` or `add`. Ignored while recording, except `rename`. |
| `rename { name }` | Host → guest | Host renames the device | The guest applies it and reports the new name to the room with a signaling `rename` |
| `rec { action: "start", takeId, name }` | Host → guest | Host presses Record | Same `takeId` for every device in the take |
| `rec { action: "stop", takeId }` | Host → guest | Host presses Stop | |
| `rec-state { state, takeId, frames, sampleRate, tracks, message }` | Guest → host | On link open, after start/stop, and about twice per second while recording | `recording`, `stopped` or `error` |
| `have? { trackId }` | Guest → host | Start of each track upload | See section 7.4 |
| `have { trackId, files, segments, state, complete }` | Host → guest | Reply to `have?` | See section 7.4 |
| `got { trackId, name, ok, complete, error }` | Host → guest | After each received file | See section 7.4 |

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

### 6.3 Levels (channel E)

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
    par to every connected guest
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
    par to every connected guest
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

## 7. Recording and upload pipeline

### 7.1 On each device

```mermaid
flowchart LR
    Mic["Microphone"] --> WL["Capture worklet<br/>(audio thread)"]
    WL -- "Float32 batches<br/>of 4096 frames<br/>(MessagePort)" --> RW["Recorder worker"]
    RW -- "24-bit PCM,<br/>synchronous writes" --> OPFS[("OPFS<br/>tracks/trackId/")]
```

- One **track** per recorded channel (mono or stereo). A **take** has one
  track per channel per device, all sharing the same `takeId`.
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
| `format`, `sampleRate`, `channels` | Always `pcm-s24le`; usually 48 000 Hz; 1 or 2 channels |
| `segments[]` | `{ seq, startFrame, frames, bytes, crc }` for each closed segment |
| `frames`, `bytes`, `state` | Totals, and `recording`, `complete` or `interrupted` |
| `startedAt`, `stoppedAt` | Wall clock at start and stop |
| `timing[]` | `[frame, wallMs]` about once per second, for clock-drift analysis |
| `marks[]` | Mic lost/back/muted/unmuted events with frame and time |
| `gaps` | Number of audio dropouts counted by the worklet |
| `userAgent` | Browser that recorded the track |
| `confirmedAt` | Guest only: set once the host confirmed the full track. Never sent. |

### 7.3 Binary frame format (channel F)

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
4. Checks that the track belongs to the sending guest and, for manifests, to
   the host's current session.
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

## 8. Where data lives

```mermaid
flowchart TB
    subgraph CF["Cloudflare: Room Durable Object"]
        T["Storage:<br/>hostToken, expiry alarm"]
        M["Memory only:<br/>open WebSockets with<br/>role, peerId, name"]
    end
    subgraph HB["Host browser"]
        HLS["localStorage:<br/>code, hostToken,<br/>takes with clock estimates"]
        HO[("OPFS:<br/>tracks/ (own)<br/>inbox/ (from guests)")]
    end
    subgraph GB["Guest browser"]
        GLS["localStorage:<br/>peerId per session,<br/>device name"]
        GO[("OPFS:<br/>tracks/ (own)")]
    end
```

| Data | Passes through the Worker? | Stored on Cloudflare? |
| --- | --- | --- |
| Session code, host token | Yes | Host token only |
| Device ids and names | Yes | No (WebSocket attachments, in memory) |
| SDP and ICE candidates (contain IP addresses) | Yes, relayed unchanged | No |
| Control messages, levels | No (via TURN only if relayed, encrypted) | No |
| Recorded audio and manifests | No (via TURN only if relayed, encrypted) | No |

## 9. Reconnection and recovery

| Event | What happens |
| --- | --- |
| WebSocket drops | The client reconnects with exponential backoff (1 s, 2 s, 4 s, 8 s, then every 10 s). Rejected or replaced sockets do not retry. |
| Host WebSocket drops | The room sends `host-offline` to guests. Open WebRTC links keep working; signaling is only needed to set up new ones. |
| Host page reloads | The host reconnects with its stored token, gets `welcome` with the online guests, and sends `restart` to each. Guests send fresh offers. |
| Guest page reloads | Same `peerId` from `localStorage`; the room replaces the old socket; the guest sends a new offer once it sees the host online. |
| WebRTC link fails | The guest waits 2 s and sends a new offer if the host is online. |
| Second tab for the same device | The older socket is closed with `4000`; that tab shows "replaced" and stops. |
| Room unused for 30 days | The alarm deletes the room's storage; joining returns `room-not-found`. |

## 10. Security notes

- Only the browser holding `hostToken` can act as host. Guests can send
  signals only to the host; the room drops guest-to-guest messages.
- Anyone who knows the code can join as a guest. The host sees every joined
  device.
- WebRTC traffic is encrypted end to end (DTLS). A TURN relay forwards the
  encrypted packets without being able to read them.
- When TURN is enabled, `GET /api/ice` issues TURN credentials to any caller.
  Restrict it before enabling TURN on a public release (see the
  [README](../README.md#turn-optional)).
