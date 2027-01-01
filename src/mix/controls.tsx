import { useEffect, useRef, type KeyboardEvent, type PointerEvent } from "react";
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

// Pixels of vertical drag that sweep the whole range; Shift drags five times finer.
const KNOB_DRAG_PX = 160;
const KNOB_FINE = 0.2;
const KNOB_SWEEP = 270;

// Normalised 0…1 position of a value, linear or logarithmic.
export function knobPosition(value: number, min: number, max: number, log = false): number {
  const t = log ? Math.log(value / min) / Math.log(max / min) : (value - min) / (max - min);
  return Math.min(1, Math.max(0, Number.isFinite(t) ? t : 0));
}

export function knobValue(position: number, min: number, max: number, log = false, step?: number): number {
  const t = Math.min(1, Math.max(0, position));
  const raw = log ? min * Math.pow(max / min, t) : min + t * (max - min);
  const snapped = step ? Math.round(raw / step) * step : raw;
  return Math.min(max, Math.max(min, Number(snapped.toFixed(6))));
}

const point = (angle: number, r: number): [x: number, y: number] => {
  const a = ((angle - 90) * Math.PI) / 180;
  return [14 + r * Math.cos(a), 14 + r * Math.sin(a)];
};
const polar = (angle: number, r: number) =>
  point(angle, r)
    .map((v) => v.toFixed(2))
    .join(",");

const arc = (from: number, to: number, r: number) =>
  `M${polar(from, r)}A${r},${r} 0 ${Math.abs(to - from) > 180 ? 1 : 0} ${to > from ? 1 : 0} ${polar(to, r)}`;

// Rotary control: vertical drag, wheel, arrows (Shift fine), Page Up/Down, Home/End; double-click resets.
export function Knob({
  label,
  caption,
  value,
  min,
  max,
  step,
  log = false,
  format,
  reset,
  onReset,
  onChange,
  active = true,
  disabled = false,
  title,
  bipolar = false,
}: {
  label: string;
  caption: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  log?: boolean;
  format: (value: number) => string;
  reset?: number;
  onReset?: () => void;
  onChange: (value: number) => void;
  // Dimmed when the processing it controls is off.
  active?: boolean;
  disabled?: boolean;
  title?: string;
  // The arc starts at the centre (e.g. width 1 = as is).
  bipolar?: boolean;
}) {
  const element = useRef<HTMLDivElement | null>(null);
  const drag = useRef<{ pointer: number; y: number; position: number } | undefined>(undefined);
  const position = knobPosition(value, min, max, log);
  const set = (p: number) => {
    const next = knobValue(p, min, max, log, step);
    if (next !== value) onChange(next);
  };
  const latest = useRef({ position, set, disabled });
  latest.current = { position, set, disabled };

  useEffect(() => {
    const node = element.current;
    if (!node) return;
    const onWheel = (event: WheelEvent) => {
      const { position, set, disabled } = latest.current;
      if (disabled) return;
      event.preventDefault();
      const pixels = event.deltaMode === 1 ? event.deltaY * 33 : event.deltaMode === 2 ? event.deltaY * 400 : event.deltaY;
      set(position - (Math.max(-300, Math.min(300, pixels)) / 1000) * (event.shiftKey ? KNOB_FINE : 1));
    };
    node.addEventListener("wheel", onWheel, { passive: false });
    return () => node.removeEventListener("wheel", onWheel);
  }, []);

  const doReset = () => {
    if (disabled) return;
    if (onReset) onReset();
    else if (reset !== undefined && reset !== value) onChange(reset);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    const fine = event.shiftKey ? KNOB_FINE : 1;
    const delta: Record<string, number> = {
      ArrowUp: 0.01 * fine,
      ArrowRight: 0.01 * fine,
      ArrowDown: -0.01 * fine,
      ArrowLeft: -0.01 * fine,
      PageUp: 0.1,
      PageDown: -0.1,
    };
    let next: number | undefined;
    if (event.key in delta) {
      // Tiny steps must still move a stepped value.
      const moved = knobValue(position + delta[event.key], min, max, log, step);
      next = moved === value && step ? Math.min(max, Math.max(min, value + Math.sign(delta[event.key]) * step)) : moved;
    } else if (event.key === "Home") next = min;
    else if (event.key === "End") next = max;
    else if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault();
      doReset();
      return;
    }
    if (next === undefined) return;
    event.preventDefault();
    if (next !== value) onChange(next);
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (disabled || event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { pointer: event.pointerId, y: event.clientY, position };
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.pointer !== event.pointerId) return;
    d.position += ((d.y - event.clientY) / KNOB_DRAG_PX) * (event.shiftKey ? KNOB_FINE : 1);
    d.position = Math.min(1, Math.max(0, d.position));
    d.y = event.clientY;
    set(d.position);
  };
  const onPointerEnd = (event: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointer === event.pointerId) drag.current = undefined;
  };

  const start = -KNOB_SWEEP / 2;
  const angle = start + position * KNOB_SWEEP;
  const origin = bipolar ? 0 : start;
  const text = format(value);
  return (
    <div className={`mix-knob ${active && !disabled ? "" : "mix-knob-idle"}`}>
      <div
        ref={element}
        className="mix-knob-dial"
        role="slider"
        tabIndex={disabled ? -1 : 0}
        aria-label={label}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={Number(value.toFixed(4))}
        aria-valuetext={text}
        aria-disabled={disabled || undefined}
        title={title ?? `${label}: ${text}. Drag up/down, double-click to reset.`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
        onLostPointerCapture={onPointerEnd}
        onDoubleClick={doReset}
        onKeyDown={onKeyDown}
      >
        <svg viewBox="0 0 28 28" aria-hidden="true">
          <path className="mix-knob-track" d={arc(start, -start, 11)} />
          {Math.abs(angle - origin) > 0.5 && (
            <path className="mix-knob-value" d={arc(Math.min(origin, angle), Math.max(origin, angle), 11)} />
          )}
          <path className="mix-knob-pointer" d={`M${polar(angle, 3)}L${polar(angle, 9)}`} />
        </svg>
      </div>
      <span className="mix-knob-caption" aria-hidden="true">
        {caption}
      </span>
      <output className="mix-knob-value-text" aria-hidden="true">
        {text}
      </output>
    </div>
  );
}
