# Micmesh

Browser-based, multi-device recording.

- A **session** has one host and any number of guests, who join by QR code,
  link or code. Host and guests talk over a direct WebRTC link (relayed through
  TURN when needed). A session can have a name (“Band practice”), shown to
  guests. The host keeps a list of its sessions on this device and can go
  back to an earlier one.
- The host **approves** every new device (once per device; approved devices
  are let back in automatically). The QR link proves to guests that they
  reached the real host; a typed code shows a 6-digit **safety code** on both
  screens to compare instead. See *Security* below.
- Each **device** (host or guest) has a name, which it or the host can change.
- Each device has one or more **channels**. A channel is one audio input
  (built-in mic, external interface…); add channels to record several inputs of
  one device at once. A channel is **mono** (one input of the interface, e.g.
  “In 3”) or **stereo** (an input pair, e.g. “In 1/2”); the host can change
  this on guests too. Stereo falls back to mono when the browser only delivers
  one channel. A stereo take whose one side stays below −80 dBFS throughout is
  kept as recorded but marked **auto-mono** (`liveChannels` in the manifest):
  alignment and aligned stems then use only the live side.
- The host starts and stops **takes** on every device. Each channel records a
  24-bit track to browser storage in ~10 s segments, which are uploaded to the
  host while recording and verified there. Uploads resume after a lost
  connection or a reload; takes cut off by a reload are recovered.
- The host lists every take with each track's status and exports a track as WAV
  or a whole take as ZIP (WAVs plus `project.json` with timing data).

- A device that drops out during a take (reload, lost network) records the
  rest of the take as a new part once it is back; both parts are collected.
- The host console has four tabs: **Session** (invite, name, devices and
  approvals), **Record** (transport, channels, collected takes, storage),
  **Align** and **Mix**. Bars on top point at what blocks recording (no
  channel on, a device waiting to join, guest disconnected). It works on a
  phone too (“lite host”).

- **Align** on a collected take lines its tracks up from their audio: it
  estimates each track's offset and clock drift against a reference track
  (seeded by the devices' clock data), shows confidence and warnings per track,
  and allows manual fixes. The view is a DAW-style timeline: one lane per
  track with waveform, name, mute/solo, polarity, include, gain and
  **normalize** (peak to −3 dBFS); drag a clip to set its offset (Shift for
  fine moves), zoom with Ctrl/⌘+wheel. Devices can be grouped into **rooms**:
  tracks are aligned within their room; rooms are placed by the clock data.
  **Aligned stems ↓** exports all included tracks resampled to one project
  rate (44.1–96 kHz), same length and start, as a ZIP (a `<Take> Project` folder with the audio in `Samples/Recorded`) with `project.json` and
  project files for **Ableton Live 12** (`.als`), **REAPER** (`.rpp`),
  **Audition** (`.sesx`) and **Audacity** (`.lof`); open the ZIP's
  `README.txt` for how to load each.
- **Mix** on a take: hybrid channel strips (volume, pan, drive, compressor threshold,
  lo-cut, width, polarity), an 8-band Equalizer you edit on the curve (drag points,
  wheel or pinch for Q, live spectrum, bypass), compressor with transfer curve and
  gain-reduction meter, saturator, the same chain on the master bus, live preview,
  a bounce to a stereo WAV, and **Export project** (the DAW project with the mix in
  Live's stock devices).
- **Help** in the app (`?` or the Help button): the full user guide, the
  keyboard shortcuts and a link to this repository; a guided **tour** (`T`)
  highlights the controls on the host and guest pages. The guide's source is
  [`docs/user-guide.md`](docs/user-guide.md), bundled into the app as is.

## Run locally

```sh
npm ci
npm run dev
```

This runs `cf dev`: one Vite server with the Cloudflare Vite plugin serves the
app and runs the signaling Worker (`/api/*`, including the `Session` Durable
Object) locally in workerd. Open the localhost URL printed by Vite.

## Test with phones over the LAN

Phones only allow the microphone over HTTPS, so use the LAN mode, which serves
with a self-signed certificate:

```sh
npm run dev:lan
```

1. Put the phone on the same Wi-Fi as the computer.
2. On the computer, open `https://localhost:5173/host`, accept the certificate
   warning and allow the microphone.
3. Scan the QR code with the phone (or open `https://<LAN-IP>:5173/` and enter
   the code).
4. Accept the certificate warning. On iOS Safari: **Show Details** → **visit
   this website** → **Visit Website**.
5. On the phone, tap **Allow microphone**. A channel must be on before the
   host starts recording.
6. On the host, press **Record**, then **Stop**. Guest tracks upload to the
   host; the host's **Collected takes** list shows their progress and offers
   **WAV ↓** per track and **ZIP ↓** per take.

Live reload may not work on iOS with the self-signed certificate; reload the
page manually. This is for development only.

## Tests

```sh
npx playwright install chromium   # once
npm test               # Vitest: unit (Node) and browser (headless Chromium) projects
npx vitest run --project unit      # only the Node tests
npx vitest run --project browser   # only OPFS, workers, worklet, alignment worker
BROWSERS=chromium,firefox npx vitest run --project browser  # also on Firefox (npx playwright install firefox)
npm run test:e2e       # end-to-end (Playwright, Chromium with fake mics)
npx playwright test --project align   # only the alignment end-to-end test
npx playwright test --project limits  # rate limits, against a second server with a tight limit
npx playwright test --project prod    # the production build (vite preview) with its security headers
npm run test:e2e:ui    # same, in Playwright's UI mode to watch and interact
npm run lint           # ESLint (typescript-eslint, React hooks, no eval)
npm run typecheck
```

The end-to-end tests start their own Vite server on port 5183 (so a running
`npm run dev` on 5173 is not touched); set `E2E_PORT=5184` (etc.) to run a
second suite in parallel, each with its own Durable Object state in
`.wrangler/e2e-<port>`. The server runs in `--mode e2e`, which lifts the join
rate limit. Each test times out after 2 min and a whole run after 20 min, so a
hung run stops on its own. Each browser context acts as a separate
device, so a host and its guests run in one browser. The `align` project plays
a generated 120 s performance (`test-results/fixtures/performance.wav`) as
every device's mic and checks that the exported stems line up within 5 ms.
What the automated tests do not cover (Safari, phones, long takes, TURN, real
rooms) is listed with manual steps in
[docs/release-matrix.md](docs/release-matrix.md). The `prod` project
builds the app and serves it with `vite preview` on `E2E_PORT + 200`, so the
headers from `public/_headers` apply; it fails on any Content Security Policy
violation during a full session.

### Continuous integration

GitHub Actions (`.github/workflows/`):

- `ci.yml`: typecheck, lint, Vitest (unit and browser), the browser tests
  again on Firefox, and all Playwright projects; failed runs upload
  `test-results/` as an artifact.
- `codeql.yml`: CodeQL (`security-extended`) for JavaScript and TypeScript, on
  pushes, pull requests and weekly.
- `security.yml`: `npm audit --audit-level=high` and a Gitleaks scan of the
  whole git history.
- `.github/dependabot.yml`: weekly updates for npm packages and the actions.

Workflows have read-only tokens (CodeQL may also write security events) and
don't keep the checkout credentials.

## TURN (optional)

Without TURN only STUN is used, which is fine on a LAN. To test across networks,
create `.dev.vars` (git-ignored, loaded by `cf dev`) with a Cloudflare Realtime
TURN key:

```sh
TURN_KEY_ID=...
TURN_KEY_API_TOKEN=...
```

## Release on Cloudflare

One Worker, `micmesh`, serves the built site as static assets and handles
`/api/*` (signaling, `Session` and `Limiter` Durable Objects). It is configured in
[`cloudflare.config.ts`](./cloudflare.config.ts) and deployed with the
Cloudflare CLI ([`cf`](https://developers.cloudflare.com/cf/)), which is a
dev dependency. Use Node.js 22 or newer.

| What | How | URL |
| --- | --- | --- |
| Production | Workers Builds deploys every commit on `main` | `https://micmesh.app` |
| Branch dev release | Workers Builds deploys every other branch as a Preview | `https://<branch>-micmesh.<subdomain>.workers.dev` |
| Local dev release | `npm run deploy:preview` | `https://<name>-micmesh.<subdomain>.workers.dev` |

Each Preview has its own Durable Object storage (the Worker reaches `Session`
through `ctx.exports`), so dev releases never share sessions with production.
Previews are public but not indexed (`X-Robots-Tag: noindex`); put them behind
Cloudflare Access if they must be private. The Worker itself has no
`workers.dev` URL; production is only on `micmesh.app`.

### 1. Log in and check the build

```sh
npx cf auth login
npm ci
npm run build
npx cf deploy --prebuilt --dry-run
```

`micmesh.app` must be a zone in the same Cloudflare account; `cf deploy` adds
the custom domain and its DNS record.

### 2. Connect GitHub (production and branch Previews)

In **Workers & Pages → Create application → GitHub**, pick
[`jstudler/micmesh`](https://github.com/jstudler/micmesh) and use:

| Setting | Value |
| --- | --- |
| Project (Worker) name | `micmesh` (must match `cloudflare.config.ts`) |
| Production branch | `main` |
| Root directory | Repository root |
| Build command | `npm run typecheck` |
| Deploy command | `npx cf deploy` |
| Preview command | `npx cf previews deploy` (under advanced settings if not shown) |

Then under **Settings → Build → Branch control**, enable **Preview Builds**
for non-production branches. Node.js is pinned by
[`.node-version`](./.node-version). A push to `main` deploys `micmesh.app`; a
push to any other branch creates or updates that branch's Preview and links it
on the pull request.

### 3. Dev release from your machine

```sh
npm run deploy:preview                            # Preview named after the current git branch
npm run deploy:preview -- --preview-name joel-test # or pick a name
```

The command prints JSON with the Preview URL. It uploads your working tree,
including uncommitted changes, and never touches production. To deploy
production by hand (normally Workers Builds does this), run `npm run deploy`.

### 4. Smoke-test the release

Open `/host` directly on the HTTPS URL. Create a session on a desktop, join
from a phone, then record, stop, and download a WAV from both devices.
The host's Session tab shows `ICE · STUN ONLY` when TURN is not configured.

Start with STUN only. Some cross-network connections require TURN. TURN
credentials are only handed to devices that passed the signaling handshake
(see *Security*), and expire after 24 h. Set `TURN_KEY_ID` and
`TURN_KEY_API_TOKEN` as Worker secrets with
`npx cf workers secrets update <NAME> --worker micmesh`; never put them in
build variables or Git.

## Security

- Every browser has a P-256 key pair (non-extractable, in IndexedDB). A guest's
  device id is the hash of its public key.
- `POST /api/sessions` registers the host's public key with a new session. To
  open the signaling socket, a device signs a fresh server challenge; only the
  session's key can act as host, and a guest can only use the id of a key it
  holds.
- Over the WebRTC data channel both sides sign the DTLS fingerprints of the
  link, so the signaling server (or anyone in between) cannot swap in its own
  endpoint unnoticed. The QR link carries the host key's id (`#h=…`, never sent
  to the server); without it the guest trusts the host on first use and both
  sides show a safety code to compare.
- Nothing (audio, names, levels) is sent to a guest's host link until the host
  accepted the device. Declined devices stay out for the session.
- New sessions and join attempts are rate-limited per IP (burst of 5, then one
  per 10 s). The host of an existing session is never locked out; an
  over-limit “host” request gets a challenge whether or not the code exists,
  so it can't be used to probe codes. Reports from guests (channels, levels,
  recording state) are validated before the host uses them.
- Pages are served with a strict Content Security Policy (scripts, workers and
  connections only from the site itself, no framing, no plugins),
  `nosniff`, `Referrer-Policy: no-referrer` and a Permissions-Policy that only
  allows the microphone (`public/_headers`; `npm run dev` leaves them off so
  hot reload works).
- The API refuses requests whose `Origin` is another site (host and port must
  match, and `http://` pages can't reach the `https://` API), so other pages
  can't create sessions or open signaling sockets from a visitor's browser.
- Each session caps its sockets (48, of which 16 may still be proving their
  key), closes sockets that don't answer the challenge within 20 s, limits
  messages per socket, and relays only well-formed signals.
- Approved guests are limited on the host: 256 tracks, 34,560 segments and
  16 GiB per device and session, segment files must belong to the track
  (numbered below the manifest's cap and, once finished, its segment list),
  and guest uploads never use the host's last 512 MiB (or 5 %) of
  storage.
- Labels and names are trimmed, stripped of control characters and capped.
  Channel commands and track manifests from peers are checked against exact
  shapes and ranges.

