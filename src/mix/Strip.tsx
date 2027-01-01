import { Knob, Param, fmtDb, fmtFreq } from "./controls";
import type { Register } from "./meters";
import { LIMITS, MAX_NAME, defaultChain, type Chain, type EqType, type MasterMix, type TrackMix } from "./params";
import type { PlanTrack } from "./plan";

// Updates are computed from the latest settings, so quick successive edits never undo each other.
export type Update<T> = (current: T) => Partial<T>;

const LOW_CUTS = new Set<EqType>(["lowcut48", "lowcut12"]);
const LOW_CUT_RANGE = [20, 2000] as const;

export const fmtPan = (pan: number) => (Math.abs(pan) < 0.005 ? "C" : `${pan < 0 ? "L" : "R"}${Math.round(Math.abs(pan) * 100)}`);
export const fmtWidth = (width: number) => `${Math.round(width * 100)}%`;

// The band the strip's Lo-cut knob drives: the first low cut, else band 1.
export const lowCutIndex = (chain: Chain) =>
  Math.max(
    0,
    chain.eq.findIndex((band) => LOW_CUTS.has(band.type)),
  );

export function Fader({ label, value, onChange }: { label: string; value: number; onChange: (db: number) => void }) {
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

function Meter({
  register,
  kind,
  id,
  label,
  testId,
}: {
  register: Register;
  kind: "track" | "master";
  id: string;
  label: string;
  testId?: string;
}) {
  return (
    <div className="mix-meter" ref={register(kind, id)} role="img" aria-label={label} data-testid={testId} data-peak="0">
      <div className="mix-meter-fill" />
    </div>
  );
}

// Insert switches and the quick knobs every strip (channel or master) shares.
function StripChain({
  name,
  settings,
  stereo,
  onChange,
}: {
  name: string;
  settings: Chain;
  stereo: boolean;
  onChange: (update: Update<Chain>) => void;
}) {
  const c = settings.compressor;
  const s = settings.saturator;
  const cut = lowCutIndex(settings);
  const band = settings.eq[cut];
  const cutOn = settings.eqOn && band.on && LOW_CUTS.has(band.type);
  const eqActive = settings.eq.some((b) => b.on);
  const defaults = defaultChain();
  return (
    <>
      <div className="mix-inserts">
        <button
          type="button"
          className={`mix-insert ${settings.eqOn ? "mix-on" : ""} ${eqActive ? "" : "mix-insert-idle"}`}
          aria-pressed={settings.eqOn}
          aria-label={`${name} equalizer`}
          title={eqActive ? "Equalizer on/off" : "Equalizer on/off (no band is active)"}
          onClick={() => onChange((t) => ({ eqOn: !t.eqOn }))}
        >
          EQ
        </button>
        <button
          type="button"
          className={`mix-insert ${c.on ? "mix-on" : ""}`}
          aria-pressed={c.on}
          aria-label={`${name} compressor`}
          title="Compressor on/off"
          onClick={() => onChange((t) => ({ compressor: { ...t.compressor, on: !t.compressor.on } }))}
        >
          Comp
        </button>
        <button
          type="button"
          className={`mix-insert ${s.on ? "mix-on" : ""}`}
          aria-pressed={s.on}
          aria-label={`${name} saturator`}
          title="Saturator on/off"
          onClick={() => onChange((t) => ({ saturator: { ...t.saturator, on: !t.saturator.on } }))}
        >
          Sat
        </button>
      </div>
      <div className="mix-strip-knobs">
        <Knob
          label={`${name} low cut`}
          caption="Lo-cut"
          value={Math.min(LOW_CUT_RANGE[1], Math.max(LOW_CUT_RANGE[0], band.freq))}
          min={LOW_CUT_RANGE[0]}
          max={LOW_CUT_RANGE[1]}
          log
          active={cutOn}
          format={(f) => (cutOn ? fmtFreq(f) : "Off")}
          onChange={(freq) =>
            onChange((t) => ({
              eqOn: true,
              eq: t.eq.map((b, i) => (i === cut ? { ...b, on: true, freq, type: LOW_CUTS.has(b.type) ? b.type : "lowcut48" } : b)),
            }))
          }
          onReset={() => onChange((t) => ({ eq: t.eq.map((b, i) => (i === cut ? { ...b, on: false } : b)) }))}
        />
        <Knob
          label={`${name} compressor threshold`}
          caption="Thresh"
          value={c.thresholdDb}
          min={LIMITS.thresholdDb[0]}
          max={LIMITS.thresholdDb[1]}
          step={0.5}
          active={c.on}
          format={(v) => `${v.toFixed(1)} dB`}
          onChange={(thresholdDb) => onChange((t) => ({ compressor: { ...t.compressor, thresholdDb, on: true } }))}
          onReset={() => onChange((t) => ({ compressor: { ...t.compressor, thresholdDb: defaults.compressor.thresholdDb } }))}
        />
        <Knob
          label={`${name} drive`}
          caption="Drive"
          value={s.driveDb}
          min={LIMITS.driveDb[0]}
          max={LIMITS.driveDb[1]}
          step={0.1}
          active={s.on}
          format={(v) => `${v.toFixed(1)} dB`}
          onChange={(driveDb) => onChange((t) => ({ saturator: { ...t.saturator, driveDb, on: driveDb > 0 } }))}
          onReset={() => onChange(() => ({ saturator: { ...defaults.saturator } }))}
        />
        <Knob
          label={`${name} width`}
          caption="Width"
          value={settings.width}
          min={LIMITS.width[0]}
          max={LIMITS.width[1]}
          step={0.01}
          bipolar
          disabled={!stereo}
          title={stereo ? undefined : "Mono source: width has no effect"}
          active={settings.width !== 1}
          format={fmtWidth}
          reset={1}
          onChange={(width) => onChange(() => ({ width }))}
        />
      </div>
      <button
        type="button"
        className={`mix-insert mix-invert ${settings.invert ? "mix-on" : ""}`}
        aria-pressed={settings.invert}
        aria-label={`Invert polarity of ${name}`}
        title="Invert polarity (phase)"
        onClick={() => onChange((t) => ({ invert: !t.invert }))}
      >
        Ø
      </button>
    </>
  );
}

export function TrackStrip({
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
  onChange: (update: Update<TrackMix>) => void;
}) {
  return (
    <div
      className={`mix-strip ${selected ? "mix-strip-selected" : ""}`}
      data-testid={`mix-strip-${track.id}`}
      data-selected={selected}
      onPointerDownCapture={onSelect}
      onFocusCapture={onSelect}
    >
      <input
        className="mix-name"
        value={settings.name}
        placeholder={track.defaultName}
        maxLength={MAX_NAME}
        aria-label={`Name of ${name}`}
        title={name}
        onChange={(event) => onChange(() => ({ name: event.target.value }))}
      />
      <StripChain name={name} settings={settings} stereo={track.channels === 2} onChange={onChange} />
      <Param
        label={`Pan ${name}`}
        value={settings.pan}
        min={-1}
        max={1}
        step={0.01}
        format={fmtPan}
        reset={0}
        onChange={(pan) => onChange(() => ({ pan }))}
      />
      <div className="mix-fader-row">
        <Fader label={`${name} volume`} value={settings.gainDb} onChange={(gainDb) => onChange(() => ({ gainDb }))} />
        <Meter register={register} kind="track" id={track.id} label={`${name} level`} />
      </div>
      <output className="mix-db">{fmtDb(settings.gainDb)} dB</output>
      <div className="mix-ms">
        <button
          type="button"
          className={`mix-mute ${settings.mute ? "mix-on" : ""}`}
          aria-pressed={settings.mute}
          aria-label={`Mute ${name}`}
          onClick={() => onChange((t) => ({ mute: !t.mute }))}
        >
          M
        </button>
        <button
          type="button"
          className={`mix-solo ${settings.solo ? "mix-on" : ""}`}
          aria-pressed={settings.solo}
          aria-label={`Solo ${name}`}
          onClick={() => onChange((t) => ({ solo: !t.solo }))}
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

export function MasterStrip({
  settings,
  selected,
  register,
  onSelect,
  onChange,
}: {
  settings: MasterMix;
  selected: boolean;
  register: Register;
  onSelect: () => void;
  onChange: (update: Update<MasterMix>) => void;
}) {
  return (
    <div
      className={`mix-strip mix-master ${selected ? "mix-strip-selected" : ""}`}
      data-testid="mix-master"
      data-selected={selected}
      onPointerDownCapture={onSelect}
      onFocusCapture={onSelect}
    >
      <button type="button" className="mix-name mix-master-name" aria-label="Select master" aria-pressed={selected} onClick={onSelect}>
        Master
      </button>
      <StripChain name="Master" settings={settings} stereo onChange={onChange} />
      <div className="mix-fader-row">
        <Fader label="Master volume" value={settings.gainDb} onChange={(gainDb) => onChange(() => ({ gainDb }))} />
        <Meter register={register} kind="master" id="master" label="Master level" testId="master-meter" />
      </div>
      <output className="mix-db">{fmtDb(settings.gainDb)} dB</output>
    </div>
  );
}
