import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { loadAlignment } from "../align/model";
import { peakToMeter } from "../audio/levels";
import type { ExportTrack } from "../rec/exporter";
import { downloadBlob, safeFileName } from "../rec/recorder";
import { bounceToFile } from "./bounceClient";
import { Param, fmtDb } from "./controls";
import { EqEditor } from "./EqEditor";
import { LIMITS, MAX_NAME, defaultMix, defaultTrackMix, type MixSettings, type TrackMix } from "./params";
import { engineSettings, mixPlan, trackName, type PlanTrack } from "./plan";
import { MixPlayer, type Transport } from "./player";
import { loadMix, saveMix } from "./store";

const METER_STALE_MS = 300;
const METER_DECAY = 0.02;
const GR_RANGE_DB = 24;
// The peak readout (title, data-peak) holds its maximum this long.
const PEAK_HOLD_MS = 1500;

const fmtPan = (pan: number) => (Math.abs(pan) < 0.005 ? "C" : `${pan < 0 ? "L" : "R"}${Math.round(Math.abs(pan) * 100)}`);
const fmtTime = (seconds: number) => {
  const s = Math.max(0, seconds);
  return `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, "0")}`;
};

type MeterKind = "track" | "master" | "gr";
type MeterEntry = { element: HTMLElement; kind: MeterKind; id: string; shown: number; held: number; heldAt: number };

// One animation loop for every meter; values come straight from the player.
function useMeters(player: RefObject<MixPlayer | undefined>) {
  const entries = useRef(new Map<string, MeterEntry>());
  useEffect(() => {
    let frame = 0;
    const update = () => {
      const meters = player.current?.meters;
      const fresh = meters && performance.now() - meters.at < METER_STALE_MS;
      for (const [key, entry] of entries.current) {
        if (!entry.element.isConnected) {
          entries.current.delete(key);
          continue;
        }
        const fill = entry.element.firstElementChild as HTMLElement | null;
        if (entry.kind === "gr") {
          const db = fresh ? (meters.reductions[entry.id] ?? 0) : 0;
          if (fill) fill.style.width = `${Math.min(100, (-db / GR_RANGE_DB) * 100)}%`;
          entry.element.title = `Gain reduction ${db.toFixed(1)} dB`;
          continue;
        }
        const peak = fresh ? (entry.kind === "master" ? meters.master : (meters.tracks[entry.id] ?? 0)) : 0;
        const now = performance.now();
        if (peak >= entry.held || now - entry.heldAt > PEAK_HOLD_MS) {
          entry.held = peak;
          entry.heldAt = now;
          entry.element.dataset.peak = peak.toFixed(5);
          entry.element.title = `Peak ${peak > 0 ? (20 * Math.log10(peak)).toFixed(1) : "−∞"} dBFS`;
        }
        const target = peakToMeter(peak);
        entry.shown = target > entry.shown ? target : Math.max(target, entry.shown - METER_DECAY);
        if (fill) {
          fill.style.height = `${entry.shown * 100}%`;
          fill.classList.toggle("meter-warm", entry.shown > 0.7 && entry.shown <= 0.9);
          fill.classList.toggle("meter-hot", entry.shown > 0.9);
        }
      }
      if (meters) meters.read = true;
    };
    const draw = () => {
      update();
      frame = requestAnimationFrame(draw);
    };
    draw();
    // rAF stops for hidden pages; keep meters (and data-peak) alive at a low rate there.
    const fallback = window.setInterval(() => {
      if (document.hidden) update();
    }, 100);
    return () => {
      cancelAnimationFrame(frame);
      window.clearInterval(fallback);
    };
  }, [player]);
  return useCallback(
    (kind: MeterKind, id: string) => (element: HTMLElement | null) => {
      const key = `${kind}:${id}`;
      // Re-renders hand React a fresh callback, so keep the entry (and its peak hold) when only the callback changed.
      // Unmounted meters are pruned by the draw loop once they leave the document.
      if (element && entries.current.get(key)?.element !== element)
        entries.current.set(key, { element, kind, id, shown: 0, held: 0, heldAt: 0 });
    },
    [],
  );
}

type Register = ReturnType<typeof useMeters>;

function Fader({ label, value, onChange }: { label: string; value: number; onChange: (db: number) => void }) {
  return (
    <input
      className="mix-fader"
      type="range"
      min={LIMITS.gainDb[0]}
      max={LIMITS.gainDb[1]}
      step={0.1}
      value={value}
      aria-label={label}
      aria-valuetext={`${fmtDb(value)} dB`}
      title="Double-click for 0 dB"
      onChange={(event) => onChange(Number(event.target.value))}
      onDoubleClick={() => onChange(0)}
    />
  );
}

function Meter({ register, kind, id, label, testId }: { register: Register; kind: MeterKind; id: string; label: string; testId?: string }) {
  return (
    <div className="mix-meter" ref={register(kind, id)} role="img" aria-label={label} data-testid={testId} data-peak="0">
      <div className="mix-meter-fill" />
    </div>
  );
}

function Strip({
  track,
  name,
  settings,
  selected,
  register,
  onSelect,
  onChange,
}: {
  track: PlanTrack;
  name: string;
  settings: TrackMix;
  selected: boolean;
  register: Register;
  onSelect: () => void;
  onChange: (update: Partial<TrackMix>) => void;
}) {
  const eqOn = settings.eqOn && settings.eq.some((band) => band.on);
  return (
    <div className={`mix-strip ${selected ? "mix-strip-selected" : ""}`} data-testid={`mix-strip-${track.id}`}>
      <input
        className="mix-name"
        value={settings.name}
        placeholder={track.defaultName}
        maxLength={MAX_NAME}
        aria-label={`Name of ${name}`}
        title={name}
        onFocus={onSelect}
        onChange={(event) => onChange({ name: event.target.value })}
      />
      <div className="mix-inserts">
        {(
          [
            ["EQ", eqOn],
            ["Comp", settings.compressor.on],
            ["Sat", settings.saturator.on],
          ] as const
        ).map(([label, on]) => (
          <button
            key={label}
            type="button"
            className={`mix-insert ${on ? "mix-on" : ""}`}
            aria-label={`${label} of ${name}`}
            onClick={onSelect}
          >
            {label}
          </button>
        ))}
      </div>
      <Param
        label={`Pan ${name}`}
        value={settings.pan}
        min={-1}
        max={1}
        step={0.01}
        format={fmtPan}
        reset={0}
        onChange={(pan) => onChange({ pan })}
      />
      {track.channels === 2 && (
        <Param
          label={`Width ${name}`}
          value={settings.width}
          min={0}
          max={2}
          step={0.01}
          format={(w) => `${Math.round(w * 100)}%`}
          reset={1}
          onChange={(width) => onChange({ width })}
        />
      )}
      <div className="mix-fader-row">
        <Fader label={`${name} volume`} value={settings.gainDb} onChange={(gainDb) => onChange({ gainDb })} />
        <Meter register={register} kind="track" id={track.id} label={`${name} level`} />
      </div>
      <output className="mix-db">{fmtDb(settings.gainDb)} dB</output>
      <div className="mix-ms">
        <button
          type="button"
          className={`mix-mute ${settings.mute ? "mix-on" : ""}`}
          aria-pressed={settings.mute}
          aria-label={`Mute ${name}`}
          onClick={() => onChange({ mute: !settings.mute })}
        >
          M
        </button>
        <button
          type="button"
          className={`mix-solo ${settings.solo ? "mix-on" : ""}`}
          aria-pressed={settings.solo}
          aria-label={`Solo ${name}`}
          onClick={() => onChange({ solo: !settings.solo })}
        >
          S
        </button>
      </div>
      <span className="mix-strip-meta">
        {track.channels === 2 ? "Stereo" : "Mono"}
        {track.trimDb ? ` · trim ${fmtDb(track.trimDb)}` : ""}
      </span>
    </div>
  );
}

function Toggle({ on, label, onChange }: { on: boolean; label: string; onChange: (on: boolean) => void }) {
  return (
    <button
      type="button"
      className={`mix-insert mix-toggle ${on ? "mix-on" : ""}`}
      aria-pressed={on}
      aria-label={label}
      onClick={() => onChange(!on)}
    >
      {on ? "On" : "Off"}
    </button>
  );
}

function Editor({
  track,
  name,
  settings,
  rate,
  register,
  player,
  playing,
  onChange,
  onReset,
}: {
  track: PlanTrack;
  name: string;
  settings: TrackMix;
  rate: number;
  register: Register;
  player: RefObject<MixPlayer | undefined>;
  playing: boolean;
  onChange: (update: Partial<TrackMix>) => void;
  onReset: () => void;
}) {
  const c = settings.compressor;
  const s = settings.saturator;
  const comp = (update: Partial<TrackMix["compressor"]>) => onChange({ compressor: { ...c, ...update } });
  const sat = (update: Partial<TrackMix["saturator"]>) => onChange({ saturator: { ...s, ...update } });
  const ms = (v: number) => (v < 10 ? `${v.toFixed(1)} ms` : `${Math.round(v)} ms`);
  return (
    <div className="mix-editor" data-testid="mix-editor">
      <div className="mix-editor-title">
        <div>
          <p className="card-kicker">CHANNEL</p>
          <h3>{name}</h3>
        </div>
        <button type="button" className="button button-secondary button-inline" onClick={onReset}>
          Reset track
        </button>
      </div>
      <div className="mix-editor-grid">
        <EqEditor
          name={name}
          bands={settings.eq}
          eqOn={settings.eqOn}
          rate={rate}
          player={player}
          trackId={track.id}
          playing={playing}
          onChange={(eq) => onChange({ eq })}
          onToggle={(eqOn) => onChange({ eqOn })}
        />
        <section className="mix-editor-section" aria-label={`Compressor of ${name}`}>
          <div className="mix-editor-head">
            <h4>Compressor</h4>
            <Toggle on={c.on} label={`Compressor of ${name} on`} onChange={(on) => comp({ on })} />
          </div>
          <Param
            label="Threshold"
            value={c.thresholdDb}
            min={LIMITS.thresholdDb[0]}
            max={LIMITS.thresholdDb[1]}
            step={0.5}
            format={(v) => `${v.toFixed(1)} dB`}
            reset={-18}
            onChange={(thresholdDb) => comp({ thresholdDb })}
          />
          <Param
            label="Ratio"
            value={c.ratio}
            min={LIMITS.ratio[0]}
            max={LIMITS.ratio[1]}
            log
            format={(v) => `${v.toFixed(1)}:1`}
            reset={3}
            onChange={(ratio) => comp({ ratio })}
          />
          <Param
            label="Attack"
            value={c.attackMs}
            min={LIMITS.attackMs[0]}
            max={LIMITS.attackMs[1]}
            log
            format={ms}
            reset={10}
            onChange={(attackMs) => comp({ attackMs })}
          />
          <Param
            label="Release"
            value={c.releaseMs}
            min={LIMITS.releaseMs[0]}
            max={LIMITS.releaseMs[1]}
            log
            format={ms}
            reset={150}
            onChange={(releaseMs) => comp({ releaseMs })}
          />
          <Param
            label="Makeup"
            value={c.makeupDb}
            min={LIMITS.makeupDb[0]}
            max={LIMITS.makeupDb[1]}
            step={0.1}
            format={(v) => `${v.toFixed(1)} dB`}
            reset={0}
            onChange={(makeupDb) => comp({ makeupDb })}
          />
          <div className="mix-gr">
            <span className="mix-param-label">GR</span>
            <div className="mix-gr-bar" ref={register("gr", track.id)}>
              <div className="mix-gr-fill" />
            </div>
          </div>
        </section>
        <section className="mix-editor-section" aria-label={`Saturator of ${name}`}>
          <div className="mix-editor-head">
            <h4>Saturator</h4>
            <Toggle on={s.on} label={`Saturator of ${name} on`} onChange={(on) => sat({ on })} />
          </div>
          <Param
            label="Drive"
            value={s.driveDb}
            min={LIMITS.driveDb[0]}
            max={LIMITS.driveDb[1]}
            step={0.1}
            format={(v) => `${v.toFixed(1)} dB`}
            reset={6}
            onChange={(driveDb) => sat({ driveDb })}
          />
          <Param
            label="Dry/wet"
            value={s.mix}
            min={0}
            max={1}
            step={0.01}
            format={(v) => `${Math.round(v * 100)}%`}
            reset={1}
            onChange={(mix) => sat({ mix })}
          />
        </section>
      </div>
    </div>
  );
}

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

export function MixPanel({ takeId, takeName, tracks }: { takeId: string; takeName: string; tracks: ExportTrack[] }) {
  // The parent passes a fresh array on every render; only real changes rebuild the plan (and the player).
  const tracksKey = tracks
    .map(({ root, manifest }) => `${root}/${manifest.trackId}/${manifest.frames}/${manifest.segments.length}`)
    .join("|");
  const latest = useRef(tracks);
  latest.current = tracks;
  // eslint-disable-next-line react-hooks/exhaustive-deps -- tracksKey stands in for the unstable tracks array.
  const plan = useMemo(() => mixPlan(latest.current, loadAlignment(takeId)), [takeId, tracksKey]);
  const [mix, setMix] = useState(() => loadMix(takeId));
  const [selected, setSelected] = useState(plan.tracks[0]?.id);
  const [transport, setTransport] = useState<Transport>({ playing: false, seconds: 0 });
  const [loop, setLoop] = useState(false);
  const [error, setError] = useState<string>();
  const [bouncing, setBouncing] = useState<number>();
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

  const updateTrack = (id: string, update: Partial<TrackMix>) =>
    setMix((current) => {
      const tracks = Object.assign(Object.create(null) as MixSettings["tracks"], current.tracks);
      tracks[id] = { ...trackOf(current, id), ...update };
      return { ...current, tracks };
    });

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

  const current = plan.tracks.find((t) => t.id === selected);
  let controls: ReactNode = null;
  if (current) {
    const name = trackName(mix, current);
    controls = (
      <Editor
        track={current}
        name={name}
        settings={trackOf(mix, current.id)}
        rate={plan.rate}
        register={register}
        player={player}
        playing={transport.playing}
        onChange={(update) => updateTrack(current.id, update)}
        onReset={() => updateTrack(current.id, { ...defaultTrackMix(trackOf(mix, current.id).name) })}
      />
    );
  }

  return (
    <div className="device-card mix-panel" data-testid="mix-panel" data-duration={duration.toFixed(3)} data-rate={plan.rate}>
      <div className="mix-head">
        <div>
          <p className="card-kicker">MIX</p>
          <h3>
            {takeName} · {plan.tracks.length} {plan.tracks.length === 1 ? "track" : "tracks"} · {fmtTime(duration)} · {plan.rate / 1000} kHz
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
          <Strip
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
        <div className="mix-strip mix-master" data-testid="mix-master">
          <span className="mix-name mix-master-name">Master</span>
          <div className="mix-fader-row">
            <Fader label="Master volume" value={mix.master.gainDb} onChange={(gainDb) => setMix((m) => ({ ...m, master: { gainDb } }))} />
            <Meter register={register} kind="master" id="master" label="Master level" testId="master-meter" />
          </div>
          <output className="mix-db">{fmtDb(mix.master.gainDb)} dB</output>
        </div>
      </div>

      {controls}

      <div className="mix-bounce">
        {bouncing === undefined ? (
          <button type="button" className="button button-primary button-inline" onClick={() => void bounce()} disabled={!plan.frames}>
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
        <span className="level-description">Stereo 24-bit WAV at {plan.rate / 1000} kHz, rendered offline.</span>
      </div>
    </div>
  );
}
