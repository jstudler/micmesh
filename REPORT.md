# Security, stability, and UI assessment

**Reviewed:** 2026-12-31  
**Scope:** Current working-tree source, configuration, documentation, and test definitions. This is a static review; no tests, deployment checks, real-device tests, or accessibility scanner were run. The repository already had extensive unrelated worktree changes; this report is the only file added for this task.

## Status (2027-01-01)

Seven of the ten findings are fixed. Each has regression tests, and the suites were run: typecheck, ESLint (0 errors), Vitest 165/165 (unit, plus browser tests on Chromium; the browser tests also pass on Firefox), and Playwright 38/38. Three findings remain open: short-write verification, keyboard navigation for the tabs, and the 360 px minimum width. Each finding below starts with **Fixed** or **Open**.

## Executive summary

Micmesh has a thoughtful security model and good local-first recording architecture: device keys authenticate signaling, links prove their DTLS fingerprints, QR invites pin the host, guests require host approval, peer data is parsed, and transfer is chunked with backpressure and checksums. Production headers and focused unit/e2e coverage are also present.

No clear unauthenticated path to read recordings or impersonate a pinned host was found. The main residual risks are resource exhaustion by connected or admitted peers, an Origin check that ignores URL scheme, and storage failures that can be mistaken for success. The primary product risk is unverified operation on real mobile devices and non-Chromium browsers—especially for long captures, storage pressure, and reconnects. UI is polished and task-oriented, but has a few accuracy and keyboard-accessibility gaps.

## Findings

### Security

1. **Medium — Origin validation compares hosts, not origins.** [`crossOrigin`](./worker/index.ts) compares `URL.host`, which excludes the scheme. A request from `http://micmesh.app` is therefore treated as same-origin with `https://micmesh.app` (when the authority is otherwise equal), despite those being distinct browser origins. This weakens the stated cross-site request/WebSocket defense. Compare normalized `URL.origin` values and test scheme, host, and port mismatches.

   **Fixed.** [`worker/origin.ts`](./worker/origin.ts) requires the same host and port, an `http:` or `https:` scheme, and refuses an `http` page reaching the `https` site (the downgrade above). An `https` page reaching an `http` request URL is allowed: that is TLS ending in front of the Worker, as with `npm run dev:lan`, whose dev server hands WebSocket upgrades to the Worker as plain `http`. (A first version compared full `URL.origin` values and so refused every socket under `dev:lan`; hosts showed “Signaling · Reconnecting”.) A missing `Origin` (non-browser clients) is allowed; `null` and malformed values are refused. Tests: `tests/unit/hardening.test.ts` (downgrade, host, port, TLS proxy, `null`, malformed) and `tests/e2e/signaling.spec.ts` "the origin check compares port and scheme, and allows https pages behind a TLS proxy".

2. **Medium — Signaling and authenticated connections have limited resource controls.** [`Session.webSocketMessage`](./worker/index.ts) caps each text message at 64 KiB and restricts guests to signaling the host, but forwards opaque signaling payloads without shape validation or per-socket rate/aggregate limits. Malformed `data` can reach [`PeerLink.handleSignal`](./src/net/peer.ts), where the typed input is assumed to be an object; malformed values may throw/reject before host approval. The 20-second unauthenticated-socket timeout is only checked when another socket connects, so an idle unauthenticated socket is not actively closed on schedule. An attacker with many source IPs, or an authenticated guest, can still impose connection/message-processing load. Validate signaling messages at the Worker and client, handle rejected signal processing, and add bounded connection counts, active timeout cleanup, and message-rate/payload limits.

   **Fixed.**
   - **Signal shape.** [`parseSignal`](./shared/protocol.ts) accepts only exact shapes and returns a clean copy:
     - a link id (`[A-Za-z0-9-]{1,64}`);
     - an offer or answer with SDP up to 32 KiB;
     - candidate fields with length and range limits;
     - or `{restart:true}`.

     The Worker relays only parsed signals; the client ([`signaling.ts`](./src/net/signaling.ts)) checks again on receipt.
   - **Signal handling.** [`PeerLink.handleSignal`](./src/net/peer.ts) never rejects; it guards non-objects and returns `false` for a signal it could not apply.
   - **Connection bounds.** Each session allows 48 sockets, at most 16 of them unauthenticated. A guest over the limit gets `session-full` (which the client retries). The host always gets in, closing the oldest unauthenticated socket instead.
   - **Active timeout.** A Durable Object alarm closes sockets that haven't answered their challenge 20 s after they connected, even if nobody else connects. The same alarm handles session expiry.
   - **Message rate.** Each socket has a message budget: a guest gets a burst of 120, then 20/s; the host gets 5x. Over budget, the socket receives `rate-limited` and is closed. The 64 KiB message cap stays.

   Tests:
   - `tests/unit/hardening.test.ts`: `parseSignal`, valid and malformed cases.
   - `tests/e2e/signaling.spec.ts`: malformed signals dropped and only known fields forwarded; a flood closes the socket; 16 pending sockets turn the next guest away while the host still gets in; a silent socket is closed on time.

   Remaining: budgets are in memory, so they reset if the session hibernates. Many source IPs can still open many sessions; the per-IP limits only slow this down.

3. **Medium — An accepted guest can consume unbounded host storage.** [`Receiver`](./src/transfer/receiver.ts) checks sender/session identity and [`FileAssembler`](./src/transfer/frames.ts) caps one file at 16 MiB, but there is no cumulative per-device/session byte, track, or segment limit. [`manifestProblem`](./src/transfer/manifest.ts) validates basic segment consistency, not maximum duration/count or all metadata sizes. A hostile or compromised approved guest can submit many validly framed tracks/manifests and exhaust OPFS or host memory. Enforce aggregate quotas and stricter manifest bounds before writing/indexing.

   **Fixed.**
   - **Manifest bounds.** [`manifestProblem`](./src/transfer/manifest.ts) now caps a manifest at:
     - 17,280 segments (48 h of 10 s segments), whatever their length;
     - 16 MiB per segment;
     - 256 characters per text field (1,024 for the user agent);
     - 200,000 timing points and 10,000 marks.
   - **Receiver limits.** Before writing a file, [`Receiver`](./src/transfer/receiver.ts) enforces, per device and session:
     - at most 256 tracks;
     - at most 34,560 segments over all its tracks (the larger of declared and stored segments per track), so many tiny or empty segments can't flood the index within the byte limit; checked even when a rewritten manifest adds no bytes;
     - only segment files that belong to the track: numbered below 17,280, and within the segment list once the manifest is finished;
     - at most 16 GiB in total;
     - at most 64 MiB of files queued for writing.
   - **Bounded index.** Together these limit what the host keeps in memory per device: at most 256 manifests of at most 17,280 segments each, and at most 34,560 segment entries in total.
   - **Free-space reserve.** Guest files never use the last max(512 MiB, 5 %) of the site's storage estimate. The estimate is cached for 5 s, and bytes written since then are added to it.
   - **Rejections.** A refused file gets a `got … ok:false` reply with the reason, for example "Host storage is full.", which the guest shows. The recording stays on the guest.

   Tests:
   - `tests/unit/hardening.test.ts`: manifest bounds; older manifests without timing or marks are still accepted.
   - `tests/browser/transfer.test.ts`, "host storage limits": track cap, device segment cap, segment files outside the track (past a finished manifest, past the 17,280 cap), byte cap, free-space reserve.

### Stability and data integrity

1. **Medium — Storage cleanup can report success after partial failure.** [`removePath` and `clearAll`](./src/store/opfs.ts) suppress removal errors; the UI then refreshes without showing an error ([`StoragePanel`](./src/rec/StoragePanel.tsx)). This can leave recordings behind after a user believes they were deleted, and can make privacy-sensitive cleanup unreliable. Propagate failures and show a clear partial/failed-cleanup state.

   **Fixed.**
   - [`removePath`](./src/store/opfs.ts) ignores only "not found".
   - `clearAll` tries every entry, then throws a `CleanupError` listing what remains. The Storage panel shows it as "Cleanup incomplete: …".
   - Deleting a take keeps going past a failed track, refreshes the list, and reports the failure on the Record tab ([`useRecorder.remove`](./src/rec/useRecorder.ts)) or the host console ([`HostPage`](./src/pages/HostPage.tsx)). A take whose files are not all deleted stays listed.

   Test: `tests/browser/storage.test.ts`, "finishes a cleanup and reports what it could not delete".

2. **Medium — Some storage and worker failures can appear as missing data or hang indefinitely.** [`directory`/`readFile`](./src/store/opfs.ts) convert all access errors to `undefined`, and [`Receiver` startup](./src/transfer/receiver.ts) suppresses index-load failure. Separately, [`writer.ts`](./src/store/writer.ts) has no worker `error`/`messageerror` handling to reject outstanding writes. Quota, permission, or worker failure can therefore look like an empty collection or leave an upload/export awaiting a response. Preserve error context, surface load failures, and reject pending operations when the worker fails.

   **Fixed.**
   - **Storage reads.** [`directory`/`readFile`](./src/store/opfs.ts) return `undefined` only for `NotFoundError` or `TypeMismatchError`, and rethrow everything else.
   - **Manifest reads.** [`readManifest`](./src/rec/recorder.ts) still treats a manifest that stays unparseable as damaged, but rethrows storage errors.
   - **Inbox.** The `Receiver` keeps a `loadError`; the host shows it above the collected takes.
   - **Writer.** [`writer.ts`](./src/store/writer.ts) handles `error` and `messageerror`: it rejects every pending write, terminates the worker, and starts a fresh one on the next write.

   Tests:
   - `tests/browser/storage.test.ts`: errors are reported instead of treated as missing; a crashing writer rejects pending writes and then recovers.
   - `tests/browser/transfer.test.ts`: an unreadable inbox is reported.

3. **Low–medium — Writes do not consistently verify full byte counts.** [`recorder.worker.ts`](./src/rec/recorder.worker.ts) accounts for returned segment-write bytes but increments frame counts using the full input; [`writer.worker.ts`](./src/store/writer.worker.ts) ignores the returned write count entirely. Since synchronous OPFS writes report bytes written, verify exact lengths (including manifests) and fail the track/file on a short write rather than marking it stored.

   **Open.** Not in scope of this round.

4. **Validation gap — Capture and DSP reliability is not established across the support matrix.** The configured browser and end-to-end suites use Chromium ([`vitest.config.ts`](./vitest.config.ts), [`playwright.config.ts`](./playwright.config.ts)); the analysis/documentation itself lists long mobile capture, Safari/Firefox transfer, TURN, and real-room alignment as unverified. The test setup is strong for deterministic regressions, but does not prove the advertised real-device behavior. Prioritize a release matrix for long takes, storage exhaustion/eviction, page suspension, device interruption, reconnect/resume, and direct plus TURN paths.

   **Addressed as far as automation allows.**
   - **Release matrix.** [`docs/release-matrix.md`](./docs/release-matrix.md) defines:
     - the platforms;
     - what each automated test covers, and on which engines;
     - 16 manual checks with steps and pass criteria: long takes, page suspension, device interruption, reconnect and resume, TURN versus direct, guest and host storage exhaustion, eviction, real-room alignment, Safari and Firefox transfer;
     - a results log per release.
   - **Firefox.** The Vitest browser project runs on Firefox too (`BROWSERS=firefox`, its own CI job), and all storage, recorder and transfer tests pass there.
   - **Still unproven.** Playwright's WebKit cannot open OPFS in its ephemeral contexts, so Safari stays manual, as do real devices, page suspension, real storage exhaustion and TURN. The matrix has to be run on the published site before claiming broad capture reliability.

## UI, usability, and accessibility

- **Strengths:** The host separates Session/Record/Align/Mix workflows, surfaces blockers and connection states, keeps capture local-first, gives guests explicit trust/approval status, and exposes upload/completion state. Recording controls are prominent; destructive deletion is confirmed; device/channel controls are labeled, and responsive styles support narrow layouts.
- **Medium — Storage quota wording is inaccurate.** [`storageInfo`](./src/store/opfs.ts) reports the browser’s total `quota`, but [`StoragePanel`](./src/rec/StoragePanel.tsx) labels it “available.” Show quota as a limit and calculate remaining capacity (`quota - usage`) where both values exist; label it as an estimate.
  **Fixed.** [`storageSummary`](./src/store/opfs.ts) reads "About X used · about Y left of a Z limit"; a tooltip explains that the limit is not free disk space. The user guide is updated too. Tests: `tests/unit/hardening.test.ts` and `tests/e2e/flows.spec.ts`.
- **Medium — The host tablist lacks expected keyboard-tab behavior.** The tabs in [`HostPage`](./src/pages/HostPage.tsx) use `role="tab"` and `role="tablist"` but do not implement arrow-key navigation or roving `tabIndex`. Implement the ARIA tabs keyboard pattern (or use simpler navigation semantics) and verify focus/selection with keyboard and assistive technology. **Open.**
- **Low — Very narrow viewports can require horizontal scrolling.** [`styles.css`](./src/styles.css) sets `body { min-width: 360px; }`; devices/viewports below that width will overflow. Confirm whether sub-360px support is intended and either remove the floor or provide a deliberate compact layout. **Open.**
- **Assessment limit:** No contrast, screen-reader, touch-target, or axe/WCAG audit was performed. The source has useful labels, status/alert roles, and visible focus styles, but these do not substitute for interaction-level accessibility testing.

## Recommended order

1. ~~Compare full origins and add same-host/different-scheme regression coverage.~~ Done.
2. ~~Bound signaling connections/messages and inbound per-device storage; validate manifests before allocation.~~ Done.
3. ~~Make storage cleanup, indexing, and worker failures explicit;~~ Done. Still to do: verify every persisted byte count.
4. ~~Correct quota wording;~~ Done. Still to do: complete keyboard navigation for tabs.
5. Run the cross-browser and real-device release matrix ([`docs/release-matrix.md`](./docs/release-matrix.md)) before claiming broad capture reliability. The checklist exists; the manual runs are still to do.
