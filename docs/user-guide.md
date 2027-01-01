# Micmesh user guide

Micmesh records the same performance on several devices at once — phones, laptops, audio interfaces — and brings the tracks together afterwards. Everything runs in the browser. Audio is recorded on each device first, so a dropped connection never loses a take.

This guide is also the help shown inside the app (press `?`).

## Terms

- **Session**: one recording setup with a 6-character code, for example `8BN-73M`. A session has one **host** and any number of **guests**.
- **Device**: a browser that takes part in a session, either the host or a guest. Give each device a name such as “Peter’s iPhone”; the name appears on the host and in track names.
- **Channel**: one input on a device. Every device starts with one channel. Add more to record several microphones or an audio interface’s inputs, each as its own track.
- **Take**: one recording, from start to stop. Each channel in a take becomes one track.
- **Host**: the device that runs the session. It starts and stops recording, collects the tracks, aligns and mixes them.

## Start a session

1. Open Micmesh on the device that should run the session and choose **Host a session**.
2. The **Session** tab shows a QR code, the session code and a join link.
3. Optionally give the session a name (“Band practice”); guests see it when they join.

The session survives a reload. **Sessions on this device** lists earlier sessions, so you can return to one later.

## Join as a guest

- **Scan the QR code** with the phone’s camera, or open the join link. **Share** sends the link through the system share sheet (AirDrop, Messages, …); in browsers without one it copies the link. The link carries the host’s key, so the guest can verify it reached the right host (shown as *Verified*).
- **Type the code** on the start page under *Join as a microphone*. Without the link the guest can’t verify the host by itself: both screens show a **safety code**. Compare them before accepting.

The host has to **accept** each new device on the Session tab. Devices accepted once are let in again without asking. Declined devices stay out for the rest of the session.

The browser asks for microphone access when a channel is turned on. Phones only allow microphones on secure (`https://`) pages.

## Channels and inputs

Each device card on the **Record** tab lists its channels.

- **Turn on** a channel to open its input. The meter shows the level; keep peaks out of the red.
- Pick the **audio interface** (built-in microphone, USB interface, headset …) in the input menu.
- Choose **Mono** or **Stereo**, and the **input number** (In 1, In 2 … or a pair such as In 1–2) for multichannel interfaces.
- **+ Add channel** records another input of the same or a different interface as a separate track.
- The host can control a guest’s channels remotely. Settings are locked while recording.

## Record

1. On the **Record** tab, check that every device shows a live channel.
2. Press the **record button** (or `R`). Every connected device starts recording at the same time; each one shows `REC` with the running time.
3. Press it again (or `R`) to stop. Every device stops.

Each device writes its audio to its own storage while recording. If a guest loses the connection or reloads, it keeps recording or picks up again as a new part of the same take.

A guest can also **stop locally**, for example when its battery runs low.

### Name takes

Next to the record button is the name of the next take, prefilled with *Take 1*, *Take 2* …. Click it (hovering outlines it), type a new name and press `Enter`; `Escape` keeps the previous name. The take is recorded under that name.

You can rename a take later in the same way wherever its name is shown: in **Collected takes in this session**, while it records, and at the top of **Align** and **Mix**. Names are trimmed and up to 64 characters long; an empty name keeps the previous one. The new name is used for ZIP, WAV and project exports from the host. Guests keep the name the take had when it started.

The session code and its name appear together at the top (for example *ABC-DEF · Band practice*); guests see the same, and their take list shows which session it belongs to.

## Collect takes

After a take stops, guests send their tracks to the host automatically. **Collected takes in this session** on the Record tab shows each track’s state: *Uploading*, *Collected* or *On host*. Download single tracks as WAV, or the whole take as a ZIP.

While tracks arrive, the card shows the transfer speed (for example *2.4 MB/s*), how much of everything still on its way has arrived, and an estimate of the time left. The estimate is smoothed over a few seconds and hidden while the speed is unknown or the transfer stalls.

Guests keep their copy until you delete it, so a failed transfer can be repeated.

**Storage** shows the browser’s estimate of what recordings use and how much is left of the site’s limit (the limit is not your free disk space). Choose **Keep recordings** so the browser doesn’t clear them when space runs low. If **Clear all recordings** can’t delete something (for example while another Micmesh tab uses it), it says so and keeps the rest listed; close other tabs and try again.

The host keeps some free space for itself: when it runs low, guests see **Host storage is full** and their recordings stay safe on their own device until there is room.

## Align

Devices start a few milliseconds apart and their clocks drift. The **Align** tab lines the tracks up.

- Micmesh analyses the audio and places every track against a **reference track**. Tracks it can only place by the device clock are marked *Clock only*.
- **Drag a clip** to move it; hold `Shift` for fine moves. The offset fields and the `−10 −1 +1 +10` buttons nudge in milliseconds.
- `Ctrl`/`⌘` + wheel zooms the timeline. Click the ruler to set the playhead; the detail view below shows the waveforms around it.
- **M**, **S** and **Ø** mute, solo and invert a track. Gain and **Norm** (normalize) never change the recordings.
- **Rooms** group devices that heard different sound, each aligned to its own reference.
- **Aligned stems** downloads a ZIP with a `<Take> Project` folder: one WAV per track in `Samples/Recorded`, all starting at the same moment, plus project files for **Ableton Live**, **REAPER**, **Audition** and **Audacity**. The folder is a ready Ableton Live project: open the `.als` and save, and Live keeps everything in that folder. Unzip it before opening; the project files find the audio by relative path.
- Exported from the **Mix** tab (**Export project**), the project also carries the mix. Live gets the faders, pan, mute, solo and, on every track and the Main track, EQ Eight, Compressor, Saturator and Utility set like the mix. REAPER gets volume, pan, mute, solo, polarity and width; Audition volume, pan, mute and solo. The WAVs stay unprocessed, and the `README.txt` in the ZIP lists what each program receives. The sound is close to the Mix tab, not identical.

With only one collected take, Align and Mix open it directly.

## Mix

The **Mix** tab is a small mixing console for the aligned take.

- Each strip has **volume**, **pan**, **mute** and **solo**, plus small knobs for **Lo-cut**, compressor **Thresh**, saturator **Drive** and stereo **Width**, and an **Ø** button that inverts the polarity. **EQ**, **Comp** and **Sat** switch those effects on and off. Width only works on stereo tracks: 0 is mono, 1 unchanged, 2 wide.
- Click anywhere on a strip to open its **Equalizer**, **compressor** and **saturator** below. The **master** strip has the same effects, applied to the whole mix.
- Knobs: drag up or down, scroll, or use the arrow keys (`Page Up`/`Page Down` for big steps, `Home`/`End` for the ends). Double-click resets a knob.
- **Equalizer**: drag a point on the curve to change its frequency and gain; a dimmed point turns on as you grab it. Scroll or pinch on a point to change its width (Q). Double-click a point to reset its gain. The live spectrum behind the curve shows the track while playing. **On/Off** bypasses the whole equalizer.
- **Compressor**: the curve shows input against output level (threshold, ratio, makeup). While playing, a dot follows the level on the curve and the bar shows the gain reduction, with its recent peak.
- Keyboard on the curve: `1`–`8` pick a band, arrow keys move it, `Page Up`/`Page Down` change Q, `Shift` for fine steps.
- **Play** previews the mix. **Bounce mix** writes a stereo 24-bit WAV. **Export project** downloads the same DAW project folder as *Aligned stems* on the Align tab, with this mix rebuilt in Ableton Live, REAPER and Audition (see above).

Mix settings are saved per take on the host.

## Offline editing

Align, Mix preview and Bounce also work without a connection, for takes already collected on the host.

- A few seconds after the page opens, the app saves itself on this device. **Ready for offline editing** appears in the bottom-right corner once everything is saved; until then it shows **Preparing offline editing…**.
- After that you can disconnect and still align, preview and bounce, and even reload the host page. Recording, inviting and collecting need the connection: the host page shows that it is offline and reconnects by itself.
- Open the app online once after an update so the new version is saved; **Reload to keep offline editing** means a newer version was saved and the page should be reloaded while online.
- The browser may clear saved data when the device runs low on space. Only the production site (not `npm run dev`) saves itself for offline use.

## Keyboard shortcuts

Shortcuts work when no text field has focus and Ctrl, Alt or ⌘ is not held. While help or the tour is open, only `?`, `Esc` and (in the tour) the arrow keys work; the other shortcuts wait until it is closed.

- `?` — open or close this help
- `T` — start the guided tour
- `Esc` — close help or the tour
- `1` `2` `3` `4` — host: switch to Session, Record, Align, Mix
- `R` — host: start or stop recording
- `←` `→` — tour: previous or next step

## Tips

- Put phones on a stand close to the sound they should capture, with notifications muted (“Do not disturb”).
- Keep devices plugged in for long takes.
- Record a clap or a click at the start; it helps alignment when instruments are far apart.
- Use **Keep recordings** on every device before a long session.

## Troubleshooting

- **A guest can’t join**: check the code, and that both devices are online. On a local network without internet, both must open the same `https://` address.
- **No microphone**: allow microphone access in the browser’s site settings, then turn the channel on again.
- **“Audio is paused”**: browsers pause audio until the page is touched. Tap the guest’s screen or click the host page.
- **A track stays at *Uploading***: keep the guest’s page open; the transfer resumes when the connection is back.
- **Tracks don’t line up**: pick another reference track, or drag the clip; very quiet or very different tracks can only be placed by clock.

## Privacy and security

Audio goes directly from device to device over an encrypted connection; the server only helps devices find each other. Each browser has its own key: the host proves its identity to guests, and guests are only let in after the host accepts them. Recordings are stored in the browser of each device until you delete them.

## More

The source code, issue tracker and technical documentation are on GitHub: [github.com/jstudler/micmesh](https://github.com/jstudler/micmesh).
