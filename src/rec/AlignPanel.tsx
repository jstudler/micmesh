import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { HOST_ID } from "../../shared/protocol";
import { alignRequest, trackOverview } from "../align/client";
import { laneColour } from "../align/daw";
import {
  DEFAULT_PROJECT_RATE,
  DEFAULT_ROOM,
  GAIN_LIMITS,
  IDENTITY,
  PROJECT_RATES,
  cleanName,
  composeMapping,
  dbToGain,
  driftPpm,
  effectiveMapping,
  isLowConfidence,
  loadAlignment,
  mappingFrom,
  normalizeGainDb,
  offsetMs,
  roomOf,
  saveAlignment,
  timeline,
  trackName,
  type AutoAlignment,
  type Mapping,
  type TakeAlignment,
  type TrackAlignment,
} from "../align/model";
import type { Overview } from "../align/protocol";
import { pickReference, planRooms, type RoomTrack } from "../align/rooms";
import { metadataMapping, trackTiming, type TakeClocks } from "../align/stage1";
import { NameField, NumberField } from "../align/ui/fields";
import { TakeNameField } from "./TakeNameField";
import { Timeline, clampView, fitView, type LaneGroup, type Playback, type View } from "../align/ui/Timeline";
import { exportAlignedZip, type ExportTrack } from "./exporter";

const ZOOMS = [0.02, 0.1, 0.5, 2] as const;
const PREVIEW_SECONDS = 6;
const NEW_ROOM = "\u0000new";

const trackLabel = ({ manifest }: ExportTrack) => `${manifest.deviceName} · ${manifest.channelName}`;

const roomTracks = (tracks: ExportTrack[]): RoomTrack[] =>
  tracks.map(({ manifest }) => ({
    trackId: manifest.trackId,
    deviceId: manifest.deviceId,
    host: manifest.deviceId === HOST_ID,
    seconds: manifest.frames / manifest.sampleRate,
  }));

function initialAlignment(takeId: string, tracks: ExportTrack[]): TakeAlignment {
  const saved = loadAlignment(takeId);
  const ids = new Set(tracks.map((track) => track.manifest.trackId));
  const base: TakeAlignment =
    saved && ids.has(saved.referenceTrackId)
      ? saved
      : { v: 1, takeId, referenceTrackId: pickReference(roomTracks(tracks)) ?? "", projectRate: DEFAULT_PROJECT_RATE, tracks: {} };
  const entries: Record<string, TrackAlignment> = {};
  for (const id of ids) entries[id] = (Object.hasOwn(base.tracks, id) ? base.tracks[id] : undefined) ?? { polarity: 1, include: true };
  return { ...base, tracks: entries };
}

function mappingOf(alignment: TakeAlignment, trackId: string): Mapping {
  return trackId === alignment.referenceTrackId ? IDENTITY : effectiveMapping(alignment.tracks[trackId]);
}

function describe(id: string, auto: AutoAlignment | undefined, manual: boolean, reference: boolean): string {
  if (reference) return "Reference";
  if (manual) return "Manual";
  if (!auto) return "Not analysed";
  if (auto.roomReferenceId === id) return auto.source === "metadata" ? "Room ref · clock" : "Room ref · unplaced";
  if (auto.source === "audio") return `Audio · ${Math.round(auto.confidence * 100)}%`;
  if (auto.source === "metadata") return "Clock only";
  return "Unplaced";
}

export function AlignPanel({
  takeId,
  takeName,
  onRename,
  tracks,
  clocks,
  extra,
  onClose,
}: {
  takeId: string;
  takeName: string;
  onRename?: (name: string) => void;
  tracks: ExportTrack[];
  clocks?: TakeClocks;
  extra: Record<string, unknown>;
  onClose: () => void;
}) {
  const [alignment, setAlignment] = useState(() => initialAlignment(takeId, tracks));
  const [status, setStatus] = useState<{ label: string; fraction: number }>();
  const [error, setError] = useState("");
  const [solo, setSolo] = useState<Set<string>>(new Set());
  const [zoom, setZoom] = useState<number>(0.1);
  const [position, setPosition] = useState<number>();
  const [excerpt, setExcerpt] = useState<{ start: number; data: Float32Array[]; ids: string[] }>();
  const [playback, setPlayback] = useState<Playback>();
  const [overviews, setOverviews] = useState<Record<string, Overview>>({});
  const [view, setView] = useState<View>();
  const [width, setWidth] = useState(0);
  const [drag, setDrag] = useState<{ id: string; ms: number }>();
  const canvas = useRef<HTMLCanvasElement>(null);
  const audio = useRef<{ context: AudioContext; source?: AudioBufferSourceNode }>(undefined);
  const analysing = useRef(false);

  const byId = useMemo(() => new Map(tracks.map((track) => [track.manifest.trackId, track])), [tracks]);
  const laneIndex = useMemo(() => new Map(tracks.map((track, index) => [track.manifest.trackId, index])), [tracks]);
  const reference = byId.get(alignment.referenceTrackId);

  const update = useCallback((change: (current: TakeAlignment) => TakeAlignment) => {
    setAlignment((current) => {
      const next = change(current);
      saveAlignment(next);
      return next;
    });
  }, []);

  const updateTrack = (trackId: string, change: Partial<TrackAlignment>) =>
    update((current) => ({ ...current, tracks: { ...current.tracks, [trackId]: { ...current.tracks[trackId], ...change } } }));

  // Mapping as shown, including a drag in progress.
  const shownMapping = (trackId: string): Mapping => {
    const mapping = mappingOf(alignment, trackId);
    return drag?.id === trackId ? mappingFrom(offsetMs(mapping) + drag.ms, driftPpm(mapping)) : mapping;
  };

  const placement = ({ manifest }: ExportTrack) => ({
    trackId: manifest.trackId,
    frames: manifest.frames,
    sampleRate: manifest.sampleRate,
    mapping: shownMapping(manifest.trackId),
  });
  const included = tracks.filter(
    (track) => alignment.tracks[track.manifest.trackId]?.include !== false || track.manifest.trackId === alignment.referenceTrackId,
  );
  const span = timeline(included.map(placement), alignment.projectRate);
  const duration = span.frames / alignment.projectRate;
  const all = timeline(tracks.map(placement), alignment.projectRate);
  const allSeconds = Math.max(0.1, all.frames / alignment.projectRate);
  const pad = allSeconds * 0.02;
  const viewSpan = { start: all.start - pad, end: all.start + allSeconds + pad };
  const shownView = width ? clampView(view ?? fitView(viewSpan, width), viewSpan, width) : fitView(viewSpan, 1);
  const centre = position ?? span.start + Math.min(duration / 2, 5);

  useEffect(() => {
    let cancelled = false;
    for (const track of tracks) {
      trackOverview(track)
        .then((overview) => {
          if (!cancelled) setOverviews((current) => ({ ...current, [track.manifest.trackId]: overview }));
        })
        .catch(() => undefined);
    }
    return () => {
      cancelled = true;
    };
  }, [tracks]);

  const analyse = useCallback(
    async (referenceTrackId: string, rooms: Record<string, string> | undefined) => {
      const globalRef = byId.get(referenceTrackId);
      if (!globalRef || analysing.current) return;
      analysing.current = true;
      setError("");
      setStatus({ label: "Starting", fraction: 0 });
      try {
        const plans = planRooms(roomTracks(tracks), rooms, referenceTrackId);
        const total = Math.max(1, plans.reduce((sum, plan) => sum + plan.trackIds.length, 0));
        const globalTiming = trackTiming(globalRef.manifest, clocks);
        const results: Record<string, AutoAlignment> = {};
        let done = 0;
        for (const plan of plans) {
          const ref = byId.get(plan.referenceTrackId)!;
          const refTiming = trackTiming(ref.manifest, clocks);
          // Other rooms hear different sound: their reference is placed by the clock estimate alone.
          const outer = plan.main ? IDENTITY : metadataMapping(globalTiming, refTiming);
          if (!plan.main) {
            results[plan.referenceTrackId] = outer
              ? { ...outer, source: "metadata", confidence: 0, matches: 0, windows: 0, roomReferenceId: plan.referenceTrackId }
              : { ...IDENTITY, source: "none", confidence: 0, matches: 0, windows: 0, roomReferenceId: plan.referenceTrackId, warning: "No clock data to place this room." };
          }
          if (!plan.trackIds.length) continue;
          const members = plan.trackIds.map((id) => byId.get(id)!);
          const priors: Record<string, Mapping | undefined> = {};
          for (const track of members) priors[track.manifest.trackId] = metadataMapping(refTiming, trackTiming(track.manifest, clocks));
          const base = done;
          const found = await alignRequest({ type: "analyze", reference: ref, tracks: members, priors }, (fraction, label) =>
            setStatus({ fraction: (base + fraction * members.length) / total, label: plans.length > 1 ? `${plan.room}: ${label}` : label }),
          );
          done += members.length;
          for (const [id, auto] of Object.entries(found)) {
            results[id] = plan.main ? auto : { ...auto, ...composeMapping(auto, outer ?? IDENTITY), roomReferenceId: plan.referenceTrackId };
          }
        }
        update((current) => {
          const next: TakeAlignment = { ...current, referenceTrackId, rooms, analyzedAt: Date.now(), tracks: { ...current.tracks } };
          for (const [id, auto] of Object.entries(results)) next.tracks[id] = { ...next.tracks[id], auto, manual: undefined };
          next.tracks[referenceTrackId] = {
            ...next.tracks[referenceTrackId],
            auto: { a: 0, b: 1, source: "reference", confidence: 1, matches: 0, windows: 0 },
            manual: undefined,
          };
          return next;
        });
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Alignment failed.");
      } finally {
        analysing.current = false;
        setStatus(undefined);
      }
    },
    [byId, clocks, tracks, update],
  );

  useEffect(() => {
    if (!alignment.analyzedAt) void analyse(alignment.referenceTrackId, alignment.rooms);
    // Only on open: later runs are started by the user.
  }, []);

  const placed = (list: ExportTrack[], withGain: boolean) =>
    list.map((track) => {
      const entry = alignment.tracks[track.manifest.trackId];
      return {
        ...track,
        mapping: shownMapping(track.manifest.trackId),
        gain: (entry?.polarity ?? 1) * (withGain ? dbToGain(entry?.gainDb) : 1),
      };
    });

  // Detailed waveform excerpt around the playhead.
  const placementKey = JSON.stringify(included.map(({ manifest }) => [manifest.trackId, shownMapping(manifest.trackId), alignment.tracks[manifest.trackId]?.polarity]));
  useEffect(() => {
    if (status || !included.length) return;
    let cancelled = false;
    const rate = 48_000;
    const start = centre - zoom / 2;
    const timer = window.setTimeout(() => {
      alignRequest({ type: "excerpt", tracks: placed(included, false), start, frames: Math.round(zoom * rate), rate })
        .then((data) => {
          if (!cancelled) setExcerpt({ start, data, ids: included.map((track) => track.manifest.trackId) });
        })
        .catch(() => undefined);
    }, 60);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [placementKey, centre, zoom, Boolean(status)]);

  useEffect(() => {
    const element = canvas.current;
    if (!element || !excerpt) return;
    const ratio = window.devicePixelRatio || 1;
    const width = element.clientWidth * ratio;
    const height = element.clientHeight * ratio;
    element.width = width;
    element.height = height;
    const context = element.getContext("2d");
    if (!context) return;
    context.clearRect(0, 0, width, height);
    context.strokeStyle = "#2a2d28";
    context.beginPath();
    context.moveTo(width / 2, 0);
    context.lineTo(width / 2, height);
    context.stroke();
    excerpt.data.forEach((samples, index) => {
      let peak = 0;
      for (const value of samples) peak = Math.max(peak, Math.abs(value));
      const scale = peak > 0 ? (height * 0.45) / peak : 0;
      context.strokeStyle = laneColour(laneIndex.get(excerpt.ids[index]) ?? 0).hex;
      context.globalAlpha = 0.85;
      context.lineWidth = ratio;
      context.beginPath();
      const perPixel = samples.length / width;
      for (let x = 0; x < width; x++) {
        const from = Math.floor(x * perPixel);
        const to = Math.max(from + 1, Math.floor((x + 1) * perPixel));
        let lo = Infinity;
        let hi = -Infinity;
        for (let i = from; i < to && i < samples.length; i++) {
          lo = Math.min(lo, samples[i]);
          hi = Math.max(hi, samples[i]);
        }
        if (lo === Infinity) continue;
        if (perPixel <= 1.5) context.lineTo(x, height / 2 - hi * scale);
        else {
          context.moveTo(x, height / 2 - hi * scale);
          context.lineTo(x, height / 2 - lo * scale);
        }
      }
      context.stroke();
    });
    context.globalAlpha = 1;
  }, [excerpt, laneIndex]);

  const stopPreview = () => {
    audio.current?.source?.stop();
    if (audio.current) audio.current.source = undefined;
    setPlayback(undefined);
  };

  useEffect(() => () => void audio.current?.context.close(), []);

  const preview = async () => {
    if (playback) return stopPreview();
    const context = audio.current?.context ?? new AudioContext();
    audio.current = { context };
    await context.resume();
    const chosen = included.filter((track) => {
      const id = track.manifest.trackId;
      return !alignment.tracks[id]?.mute && (!solo.size || solo.has(id));
    });
    if (!chosen.length) return;
    const rate = context.sampleRate;
    const frames = Math.round(PREVIEW_SECONDS * rate);
    const from = centre - 1;
    const data = await alignRequest({ type: "excerpt", tracks: placed(chosen, true), start: from, frames, rate });
    const buffer = context.createBuffer(1, frames, rate);
    const mix = buffer.getChannelData(0);
    let peak = 0;
    for (const samples of data) for (let i = 0; i < frames; i++) mix[i] += samples[i];
    for (const value of mix) peak = Math.max(peak, Math.abs(value));
    if (peak > 0.9) for (let i = 0; i < frames; i++) mix[i] *= 0.9 / peak;
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    source.onended = () => setPlayback((current) => (audio.current?.source === source || !audio.current?.source ? undefined : current));
    const startedAt = context.currentTime + 0.02;
    source.start(startedAt);
    audio.current.source = source;
    setPlayback({ context, startedAt, from });
  };

  const normalize = async (ids: string[]) => {
    setError("");
    setStatus({ label: "Measuring peaks", fraction: 0 });
    try {
      const gains: Record<string, number | undefined> = {};
      for (const [index, id] of ids.entries()) {
        const track = byId.get(id);
        if (!track) continue;
        gains[id] = normalizeGainDb((await trackOverview(track)).peak);
        setStatus({ label: "Measuring peaks", fraction: (index + 1) / ids.length });
      }
      update((current) => {
        const next = { ...current, tracks: { ...current.tracks } };
        for (const [id, gainDb] of Object.entries(gains)) next.tracks[id] = { ...next.tracks[id], gainDb };
        return next;
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not measure the track.");
    } finally {
      setStatus(undefined);
    }
  };

  const exportStems = async () => {
    setError("");
    setStatus({ label: "Rendering", fraction: 0 });
    try {
      await exportAlignedZip(
        takeName,
        included,
        alignment,
        span,
        extra,
        (fraction, label) => setStatus({ fraction, label }),
        included.map((track) => laneIndex.get(track.manifest.trackId) ?? 0),
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Export failed.");
    } finally {
      setStatus(undefined);
    }
  };

  const busy = Boolean(status);

  // Rooms: every device belongs to one; the main room holds the reference.
  const plans = planRooms(roomTracks(tracks), alignment.rooms, alignment.referenceTrackId);
  const roomNames = plans.map((plan) => plan.room);
  const setRoom = (deviceId: string, value: string) => {
    let room = value;
    if (value === NEW_ROOM) {
      let n = 1;
      while (roomNames.includes(`Room ${n}`)) n++;
      room = `Room ${n}`;
    }
    const rooms: Record<string, string> = {};
    for (const { manifest } of tracks) rooms[manifest.deviceId] = manifest.deviceId === deviceId ? room : roomOf(alignment, manifest.deviceId);
    const clean = Object.values(rooms).every((name) => name === DEFAULT_ROOM) ? undefined : rooms;
    update((current) => ({ ...current, rooms: clean }));
    void analyse(alignment.referenceTrackId, clean);
  };

  const zoomBy = (factor: number) => {
    const visible = width / shownView.pps;
    const anchor = centre >= shownView.start && centre <= shownView.start + visible ? centre : shownView.start + visible / 2;
    const pps = shownView.pps * factor;
    setView({ pps, start: anchor - (anchor - shownView.start) * (shownView.pps / pps) });
  };

  const onDrag = useCallback(
    (id: string, ms: number, done: boolean) => {
      if (!done) return setDrag({ id, ms });
      setDrag(undefined);
      if (!ms) return;
      update((current) => {
        const mapping = mappingOf(current, id);
        return {
          ...current,
          tracks: { ...current.tracks, [id]: { ...current.tracks[id], manual: mappingFrom(offsetMs(mapping) + ms, driftPpm(mapping)) } },
        };
      });
    },
    [update],
  );

  const groups: LaneGroup[] = plans.map((plan, planIndex) => {
    const ids = [plan.referenceTrackId, ...plan.trackIds].sort((x, y) => (laneIndex.get(x) ?? 0) - (laneIndex.get(y) ?? 0));
    const ref = byId.get(plan.referenceTrackId);
    return {
      key: String(planIndex + 1),
      label:
        plans.length > 1 ? (
          <>
            <strong>{plan.room}</strong>
            <span className="align-meta">
              {plan.main ? "main room · " : "placed by clock · "}reference {ref ? trackName(alignment, plan.referenceTrackId, trackLabel(ref)) : "—"}
            </span>
          </>
        ) : undefined,
      lanes: ids.map((id) => {
        const track = byId.get(id)!;
        const index = laneIndex.get(id) ?? 0;
        const entry = alignment.tracks[id];
        const isReference = id === alignment.referenceTrackId;
        const mapping = shownMapping(id);
        const committed = mappingOf(alignment, id);
        const setMapping = (next: Mapping) => updateTrack(id, { manual: next });
        const nudge = (ms: number) => setMapping(mappingFrom(offsetMs(committed) + ms, driftPpm(committed)));
        const low = !isReference && !entry?.manual && isLowConfidence(entry?.auto);
        const include = isReference || entry?.include !== false;
        const name = trackName(alignment, id, trackLabel(track));
        const colour = laneColour(index).hex;
        return {
          id,
          colour,
          mapping,
          seconds: track.manifest.frames / track.manifest.sampleRate,
          gain: (entry?.polarity ?? 1) * dbToGain(entry?.gainDb),
          dimmed: !include || Boolean(entry?.mute) || (solo.size > 0 && !solo.has(id)),
          draggable: !isReference && !busy,
          overview: overviews[id],
          attrs: {
            "data-testid": `align-track-${id}`,
            "data-source": isReference ? "reference" : entry?.manual ? "manual" : (entry?.auto?.source ?? "none"),
            "data-gain-db": String(entry?.gainDb ?? 0),
            "aria-label": name,
          },
          head: (
            <>
              <div className="align-lane-row">
                <span className="align-swatch" style={{ background: colour }} />
                <NameField value={entry?.name ?? ""} placeholder={trackLabel(track)} onCommit={(value) => updateTrack(id, { name: cleanName(value) })} />
                <span className={`track-state ${low ? "track-state-error" : "track-state-done"}`}>{describe(id, entry?.auto, Boolean(entry?.manual), isReference)}</span>
                {entry?.auto?.residualMs !== undefined && !entry.manual && <span className="align-meta">±{entry.auto.residualMs.toFixed(2)} ms</span>}
                {!isReference && entry?.auto?.warning && !entry.manual && (
                  <span className="align-warning-dot" title={entry.auto.warning} role="img" aria-label={`Warning: ${entry.auto.warning}`}>
                    !
                  </span>
                )}
                <span className="align-lane-toggles">
                  <button type="button" className="al-btn" aria-label="Mute" title="Mute" aria-pressed={Boolean(entry?.mute)} onClick={() => updateTrack(id, { mute: entry?.mute ? undefined : true })}>
                    M
                  </button>
                  <button
                    type="button"
                    className="al-btn"
                    aria-label="Solo"
                    title="Solo"
                    aria-pressed={solo.has(id)}
                    onClick={() =>
                      setSolo((current) => {
                        const next = new Set(current);
                        if (next.has(id)) next.delete(id);
                        else next.add(id);
                        return next;
                      })
                    }
                  >
                    S
                  </button>
                  <button type="button" className="al-btn" aria-label="Invert polarity" title="Invert polarity" aria-pressed={entry?.polarity === -1} onClick={() => updateTrack(id, { polarity: entry?.polarity === -1 ? 1 : -1 })}>
                    Ø
                  </button>
                  <label className="align-check" title="Include in export">
                    <input type="checkbox" checked={include} disabled={isReference} onChange={(event) => updateTrack(id, { include: event.target.checked })} />
                    <span className="align-check-label">Include</span>
                  </label>
                </span>
              </div>
              <div className="align-lane-row">
                <NumberField label="Offset (ms)" value={offsetMs(mapping)} digits={2} disabled={isReference || busy} onCommit={(ms) => setMapping(mappingFrom(ms, driftPpm(committed)))} />
                <span className="align-nudge" role="group" aria-label="Nudge">
                  {[-10, -1, 1, 10].map((ms) => (
                    <button key={ms} className="al-btn" type="button" disabled={isReference || busy} aria-label={`Nudge ${ms > 0 ? "later" : "earlier"} ${Math.abs(ms)} ms`} onClick={() => nudge(ms)}>
                      {ms > 0 ? `+${ms}` : ms}
                    </button>
                  ))}
                </span>
                {entry?.manual && (
                  <button className="al-btn" type="button" aria-label="Reset to auto" title="Reset to auto" onClick={() => updateTrack(id, { manual: undefined })}>
                    ↺
                  </button>
                )}
                <NumberField
                  label="Gain (dB)"
                  className="align-gain"
                  value={entry?.gainDb ?? 0}
                  digits={1}
                  onCommit={(db) => updateTrack(id, { gainDb: db ? Math.min(GAIN_LIMITS[1], Math.max(GAIN_LIMITS[0], db)) : undefined })}
                />
                <button className="al-btn" type="button" disabled={busy} title="Normalize: peak to −3 dBFS (virtual gain)" aria-label={`Normalize ${name}`} onClick={() => void normalize([id])}>
                  Norm
                </button>
                <select className="align-room-select" aria-label="Room" title="Room of this device" value={roomOf(alignment, track.manifest.deviceId)} disabled={busy} onChange={(event) => setRoom(track.manifest.deviceId, event.target.value)}>
                  {roomNames.map((room) => (
                    <option key={room} value={room}>
                      {room}
                    </option>
                  ))}
                  <option value={NEW_ROOM}>New room</option>
                </select>
                <details className="align-more">
                  <summary aria-label="More track options" title="More">
                    ⋯
                  </summary>
                  <div className="align-more-body">
                    <label className="align-field">
                      Drift (ppm)
                      <NumberField label="Drift (ppm)" value={driftPpm(mapping)} digits={1} disabled={isReference || busy} onCommit={(ppm) => setMapping(mappingFrom(offsetMs(committed), ppm))} />
                    </label>
                    {!isReference && entry?.auto?.warning && !entry.manual && <p className="align-warning">{entry.auto.warning}</p>}
                  </div>
                </details>
              </div>
            </>
          ),
        };
      }),
    };
  });

  return (
    <div className="align-panel" data-testid="align-panel">
      <div className="align-head">
        <div>
          <p className="card-kicker">ALIGN</p>
          <h3>{onRename ? <TakeNameField value={takeName} testId="align-take-name" onCommit={onRename} /> : takeName}</h3>
        </div>
        <button className="button-text" type="button" onClick={onClose}>
          Close
        </button>
      </div>

      <div className="align-controls">
        <label className="select-label">
          Reference track
          <select
            aria-label="Reference track"
            value={alignment.referenceTrackId}
            disabled={busy}
            onChange={(event) => {
              const id = event.target.value;
              update((current) => ({ ...current, referenceTrackId: id }));
              void analyse(id, alignment.rooms);
            }}
          >
            {tracks.map((track) => (
              <option key={track.manifest.trackId} value={track.manifest.trackId}>
                {trackName(alignment, track.manifest.trackId, trackLabel(track))}
              </option>
            ))}
          </select>
        </label>
        <label className="select-label">
          Project rate
          <select
            aria-label="Project rate"
            value={alignment.projectRate}
            disabled={busy}
            onChange={(event) => update((current) => ({ ...current, projectRate: Number(event.target.value) }))}
          >
            {PROJECT_RATES.map((rate) => (
              <option key={rate} value={rate}>
                {(rate / 1000).toFixed(1)} kHz
              </option>
            ))}
          </select>
        </label>
        <button className="button button-secondary button-inline" type="button" disabled={busy} onClick={() => void analyse(alignment.referenceTrackId, alignment.rooms)}>
          Re-analyse
        </button>
        <button
          className="button button-secondary button-inline"
          type="button"
          disabled={busy}
          title="Set every track's virtual gain so its peak is at −3 dBFS"
          onClick={() => void normalize(tracks.map((track) => track.manifest.trackId))}
        >
          Normalize all
        </button>
        <span className="align-zoom" role="group" aria-label="Timeline zoom">
          <button className="al-btn" type="button" onClick={() => setView(undefined)} aria-pressed={!view}>
            Fit
          </button>
          <button className="al-btn" type="button" aria-label="Zoom out" onClick={() => zoomBy(1 / 1.6)}>
            −
          </button>
          <button className="al-btn" type="button" aria-label="Zoom in" onClick={() => zoomBy(1.6)}>
            +
          </button>
        </span>
        <button className="button button-secondary button-inline" type="button" disabled={busy || !included.length} onClick={() => void preview()}>
          {playback ? "■ Stop" : "▶ Preview"}
        </button>
      </div>

      {status && (
        <div className="align-status" role="status">
          <span>{status.label}…</span>
          <progress max={1} value={status.fraction} />
        </div>
      )}
      {error && (
        <p className="notice notice-error" role="alert">
          {error}
        </p>
      )}

      <Timeline
        groups={groups}
        span={viewSpan}
        origin={span.start}
        view={shownView}
        onView={setView}
        onWidth={setWidth}
        playhead={centre}
        playback={playback}
        onSeek={(seconds) => setPosition(seconds)}
        onDrag={onDrag}
      />
      <p className="align-hint">
        Drag a clip to move it (hold Shift for fine moves) · click to set the playhead · Ctrl/⌘ + wheel zooms · gain and Normalize are virtual
        and never change the recordings.
      </p>

      <div className="align-view">
        <canvas ref={canvas} className="align-canvas" aria-label="Aligned waveforms around the playhead" />
        <div className="align-controls">
          <label className="align-field align-position">
            Position
            <input
              type="range"
              aria-label="Position"
              min={viewSpan.start}
              max={viewSpan.end}
              step={0.01}
              value={centre}
              onChange={(event) => setPosition(Number(event.target.value))}
            />
          </label>
          <label className="select-label">
            Detail
            <select aria-label="Detail zoom" value={zoom} onChange={(event) => setZoom(Number(event.target.value))}>
              {ZOOMS.map((value) => (
                <option key={value} value={value}>
                  {value < 1 ? `${value * 1000} ms` : `${value} s`}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>

      <div className="align-footer">
        <span className="align-meta">
          {included.length} stem{included.length === 1 ? "" : "s"} · {duration.toFixed(1)} s at {(alignment.projectRate / 1000).toFixed(1)} kHz
          {reference ? ` · reference ${trackName(alignment, reference.manifest.trackId, trackLabel(reference))}` : ""}
        </span>
        <button
          className="button button-primary button-inline"
          type="button"
          disabled={busy || !alignment.analyzedAt || !included.length}
          title="WAV stems plus Ableton Live, REAPER, Audition and Audacity projects"
          onClick={() => void exportStems()}
        >
          Aligned stems ↓
        </button>
      </div>
    </div>
  );
}
