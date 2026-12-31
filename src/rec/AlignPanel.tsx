import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { HOST_ID } from "../../shared/protocol";
import { alignRequest } from "../align/client";
import {
  DEFAULT_PROJECT_RATE,
  IDENTITY,
  PROJECT_RATES,
  driftPpm,
  effectiveMapping,
  isLowConfidence,
  loadAlignment,
  mappingFrom,
  offsetMs,
  saveAlignment,
  timeline,
  type AutoAlignment,
  type Mapping,
  type TakeAlignment,
  type TrackAlignment,
} from "../align/model";
import { metadataMapping, trackTiming, type TakeClocks } from "../align/stage1";
import { exportAlignedZip, type ExportTrack } from "./exporter";

const ZOOMS = [0.02, 0.1, 0.5, 2] as const;
const PREVIEW_SECONDS = 6;
const COLOURS = ["#c6f36b", "#6bd3f3", "#f3a76b", "#d36bf3", "#f36b8a", "#f3e16b"];

const trackLabel = ({ manifest }: ExportTrack) => `${manifest.deviceName} · ${manifest.channelName}`;

// The reference defaults to the host's longest track: it was recorded on the
// device whose clock everything else was measured against.
function defaultReference(tracks: ExportTrack[]): string {
  const sorted = [...tracks].sort(
    (a, b) =>
      Number(b.manifest.deviceId === HOST_ID) - Number(a.manifest.deviceId === HOST_ID) ||
      b.manifest.frames / b.manifest.sampleRate - a.manifest.frames / a.manifest.sampleRate,
  );
  return sorted[0]?.manifest.trackId ?? "";
}

function initialAlignment(takeId: string, tracks: ExportTrack[]): TakeAlignment {
  const saved = loadAlignment(takeId);
  const ids = new Set(tracks.map((track) => track.manifest.trackId));
  const base: TakeAlignment =
    saved && ids.has(saved.referenceTrackId)
      ? saved
      : { v: 1, takeId, referenceTrackId: defaultReference(tracks), projectRate: DEFAULT_PROJECT_RATE, tracks: {} };
  const entries: Record<string, TrackAlignment> = {};
  for (const id of ids) entries[id] = base.tracks[id] ?? { polarity: 1, include: true };
  return { ...base, tracks: entries };
}

function mappingOf(alignment: TakeAlignment, trackId: string): Mapping {
  return trackId === alignment.referenceTrackId ? IDENTITY : effectiveMapping(alignment.tracks[trackId]);
}

function describe(auto: AutoAlignment | undefined, manual: boolean, reference: boolean): string {
  if (reference) return "Reference";
  if (manual) return "Manual";
  if (!auto) return "Not analysed";
  if (auto.source === "audio") return `Audio · ${Math.round(auto.confidence * 100)}%`;
  if (auto.source === "metadata") return "Clock only";
  return "Unplaced";
}

function NumberField({ label, value, digits, disabled, onCommit }: { label: string; value: number; digits: number; disabled?: boolean; onCommit: (value: number) => void }) {
  const [text, setText] = useState(value.toFixed(digits));
  useEffect(() => setText(value.toFixed(digits)), [value, digits]);
  const commit = () => {
    const parsed = Number(text.replace(",", "."));
    if (Number.isFinite(parsed)) onCommit(parsed);
    else setText(value.toFixed(digits));
  };
  return (
    <input
      className="text-input align-number"
      aria-label={label}
      inputMode="decimal"
      disabled={disabled}
      value={text}
      onChange={(event) => setText(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") commit();
      }}
    />
  );
}

export function AlignPanel({
  takeId,
  takeName,
  tracks,
  clocks,
  extra,
  onClose,
}: {
  takeId: string;
  takeName: string;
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
  const [playing, setPlaying] = useState(false);
  const canvas = useRef<HTMLCanvasElement>(null);
  const audio = useRef<{ context: AudioContext; source?: AudioBufferSourceNode }>(undefined);
  const analysing = useRef(false);

  const byId = useMemo(() => new Map(tracks.map((track) => [track.manifest.trackId, track])), [tracks]);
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

  const included = tracks.filter(
    (track) => alignment.tracks[track.manifest.trackId]?.include !== false || track.manifest.trackId === alignment.referenceTrackId,
  );
  const span = timeline(
    included.map(({ manifest }) => ({
      trackId: manifest.trackId,
      frames: manifest.frames,
      sampleRate: manifest.sampleRate,
      mapping: mappingOf(alignment, manifest.trackId),
    })),
    alignment.projectRate,
  );
  const duration = span.frames / alignment.projectRate;
  const centre = position ?? span.start + duration / 2;

  const analyse = useCallback(
    async (referenceTrackId: string) => {
      const ref = byId.get(referenceTrackId);
      if (!ref || analysing.current) return;
      analysing.current = true;
      setError("");
      setStatus({ label: "Starting", fraction: 0 });
      try {
        const others = tracks.filter((track) => track.manifest.trackId !== referenceTrackId);
        const refTiming = trackTiming(ref.manifest, clocks);
        const priors: Record<string, Mapping | undefined> = {};
        for (const track of others) priors[track.manifest.trackId] = metadataMapping(refTiming, trackTiming(track.manifest, clocks));
        const results = await alignRequest({ type: "analyze", reference: ref, tracks: others, priors }, (fraction, label) =>
          setStatus({ fraction, label }),
        );
        update((current) => {
          const next: TakeAlignment = { ...current, referenceTrackId, analyzedAt: Date.now(), tracks: { ...current.tracks } };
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
    if (!alignment.analyzedAt) void analyse(alignment.referenceTrackId);
    // Only on open: later runs are started by the user.
  }, []);

  // Waveform excerpt around the chosen position.
  const placementKey = JSON.stringify(included.map(({ manifest }) => [manifest.trackId, mappingOf(alignment, manifest.trackId), alignment.tracks[manifest.trackId]?.polarity]));
  useEffect(() => {
    if (status || !included.length) return;
    let cancelled = false;
    const rate = 48_000;
    const start = centre - zoom / 2;
    const timer = window.setTimeout(() => {
      alignRequest({
        type: "excerpt",
        tracks: included.map((track) => ({
          ...track,
          mapping: mappingOf(alignment, track.manifest.trackId),
          gain: alignment.tracks[track.manifest.trackId]?.polarity ?? 1,
        })),
        start,
        frames: Math.round(zoom * rate),
        rate,
      })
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
      const colour = COLOURS[tracks.findIndex((track) => track.manifest.trackId === excerpt.ids[index]) % COLOURS.length];
      context.strokeStyle = colour;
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
  }, [excerpt, tracks]);

  const stopPreview = () => {
    audio.current?.source?.stop();
    if (audio.current) audio.current.source = undefined;
    setPlaying(false);
  };

  useEffect(() => () => void audio.current?.context.close(), []);

  const preview = async () => {
    if (playing) return stopPreview();
    const context = audio.current?.context ?? new AudioContext();
    audio.current = { context };
    await context.resume();
    const chosen = included.filter((track) => !solo.size || solo.has(track.manifest.trackId));
    if (!chosen.length) return;
    const rate = context.sampleRate;
    const frames = Math.round(PREVIEW_SECONDS * rate);
    const data = await alignRequest({
      type: "excerpt",
      tracks: chosen.map((track) => ({
        ...track,
        mapping: mappingOf(alignment, track.manifest.trackId),
        gain: alignment.tracks[track.manifest.trackId]?.polarity ?? 1,
      })),
      start: centre - 1,
      frames,
      rate,
    });
    const buffer = context.createBuffer(1, frames, rate);
    const mix = buffer.getChannelData(0);
    let peak = 0;
    for (const samples of data) for (let i = 0; i < frames; i++) mix[i] += samples[i];
    for (const value of mix) peak = Math.max(peak, Math.abs(value));
    if (peak > 0.9) for (let i = 0; i < frames; i++) mix[i] *= 0.9 / peak;
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    source.onended = () => setPlaying(false);
    source.start();
    audio.current.source = source;
    setPlaying(true);
  };

  const exportStems = async () => {
    setError("");
    setStatus({ label: "Rendering", fraction: 0 });
    try {
      await exportAlignedZip(takeName, included, alignment, span, extra, (fraction, label) => setStatus({ fraction, label }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Export failed.");
    } finally {
      setStatus(undefined);
    }
  };

  const busy = Boolean(status);

  return (
    <div className="align-panel" data-testid="align-panel">
      <div className="align-head">
        <div>
          <p className="card-kicker">ALIGN</p>
          <h3>{takeName}</h3>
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
              void analyse(id);
            }}
          >
            {tracks.map((track) => (
              <option key={track.manifest.trackId} value={track.manifest.trackId}>
                {trackLabel(track)}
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
        <button className="button button-secondary button-inline" type="button" disabled={busy} onClick={() => void analyse(alignment.referenceTrackId)}>
          Re-analyse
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

      <ul className="align-tracks">
        {tracks.map((track, index) => {
          const id = track.manifest.trackId;
          const entry = alignment.tracks[id];
          const isReference = id === alignment.referenceTrackId;
          const mapping = mappingOf(alignment, id);
          const setMapping = (next: Mapping) => updateTrack(id, { manual: next });
          const nudge = (ms: number) => setMapping(mappingFrom(offsetMs(mapping) + ms, driftPpm(mapping)));
          const low = !isReference && !entry?.manual && isLowConfidence(entry?.auto);
          return (
            <li key={id} className="align-track" data-testid={`align-track-${id}`} data-source={isReference ? "reference" : entry?.manual ? "manual" : entry?.auto?.source ?? "none"}>
              <div className="align-track-head">
                <span className="align-swatch" style={{ background: COLOURS[index % COLOURS.length] }} />
                <strong>{trackLabel(track)}</strong>
                <span className={`track-state ${low ? "track-state-error" : "track-state-done"}`}>{describe(entry?.auto, Boolean(entry?.manual), isReference)}</span>
                {entry?.auto?.residualMs !== undefined && !entry.manual && <span className="align-meta">±{entry.auto.residualMs.toFixed(2)} ms</span>}
              </div>
              {!isReference && entry?.auto?.warning && !entry.manual && <p className="align-warning">{entry.auto.warning}</p>}
              <div className="align-track-controls">
                <label className="align-field">
                  Offset (ms)
                  <NumberField label="Offset (ms)" value={offsetMs(mapping)} digits={2} disabled={isReference || busy} onCommit={(ms) => setMapping(mappingFrom(ms, driftPpm(mapping)))} />
                </label>
                <div className="align-nudge" role="group" aria-label="Nudge">
                  {[-10, -1, 1, 10].map((ms) => (
                    <button key={ms} className="button button-secondary button-inline" type="button" disabled={isReference || busy} aria-label={`Nudge ${ms > 0 ? "later" : "earlier"} ${Math.abs(ms)} ms`} onClick={() => nudge(ms)}>
                      {ms > 0 ? `+${ms}` : ms}
                    </button>
                  ))}
                </div>
                <label className="align-field">
                  Drift (ppm)
                  <NumberField label="Drift (ppm)" value={driftPpm(mapping)} digits={1} disabled={isReference || busy} onCommit={(ppm) => setMapping(mappingFrom(offsetMs(mapping), ppm))} />
                </label>
                <button
                  className="button button-secondary button-inline"
                  type="button"
                  aria-pressed={entry?.polarity === -1}
                  title="Invert polarity"
                  onClick={() => updateTrack(id, { polarity: entry?.polarity === -1 ? 1 : -1 })}
                >
                  Ø
                </button>
                <button
                  className="button button-secondary button-inline"
                  type="button"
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
                  Solo
                </button>
                <label className="align-check">
                  <input type="checkbox" checked={isReference || entry?.include !== false} disabled={isReference} onChange={(event) => updateTrack(id, { include: event.target.checked })} />
                  Include
                </label>
                {entry?.manual && (
                  <button className="button-text" type="button" onClick={() => updateTrack(id, { manual: undefined })}>
                    Reset to auto
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ul>

      <div className="align-view">
        <canvas ref={canvas} className="align-canvas" aria-label="Aligned waveforms" />
        <div className="align-controls">
          <label className="align-field align-position">
            Position
            <input
              type="range"
              aria-label="Position"
              min={span.start}
              max={span.start + duration}
              step={0.01}
              value={centre}
              onChange={(event) => setPosition(Number(event.target.value))}
            />
          </label>
          <label className="select-label">
            Zoom
            <select aria-label="Zoom" value={zoom} onChange={(event) => setZoom(Number(event.target.value))}>
              {ZOOMS.map((value) => (
                <option key={value} value={value}>
                  {value < 1 ? `${value * 1000} ms` : `${value} s`}
                </option>
              ))}
            </select>
          </label>
          <button className="button button-secondary button-inline" type="button" disabled={busy || !included.length} onClick={() => void preview()}>
            {playing ? "Stop" : "▶ Preview"}
          </button>
        </div>
      </div>

      <div className="align-footer">
        <span className="align-meta">
          {included.length} stem{included.length === 1 ? "" : "s"} · {duration.toFixed(1)} s at {(alignment.projectRate / 1000).toFixed(1)} kHz
          {reference ? ` · reference ${trackLabel(reference)}` : ""}
        </span>
        <button className="button button-primary button-inline" type="button" disabled={busy || !alignment.analyzedAt || !included.length} onClick={() => void exportStems()}>
          Aligned stems ↓
        </button>
      </div>
    </div>
  );
}
