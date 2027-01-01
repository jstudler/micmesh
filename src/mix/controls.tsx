import { SILENCE_DB } from "./params";

export const fmtDb = (db: number) => (db <= SILENCE_DB ? "−∞" : `${db > 0 ? "+" : ""}${db.toFixed(1)}`);
export const fmtFreq = (hz: number) => (hz >= 1000 ? `${(hz / 1000).toFixed(hz >= 10_000 ? 1 : 2)}k` : `${Math.round(hz)}`);

export function Param({
  label,
  value,
  min,
  max,
  step,
  log = false,
  format,
  disabled,
  onChange,
  reset,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  log?: boolean;
  format: (value: number) => string;
  disabled?: boolean;
  onChange: (value: number) => void;
  reset?: number;
}) {
  const toSlider = (v: number) => (log ? (Math.log(v / min) / Math.log(max / min)) * 1000 : v);
  const fromSlider = (s: number) => (log ? Math.min(max, Math.max(min, min * Math.pow(max / min, s / 1000))) : s);
  return (
    <label className="mix-param">
      <span className="mix-param-label">{label}</span>
      <input
        type="range"
        min={log ? 0 : min}
        max={log ? 1000 : max}
        step={log ? 1 : (step ?? "any")}
        value={toSlider(value)}
        disabled={disabled}
        aria-label={label}
        aria-valuetext={format(value)}
        onChange={(event) => onChange(fromSlider(Number(event.target.value)))}
        onDoubleClick={() => reset !== undefined && onChange(reset)}
      />
      <output className="mix-param-value">{format(value)}</output>
    </label>
  );
}
