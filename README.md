# Micmesh

Browser-based, multi-device recording.

- A **session** has one host and any number of guests, who join by QR code,
  link or code. Host and guests talk over a direct WebRTC link (relayed through
  TURN when needed).
- Each **device** (host or guest) has a name, which it or the host can change.
- Each device has one or more **channels**. A channel is one audio input
  (built-in mic, external interface…); add channels to record several inputs of
  one device at once.
- The host starts and stops **takes** on every device. Each channel records a
  24-bit track to browser storage in ~10 s segments, which are uploaded to the
  host while recording and verified there. Uploads resume after a lost
  connection or a reload; takes cut off by a reload are recovered.
- The host lists every take with each track's status and exports a track as WAV
  or a whole take as ZIP (WAVs plus `project.json` with timing data).

- **Align** on a collected take lines its tracks up from their audio: it
  estimates each track's offset and clock drift against a reference track
  (seeded by the devices' clock data), shows confidence and warnings per track,
  and allows manual fixes (offset, drift, nudges, polarity, include). The
  aligned waveform view and a short preview check the result. **Aligned stems
  ↓** exports all included tracks resampled to one project rate (44.1–96 kHz),
  same length and start, as a ZIP with `project.json`.

Mixing is not implemented yet.

## Run locally

```sh
npm ci
npm run dev
```

This runs `cf dev`: one Vite server with the Cloudflare Vite plugin serves the
app and runs the signaling Worker (`/api/*`, including the `Room` Durable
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
npm run test:e2e       # end-to-end (Playwright, Chromium with fake mics)
npx playwright test --project align   # only the alignment end-to-end test
npm run test:e2e:ui    # same, in Playwright's UI mode to watch and interact
```

The end-to-end tests start their own Vite server on port 5183 (so a running
`npm run dev` on 5173 is not touched). Each browser context acts as a separate
device, so a host and its guests run in one browser. The `align` project plays
a generated 120 s performance (`test-results/fixtures/performance.wav`) as
every device's mic and checks that the exported stems line up within 5 ms. See D19 in `ANALYSIS.md` for the plan to add
Firefox, network faults and TURN in Podman containers.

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
`/api/*` (signaling, `Room` Durable Object). It is configured in
[`cloudflare.config.ts`](./cloudflare.config.ts) and deployed with the
Cloudflare CLI ([`cf`](https://developers.cloudflare.com/cf/)), which is a
dev dependency. Use Node.js 22 or newer.

| What | How | URL |
| --- | --- | --- |
| Production | Workers Builds deploys every commit on `main` | `https://micmesh.app` |
| Branch dev release | Workers Builds deploys every other branch as a Preview | `https://<branch>-micmesh.<subdomain>.workers.dev` |
| Local dev release | `npm run deploy:preview` | `https://<name>-micmesh.<subdomain>.workers.dev` |

Each Preview has its own Durable Object storage (the Worker reaches `Room`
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
`GET /api/ice` should return JSON with `"turn": false` when TURN is not
configured.

Start with STUN only. Some cross-network connections require TURN. Before
enabling TURN on a public release, restrict access to `/api/ice`: it currently
issues relay credentials to anyone who calls it. Set `TURN_KEY_ID` and
`TURN_KEY_API_TOKEN` as Worker secrets with
`npx cf workers secrets update <NAME> --worker micmesh`; never put them in
build variables or Git.
