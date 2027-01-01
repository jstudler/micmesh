import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { loadAlignment } from "../align/model";
import type { ExportTrack } from "../rec/exporter";
import { exportTakeProject } from "../rec/projectExport";
import { downloadBlob, safeFileName } from "../rec/recorder";
import { bounceToFile } from "./bounceClient";
import { ChainEditor } from "./ChainEditor";
import { TakeNameField } from "../rec/TakeNameField";
import { MASTER_ID } from "./engine";
import { useMeters } from "./meters";
import { defaultMaster, defaultMix, defaultTrackMix, type MasterMix, type MixSettings, type TrackMix } from "./params";
import { engineSettings, mixPlan, trackName } from "./plan";
import { MixPlayer, type Transport } from "./player";
import { loadMix, saveMix } from "./store";
import { MasterStrip, TrackStrip, type Update } from "./Strip";

const fmtTime = (seconds: number) => {
  const s = Math.max(0, seconds);
  return `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, "0")}`;
};

function Ruler({ seconds, duration, onSeek }: { seconds: number; duration: number; onSeek: (seconds: number) => void }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const at = (event: PointerEvent<HTMLDivElement>) => {
    const box = ref.current?.getBoundingClientRect();
    if (!box || !box.width) return;
    onSeek(Math.max(0, Math.min(1, (event.clientX - box.left) / box.width)) * duration);
  };
  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const delta = { ArrowLeft: -1, ArrowRight: 1, PageDown: -10, PageUp: 10 }[event.key];
    if (delta !== undefined) {
      event.preventDefault();
      onSeek(Math.max(0, Math.min(duration, seconds + delta)));
    } else if (event.key === "Home") onSeek(0);
  };
  const step = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800].find((s) => duration / s <= 12) ?? 3600;
  const ticks = duration > 0 ? Array.from({ length: Math.floor(duration / step) + 1 }, (_, i) => i * step) : [];
  const fraction = duration > 0 ? Math.min(1, seconds / duration) : 0;
  return (
    <div
      ref={ref}
      className="mix-ruler"
      role="slider"
      tabIndex={0}
      aria-label="Playhead"
      aria-valuemin={0}
      aria-valuemax={Math.round(duration)}
      aria-valuenow={Math.round(seconds)}
      aria-valuetext={fmtTime(seconds)}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        at(event);
      }}
      onPointerMove={(event) => event.buttons && at(event)}
      onKeyDown={onKey}
    >
      {ticks.map((t) => (
        <span key={t} className="mix-tick" style={{ left: `${(t / duration) * 100}%` }}>
          {fmtTime(t).replace(/\.\d$/, "")}
        </span>
      ))}
      <span className="mix-playhead" style={{ left: `${fraction * 100}%` }} />
    </div>
  );
}

// Back to defaults, keeping the track names.
function resetMix(mix: MixSettings): MixSettings {
  const next = defaultMix();
  for (const [id, track] of Object.entries(mix.tracks)) if (track.name) next.tracks[id] = defaultTrackMix(track.name);
  return next;
}

function trackOf(mix: MixSettings, id: string): TrackMix {
  return mix.tracks[id] ?? defaultTrackMix("");
}

export function MixPanel({
  takeId,
  takeName,
  onRename,
  tracks,
  extra = {},
}: {
  takeId: string;
  takeName: string;
  onRename?: (name: string) => void;
  tracks: ExportTrack[];
  extra?: Record<string, unknown>;
}) {
  // The parent passes a fresh array on every render; only real changes rebuild the plan (and the player).
  const tracksKey = tracks
    .map(({ root, manifest }) => `${root}/${manifest.trackId}/${manifest.frames}/${manifest.segments.length}`)
    .join("|");
  const latest = useRef(tracks);
  latest.current = tracks;
  // eslint-disable-next-line react-hooks/exhaustive-deps -- tracksKey stands in for the unstable tracks array.
  const plan = useMemo(() => mixPlan(latest.current, loadAlignment(takeId)), [takeId, tracksKey]);
  const [mix, setMix] = useState(() => loadMix(takeId));
  // A track id, or MASTER_ID for the master bus.
  const [selected, setSelected] = useState(plan.tracks[0]?.id ?? MASTER_ID);
  const [transport, setTransport] = useState<Transport>({ playing: false, seconds: 0 });
  const [loop, setLoop] = useState(false);
  const [error, setError] = useState<string>();
  const [bouncing, setBouncing] = useState<number>();
  const [exporting, setExporting] = useState<{ fraction: number; label: string }>();
  const abort = useRef<AbortController | undefined>(undefined);
  const player = useRef<MixPlayer | undefined>(undefined);
  const register = useMeters(player);
  const duration = plan.frames / plan.rate;

  useEffect(() => {
    const instance = new MixPlayer(plan, setTransport, setError);
    player.current = instance;
    return () => {
      instance.close();
      if (player.current === instance) player.current = undefined;
    };
  }, [plan]);

  useEffect(() => player.current?.setTap(selected), [plan, selected]);

  const live = useMemo(() => engineSettings(mix, plan.tracks), [mix, plan]);
  useEffect(() => player.current?.setSettings(live), [live, plan]);
  useEffect(() => saveMix(takeId, mix), [takeId, mix]);
  useEffect(() => () => abort.current?.abort(), []);

  const updateTrack = (id: string, update: Update<TrackMix>) =>
    setMix((current) => {
      const tracks = Object.assign(Object.create(null) as MixSettings["tracks"], current.tracks);
      const track = trackOf(current, id);
      tracks[id] = { ...track, ...update(track) };
      return { ...current, tracks };
    });
  const updateMaster = (update: Update<MasterMix>) =>
    setMix((current) => ({ ...current, master: { ...current.master, ...update(current.master) } }));

  const play = () => {
    setError(undefined);
    player.current?.play().catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  };

  const bounce = async () => {
    const controller = new AbortController();
    abort.current = controller;
    setError(undefined);
    setBouncing(0);
    try {
      const file = await bounceToFile(takeId, plan, live, setBouncing, controller.signal);
      downloadBlob(file, safeFileName(`${takeName} - mix.wav`));
    } catch (e) {
      if (!(e instanceof DOMException && e.name === "AbortError")) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (abort.current === controller) abort.current = undefined;
      setBouncing(undefined);
    }
  };

  // A DAW project folder (Ableton Live, REAPER, Audition, Audacity) with the aligned audio and this mix.
  const exportProject = async () => {
    setError(undefined);
    setExporting({ fraction: 0, label: "Rendering" });
    try {
      await exportTakeProject({
        takeId,
        takeName,
        tracks: latest.current,
        extra,
        mix,
        onProgress: (fraction, label) => setExporting({ fraction, label }),
      });
    } catch (e) {
      if (!(e instanceof DOMException && e.name === "AbortError")) setError(e instanceof Error ? e.message : String(e));
    } finally {
      setExporting(undefined);
    }
  };

  const current = plan.tracks.find((t) => t.id === selected);
  const common = { rate: plan.rate, register, player, playing: transport.playing };
  let controls: ReactNode;
  if (current) {
    const settings = trackOf(mix, current.id);
    controls = (
      <ChainEditor
        key={current.id}
        kind="CHANNEL"
        name={trackName(mix, current)}
        id={current.id}
        settings={settings}
        {...common}
        onChange={(update) => updateTrack(current.id, update)}
        onReset={() => updateTrack(current.id, (t) => defaultTrackMix(t.name))}
      />
    );
  } else {
    controls = (
      <ChainEditor
        key={MASTER_ID}
        kind="MASTER"
        name="Master"
        id={MASTER_ID}
        settings={mix.master}
        {...common}
        onChange={updateMaster}
        onReset={() => updateMaster(() => defaultMaster())}
      />
    );
  }

  return (
    <div className="device-card mix-panel" data-testid="mix-panel" data-duration={duration.toFixed(3)} data-rate={plan.rate}>
      <div className="mix-head">
        <div>
          <p className="card-kicker">MIX</p>
          {onRename && <TakeNameField value={takeName} testId="mix-take-name" onCommit={onRename} />}
          <h3>
            {onRename ? "" : `${takeName} · `}
            {plan.tracks.length} {plan.tracks.length === 1 ? "track" : "tracks"} · {fmtTime(duration)} · {plan.rate / 1000} kHz
          </h3>
        </div>
        <button type="button" className="button-text" onClick={() => setMix(resetMix)}>
          Reset mix
        </button>
      </div>
      {!plan.aligned && (
        <p className="notice mix-hint" role="note">
          This take is not aligned yet, so tracks play from their own start. Align it in the Align tab first for a tight mix.
        </p>
      )}
      {error && (
        <div className="notice notice-error" role="alert">
          <p>{error}</p>
        </div>
      )}

      <div className="mix-transport">
        <button
          type="button"
          className="button button-primary button-inline"
          onClick={() => (transport.playing ? player.current?.pause() : play())}
          disabled={!plan.frames}
        >
          {transport.playing ? "Pause" : "Play"}
        </button>
        <button type="button" className="button button-secondary button-inline" onClick={() => player.current?.stop()}>
          Stop
        </button>
        <label className="mix-loop">
          <input
            type="checkbox"
            checked={loop}
            onChange={(event) => {
              setLoop(event.target.checked);
              player.current?.setLoop(event.target.checked);
            }}
          />
          Loop
        </label>
        <output className="mix-time" data-testid="mix-time">
          {fmtTime(transport.seconds)} / {fmtTime(duration)}
        </output>
      </div>
      <Ruler seconds={transport.seconds} duration={duration} onSeek={(s) => player.current?.seek(s)} />

      <div className="mix-console" role="group" aria-label="Mixer">
        {plan.tracks.map((track) => (
          <TrackStrip
            key={track.id}
            track={track}
            name={trackName(mix, track)}
            settings={trackOf(mix, track.id)}
            selected={track.id === selected}
            register={register}
            onSelect={() => setSelected(track.id)}
            onChange={(update) => updateTrack(track.id, update)}
          />
        ))}
        <MasterStrip
          settings={mix.master}
          selected={!current}
          register={register}
          onSelect={() => setSelected(MASTER_ID)}
          onChange={updateMaster}
        />
      </div>

      {controls}

      <div className="mix-bounce">
        {bouncing === undefined ? (
          <button
            type="button"
            className="button button-primary button-inline"
            onClick={() => void bounce()}
            disabled={!plan.frames || Boolean(exporting)}
          >
            Bounce mix
          </button>
        ) : (
          <>
            <progress max={1} value={bouncing} aria-label="Bounce progress" />
            <span className="mix-time">{Math.round(bouncing * 100)}%</span>
            <button type="button" className="button button-secondary button-inline" onClick={() => abort.current?.abort()}>
              Cancel
            </button>
          </>
        )}
        {exporting ? (
          <>
            <progress max={1} value={exporting.fraction} aria-label="Export progress" />
            <span className="mix-time">{exporting.label}</span>
          </>
        ) : (
          <button
            type="button"
            className="button button-secondary button-inline"
            onClick={() => void exportProject()}
            disabled={!plan.frames || bouncing !== undefined}
            title="Aligned WAVs plus Ableton Live, REAPER, Audition and Audacity projects with this mix"
            data-testid="mix-export"
          >
            Export project ↓
          </button>
        )}
        <span className="level-description">Stereo 24-bit WAV at {plan.rate / 1000} kHz, rendered offline.</span>
      </div>
    </div>
  );
}
