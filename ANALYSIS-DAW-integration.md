# micmesh: DAW integration analysis

Status: analysis, nothing implemented. Research date: 2027-01-01. Builds on [ANALYSIS.md](./ANALYSIS.md) (D8 alignment, D10 export, D15 drift) and the existing offline export in `src/export/daw/` (`.als`, `.rpp`, `.sesx`, `.lof` inside the aligned ZIP).

## Goal

Record a session in Ableton Live or REAPER while micmesh devices (phones, laptops) record at the same time. Shortly after the take stops, the micmesh tracks appear **in the DAW timeline at the right position**, aligned. Mixing happens in the DAW. Ableton is the main target; REAPER should come almost for free.

## Requirements (from the Q&A)

| Topic | Answer |
|---|---|
| Timeline | **Micmesh is the timeline master** (`standalone`). Micmesh aligns its tracks to each other as today and defines the take's time and length. The DAW only receives the finished, aligned take as one block at a drop point. Locking to the DAW clock or DAW audio is an optional mode, not the default (I2) |
| Transport | **Either side** can start and stop; the other follows |
| Delivery | (A) clips placed in the open set/project, or (B) a plugin that plays the aligned audio in sync, with files outside the session. Compare both. A variant of B with a **hard delay margin** (data arriving later than the margin is lost) is in scope |
| Latency | Audio in the DAW **seconds after the take stops**. No low-latency live monitoring |
| Ableton API | [Extensions SDK](https://www.ableton.com/en/live/extensions/), LOM and Max for Live are all acceptable |
| Installs | VST3/AU plugin, Max for Live device, Remote Script / ReaScript or REAPER extension |
| Platforms | macOS and Windows; Live 12 Suite (Max for Live available); Live 12 only |
| Host location | Same computer as the DAW. **Preferably the host runs inside the plugin**, which covers everything except mixing |
| Warping | Discuss (see I8) |

## Terms

| Term | Meaning |
|---|---|
| **DAW time** | Position in the DAW project: samples or seconds (REAPER), beats (Ableton arrangement) |
| **Host clock** | The monotonic clock of the micmesh host (today `performance.now()` in the host browser). Stage 1 maps every device to it (`src/align/stage1.ts`) |
| **DAW clock** | The sample clock of the DAW's audio interface. It drifts against the host clock like any other crystal (D15) |
| **Micmesh take timeline** | The aligned take as micmesh renders it today: time 0 = start of the union of all aligned tracks, running on the micmesh reference track's clock. This is the master timeline |
| **Drop point** | The single DAW position where the whole micmesh take block is placed. It only says *where* the block goes, not how anything inside it is timed |
| **Record pass** | One stretch of DAW recording without a jump of the playhead. A DAW take in loop recording has several passes |
| **Bridge** | The local channel between micmesh and the DAW-side component(s) |
| **DAW mode** | The micmesh host UI when it runs inside or next to a DAW: Session, Record and Align, no Mix tab |

## 1. Summary

Recommended:

1. **One VST3 plugin, "Micmesh Host"**, for both DAWs (plus AU later for Logic). It runs the existing micmesh host web app in an embedded web view (WKWebView on macOS, WebView2 on Windows). The web view lives for the whole process, not just while the editor window is open. The plugin watches the DAW transport (for start/stop and the drop point) and writes the aligned stems as WAV files. The host app does not need to be rewritten.
2. **REAPER:** the plugin does everything itself. REAPER gives VST3 plugins its full extension API (`IReaperHostApplication::getReaperApi`): create tracks, insert media items at exact positions, start and stop recording. **One component, no helper.**
3. **Ableton Live:** a VST3 plugin cannot create clips or drive Live's transport, so Live needs a small helper next to the plugin:
   - **Max for Live device "Micmesh Link" (recommended now).** The LOM `Track.create_audio_clip(file_path, position)` places arrangement clips; `Song` observers and `start_playing` / `record_mode` give transport in both directions. It is stable and works in Live 12 Suite.
   - **Ableton Extension (later or in parallel).** Official TypeScript API: `importIntoProject`, `AudioTrack.createAudioClip({ filePath, startTime, isWarped })` and take lanes. It still lacks transport state and control, and it is Suite beta only (12.4.5+). Switch to it once it can start and stop Live and has left beta.
4. **Delivery A (clips in the arrangement)** is the main path. **Delivery B (streaming playback plugin)** is the generic fallback for DAWs without a usable API. The hard-margin live variant (C) is not recommended (I4).
5. **Micmesh is the timeline master (default).** Micmesh aligns its tracks by audio and renders the take on its own timeline, exactly as the ZIP export does today. The DAW receives that take as one block, dropped at a single position: by default the DAW song position at the moment the micmesh take started, read once from the transport. Nothing inside the block is timed by the DAW clock. Two **optional** modes lock the take to the DAW instead, for sessions where micmesh tracks must sit sample-tight against mics the DAW records itself: **Lock to DAW clock** (per-block clock log, drift corrected to the DAW's audio clock, a few ms plus I/O latency) and **Lock to DAW audio** (the plugin sends its track's audio to micmesh as a reference, sub-ms). Both are switches, compared in I2.

```mermaid
flowchart LR
  subgraph Phones[Recording devices]
    P1[Guest browser] 
    P2[Guest browser]
  end
  subgraph DAWPC[DAW computer]
    subgraph DAW[Ableton Live / REAPER]
      subgraph VST[Micmesh Host VST3]
        WV[Web view: micmesh host app, DAW mode]
        N[Native: transport probe, clocks, WAV writer, bridge]
        WV <-- message bridge --> N
      end
      M4L[Micmesh Link M4L device / Extension] 
      API[REAPER API]
    end
    FS[(Project folder: Samples/Recorded)]
  end
  Cloud[Signaling + TURN] -.-> WV
  P1 -- WebRTC --> WV
  P2 -- WebRTC --> WV
  N -- WAV --> FS
  N -- loopback WS: place clips, transport --> M4L
  N -- direct calls --> API
```

## 2. What the DAWs offer

### 2.1 Plugin formats

| Format | Transport and time data | Can change the project? | Notes |
|---|---|---|---|
| **VST3** | `ProcessContext`: `projectTimeSamples`, `projectTimeMusic` (quarter notes), `tempo`, `timeSig*`, `kPlaying` / `kRecording` / `kCycleActive`, `continousTimeSamples`, `systemTime` (ns), each optional via flags | No (only in REAPER, see below) | Live and REAPER on both platforms. SDK under MIT since 3.8 |
| AU | `HostCallback` beat/tempo/transport state | No | macOS only; needed for Logic, not for Live or REAPER |
| CLAP | `clap_event_transport` | No (no standard extension) | REAPER, Bitwig; not Live |
| ARA 2 | Plugin reads and edits host audio | No, it cannot add new audio | Wrong direction for this use case |

No plugin standard lets a plugin start the DAW transport, create tracks or add clips. That always needs a DAW-specific API.

### 2.2 Ableton Live 12

| Vehicle | Create arrangement audio clips | Transport read | Transport control | Editions | Stability | Language |
|---|---|---|---|---|---|---|
| **Extensions SDK** (12.4.5+ beta) | `AudioTrack.createAudioClip({ filePath, startTime /*beats*/, isWarped })`, `TakeLane.createAudioClip`, `Song.createAudioTrack`, `resources.importIntoProject` | **No** (`Song` has tempo, time signature; no play/record state, no song position, no observers) | **No** | Suite only, beta | Official, documented, versioned (`initialize(ctx, "1.0.0")`) | TypeScript/Node (persistent Extension Host process, can bind a loopback server, FS sandbox limited to its own storage/temp; the host can import outside files on its behalf) |
| **Max for Live / LOM** | `Track.create_audio_clip(file_path, position)`, `Track.create_take_lane`, `Song.create_audio_track` | `is_playing`, `record_mode`, `current_song_time`, `tempo` (all observable) | `start_playing`, `stop_playing`, `record_mode`, `current_song_time` (set) | Suite, or Standard + M4L | Stable, official LOM | Max patch + `js`/`v8` + `node.script` (Node: sockets, file IO) |
| **Remote Script** | Same LOM in Python | Same, with listeners | Same | All editions | Unofficial (`_Framework`), can break between versions, user must select it as a control surface | Python |
| **`.als` file** (today) | Whole new set only | – | – | All | Undocumented format | Existing `src/export/daw/ableton.ts` |

Limits seen in both LOM and Extensions: positions are in beats, `create_audio_clip` fails on a frozen track or on a track that is being recorded into, and arrangement positions are limited to `[0, 1576800]` beats.

### 2.3 REAPER

| Vehicle | Notes |
|---|---|
| **VST3 with `IReaperHostApplication`** (REAPER 5.02+) | `getReaperApi("InsertMedia")`, `AddMediaItemToTrack`, `PCM_Source_CreateFromFile`, `SetMediaItemInfo_Value(item,"D_POSITION",…)`, `InsertTrackAtIndex`, `GetSetMediaTrackInfo_String(…"P_EXT:…")`, `GetProjectPath`, `CSurf_OnRecord`, `TimeMap2_timeToBeats`, `Undo_BeginBlock2`/`EndBlock2`. `getReaperParent` gives the plugin's own track and project. **The plugin is the whole integration.** |
| ReaScript (Lua) / extension (C++) | Same API; only needed without the plugin |
| `.rpp` file (today) | Whole new project only (`src/export/daw/reaper.ts`) |

API calls must run on the main thread, never in the audio callback.

## 3. Decision points

### I1. Where the micmesh host runs

| Option | Pros | Cons |
|---|---|---|
| H1. Host stays in a browser tab; plugin/helper exposes a loopback bridge (`ws://127.0.0.1:port`) | Almost no UI work; Chromium, the only tested engine | Two windows; a public HTTPS page reaching loopback triggers Chrome's *Local Network Access* permission prompt, and Safari's mixed-content rules need a spike; closing the tab ends the session |
| **H2. Host app in a web view inside the VST3** | One thing to install and open; lives with the DAW project; transport and files are local calls through the bridge | WKWebView = Safari engine on macOS (WebRTC, OPFS, AudioWorklet, Workers must be verified); the web view must outlive the editor window; plugin is in-process with the DAW |
| H3. Native host (C++ WebRTC via libdatachannel, port align/mix to C++) | No web engine | Rewrites signaling, trust, transfer and alignment; two implementations forever |
| H4. Companion app (Electron/Tauri) + thin plugin | Electron = same Chromium as tests; independent lifetime | Extra app (not in the accepted install list); user must start it |
| H5. Host in Max `jweb` (CEF) inside the M4L device | No native code for Live | Live only; WebRTC/OPFS in `jweb` unknown; does not help REAPER |

**Recommendation: H2, built via H1.** Phase 1 ships the bridge protocol with the host in a browser tab, which is also the fallback. Phase 2 moves the same app into the plugin's web view.

H2 details:

- **Lifetime.** Plugin editors are created and destroyed when the user opens and closes the plugin window. WebRTC, uploads and OPFS writes must survive that. The web view is owned by a **process-wide singleton** created with the first plugin instance. The editor only re-parents it. Several instances in one project show "host is running in instance X". Instances in other projects in the same process are refused.
- **Origin.** The signaling Worker refuses cross-origin requests (`worker/origin.ts`). Either the web view loads the hosted HTTPS origin (simplest, always the current build), or the app is bundled into the plugin and served from a custom scheme. That origin must then be allowed in the Worker, and the build must not drift from the deployed Worker protocol. **Recommendation: load the hosted origin; pin a minimum bridge protocol version.**
- **Storage.** Use a named persistent data store (`WKWebsiteDataStore(forIdentifier:)`, macOS 14+; a WebView2 user data folder) under the micmesh support directory. Then OPFS, the identity key and approved devices are shared by all DAWs and survive DAW updates. It must not be the DAW's default store.
- **Host microphone.** The host can still record a channel through the web view (`getUserMedia` needs the app's microphone entitlement, which Live and REAPER have). In DAW mode the recommended default is *off*: the DAW records the interface.

### I2. Timeline: micmesh is master, the DAW receives the take

Today every track is mapped to the reference track: `track seconds = a + b × reference seconds` (`Mapping` in `src/align/model.ts`). The rendered stems share one timeline, the **micmesh take timeline**. As decided, this timeline is the master. The DAW gets the finished take as one block and does not define any time inside it.

#### Default: micmesh master, block at a drop point

- **Inside the take:** everything comes from micmesh. Stage 1 + stage 2 alignment, drift correction against the micmesh reference track, length = union of the aligned tracks. The stems are bit-identical to today's ZIP export, only resampled to the DAW's sample rate if it differs (nominal rate, no DAW drift term).
- **Drop point:** one DAW position for the whole block, in this order of preference:
  1. The DAW song position at the moment the micmesh take started. Read **once** from the transport when the start happens, whichever side started it (I3). The pre-record buffer means the block usually starts a little before this point. Micmesh knows by how much and shifts the block back.
  2. The edit cursor / insert marker when the take is placed, if the DAW was not rolling.
  3. A manual "Place take here" from the plugin UI or the Live/REAPER context menu.
- **Drop offset:** a stored per-setup nudge in ms, applied to the drop point. It only moves the block as a whole.
- **What this does not promise:** the block is not locked to audio the DAW records itself in the same pass. The drop point is accurate to roughly the DAW's output latency plus stage 1 error (a few to ~20 ms). Over long takes the micmesh timeline and the DAW's audio clock drift apart by the crystal difference (30 ppm → ~108 ms after 1 h). When only micmesh devices record, or the DAW mics are just rough references, this does not matter. When it does, use a lock mode.

Why this default: it keeps micmesh self-contained. The same take renders the same way in a browser, in the ZIP export and in either DAW, and re-placing or re-aligning never depends on a clock log the DAW may report badly (missing `systemTime`, bypassed plugin, frozen track).

#### Optional modes: lock the take to the DAW

For sessions where the phones must sit sample-tight against the DAW's own interface recordings over long takes. Per-take switch, off by default.

| Mode | What anchors the block | Accuracy vs DAW-recorded tracks | Drift vs DAW clock | Extra cost |
|---|---|---|---|---|
| **Micmesh master (default)** | Micmesh take timeline + one drop point | A few to ~20 ms offset, constant part removable with the drop offset | Not corrected (~tens of ppm) | None |
| Lock to DAW clock | DAW audio clock via the per-block clock log | Few ms + unknown DAW I/O latency (calibration offset removes the constant part) | Corrected | Clock log, fit, re-render at DAW clock |
| Lock to DAW audio | A DAW-recorded track used as an extra stage 2 reference | Sub-ms, I/O latency removed | Corrected (audio drift fit) | Plugin sends its track's audio; a mic in the DAW must hear the room |

Both lock modes only add one mapping, **micmesh reference → DAW time**, composed with the existing ones (`composeMapping`). Micmesh still aligns its own tracks to each other first.

**Lock to DAW clock: what the plugin logs** (native side, per audio block, thinned to e.g. 20 Hz):

| Field | Source | Use |
|---|---|---|
| `cont` | `continousTimeSamples`, or own running sample counter | DAW clock |
| `sys` | `systemTime`, or `mach_absolute_time` / `QueryPerformanceCounter` taken in `process()` | Links the DAW clock to the system clock |
| `proj`, `ppq` | `projectTimeSamples`, `projectTimeMusic` | DAW position (samples, beats) |
| `flags` | playing, recording, cycle | Start and stop of passes, loop jumps |

1. **DAW clock → system clock.** Fit `sys = α + β × cont` with the same lower-envelope fit as `deviceClockLine` (points can only be late). `β` is the drift of the DAW interface against the system clock.
2. **System clock → host clock.** Same process, so bridge pings have sub-ms round trips. Take the minimum-RTT sample, as the device ping does today.
3. **Host clock → devices.** Stage 1 as today, refined by stage 2 within each room.
4. **Record pass anchor.** On the block where `recording` turns on: `(cont0, proj0, ppq0)`. A jump in `proj` that is not explained by `cont` (loop recording, punch, the user clicking) ends the pass.
5. **Render at DAW clock.** The project rate is `processSetup.sampleRate` and the rate term `b` includes `β`. The resampler already applies drift (`render.ts`), so this is a change to the mapping only.

The plugin logs the clock in every mode; it is cheap. Lock to DAW clock can therefore be switched on after the take and the block re-placed without re-recording.

**Tempo map.** In all modes, the stored `(proj, ppq)` pairs are the actual tempo map during the pass. Converting a DAW position to beats for Ableton, whose APIs place clips in beats, is interpolation, even with tempo automation. This is used for the drop point and for warp markers (I8), not as a time anchor in the default mode.

**Recommendation:** ship the default (micmesh master) first. Add Lock to DAW audio next, as a per-room switch: it is the more accurate of the two and the plugin already has the audio. Lock to DAW clock is a cheaper middle ground when no DAW mic hears the room.

### I3. Transport: either side starts and stops

| Direction | REAPER | Ableton |
|---|---|---|
| **DAW → micmesh** | Plugin sees `recording` on/off in `process()` | Same, from the VST3 `ProcessContext` (spike: does Live set `kRecording`? If not, use the M4L `Song.record_mode` + `is_playing` observers) |
| **micmesh → DAW** | Plugin calls `CSurf_OnRecord()` / `Main_OnCommand(1013)` and stop via the API | M4L helper sets `song.record_mode = 1` and `start_playing()`; stop with `stop_playing()`. Extensions cannot yet; a Remote Script can |

Rules:

- **Debounce and ignore playback.** Only *recording* starts a take. Plain playback or scrubbing does nothing. Count-in and pre-roll are ignored until `recording` is on.
- **Device start latency.** Guests start 50–500 ms after the command. The downbeat would be lost when the DAW starts recording. Fix: an **armed pre-record buffer**. While the micmesh session is "armed for DAW", guests keep a rolling ~5 s ring buffer in memory; the start command includes the ring. This is a new recorder feature. It also helps without a DAW.
- **Loop / punch recording.** V1 supports one linear pass per take. Loop recording in Live's arrangement creates several passes; v2 splits the micmesh take at the pass boundaries and places each pass on its own **take lane** (LOM `create_take_lane`, Extensions `createTakeLane`; REAPER: takes within one item).
- **Session View (Live)** recording is not supported: no arrangement position.
- If the plugin is bypassed or its track frozen, `process()` may not run. The helper's transport observers (Live) or a REAPER timer then keep transport tracking alive, less precisely.

### I4. Delivery

| | **A. Clips in the project** | **B. Streaming playback plugin** | C. Delayed live input (hard margin) |
|---|---|---|---|
| How | After stop: render stems at DAW rate → WAV files → create a track per micmesh channel and a clip at the drop point (or the locked position in a lock mode, I2) | A "Micmesh Source" plugin instance per channel plays the aligned stem from disk, locked to `projectTimeSamples` | Plugin outputs guest audio delayed by a fixed margin M (e.g. 15 s) and reports M as latency; the DAW records the plugin output |
| When in DAW | Seconds after stop (transfer tail + render) | Seconds after stop; playback of earlier takes any time | Live, M behind; data later than M is **lost** (silence) |
| Alignment quality | Full stage 2, re-render after manual fixes | Full stage 2; re-alignment takes effect instantly, no new files | Stage 1 only while recording (stage 2 needs the whole take); corrections need a re-record or replace → loses C's point |
| Editing in DAW | Full: comping, fades, warp, consolidate | None until the user freezes/bounces | Full (it is recorded audio) |
| Files | In the project folder (`Samples/Recorded`) | Outside the session (micmesh storage); "Collect all and save" misses them | In the project (DAW recording) |
| Needs DAW API | Yes (REAPER API / M4L / Extension) | No: works in any VST3/AU host | No, but relies on the DAW recording a plugin's output with latency compensation (REAPER: "Record: output (latency compensated)"; Live: routing another track's output, behaviour unverified) |
| Network needs | Upload while recording (today) | Same | Chunks ≤ 1 s (today's 10 s segments are too coarse) and a steady link; TURN hiccups become holes |
| Effort | Medium | Medium (disk streaming, transport lock, instance ↔ channel mapping) | High, fragile |

**Recommendation: A for Live and REAPER. B as the generic fallback** (Logic, Bitwig, Cubase, Live without a helper) and as a preview before placement. **C is not recommended.** It gives up micmesh's main strength (audio alignment after the fact) in exchange for live monitoring, which is not required. If it is ever built, the hard margin is the rule: data later than M is dropped and marked as a gap in the take, and the normal post-take path replaces the clip later.

### I5. Ableton helper: Max for Live vs Extension vs Remote Script

| Need | M4L | Extension | Remote Script |
|---|---|---|---|
| Create tracks + arrangement clips + take lanes | ✓ | ✓ | ✓ |
| Project folder handling | Clip references an absolute path; "Collect all and save" copies it | ✓ `importIntoProject` copies into the project | Like M4L |
| Transport read | ✓ observers | ✗ | ✓ listeners |
| Transport control (micmesh → Live) | ✓ | ✗ | ✓ |
| Talk to the plugin | `node.script` (WebSocket client) | Node in the Extension Host (HTTP/WS) | Python socket |
| Install and UX | Drop one device into the set (can sit on the same track as the plugin) | Install `.ablx` once; runs in every set | Copy into the User Library; select as a control surface |
| Edition | Suite | Suite, beta | All |
| Code sharing with micmesh | JS in `node.script` | **TypeScript, same tooling** | None |

**Recommendation:** M4L "Micmesh Link" first, because it covers transport in both directions with the stable API. Keep the bridge protocol DAW-neutral (I9) so an Extension adapter can replace or join it. Plan the move to an Extension once the SDK has left beta and has transport. An Extension could ship early just for "Place take here" from the context menu, a manual path that needs no device in the set.

### I6. REAPER specifics

- Everything runs in the plugin: `getReaperParent(3)` gives the project. `GetProjectPath` gives the recording folder, so files land exactly where REAPER's own recordings go.
- One track per micmesh channel, found again via `P_EXT:micmesh:channel` = channel id, created below the plugin's track the first time.
- Items are inserted at `D_POSITION = drop point seconds + drop offset + stem offset`, with item timebase **Beats (position only)** (I8). Each take is one undo block ("micmesh: place take 3").
- Transport control and record state through the API; no helper.
- Also usable without the web view: a ReaScript "Import micmesh ZIP at edit cursor" is a cheap first deliverable (reads `project.json`).

### I7. Files, tracks, re-alignment

- **Folder:** `<project>/Samples/Recorded/micmesh/<take>/NN Device · Channel.wav` (the attachment asks for `Samples/Recorded` instead of `stems`). REAPER: its recording path. Live: via `importIntoProject` (Extension) or written by the plugin once the project folder is known (spike: the plugin cannot see Live's project path; the M4L device can find its set's location through Max). Until then, a micmesh folder under `~/Music/micmesh/` and "Collect all and save".
- **Format:** WAV at the DAW's sample rate, 24-bit (or 32-bit float), mono or stereo as recorded. Length = the union of the aligned tracks, as today; the clip start may lie before the drop point (pre-record buffer).
- **Tracks:** created once per micmesh channel and reused for later takes; named like the Align lane; colour from `LANE_COLOURS`.
- **Re-alignment:** after a manual fix in Align, "Update in DAW" renders new files (`… v2.wav`) and replaces the clip at the same position. It never overwrites a file the DAW already references. Micmesh keeps the mapping *take × channel → DAW clip/item id*.
- **Gain/normalize:** in DAW mode stems are rendered without micmesh gain (`gainInStems: false` semantics), so the faders in the DAW do the mixing.

### I8. Tempo and warping

What matters is what happens when the tempo changes *after* recording: the micmesh clips must behave like the DAW's own recordings of the same take. Otherwise the phones drift away from the DAW's mics.

| Mode | Behaviour on later tempo change | Sound | Multi-mic phase |
|---|---|---|---|
| **Unwarped** (Live) / item timebase **Time** (REAPER) | Stays at the same seconds; grid moves under it | Untouched | Safe |
| Unwarped, start in beats (Live default for unwarped clips) / **Beats (position only)** (REAPER) | Start follows the grid, content plays in real time | Untouched | Safe; matches what a tempo change does to unstretched recordings |
| **Warped** at the recorded tempo map (Live) / **Beats (position, length, rate)** (REAPER) | Stretches with the tempo | Warp engine (Repitch = resampling, Complex Pro = stretching) | Safe **only if** all clips of the take use identical warp markers and mode |

Notes:

- Live records arrangement audio **warped** (warp markers at the set tempo), so Live's own recordings follow tempo changes. For consistency with them the micmesh clips would need to be warped the same way. The plugin's per-block `(proj, ppq)` log gives exactly the warp markers needed, even with tempo automation. In the default mode (micmesh master), the markers map micmesh take seconds to beats from the drop point onwards. Only the tempo map is taken from the DAW, not the time base.
- For a constant tempo that never changes, all modes sound the same except for warp engine colouration.

**Recommendation:** setting **"Follow tempo changes"**, off by default. Off means unwarped clips (Live) or Beats (position only) items (REAPER): bit-exact audio, safe phase. On means warped clips with markers from the tempo log, mode Repitch (Live; lowest artefacts for small changes) or Beats (position, length, rate) (REAPER). The recording tempo is always stored in the micmesh take so this can be switched later.

### I9. Bridge protocol

A small, versioned JSON message protocol that is the same for every transport (web view message bridge, loopback WebSocket to a browser tab, WebSocket to `node.script` or to an Extension). Sketch:

| Message | Direction | Content |
|---|---|---|
| `hello` | both | protocol version, role (`host-app`, `daw-plugin`, `live-helper`), capabilities (`placeClips`, `transportControl`, `transportRead`, `projectPath`, `takeLanes`) |
| `clock` | plugin → app | batched `{cont, sys, proj, ppq, tempo, flags}` points |
| `ping` / `pong` | both | system-clock offset |
| `transport` | plugin/helper → app | `recordStart` / `recordStop` / `jump` with anchors |
| `transportCommand` | app → plugin/helper | `record`, `stop` |
| `writeFile` | app → plugin | chunked stem data (or path of an OPFS export the native side reads) |
| `placeTake` | app → plugin/helper | timeline mode (`micmesh` default, `lockClock`, `lockAudio`); per channel: track key, name, colour, file path, start (samples + beats), warp setting |
| `placed` | plugin/helper → app | clip/item ids, errors (frozen track, track being recorded into) |

The micmesh side adds one module, `src/daw/` (bridge client, clock fit, DAW mapping, placement plan). It reuses `src/align/` and `src/export/daw/types.ts` (the `DawStem` shape). The pure parts (clock fit, beat conversion, pass splitting, placement plan) get unit tests with synthetic clock logs, as the alignment harness does.

**Security:**

- The loopback server binds to `127.0.0.1` only. It requires a random token from a user-only file (`~/Library/Application Support/micmesh/bridge.json`, `%APPDATA%\micmesh\bridge.json`) and checks `Origin`.
- Peer input is validated as in `src/net/validate.ts`.
- `writeFile` paths are generated by the plugin; the app only gives names, which are sanitised (`stemFileNames`). This prevents path traversal.
- The web view allows navigation only to the micmesh origin.

### I10. Plugin technology and licensing

ANALYSIS.md §1 allows only permissive or weak-copyleft dependencies.

| Option | Licence | Web view UI | Verdict |
|---|---|---|---|
| JUCE 8 | AGPLv3 or commercial | `WebBrowserComponent` | **Conflicts** with the licence rule unless bought |
| **Steinberg VST3 SDK + `choc` WebView** | MIT + ISC | choc (WKWebView/WebView2) | **Recommended**: small, only what is needed |
| iPlug2 | zlib-like | `IWebView` built in | Good alternative; adds AU/CLAP easily |
| nih-plug (Rust) + wry | ISC + MIT/Apache | wry | Fine, but a second language in the repo |
| Apple AudioUnit SDK (later, for Logic) | Apache-2.0 | – | – |

Distribution: macOS universal binary, signed and notarised; Windows signed. The plugin has no audio DSP beyond passing audio through (or capturing it for Lock to DAW audio), so the native code stays small: transport and clock probe, WAV writer, REAPER API calls, loopback server, web view host.

## 4. Phasing

| Phase | Content | Exit criterion |
|---|---|---|
| 0. Spikes | WKWebView/WebView2 in a VST3 inside Live and REAPER: WebRTC to a phone, OPFS, Workers, AudioWorklet, survives closing the editor. Does Live set `kRecording` and `systemTime`? Live project path from M4L. `create_audio_clip` latency and undo behaviour. Chrome LNA / Safari loopback behaviour for H1 | Go/no-go on H2; list of fallbacks |
| 1. Bridge + REAPER | `src/daw/` + bridge protocol; VST3 with transport/clock probe and loopback server (host in a browser tab, H1); REAPER placement via API; transport both ways | A take recorded in REAPER lands on per-device tracks within 10 s of stop, at the drop point, with stems identical to the ZIP export (micmesh master) |
| 2. Ableton | M4L "Micmesh Link": clip placement at the drop point, transport both ways; drop offset; pre-record buffer on guests | Same criterion in Live 12 Suite, started from either side |
| 3. Host in the plugin | Web view singleton (H2), DAW mode UI, storage in a shared data store | No browser needed; session survives closing the plugin window and saving/reopening the project |
| 4. Extras | Lock to DAW audio (sub-ms) and Lock to DAW clock (I2), re-align → update clip, "Follow tempo changes", loop recording → take lanes, Extension adapter, Micmesh Source playback plugin (B) for other DAWs, AU | – |

The existing offline ZIP export with `.als`/`.rpp` stays as the no-install path.

## 5. Risks

| Risk | Impact | Mitigation |
|---|---|---|
| WKWebView lacks or throttles something the host needs (OPFS sync access handles in workers, background timers, WebRTC when the window is hidden) | H2 blocked on macOS | Spike first; H1 (browser tab) and H4 (Electron) as fallbacks; keep the bridge transport-agnostic |
| Web view inside the DAW process crashes or leaks | DAW crash loses the set | Web content runs out of process in both WKWebView and WebView2; watchdog re-creates it; recordings are on the guests and in OPFS anyway |
| DAW host differences in `ProcessContext` (missing `systemTime`, no `kRecording`) | Wrong start detection or drop point; more jitter in Lock to DAW clock | Own timestamps in `process()` with robust fit; M4L observers for Live; the default mode only needs one position read |
| Extensions SDK changes during beta | Adapter breaks | M4L as the primary Live path; Extension optional |
| Plugin in several projects or instances at once | Two hosts fighting over one identity | Process singleton; one active host per project, others show status |
| Loop/punch recording | Wrong placement | Detect jumps; v1 places only the first pass and warns |
| Licence drift (JUCE) | Cannot publish | VST3 SDK + choc / iPlug2 |

## 6. Open questions

1. Should placed takes go into **take lanes** of existing tracks (comping across repeated takes) or always onto new clips on one track per channel? Take lanes fit Live 12 and REAPER well but are more work.
2. With micmesh as master, is the default (take dropped as one block, a few ms off the DAW's own mics and not drift-locked to them) enough for the first Live release? Or do you record DAW interface mics in the same takes often enough that **Lock to DAW audio** should ship in phase 2 instead of phase 4?
3. Should DAW mode **hide Align** unless confidence is low (fully automatic), or always show it before placing?
