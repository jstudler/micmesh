import { useId, type RefObject } from "react";
import { Knob } from "./controls";
import { KNEE_DB, compressorTransfer } from "./dynamics";
import { EqEditor } from "./EqEditor";
import { COMP_PLOT_DB, compPlotX, compPlotY, type Register } from "./meters";
import { LIMITS, defaultChain, type Chain, type CompressorParams } from "./params";
import type { MixPlayer } from "./player";
import type { Update } from "./Strip";

const fmtMs = (v: number) => (v < 10 ? `${v.toFixed(1)} ms` : `${Math.round(v)} ms`);
const fmtDb1 = (v: number) => `${v.toFixed(1)} dB`;

function Toggle({ on, label, onChange }: { on: boolean; label: string; onChange: () => void }) {
  return (
    <button type="button" className={`mix-insert mix-toggle ${on ? "mix-on" : ""}`} aria-pressed={on} aria-label={label} onClick={onChange}>
      {on ? "On" : "Off"}
    </button>
  );
}

// Static input → output curve (dB) with the live detector level as a dot; the dot and GR bar are driven by useMeters.
function TransferCurve({ params, on }: { params: CompressorParams; on: boolean }) {
  const clip = `comp-clip-${useId().replace(/[^A-Za-z0-9_-]/g, "")}`;
  const [lo, hi] = COMP_PLOT_DB;
  let d = "";
  for (let db = lo; db <= hi + 1e-9; db += 0.5)
    d += `${db === lo ? "M" : "L"}${compPlotX(db).toFixed(2)},${compPlotY(compressorTransfer(db, params)).toFixed(2)}`;
  const grid = [-48, -36, -24, -12];
  const t = compPlotX(params.thresholdDb);
  const knee = (compPlotX(params.thresholdDb + KNEE_DB / 2) - compPlotX(params.thresholdDb - KNEE_DB / 2)) / 2;
  return (
    <svg
      className={`mix-comp-curve ${on ? "" : "mix-comp-curve-off"}`}
      viewBox="0 0 100 100"
      role="img"
      aria-label={`Transfer curve: threshold ${params.thresholdDb.toFixed(1)} dB, ratio ${params.ratio.toFixed(1)}:1, knee ${KNEE_DB} dB, makeup ${params.makeupDb.toFixed(1)} dB`}
      data-testid="comp-curve"
    >
      <defs>
        <clipPath id={clip}>
          <rect x={0} y={0} width={100} height={100} />
        </clipPath>
      </defs>
      <rect className="mix-comp-knee" x={t - knee} y={0} width={2 * knee} height={100} />
      {grid.map((db) => (
        <g key={db} className="mix-eq-grid">
          <line x1={compPlotX(db)} x2={compPlotX(db)} y1={0} y2={100} />
          <line x1={0} x2={100} y1={compPlotY(db)} y2={compPlotY(db)} />
        </g>
      ))}
      <line className="mix-comp-unity" x1={0} y1={100} x2={100} y2={0} />
      <line className="mix-comp-threshold" x1={t} x2={t} y1={0} y2={100} />
      <g clipPath={`url(#${clip})`}>
        <path className="mix-comp-line" d={d} data-testid="comp-line" />
        <circle className="mix-comp-dot" r={3} cx={0} cy={100} style={{ visibility: "hidden" }} />
      </g>
      <text className="mix-comp-axis" x={2} y={8}>
        out
      </text>
      <text className="mix-comp-axis" x={98} y={97} textAnchor="end">
        in
      </text>
    </svg>
  );
}

function CompressorSection({
  name,
  meterId,
  settings,
  register,
  onChange,
}: {
  name: string;
  meterId: string;
  settings: Chain;
  register: Register;
  onChange: (update: Update<Chain>) => void;
}) {
  const c = settings.compressor;
  const d = defaultChain().compressor;
  const comp = (update: Partial<CompressorParams>) => onChange((t) => ({ compressor: { ...t.compressor, ...update } }));
  return (
    <section className="mix-editor-section mix-comp" aria-label={`Compressor of ${name}`}>
      <div className="mix-editor-head">
        <h4>Compressor</h4>
        <Toggle
          on={c.on}
          label={`Compressor of ${name} on`}
          onChange={() => onChange((t) => ({ compressor: { ...t.compressor, on: !t.compressor.on } }))}
        />
      </div>
      <div className="mix-comp-meter" ref={register("comp", meterId)} data-testid="comp-meter" data-makeup={c.makeupDb} data-gr="0">
        <TransferCurve params={c} on={c.on} />
        <div className="mix-gr" title="Gain reduction (current, with the recent peak marked)">
          <span className="mix-param-label">GR</span>
          <div className="mix-gr-bar" role="img" aria-label={`Gain reduction of ${name}`}>
            <div className="mix-gr-fill" />
            <div className="mix-gr-peak" hidden />
          </div>
          <output className="mix-gr-value">0.0 dB</output>
        </div>
      </div>
      <div className="mix-knob-row">
        <Knob
          label="Threshold"
          caption="Thresh"
          value={c.thresholdDb}
          min={LIMITS.thresholdDb[0]}
          max={LIMITS.thresholdDb[1]}
          step={0.5}
          format={fmtDb1}
          reset={d.thresholdDb}
          active={c.on}
          onChange={(thresholdDb) => comp({ thresholdDb })}
        />
        <Knob
          label="Ratio"
          caption="Ratio"
          value={c.ratio}
          min={LIMITS.ratio[0]}
          max={LIMITS.ratio[1]}
          log
          format={(v) => `${v.toFixed(1)}:1`}
          reset={d.ratio}
          active={c.on}
          onChange={(ratio) => comp({ ratio })}
        />
        <Knob
          label="Attack"
          caption="Attack"
          value={c.attackMs}
          min={LIMITS.attackMs[0]}
          max={LIMITS.attackMs[1]}
          log
          format={fmtMs}
          reset={d.attackMs}
          active={c.on}
          onChange={(attackMs) => comp({ attackMs })}
        />
        <Knob
          label="Release"
          caption="Release"
          value={c.releaseMs}
          min={LIMITS.releaseMs[0]}
          max={LIMITS.releaseMs[1]}
          log
          format={fmtMs}
          reset={d.releaseMs}
          active={c.on}
          onChange={(releaseMs) => comp({ releaseMs })}
        />
        <Knob
          label="Makeup"
          caption="Makeup"
          value={c.makeupDb}
          min={LIMITS.makeupDb[0]}
          max={LIMITS.makeupDb[1]}
          step={0.1}
          format={fmtDb1}
          reset={d.makeupDb}
          active={c.on}
          onChange={(makeupDb) => comp({ makeupDb })}
        />
      </div>
    </section>
  );
}

function SaturatorSection({ name, settings, onChange }: { name: string; settings: Chain; onChange: (update: Update<Chain>) => void }) {
  const s = settings.saturator;
  const d = defaultChain().saturator;
  const sat = (update: Partial<Chain["saturator"]>) => onChange((t) => ({ saturator: { ...t.saturator, ...update } }));
  return (
    <section className="mix-editor-section mix-sat" aria-label={`Saturator of ${name}`}>
      <div className="mix-editor-head">
        <h4>Saturator</h4>
        <Toggle
          on={s.on}
          label={`Saturator of ${name} on`}
          onChange={() => onChange((t) => ({ saturator: { ...t.saturator, on: !t.saturator.on } }))}
        />
      </div>
      <div className="mix-knob-row">
        <Knob
          label="Drive"
          caption="Drive"
          value={s.driveDb}
          min={LIMITS.driveDb[0]}
          max={LIMITS.driveDb[1]}
          step={0.1}
          format={fmtDb1}
          reset={d.driveDb}
          active={s.on}
          onChange={(driveDb) => sat({ driveDb })}
        />
        <Knob
          label="Dry/wet"
          caption="Dry/wet"
          value={s.mix}
          min={0}
          max={1}
          step={0.01}
          format={(v) => `${Math.round(v * 100)}%`}
          reset={d.mix}
          active={s.on}
          onChange={(mix) => sat({ mix })}
        />
      </div>
    </section>
  );
}

// Detail view of the selected channel or the master: Equalizer on the left, Compressor and Saturator stacked on the right.
export function ChainEditor({
  kind,
  name,
  id,
  settings,
  rate,
  register,
  player,
  playing,
  onChange,
  onReset,
}: {
  kind: "CHANNEL" | "MASTER";
  name: string;
  // Track id, or MASTER_ID for the master (spectrum tap and compressor meter).
  id: string;
  settings: Chain;
  rate: number;
  register: Register;
  player: RefObject<MixPlayer | undefined>;
  playing: boolean;
  onChange: (update: Update<Chain>) => void;
  onReset: () => void;
}) {
  return (
    <div className="mix-editor" data-testid="mix-editor" data-kind={kind.toLowerCase()}>
      <div className="mix-editor-title">
        <div>
          <p className="card-kicker">{kind}</p>
          <h3>{name}</h3>
        </div>
        <button type="button" className="button button-secondary button-inline" onClick={onReset}>
          {kind === "MASTER" ? "Reset master" : "Reset track"}
        </button>
      </div>
      <div className="mix-editor-grid">
        <EqEditor
          name={name}
          bands={settings.eq}
          eqOn={settings.eqOn}
          rate={rate}
          player={player}
          trackId={id}
          playing={playing}
          onChange={(update) => onChange((t) => ({ eq: update(t.eq) }))}
          onToggle={(eqOn) => onChange(() => ({ eqOn }))}
        />
        <div className="mix-editor-side">
          <CompressorSection name={name} meterId={id} settings={settings} register={register} onChange={onChange} />
          <SaturatorSection name={name} settings={settings} onChange={onChange} />
        </div>
      </div>
    </div>
  );
}
