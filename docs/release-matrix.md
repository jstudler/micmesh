# Release matrix

The automated tests (see the [README](../README.md#tests)) prove the logic:
storage, the recorder worker, upload and resume, signaling, alignment and the
mix, on headless Chromium, with the storage and transfer tests also on
Firefox. They do **not** prove that capture holds up on real devices: real
microphones and clocks, long takes, Safari and iOS, phones that suspend
pages, nearly full disks, and relayed (TURN) connections.

Before a release, run the manual rows below on the published site and record
the result in the table at the end. A row is **required** for a release; the
others are checked when the related code changed.

## Platforms

| Id | Browser | Device | Role |
| --- | --- | --- | --- |
| P1 | Chrome (current) | macOS or Windows laptop | Host and guest |
| P2 | Safari (current) | macOS | Host and guest |
| P3 | Firefox (current) | macOS, Windows or Linux | Host and guest |
| P4 | Safari | iPhone (current iOS) | Guest (lite host) |
| P5 | Chrome | Android phone | Guest (lite host) |

## Automated coverage

| Area | Test | Engines |
| --- | --- | --- |
| OPFS read/write, error reporting, partial cleanup, writer crash | `tests/browser/storage.test.ts` | Chromium, Firefox |
| Recorder worker: segments, checksums, crash recovery | `tests/browser/storage.test.ts` | Chromium, Firefox |
| Upload, resume after a dropped link, corrupt segment, foreign tracks | `tests/browser/transfer.test.ts` | Chromium, Firefox |
| Host storage limits (tracks, bytes, free-space reserve), unreadable inbox | `tests/browser/transfer.test.ts` | Chromium, Firefox |
| Guest reload mid-take, host away and back, host reload | `tests/e2e/flows.spec.ts`, `session.spec.ts`, `host-ui.spec.ts` | Chromium |
| Signaling: keys, relay, origin, malformed signals, floods, socket bounds, challenge timeout | `tests/e2e/signaling.spec.ts`, `limits.spec.ts` | Chromium |
| Alignment within 5 ms on a generated performance | `tests/e2e/align.spec.ts` | Chromium (fake mic) |
| Production build under the Content Security Policy | `tests/e2e/prod.spec.ts` | Chromium |

Not automated: Safari and WebKit (Playwright's WebKit cannot open OPFS),
real microphones, page suspension, real storage exhaustion, TURN.

## Manual checks

Unless noted, use a session with the host on P1 and one guest on the platform
under test. "Verify" means: the take is collected (green), the WAV plays
without gaps or clicks, and its length matches the wall-clock time within 1 s.

| Id | Required | Scenario | Platforms | Steps | Pass when |
| --- | --- | --- | --- | --- | --- |
| M1 | yes | Short take, direct path | all | Join on the same Wi-Fi, record 2 min, stop | Verified on the host |
| M2 | yes | Long take | P1, P4, P5 | Record 60 min with the screen on (wake lock), then stop | Verified; no `gaps` in the manifest; device stayed cool enough to hold |
| M3 | yes | Page suspension | P4, P5 | During a take, lock the phone for 1 min, then switch apps for 1 min | Recording either continued or resumed as a new part; the host shows the parts; nothing lost before the interruption |
| M4 | yes | Device interruption | P1, P4 | Unplug a USB interface (P1) or take a phone call (P4) mid-take, then restore | Track marked "mic lost" / "mic back"; audio before and after is kept |
| M5 | yes | Reconnect and resume | P1, P4 | Turn Wi-Fi off on the guest for 2 min mid-take, then on | Guest keeps recording; upload resumes without resending held segments; verified |
| M6 | yes | Relayed path (TURN) | P1 host, P4 guest on mobile data | Configure TURN, block UDP on the host network (or use a strict NAT), record 5 min | Link shows "Relayed · TURN"; verified |
| M7 | | Direct path over the internet | P1 host, P5 guest on mobile data | No TURN, record 5 min | Link shows "Direct · Internet" or fails with a clear message |
| M8 | yes | Guest storage nearly full | P4 or P5 | Fill the phone until less than 1 GB is free, record until it runs out | Recording stops with a storage message; what was written is kept and uploads |
| M9 | | Host storage nearly full | P1 | Use a browser profile with a small quota (or a nearly full disk), collect a long guest take | Guest shows "Host storage is full."; its recording stays on the guest; collection continues after freeing space |
| M10 | yes | Eviction | P2, P4 | Record, choose **Keep recordings**, then check that Storage says "Protected"; on iOS, close and reopen after a day | Recordings are still there |
| M11 | | Clear all while another tab is open | P1 | Open two host tabs, clear in one | Either everything is deleted, or an error lists what remains |
| M12 | yes | Alignment in a real room | P1, P4, P5 | Three devices around a band or a clap track, 5 min, then Align | Auto alignment within 5 ms by ear (no flamming on transients); manual nudge works |
| M13 | | Mixed sample rates | P1 with a 96 kHz interface, P4 at 48 kHz | Record, align, export stems | Stems line up; export at the host's rate |
| M14 | | Lite host on a phone | P4 as host, P5 as guest | Record 5 min, collect, export ZIP | Verified; export downloads |
| M15 | yes | Safari transfer | P2 host, P4 guest | Record 10 min, collect | Verified |
| M16 | yes | Firefox transfer | P3 host, P5 guest | Record 10 min, collect | Verified |

## Results

Copy this table per release.

| Release | Date | Rows run | Failures (row: note) | Tester |
| --- | --- | --- | --- | --- |
| | | | | |
