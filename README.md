# Micmesh

Browser-based, multi-device recording. The current build covers: create or join
a session (QR code, link or code), a direct WebRTC link between host and
guests, a mic check, and synchronized Record/Stop. Every device records locally
to a WAV file in browser storage. Uploading guest takes to the host, alignment
and mixing are not implemented yet.

## Run locally

```sh
npm ci
npm run dev
```

This starts Vite (the app) and `wrangler dev` (the signaling Worker on
127.0.0.1:8787; Vite proxies `/api` to it). Open the localhost URL printed by
Vite.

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
5. On the phone, tap **Allow microphone access**. The mic must be on before the
   host starts recording.
6. On the host, press **Record**, then **Stop**. Each device lists its takes
   with a **WAV ↓** download.

Live reload may not work on iOS with the self-signed certificate; reload the
page manually. This is for development only.

## TURN (optional)

Without TURN only STUN is used, which is fine on a LAN. To test across networks,
create `.dev.vars` with a Cloudflare Realtime TURN key:

```sh
TURN_KEY_ID=...
TURN_KEY_API_TOKEN=...
```

## Release on Cloudflare

Cloudflare Pages serves the app. Its Pages Function forwards `/api/*`, including
WebSocket upgrades, to the `micmesh-signaling` Worker through a service binding.
The Worker and Pages project must be in the same Cloudflare account. The Worker
does not need a public URL.

### 1. Verify and push

Use Node.js 22 or newer.

```sh
npm ci
npm run build
npm run deploy:worker -- --dry-run
git push -u origin main
```

### 2. Deploy the signaling Worker

```sh
npx wrangler login
npx wrangler whoami
npm run deploy:worker
```

Run the Worker deploy command again whenever the backend changes; a Pages build
does not deploy it.

### 3. Connect Cloudflare Pages to GitHub

In **Workers & Pages → Create application → Pages**, import
[`jstudler/micmesh`](https://github.com/jstudler/micmesh) and use these settings:

| Setting | Value |
| --- | --- |
| Project name | `micmesh` |
| Production branch | `main` |
| Root directory | Repository root |
| Build command | `npm run build` |
| Build output directory | `dist` |
| Build image | V3 (Node.js 22) |

Deploy after the Worker is live. The service binding is declared in
[`wrangler.jsonc`](./wrangler.jsonc). Disable automatic preview deployments in
the Pages branch settings unless you want preview builds to use the production
signaling Worker.

### 4. Smoke-test the release

Open `/host` directly on the Pages HTTPS URL. Create a session on a desktop,
join from a phone on the same Wi-Fi, then record, stop, and download a WAV from
both devices. `GET /api/ice` on the Pages URL should return JSON with
`"turn": false` when TURN is not configured.

Start with STUN only. Some cross-network connections require TURN. Before
enabling TURN on a public release, restrict access to `/api/ice`: it currently
issues relay credentials to anyone who calls it. Set `TURN_KEY_ID` and
`TURN_KEY_API_TOKEN` as Worker secrets using
`npx wrangler secret put <NAME> --config wrangler.signaling.jsonc`; never put
them in Pages build variables or Git.
