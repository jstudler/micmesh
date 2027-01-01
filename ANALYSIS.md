# micmesh: analysis and decision points

Status: Phases 1–4 implemented (record and collect, align, mix, stretch), except FLAC transfer. See §6 for implementation notes per phase. Automated: Vitest unit and browser tests and Playwright end-to-end tests on Chromium (host and guests in one browser, fake mics). Not yet verified on real hardware: long takes and screen lock on iOS (D3), multiple channels and stereo on phones, transfer on Safari and Firefox, the relayed (TURN) path, alignment in real rooms (D8, D15), and the DAW project files in the actual applications. Research date: 2026-12-29. Updated: 2026-12-31.

## Terms

| Term | Meaning |
|---|---|
| **Session** | One recording session with one host and any number of guests. Has a join code. |
| **Device** | A browser taking part in a session: the host or a guest. Has a name (for example “Peter’s iPhone”) that the device or the host can change. |
| **Channel** | One audio input of a device. Every device has one by default and can add more, each using a different audio interface (built-in mic, external interface…). Choosing a specific input number of a multi-input interface is a stretch goal. |
| **Take** | One start/stop on the host. Every recording channel of every device produces one **track** per take. |

## 1. Summary

A browser-only, multi-device multitrack recorder is feasible. No surveyed open-source project covers the whole flow, so expect to build the core and reuse parts.

Confirmed decisions:

| Topic | Decision |
|---|---|
| Hosting | Public HTTPS static app plus a small signaling service. Audio goes peer-to-peer where possible. |
| Network | Same LAN and over the internet, both in the first release (D13). No local server; native apps may be looked at later |
| Use case | Talk and music, all devices in the same room. Multi-room is a stretch feature (D13) |
| Testing | Vitest and Playwright natively first; containers on the local Podman machine for Firefox, network faults and TURN. Real devices fully manual, after publishing to Cloudflare (D19) |
| UI framework | React (D11) |
| Bluetooth | No Bluetooth link between devices (D16) |
| Recording devices | iOS/iPadOS Safari, Android Chrome, desktop browsers |
| Host devices | Desktop browsers in the first release. A lite host for phones and tablets comes later (D17) |
| Cloud provider | Cloudflare: static hosting, a signaling Worker with a Durable Object, STUN and TURN (D5, D12, D13) |
| Alignment sources | Recorded audio and device timing metadata. No sync chirp (D8) |
| Channels | Record mono if the mic delivers mono, stereo if it delivers stereo (D1) |
| Design scale | 8+ devices and/or takes of 1 hour or more |
| Licensing | Permissive or weak-copyleft dependencies only (MIT, BSD, Apache, ISC, MPL) |

The five things that drive the design:

1. **Memory.** A 1 h mono track is about 690 MB once decoded to 32-bit float. Nothing may load whole takes into memory.
2. **Clock drift.** Each device samples on its own crystal. One start offset per track is not enough for long takes.
3. **iOS capture limits.** Screen lock, app switching and calls can interrupt recording.
4. **Secure context.** Microphone access requires [HTTPS](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getUserMedia).
5. **Local-first.** Recording must never depend on the connection to the host.

## 2. Corrections to the initial assumptions

### 2.1 Duration difference is not the maximum offset

It is only a bound when one recording's time window fully contains the other. If device B starts 2 s late and also stops 2 s late, both files have the same length but the offset is 2 s. With unknown start times, the offset of B against A can be anywhere in `[-len(B), +len(A)]`.

**Consequence:** the duration difference cannot limit the search. A timing estimate between devices narrows it (D8, stage 1), but the full range stays available as a fallback. This is cheap with FFT correlation on a downsampled onset envelope.

### 2.2 One offset per track is not enough

Consumer audio clocks commonly differ by tens of ppm. At 50 ppm, two tracks separate by **180 ms per hour**. Alignment must estimate offset *and* drift, then resample. It must also handle gaps (dropped buffers, interruptions).

### 2.3 Alignment needs shared sound

Transient or correlation matching works through acoustic bleed. It fails for DI or line inputs, players on headphones, or distant rooms. A manual fallback is mandatory.

## 3. Existing open source

| Project | What it offers | Licence | Use for us |
|---|---|---|---|
| [PolyMic](https://www.polymic.app/) | Product reference (native iOS) | proprietary | UX inspiration only |
| [tributary](https://github.com/Realmullens/tributary) | Local recording per guest, chunked resumable upload, needs a Node server | MIT | Study the recovery and upload design |
| [takeweave](https://github.com/martin-rosende/takeweave) | In-browser offset and drift correction for two files, gap detection | MIT | Study the algorithm. Very new, limited to 10 min files |
| [audalign](https://github.com/benfmiller/audalign), [audio-offset-finder](https://github.com/bbc/audio-offset-finder) | Alignment by fingerprint or correlation (Python) | MIT, Apache-2.0 | Algorithm reference, offline benchmark |
| [waveform-playlist](https://github.com/naomiaro/waveform-playlist) | Multitrack timeline, recording, WAV export, Tone.js | MIT | Candidate timeline UI |
| [wavesurfer.js](https://github.com/katspaugh/wavesurfer.js) | Waveform display | BSD-3 | Candidate for simple views |
| [Tone.js](https://github.com/Tonejs/Tone.js) | Web Audio framework | MIT | Optional |
| [Trystero](https://github.com/dmotz/trystero), [PeerJS](https://github.com/peers/peerjs) | WebRTC wrappers and signaling | MIT | Signaling options |
| [Mediabunny](https://github.com/Vanilagy/mediabunny) and its FLAC encoder | Streaming mux/demux and encoding | MPL-2.0 | FLAC and file writing |
| [libflacjs](https://www.npmjs.com/package/libflacjs) | FLAC in WASM/JS | MIT | FLAC alternative |
| [ableton-project-stager](https://github.com/afta8/ableton-project-stager) | Client-side `.als` generation | MIT | Stretch: Ableton export |
| [DAWproject](https://github.com/bitwig/dawproject) | Open DAW exchange format | MIT | Optional export. Ableton is not listed as supporting it |
| [openDAW](https://github.com/andremichelle/openDAW), [GridSound](https://github.com/gridsound/daw), [AudioAlign](https://github.com/protyposis/AudioAlign) | Full browser DAWs, desktop alignment tool | AGPL-3.0 | **Excluded** by the licence decision |

## 4. Decision points

Each has a recommendation. "Spike" means it must be proven on real devices before committing.

### D1. Capture method

| Option | Pros | Cons |
|---|---|---|
| **A. AudioWorklet PCM → Worker → OPFS** | Lossless, sample-exact counter, gap detection, same path on all browsers | More code |
| B. `MediaRecorder` | Simple, compressed | Codec differs by browser, encoder padding, poor gap visibility. Lossless PCM/ALAC is new in [Safari 26](https://webkit.org/blog/17333/webkit-features-in-safari-26-0/) |

**Recommendation: A.** Write small chunks with their frame index, so a crash or reload loses seconds at most.

Request `echoCancellation`, `noiseSuppression` and `autoGainControl` as `false`, then check `getSettings()` to see what was applied.

**Channels (decided):** record what the device delivers, mono or stereo. Never upmix mono to stereo.

**Spike:** which devices deliver real stereo, especially phones and external USB interfaces.

### D2. Recording format and data volume

Per device at 48 kHz, uncompressed:

| Format | Mono per hour | 8 mono devices, 1 h |
|---|---|---|
| 16-bit | 346 MB | 2.8 GB |
| 24-bit | 518 MB | 4.1 GB |
| 32-bit float | 691 MB | 5.5 GB |

Stereo doubles these numbers.

Options: (A) store and send WAV/PCM, (B) capture PCM, compress to FLAC in a worker for storage and transfer, (C) Opus (lossy, small).

**Recommendation: B, 24-bit FLAC**, with 16-bit as a setting. FLAC is lossless and typically saves a third or more, depending on material. At an assumed 5–10 MB/s of total Wi-Fi throughput, 4 GB of raw audio takes 7–14 minutes if sent after the take, so devices upload while recording (D7).

### D3. Behaviour on iOS and mobile

- Hold a [Screen Wake Lock](https://webkit.org/blog/16574/webkit-features-in-safari-18-4/) while recording (Home Screen web apps need iOS 18.4+).
- Tell users: keep the app in the foreground, enable Do Not Disturb, plug in power for long takes.
- Detect interruptions, record the gap, resume, and flag the track on the host.
- **Spike:** 90 min recording on an older iPhone, measuring drops, heat, battery and storage.

If background recording is a hard requirement, a browser app cannot meet it.

### D4. Storage and session restore

- Audio in **OPFS**, metadata in **IndexedDB** (`idb` or Dexie).
- Call `navigator.storage.persist()` and show usage and quota in the UI.
- Safari can [evict](https://webkit.org/blog/14403/updates-to-storage-policy/) data of sites without recent interaction, so the cache is not an archive. Offer "export project" (zip with audio and JSON) and re-import.
- A client deletes audio only after the host confirms it is verified and stored (D7).
- The UI lists sessions with their size and deletes them individually or all at once.
- On iOS, a Home Screen web app has separate storage from Safari. Do not ask clients to install mid-session.

**Implemented (Phase 1):** audio and its manifest both live in OPFS (`tracks/<trackId>/` for own recordings, `inbox/<trackId>/` for tracks received by the host). Each manifest is JSON next to its segments, so no IndexedDB is needed yet. The host keeps its list of takes per session in `localStorage`. Usage, quota and persistence are shown; "Keep recordings" calls `persist()`; "Clear all recordings" wipes OPFS. Confirmed tracks are kept on the device until the user deletes them.

**Recommendation for the host:** support every desktop browser (D17). Suggest Chrome or Edge for large sessions because they can export directly to a folder. Phones and tablets are first-class recorders.

### D5. Signaling, joining and connectivity

| Option | Pros | Cons |
|---|---|---|
| **A. Cloudflare Worker + Durable Object (one per room)** | Own the logic, short join codes, [free tier](https://developers.cloudflare.com/durable-objects/platform/pricing/), easy TURN later | Small backend to maintain |
| B. Trystero over public relays | No backend | Third-party reliability, less control over codes |
| C. PeerJS with its public or self-hosted server | Quick start | Public server has no guarantees |
| D. Firebase or Supabase | Managed | Heavier, vendor coupling |

**Decided: A.**

A local server on the host's laptop was considered and dropped. Browsers only allow microphone access over HTTPS (or `localhost`), so guests would need an installed certificate or would have to click through a warning.

- **Join:** the QR code encodes a link, so the phone's camera app opens it. No in-app scanner needed. A short code is the manual alternative.
- **Security:** long random secret in the link, rate-limited codes, host sees and can remove joined devices.
- **LAN pitfalls:** guest Wi-Fi with client isolation blocks peer-to-peer. Show a clear diagnostic. A personal hotspot or own router is the workaround.
- **Chrome permission:** Chrome is extending its [Local Network Access](https://developer.chrome.com/blog/local-network-access) prompt to [WebRTC](https://chromestatus.com/feature/5065884686876672). Plan UX for this prompt and verify current behaviour in a spike.
- Joining needs internet, also on a LAN. Recording already in progress does not.

### D6. Control and offline behaviour

- Host sends start and stop over a WebRTC data channel. Devices acknowledge and report state (armed, recording, level, free space).
- Every device also has a local start/stop button. A lost connection never stops a recording.
- Takes have IDs, so late or unconnected recordings can be assigned to a take afterwards. Alignment absorbs different start times.
- Connected devices also exchange clock pings, which feed alignment stage 1 (D8).
- A device that missed "start" is shown as **not recording** on the host before the band plays.

### D7. Transfer

**FLAC supports this.** A FLAC stream is a series of small frames (commonly 4,096 samples, under 0.1 s at 48 kHz) that the encoder writes as audio arrives. So devices upload **while recording**. This is not live monitoring: the host trails by seconds when the link is good.

#### Pipeline

1. Encode into **segments of about 10 s**, each a self-contained FLAC file with take ID, sequence number, start frame, timing metadata (D15) and hash. Segments join without gaps or loss.
2. Write each segment to OPFS and flush it. Only then does it enter the upload queue.
3. Send over a WebRTC data channel in small chunks, with backpressure.
4. The host stores the segment, verifies the hash, then acknowledges.
5. After stop, the last partial segment and a manifest follow. The host confirms the take is complete.

| Segment format | Verdict |
|---|---|
| **Independent FLAC file per segment** | **Recommended.** Simple resume and crash recovery, each one decodable on its own |
| Byte ranges of one long FLAC stream | Slightly smaller, but the header's length and checksum are only known at the end |

#### When the device deletes its copy

A segment may be deleted only after the host's acknowledgement. **Recommendation:** keep everything until the whole take is confirmed, then delete. If the device runs low on space, delete acknowledged segments earlier. After an early delete, the host holds the only copy.

#### Poor or no connection

Segments queue on the device and upload after reconnect. Recording is never paused or slowed. Capture has priority: throttle or suspend uploads if the audio pipeline falls behind. Keep the app in the foreground until the upload finishes, especially on iOS.

Raw 24-bit mono from 8 devices is about 1.2 MB/s, and FLAC lowers that. This is well within the assumed 5–10 MB/s of Wi-Fi throughput.

**Spike:** check that uploading during capture causes no dropped audio or excessive heat on phones.

Fallback: the device exports a file and the host imports it manually.

**Implemented (Phase 1, raw PCM, FLAC deferred):**

- Segments are raw 24-bit little-endian PCM files of about 10 s, listed with frame range, size and CRC32 in the track's manifest before they are offered for upload.
- A third data channel (`files`, reliable and ordered) carries binary frames: a small JSON header (track, file, offset, total size, CRC) and up to 16 KB of payload, sent with `bufferedAmount` backpressure.
- The guest asks the host what it holds (`have?`), sends each missing segment and waits for `got` (CRC verified and written), then sends the manifest whenever its segment count or state changed. Passes run on link open, after each closed segment, and every 5 s, so reconnects and reloads resume where they stopped.
- The host only accepts files whose manifest names the sending device and the current session, with safe names and at most 16 MB per file. A track is complete when its final manifest is present and every listed segment is stored at the right size. The guest then marks its copy confirmed.
- A take cut off by a reload or crash is closed at the last whole frame on disk (state `interrupted`) and uploaded like any other.

### D8. Alignment algorithm

Alignment runs in two stages: a rough estimate from device timing, then fine alignment from the audio itself.

#### Stage 1: latency estimate between devices

Goal: place each track roughly, before looking at the audio.

- While connected, each client exchanges timestamped pings with the host over the data channel. The samples with the shortest round trip give the offset between the two monotonic clocks. This does not rely on NTP or wall-clock time.
- The client stores, with each recording, its frame index against its monotonic clock, plus the latest clock offset. It works if the connection drops during the take.
- Repeat the exchange after a reload or sleep, and after each take when possible.

The estimate does not include each device's unknown microphone input latency, which differs between hardware and browsers. Expect an error of tens of milliseconds, possibly a few hundred. This is an assumption to measure in Phase 0.

#### Stage 2: fine alignment on peaks

Runs in a Web Worker, starting from the stage 1 position.

1. **Match:** correlate onset-strength (spectral flux) envelopes within a window around the estimate, for example ±500 ms.
2. **Refine:** GCC-PHAT or normalised correlation on full-rate audio around strong transients.
3. **Drift:** repeat in many windows across the take and fit `offset + rate × time` with outlier rejection, combined with the timing metadata (D15). Use piecewise segments where gaps exist.
4. **Fall back:** if confidence is low or stage 1 data is missing (for example, an imported file), search the full range.
5. **Correct:** resample non-destructively, in the same pass as sample rate conversion (D14).
6. **Report:** confidence per track. Low confidence is flagged for manual fixing.

Why two stages: the narrow window is faster and avoids false matches on repetitive music, such as locking onto the neighbouring beat. A track with no shared sound still lands at its stage 1 position, ready for manual fixing.

| Extra | Value |
|---|---|
| Clap prompt | Players clap at the start and end. A clear transient that is part of the recording |
| Manual nudge, drift slider, polarity invert, solo two tracks | Required fallback |

**Recommendation:** two-stage alignment. Stage 1 is a hint, never the final position. The host plays no sync chirp (decided).

Note that bleed alignment lines up *arrival of sound*, so it also removes acoustic travel time (about 3 ms per metre). The user picks the reference track.

**Do this first:** a test harness with known offset, drift, gaps and noise, plus a few real multi-phone recordings.

### D9. Mix engine and bounce

| Option | Pros | Cons |
|---|---|---|
| A. Built-in Web Audio nodes + `OfflineAudioContext` | Little code | Whole render in memory, limited compressor control, no saturator node, browser-dependent sound |
| **B. Own DSP kernel, used in AudioWorklet (preview) and Worker (bounce)** | Preview equals bounce, streaming with bounded memory, testable | Write EQ, compressor, saturator |
| C. B in Rust/C++ WASM or [Faust](https://github.com/grame-cncm/faustwasm) | Faster | Extra toolchain; check licences of Faust libraries used |

**Recommendation: B in TypeScript.** Move hot spots to WASM only if profiling demands it.

Chain per track: trim/polarity → 8-band EQ (biquads) → compressor → saturator (oversampled) → width → pan → volume, then a master bus with the same chain (EQ, compressor, saturator, width) and its fader. Model the parameters on Ableton's EQ Eight, Compressor and Saturator to simplify export later.

### D10. Export

- **Stereo mixdown:** WAV 16/24-bit, FLAC optional.
- **Multitrack:** one aligned file per track, all starting at time zero, plus `project.json`. Works in any DAW. Offer raw or processed stems.
- **Large files:** WAV is limited to 4 GB, and zips need ZIP64. Stream the output ([client-zip](https://www.npmjs.com/package/client-zip) or File System Access API).
- **Ableton (stretch):** generate `.als` (gzipped XML, undocumented) from a template saved by a real Live version. Audio and volume/pan first, effect mapping later. It will need retesting across Live versions.

### D11. Frontend stack

| Area | Recommendation | Alternatives |
|---|---|---|
| Language | TypeScript (strict) | none |
| Build | Vite, PWA service worker | |
| UI | React (decided) | |
| State | Small store (e.g. Zustand); session model kept separate from UI | |
| Worker messaging | Comlink | plain `postMessage` |
| Waveforms | Own canvas renderer with precomputed peaks | waveform-playlist, wavesurfer.js |
| QR | `qrcode` | |
| Tests | Vitest (DSP, alignment), Playwright on Chromium, Firefox and WebKit (flows), manual real-device matrix (D17, D19) | |

Why not build on waveform-playlist: it brings its own playback engine, which would compete with D9, and hour-long tracks need streaming. It is still worth a short evaluation.

Keep `capture`, `transfer`, `storage`, `align` and `dsp` as modules without UI dependencies.

### D12. Deployment

Static app and signaling Worker on Cloudflare (Pages or Workers static assets). Audio passes through Cloudflare only when a connection has to be relayed (D13).

### D13. Internet support (first release)

One connection setup covers LAN and internet: WebRTC tries the direct path first and falls back to a relay.

- **STUN** finds a direct path between networks. **TURN** relays when that fails. The Worker hands out short-lived TURN credentials to devices that joined the room.
- **Privacy:** relayed audio stays encrypted end to end (DTLS). TURN cannot read it.
- **Cost:** [Cloudflare TURN](https://developers.cloudflare.com/realtime/turn/faq/) lists a 1,000 GB free tier, then $0.05/GB. Eight relayed mono devices for 1 h are roughly 2–3 GB (estimate).
- **Upload speed:** 24-bit mono FLAC needs roughly 0.6–0.9 Mbit/s (estimate), stereo twice that. On slower links, segments queue and upload after stop.
- Show per device whether it is connected directly or relayed.

The first release assumes **one room**. Internet support covers how devices connect, for example a phone on mobile data while the host is on Wi-Fi.

#### Multi-room (stretch)

- Remote tracks usually share **no sound**, so stage 2 (D8) has nothing to match, and a clap does not help.
- The user can turn off waveform-based alignment. Tracks are then placed by stage 1 alone, using the round-trip times of the heartbeat pings, with manual nudge for fixing. There is no fine-grained alignment.
- Expect errors of tens to hundreds of milliseconds (estimate), more over the internet. Drift correction from timing metadata (D15) still works.
- The app has no live monitoring or talkback, so remote participants need a separate call tool. Using one on the recording device may disturb capture, especially on phones.

### D14. Sample rates and conversion

Devices may record at different rates (for example 48 kHz and 44.1 kHz). The minimum supported rate is **44.1 kHz**.

**Proposal:**

1. **Capture at the device's own rate.** Do not force a rate on the `AudioContext`. Store the original audio untouched.
2. **Store metadata** per recording segment: context rate, rate reported by the mic track, channel count, input device. If the input changes mid-take (for example a headset connects), close the segment and start a new one.
3. **One project rate**, chosen by the host, default 48 kHz.
4. **Convert once, on the host**, while reading: `ratio = project rate / source rate × drift correction`. Rate conversion and drift correction share one resampler pass (D15).
5. **Export** at the project rate. A 44.1 kHz export adds one conversion at the end.

| Resampler option | Notes |
|---|---|
| **libsamplerate in WASM** ([libsamplerate-js](https://www.npmjs.com/package/@alexanderolsen/libsamplerate-js), MIT wrapper around a BSD library) | Proven quality |
| Own windowed-sinc polyphase filter | No dependency, full control of fractional positions, needs careful testing |
| `OfflineAudioContext` / `decodeAudioData` | Rejected: whole file in memory, browser-dependent quality |

**Recommendation:** evaluate libsamplerate first, mainly for streaming with a slightly varying ratio.

Upsampling does not restore bandwidth, so low-rate sources are blocked rather than converted.

#### Minimum sample rate: 44.1 kHz

No single check is reliable. The browser may upsample a low-rate mic, so the context reports 48 kHz. Firefox does not support the [`sampleRate` constraint](https://developer.mozilla.org/en-US/docs/Web/API/MediaStreamTrack/getSettings). Use layers:

| When | Check | Action |
|---|---|---|
| Choosing input | Default to a built-in or wired mic, request 48 kHz as `ideal`, then pin the chosen `deviceId` | Avoids silent switching |
| Arming | Reported track or context rate below 44.1 kHz | **Block** recording |
| Arming | Device label suggests a Bluetooth headset | Warn, require the bandwidth test |
| Mic test (clap or speak) | No energy above a low cutoff (about 8 or 12 kHz), typical of upsampled audio | **Block** Bluetooth-labelled inputs, warn for others |
| During a take | `devicechange`, track ended or rate change | Keep recording, start a new segment, alert device and host |
| Host import | Declared rate below 44.1 kHz | Reject the file |

- A failed check names the cause and offers to switch to another mic.
- The bandwidth test is a heuristic. A bass or kick drum mic also has little high content, and a 32 kHz source is hard to tell from a limited mic.
- A mid-take change never stops or discards a recording. The affected segment is flagged and muted by default in the mix.
- Device labels vary by OS and language, so they are only a hint.

**Spike:** record what each browser reports for common Bluetooth headsets.

### D15. Drift detection and compensation

Devices record independently. Nothing steers their clocks during a take. The downmix corrects drift afterwards.

#### Detection from metadata

- During capture, log pairs of `(audio frame index, device monotonic time)`. Every 1,000 frames works (roughly 3 MB per hour as binary); ten per second is also plenty.
- An AudioWorklet knows the frame count but has no monotonic clock. Timestamps are taken on the main thread, so they jitter. A robust line fit over thousands of points averages this out.
- Clock pings (D8, stage 1) relate device time to host time. They are needed at least once before and once after the take. The transfer provides the "after" occasion, so a poor connection during recording does not matter.
- The host fits each device's true rate relative to the reference track. Jumps in the fit indicate dropped audio, which is filled with silence.

With ±5 ms ping error at both ends of a 1 h take, the worst case is about 3 ppm, or 10 ms per hour. That misses the 5 ms target on its own.

#### Refinement from audio

The windowed matching in D8 stage 2 measures drift much more precisely where tracks share sound.

| Situation | Drift source |
|---|---|
| Shared sound, confident match | Audio, cross-checked against metadata |
| No shared sound (line input, headphones) | Metadata |
| Sources disagree | Flag for the user |

**Spike:** the browser may clock captured audio from the *output* device and drop or insert samples to reconcile the two. Metadata would then miss the microphone's real drift. Test on each platform. Where available, [`MediaStreamTrackProcessor`](https://developer.mozilla.org/en-US/docs/Web/API/MediaStreamTrackProcessor) may give a more direct capture path, but support is limited.

#### Compensation

| Option | Effect | Verdict |
|---|---|---|
| **Continuous resampling** | Changes speed very slightly. At 50 ppm the pitch shifts by under 0.1 cent, which is inaudible | **Recommended** |
| Chop at transients and shift (like Ableton's Beats warp mode) | Keeps pitch, but causes clicks or smearing on sustained sound and sudden phase jumps between mics | Not for drift |
| Time stretching (WSOLA, phase vocoder) | Built for large tempo changes, adds artifacts | Not needed |

Chopping or inserting silence is used only for real gaps. Originals stay untouched; correction is stored as parameters and applied in preview and bounce.

#### Alternative: live network clock sync

Systems such as Audinate Dante synchronise device clocks over wired networks, typically with PTP and hardware support. A browser cannot adjust a microphone's sample clock, and Wi-Fi timing jitters. Live sync could only *measure* drift, which the method above already does. **Rejected.**

### D16. Bluetooth

**Decided: no Bluetooth link between devices.** The idea was to carry signaling and audio over Bluetooth. A browser-only app cannot: [Web Bluetooth](https://developer.mozilla.org/en-US/docs/Web/API/Web_Bluetooth_API) only connects a page to Bluetooth LE peripherals, so two browsers cannot connect to each other.

Without a shared Wi-Fi, use a phone hotspot (signaling still needs internet) or manual file export and import (D7).

#### Bluetooth microphones

These are ordinary browser inputs and need no special support. The D14 checks apply:

- A headset used as a mic usually drops to a call profile (mono, often 8–32 kHz, lossy) and is blocked. This depends on headset and OS.
- Added latency of roughly 100–300 ms makes stage 1 less accurate. Use a wider stage 2 window.
- Dropouts may be hidden by the headset and cannot then be detected.
- Listening on Bluetooth headphones is fine on the host. On a recorder, it must not switch the mic into the call profile.

### D17. Browser and platform support

There are three engines to support, not one per browser and OS:

| Engine | Where |
|---|---|
| Chromium | Chrome and Edge on macOS, Windows, Linux, Android |
| Gecko | Firefox on macOS, Windows, Linux, Android |
| WebKit | Safari on macOS; in practice every browser on iOS/iPadOS |

#### Support tiers

| Role | Chromium | Firefox | Safari macOS | iOS / Android |
|---|---|---|---|---|
| Record | Full | Full | Full | Full, app in foreground (D3) |
| Host, mix, bounce | Full | Full, with download-based export | Full, with download-based export | Lite host, after the first release |

#### Hosting on phones and tablets (decided: lite host later)

The lite host covers start/stop, collecting tracks, automatic alignment, volume, pan and stereo export. EQ, dynamics and manual alignment stay on desktop, reached by exporting the project.

The main costs are keeping the host app in the foreground, a touch layout, processing time and battery, export storage and extra testing. Tablets are easier than phones.

To avoid blocking it, the first release should:

- keep session, transfer, alignment and DSP modules independent of the desktop UI
- stream all processing and never assume a folder picker
- support project export and import between devices

#### API availability

From [MDN compatibility data](https://github.com/mdn/browser-compat-data). "Available" does not mean "behaves the same".

| Need | Chrome | Firefox | Safari / iOS |
|---|---|---|---|
| Mic capture, AudioWorklet | yes | yes | yes |
| OPFS with sync access handle (worker) | 102 (Android 109) | 111 | 15.2 |
| Persistent storage request | yes | yes | 15.2 |
| Screen Wake Lock | 84 | 126 | 16.4 (iOS 18.4) |
| `CompressionStream` (`.als` export) | 80 | 113 | 16.4 |
| WebRTC data channel | yes | yes | yes |
| Save file / folder pickers | yes (Android 132) | **no** | **no** |
| `MediaStreamTrackProcessor` | partial | **no** | 18 |
| Choose output device of an `AudioContext` | 110 (incl. Android) | **no** | **no** |

**Proposed minimum versions:** Chrome/Edge 109, Firefox 126, Safari 17, iOS 18.4.

#### What we need to do

1. **Build on the common set:** AudioWorklet, OPFS sync access handles, WebRTC, and our own DSP and resampler. Do not depend on the last three rows of the table.
2. **Feature detection**, not user-agent checks, with a readiness screen before joining or hosting.
3. **Export fallback:** render into OPFS and then download, or stream through a service worker. The first needs extra disk space for a moment. Direct-to-folder is an enhancement on Chromium.
4. **Storage:** call `persist()` before hosting. Firefox asks the user, and without permission limits a site to [10 GiB or less](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria), which is too little for large sessions.
5. **Capture differences:** check `getSettings()` for what was really applied (rate, channels, processing). Test per browser and OS.
6. **Join pitfalls:** detect private windows and in-app browsers opened from a QR scanner, and ask the user to switch. Explain local network permission prompts from the OS or browser.
7. **Transfer:** use small data channel chunks (for example 16–64 KB) so all engine pairs work together.

#### Testing

Automated Playwright runs cover all three engines for flows and DSP. They do not replace real devices, especially for iOS capture, Android audio input and cross-browser transfer. Keep a manual matrix: each engine on desktop, one older and one current iPhone, and at least two Android vendors. This is the main ongoing cost of broad support.

### D18. Microphone selection

Every device that records, guest or host, has a mic picker with a level meter. The host can also change a guest's mic remotely: the guest reports its list and the host picks one. No changes during a take.

**Listing.** `enumerateDevices()` shows names such as "MacBook Pro Microphone" or "iPhone Microphone" only after mic permission is granted. So ask for permission first, then list, and refresh on `devicechange`.

**Filtering to 44.1 kHz or more.** Rates are not always known before a mic is opened:

| Browser | Before opening the mic | Behaviour |
|---|---|---|
| Chrome, Safari 17+ | [`InputDeviceInfo.getCapabilities()`](https://developer.mozilla.org/en-US/docs/Web/API/InputDeviceInfo/getCapabilities) can report the range | Hide mics that cannot reach 44.1 kHz |
| Firefox | not available | List all, check on selection |

A listed mic still has to pass the D14 checks when selected, because reported values can reflect upsampling. A mic that fails is marked unsupported and the previous one stays active. Do not open every mic just to probe it: that can switch a headset into its call profile.

**When selection is not possible.** Some browsers, especially on iOS, may expose only the default mic or refuse the chosen `deviceId`. Then show the current mic and short, browser-specific instructions for changing it in the browser's permission settings or the OS sound settings. A remote change may also need a tap on the guest to grant permission.

### D19. Test setup

Containers can test most of the app. No real audio has to reach them: each browser gets a fake or virtual mic playing a known file.

#### Three layers

| Layer | Runs | Covers |
|---|---|---|
| 1. Unit (Vitest) | Plain Node | Alignment, drift, resampling and DSP on synthetic files with known answers |
| 2. End-to-end (Podman Compose + Playwright) | One container per device | Join, start/stop, mic selection, upload, restore, export |
| 3. Manual | Real devices, after publishing to Cloudflare | iOS, Safari, Android, Wi-Fi, real mics and clocks, heat, battery |

#### Podman machine

A Podman machine is available for testing and development. Checked on 2026-12-30:

| Property | Value |
|---|---|
| Podman | 6.2.1, machine `podman-machine-default` (applehv, ARM64) |
| Resources | 8 CPUs, 16 GiB memory, 30 GiB disk |
| Mode | Rootful |
| Compose | `podman compose`, using Docker Compose 5.8.1 as provider |

Browser images are large, so watch the disk space. How many guest containers fit is untested.

#### Feeding audio into containers

| Method | Browsers | Notes |
|---|---|---|
| Fake capture flags: `--use-fake-device-for-media-stream --use-fake-ui-for-media-stream --use-file-for-fake-audio-capture=x.wav` ([WebRTC testing](https://webrtc.org/getting-started/testing)) | Chrome, Edge, Chromium | Simplest. One file per browser instance. Add `%noloop` to the path to stop looping |
| **PulseAudio virtual mic**: null sink plus remapped source, fed with `paplay` | Chrome, Edge, Firefox | Uses the real capture path. Several named mics test D18. A 16 kHz sink tests the D14 block |
| Replace `getUserMedia` with a Web Audio stream (injected script) | All, including WebKit | Deterministic, but skips the capture path |

Firefox's built-in fake stream (`media.navigator.streams.fake`) only gives a test tone, so it needs PulseAudio for file input. **Recommendation:** fake flags for Chromium first, PulseAudio when adding Firefox.

#### Containers

```text
podman compose
  app        static app over HTTPS
  signaling  wrangler dev (local Durable Objects)
  host       browser + Xvfb + noVNC
  guest-1..n browser + fake or virtual mic
  runner     Playwright test code
```

- **Attach:** Playwright connects to a [browser server](https://playwright.dev/docs/docker) in each container, or over CDP for Chromium. noVNC lets you watch and click. Keep these ports local, as they are unauthenticated.
- **Images:** extend the Playwright image, or use [docker-selenium](https://github.com/SeleniumHQ/docker-selenium) for stock Firefox. PulseAudio is added by us. Playwright drives its own Firefox build, not the stock one.
- **Architecture:** on Apple Silicon, Chrome and Firefox have ARM64 Linux builds. [Edge does not](https://github.com/SeleniumHQ/docker-selenium#experimental-multi-arch-amd64aarch64armhf-images), so test Edge on an x86 CI runner.
- **HTTPS:** microphone access needs a secure context, so use a test certificate.
- **WebRTC:** if peers do not connect, turn off mDNS masking of local IP addresses in the test browsers.
- **Network faults:** disconnect a container or add delay and loss with `tc netem` (needs `NET_ADMIN`). This tests the local-first promise.

#### Test run settings

- Each take records for **1 minute** by default. The number of recordings and the duration of each are adjustable.
- Recorded tracks, exports and a result report are written to a local directory, so the developer can check them after the run.
- To test the relayed path (D13), add a local TURN server container and block direct traffic between peers.

#### What to assert

- Containers share one kernel clock, so **no real drift occurs**. Put offset and drift into the files instead. This tests audio-based correction only; test metadata-based correction with synthetic timestamp logs in layer 1.
- End to end, the exact start position in a fake file is unknown. Feed every device the same source and check that the exported stems **line up with each other** after alignment.
- Check that no samples are lost or repeated, using a file with a countable pattern.

WebKit on Linux is not Safari. For manual testing on the Mac, run the browsers natively to use real mics. Phones need the app over trusted HTTPS, for example a preview deployment.

#### Current setup and recommendation (2026-12-31)

Start with **Playwright running natively on the Mac**; add Podman only for what native runs cannot do.

- `npm test` runs Vitest with two projects: `unit` in Node (CRC, transfer frames, WAV, clock, alignment DSP and synthetic alignment scenarios) and `browser` in headless Chromium via Vitest browser mode (OPFS storage, recorder worker and worklet, transfer, alignment worker and render).
- `npm run test:e2e` runs Playwright on Chromium with fake media devices. Each browser context is an independent device (own storage, own peer id), so host and guests run in one browser. Playwright starts its own `vite --port 5183` (not `cf dev`, which detaches its Vite child so Playwright cannot stop it); `localhost` counts as a secure context, so no certificate is needed.
- The Playwright project `align` feeds a generated 120 s performance (irregular hits, never repeating) to Chromium as every device's mic via `--use-file-for-fake-audio-capture`. Each device opens the file at a different moment, so their tracks are shifted by a real, unknown amount.
- `npm run test:e2e:ui` opens Playwright's UI mode: watch each step, pick locators and interact with the live browser. `page.pause()` stops a test at any line; traces of failed runs open with `npx playwright show-trace`.
- Covered today: signaling (host token, relay, presence); joining by link and typed code, unknown codes; renaming and remote channel control, locked while recording; guest take uploaded and verified with a correct WAV; several channels per device; take numbering, ZIP export, delete and clear; host reload; a guest recording while the host is away; a take cut off by a guest reload being recovered; alignment of host and guest (auto, manual nudge and reset, aligned stem export lining up within 5 ms).

Podman Compose (the layout above) becomes worthwhile for: Firefox with PulseAudio virtual mics, network faults with `tc netem`, the relayed path with a local TURN server and blocked direct traffic, and CI parity. None of these is needed for the current tests.

Update (2027-01-01): the Vitest `browser` project also runs on Firefox (`BROWSERS=firefox`, a separate CI job); all storage, recorder and transfer tests pass there. Playwright's WebKit cannot open OPFS in its ephemeral contexts, so Safari stays manual. What remains unproven on real devices (long takes, storage exhaustion and eviction, page suspension, device interruption, reconnect and resume, direct versus TURN paths on each browser) is tracked as a release checklist in [docs/release-matrix.md](docs/release-matrix.md).

## 5. Proposed architecture

```mermaid
flowchart LR
  subgraph Cloud
    S[Static PWA]
    G[Signaling: session and join code]
  end
  subgraph Client[Recording device]
    C1[Mic] --> C2[AudioWorklet] --> C3[FLAC worker] --> C4[(OPFS)]
  end
  subgraph Host[Host browser]
    H1[(OPFS + IndexedDB)] --> H2[Align worker] --> H3[DSP: preview and bounce] --> H4[Export]
  end
  S -.-> Client
  S -.-> Host
  Client <-.-> G
  Host <-.-> G
  Host -- start/stop --> Client
  Client -- resumable transfer, direct or relayed --> H1
```

## 6. Phasing

| Phase | Content | Exit criterion |
|---|---|---|
| 0. Spikes | iOS/Android long capture, stereo, WebRTC on LAN and over internet (direct and relayed), drift measurement, capture clock behaviour, mixed sample rates, stage 1 estimate accuracy, alignment prototype, container test harness | Go/no-go on D1, D3, D5, D8, D13, D15 |
| 1. Record and collect | Sessions, join over LAN and internet, start/stop, multiple takes, local storage, upload while recording, restore, clear cache, raw export | A full rehearsal ends with all files on the host, over both a direct and a relayed connection |
| 2. Align | Offset and drift correction, manual fix UI, aligned stem export | Residual error under 5 ms on the test set (shared sound). Implemented, see below |
| 3. Mix | Rename, volume, pan, EQ, compressor, saturator, stereo bounce | 1 h, 8-track bounce completes without memory failure. Implemented, see below |
| 4. Stretch | Lite host on phones and tablets, Ableton export, multi-room without fine alignment (adds ability to assign mics to different rooms and only fine aligns signals in the same room) | Implemented, see below |

### Phase 2 implementation notes (2026-12-31)

- **Code:** `src/align/` holds the DSP (FFT, onset envelope, cross-correlation, GCC-PHAT, Theil–Sen and least squares, windowed-sinc resampler), the stage 1 clock model (`stage1.ts`), the aligner (`align.ts`), the OPFS reader, the renderer and a worker with a small request/progress protocol. `src/rec/AlignPanel.tsx` is the UI; `exportAlignedZip` in `src/rec/exporter.ts` renders stems through the worker into OPFS and zips them.
- **Mapping:** each track has `track seconds = a + b × reference seconds`. The UI shows it as offset in ms and drift in ppm. Results (auto and manual, polarity, include, reference, project rate) are stored per take in localStorage and removed with the take.
- **Stage 1:** a device's clock line comes from the recorder's `[frame, wall ms]` points (lower-envelope fit, since points are only ever late); the host/guest clock offset is interpolated between the clock estimates at start and stop. This gives the prior.
- **Stage 2:** onset envelopes at 200 Hz; a coarse match of up to 120 s of the reference against the whole track (the prior wins unless a far peak is clearly stronger); then windows of 4–20 s at 50 % overlap searched ±150 ms around the prediction, each refined with GCC-PHAT on 0.5 s around its strongest onset. Inliers within 4 ms are fitted; drift is only fitted over ≥ 10 s with a standard error under 5 ppm, otherwise the prior's drift is kept. Confidence is the share of agreeing windows. Warnings: far from the clock estimate, audio and clock drift disagree by > 20 ppm, few matches. Without shared sound the prior (metadata) is used.
- **Export:** windowed-sinc resampling (polyphase, 16 zero crossings) to the project rate, which also applies drift; all stems span the union of the aligned tracks, silence-padded.
- **Measured:** synthetic tests (150 s, 80 ppm drift, 44.1 vs 48 kHz, noise) align under 1 ms; the browser e2e test measures residuals under 0.001 ms between exported stems.
- **Not done:** piecewise alignment across gaps or clock jumps within a take; real-room tests with different mics and distances (the residual target still needs confirming there).

### Phases 3 and 4 implementation notes (2026-12-31)

Built together with the extra requirements from the same day, in this order:

1. **Terms and build:** “room” is now **session** everywhere (Worker routes `/api/sessions`, `Session` Durable Object with a rename migration from `Room`). The footer shows the build commit (`+` when the tree was dirty) and build time in UTC.
2. **Security:** per-browser P-256 identity; the session is bound to the host's key; sockets sign a server challenge; the data channel is authenticated by both sides signing the link's DTLS fingerprints; the QR link pins the host key (`#h=`), a typed code falls back to trust on first use plus a 6-digit safety code; the host approves new devices (approved devices come back without asking); per-IP rate limits on new sessions and joins (burst 5, then 1 per 10 s; the host is never locked out); TURN credentials only for authenticated sockets; all peer input (labels, channel commands, manifests) is validated. Details in `docs/architecture.md` §10.
3. **Join UX:** session name shown to guests, share button, code input formatting, clear messages for declined, unverified and failed hosts.
4. **Host console:** tabs (Session, Record, Align, Mix), the tab survives a reload; status bars for “no channel on”, “device wants to join”, and on guests “disconnected” and “microphone off”; list of earlier sessions on this device with resume.
5. **Channels:** mono or stereo per channel, choice of input number (In 1…N or pairs), several channels on one multichannel interface; auto-mono for stereo takes with one silent side.
6. **Reconnect:** a device that comes back during a take records the rest as a new part (same take, new track).
7. **Align view:** DAW-style timeline (lanes, ruler, zoom, drag to offset), track names, mute/solo, gain and normalize (peak −3 dBFS, applied to stems), rooms.
8. **DAW export:** the aligned ZIP contains `.als` (Ableton Live 12), `.rpp` (REAPER), `.sesx` (Audition) and `.lof` (Audacity) in a `<Take> Project/` folder (with `Ableton Project Info/`) next to `Samples/Recorded/`. From the Mix tab, **Export project** adds the mix: Live gets mixer settings plus EQ Eight, Compressor, Saturator and Utility per track and on Main; REAPER volume/pan/mute/solo/polarity/width; Audition volume/pan/mute/solo. Generated by `src/export/daw/` from `src/align/daw.ts`. *Not yet opened in the real applications;* the Ableton file follows the Live 12 schema (`MinorVersion 12.0_12300`) as far as known.
9. **Mix:** `src/mix/` – parameters and validation (`params.ts`), RBJ biquads, compressor and saturator (`biquad.ts`, `dynamics.ts`), one engine shared by the live preview (AudioWorklet, `mix.worklet.ts`) and the bounce (worker, `bounce.ts`), which streams aligned tracks from OPFS block by block and writes the stereo WAV to OPFS, so memory stays flat for long takes.
10. **Lite host and multi-room:** the host console fits a 390 px phone screen (tested); rooms group devices, each room aligned to its own reference, rooms placed by the clock estimate only (marked “Room ref · clock”).

Tests: unit tests per module (`tests/unit/`), browser tests for workers and OPFS (`tests/browser/`) and Playwright end-to-end tests for each step (`tests/e2e/`: `signaling`, `flows`, `session`, `host-ui`, `channels`, `align`, `mix`).

### UI, CI and hardening pass (2026-12-31, evening)

- **EQ editor:** drag band points (frequency and gain), wheel or pinch on a point for Q, keyboard control (1–8, arrows, PageUp/PageDown), live post-EQ spectrum of the selected track, and an EQ bypass per track (`eqOn`, old mixes load as on). `src/mix/EqEditor.tsx`, `eqmath.ts`.
- **One take:** Align and Mix open the only collected take without asking.
- **UI fixes:** cards fit their content (the 252 px minimum only applies side by side), device tags stay on one line, take actions wrap on phones, the align toolbar's selects match the console.
- **CI:** GitHub Actions for typecheck, ESLint, Vitest and Playwright; CodeQL; `npm audit` (high) and Gitleaks; Dependabot for npm and actions.
- **Hardening:** CSP, `nosniff`, `no-referrer`, Permissions-Policy and framing denial for pages (`public/_headers`, tested against the production build by the `prod` Playwright project); the API refuses cross-origin requests (stops cross-site WebSocket hijacking and session creation from other pages).
- **Help, shortcuts and tour:** `docs/user-guide.md` is the user documentation and is rendered in the app by a small Markdown renderer that builds React elements (only `https:` and in-page links). Help overlay (`?`, Help button) with sections, live shortcut list and GitHub link; shortcuts `1`–`4` (host tabs), `R` (record), `T` (tour), ignored while typing or with modifiers; guided tours for host (9 steps, switching tabs as needed) and guest (5 steps). `src/help/`, tests in `tests/unit/help.test.ts` and `tests/e2e/help.spec.ts`.

## 7. Main risks

| Risk | Impact | Mitigation |
|---|---|---|
| iOS interrupts or drops recording | Lost take | Spike first, wake lock, gap detection, clear warnings |
| Alignment fails on weak bleed or repetitive material | Manual work | Confidence score, clap prompt, manual tools |
| Storage full or evicted | Lost data | Quota check before record, persist, project export |
| Long transfers | Frustration | Upload while recording, FLAC, resume, progress |
| Network blocks peer-to-peer | Cannot join or transfer | TURN relay, diagnostics, hotspot advice, manual file import |
| Multi-room tracks share no sound (stretch) | Coarse alignment only | Stage 1 estimate, nudge tools |
| TURN abuse or cost | Unexpected bill | Short-lived credentials for joined devices only, rate limits, usage alerts |
| Browser updates change behaviour | Regressions | Device test matrix per release |

## 8. Open questions for the next phase

None at the moment. Answers so far are recorded in the decisions table (§1). Device and duration limits will be found by manual testing on real devices (D19).
