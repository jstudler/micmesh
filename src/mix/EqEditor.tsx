import { useEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent, type RefObject } from "react";
import { bandSections, magnitudeDb } from "./biquad";
import { Param, fmtDb, fmtFreq } from "./controls";
import {
  SPECTRUM_FLOOR_DB,
  clamp,
  clampGain,
  dbToY,
  dbToYOpen,
  freqToX,
  nearestPoint,
  spectrumColumns,
  stepFreq,
  stepQ,
  wheelSteps,
  xToFreq,
  yToDb,
} from "./eqmath";
import { EQ_TYPES, LIMITS, defaultBand, type EqBand, type EqType } from "./params";
import type { MixPlayer } from "./player";

const EQ_LABELS: Record<EqType, string> = {
  lowcut48: "Low cut 48",
  lowcut12: "Low cut 12",
  lowshelf: "Low shelf",
  bell: "Bell",
  notch: "Notch",
  highshelf: "High shelf",
  highcut12: "High cut 12",
  highcut48: "High cut 48",
};
export const GAINLESS = new Set<EqType>(["lowcut48", "lowcut12", "notch", "highcut12", "highcut48"]);

const HEIGHT = 120;
const HIT_FINE = 12;
const HIT_COARSE = 22;
const FINE = 0.2;
const SPECTRUM_FPS = 30;
const SPECTRUM_STALE_MS = 400;
// dB per second the spectrum display falls back.
const SPECTRUM_DECAY = 40;
const SPECTRUM_TOP_DB = -6;

type Point = { x: number; y: number };
type Drag = { pointer: number; index: number; x: number; y: number; px: number; py: number };
type Pinch = { distance: number; q: number; index: number };

const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

// Post-EQ spectrum of the tapped (selected) track, drawn faintly behind the curve while the preview plays.
function Spectrum({
  player,
  trackId,
  playing,
  width,
  fmin,
  fmax,
}: {
  player: RefObject<MixPlayer | undefined>;
  trackId: string;
  playing: boolean;
  width: number;
  fmin: number;
  fmax: number;
}) {
  const canvas = useRef<HTMLCanvasElement | null>(null);
  useEffect(() => {
    const element = canvas.current;
    const context = element?.getContext("2d");
    if (!element || !context || !width) return;
    const scale = window.devicePixelRatio || 1;
    element.width = Math.round(width * scale);
    element.height = Math.round(HEIGHT * scale);
    context.setTransform(scale, 0, 0, scale, 0, 0);
    const clear = () => {
      context.clearRect(0, 0, width, HEIGHT);
      element.dataset.active = "false";
    };
    clear();
    if (!playing) return;
    const columns = Math.max(16, Math.ceil(width / 2));
    const shown = new Float32Array(columns).fill(SPECTRUM_FLOOR_DB);
    const y = (db: number) => HEIGHT - ((db - SPECTRUM_FLOOR_DB) / (SPECTRUM_TOP_DB - SPECTRUM_FLOOR_DB)) * HEIGHT;
    let frame = 0;
    let last = 0;
    let lastAt = 0;
    const draw = (now: number) => {
      frame = requestAnimationFrame(draw);
      if (now - last < 1000 / SPECTRUM_FPS - 2) return;
      const elapsed = last ? Math.min(0.2, (now - last) / 1000) : 0;
      last = now;
      const tap = player.current?.spectrum;
      const fresh = tap && tap.id === trackId && performance.now() - tap.at < SPECTRUM_STALE_MS;
      const target =
        fresh && tap.at !== lastAt ? spectrumColumns(tap.samples, tap.rate, columns, fmin, Math.min(fmax, tap.rate / 2)) : undefined;
      if (tap) lastAt = tap.at;
      let any = false;
      for (let c = 0; c < columns; c++) {
        const decayed = shown[c] - SPECTRUM_DECAY * elapsed;
        shown[c] = Math.max(SPECTRUM_FLOOR_DB, target && target[c] > decayed ? target[c] : decayed);
        if (shown[c] > SPECTRUM_FLOOR_DB + 1) any = true;
      }
      context.clearRect(0, 0, width, HEIGHT);
      element.dataset.active = String(any);
      if (!any) return;
      context.beginPath();
      context.moveTo(0, HEIGHT);
      for (let c = 0; c < columns; c++) context.lineTo(((c + 0.5) / columns) * width, y(shown[c]));
      context.lineTo(width, HEIGHT);
      context.closePath();
      context.fillStyle = "rgba(120, 170, 220, 0.22)";
      context.fill();
      context.strokeStyle = "rgba(140, 190, 240, 0.45)";
      context.lineWidth = 1;
      context.stroke();
    };
    frame = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(frame);
      clear();
    };
  }, [player, trackId, playing, width, fmin, fmax]);
  return <canvas ref={canvas} className="mix-eq-spectrum" data-testid="eq-spectrum" data-active="false" aria-hidden="true" />;
}

function EqCurve({
  name,
  bands,
  eqOn,
  rate,
  selected,
  player,
  trackId,
  playing,
  onSelect,
  onBand,
}: {
  name: string;
  bands: EqBand[];
  eqOn: boolean;
  rate: number;
  selected: number;
  player: RefObject<MixPlayer | undefined>;
  trackId: string;
  playing: boolean;
  onSelect: (index: number) => void;
  onBand: (index: number, band: Partial<EqBand>) => void;
}) {
  const box = useRef<HTMLDivElement | null>(null);
  const clipId = `eq-clip-${useId().replace(/[^A-Za-z0-9_-]/g, "")}`;
  const svg = useRef<SVGSVGElement | null>(null);
  const [width, setWidth] = useState(0);
  const pointers = useRef(new Map<number, Point>());
  const drag = useRef<Drag | undefined>(undefined);
  const pinch = useRef<Pinch | undefined>(undefined);

  useEffect(() => {
    const element = box.current;
    if (!element) return;
    const measure = () => setWidth(element.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const fmin = LIMITS.freq[0];
  const fmax = Math.min(LIMITS.freq[1], rate / 2);
  const x = (f: number) => freqToX(f, width, fmin, fmax);
  const pointOf = (band: EqBand): Point | undefined =>
    band.freq > fmax ? undefined : { x: x(band.freq), y: dbToY(GAINLESS.has(band.type) ? 0 : band.gainDb, HEIGHT) };
  const points = bands.map(pointOf);

  // The native wheel listener is attached once, so it reads the latest props through a ref.
  const latest = useRef({ bands, points, selected, onBand });
  latest.current = { bands, points, selected, onBand };

  useEffect(() => {
    const element = svg.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      const { bands, points, selected, onBand } = latest.current;
      const rect = element.getBoundingClientRect();
      const hit = nearestPoint(points, event.clientX - rect.left, event.clientY - rect.top, HIT_FINE);
      const index = hit >= 0 && bands[hit].on ? hit : bands[selected]?.on ? selected : -1;
      if (index < 0) return;
      event.preventDefault();
      const steps = wheelSteps(event.deltaY, event.deltaMode) * (event.shiftKey ? FINE : 1);
      onBand(index, { q: stepQ(bands[index].q, steps) });
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, []);

  const local = (event: PointerEvent<SVGSVGElement>): Point => {
    const rect = event.currentTarget.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  };
  const hitAt = (p: Point, pointerType: string) => nearestPoint(points, p.x, p.y, pointerType === "mouse" ? HIT_FINE : HIT_COARSE);

  const onPointerDown = (event: PointerEvent<SVGSVGElement>) => {
    if (event.button !== 0) return;
    const p = local(event);
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    pointers.current.set(event.pointerId, p);
    if (pointers.current.size === 2) {
      drag.current = undefined;
      const [a, b] = [...pointers.current.values()];
      if (bands[selected]?.on) pinch.current = { distance: Math.max(1, distance(a, b)), q: bands[selected].q, index: selected };
      return;
    }
    const index = hitAt(p, event.pointerType);
    if (index < 0) return;
    event.preventDefault();
    // One gesture: selecting (and switching on) a point also starts dragging it.
    onSelect(index);
    if (!bands[index].on) onBand(index, { on: true });
    const point = points[index];
    if (point) drag.current = { pointer: event.pointerId, index, x: point.x, y: point.y, px: p.x, py: p.y };
  };

  const onPointerMove = (event: PointerEvent<SVGSVGElement>) => {
    if (!pointers.current.has(event.pointerId)) return;
    const p = local(event);
    pointers.current.set(event.pointerId, p);
    const twoFinger = pinch.current;
    if (twoFinger && pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      // Spreading the fingers widens the band (lower Q).
      const q = clamp((twoFinger.q * twoFinger.distance) / Math.max(1, distance(a, b)), LIMITS.q[0], LIMITS.q[1]);
      onBand(twoFinger.index, { q });
      return;
    }
    const d = drag.current;
    if (!d || d.pointer !== event.pointerId) return;
    const factor = event.shiftKey ? FINE : 1;
    d.x = clamp(d.x + (p.x - d.px) * factor, 0, width);
    d.y = clamp(d.y + (p.y - d.py) * factor, 0, HEIGHT);
    d.px = p.x;
    d.py = p.y;
    const freq = Math.round(xToFreq(d.x, width, fmin, fmax) * 10) / 10;
    onBand(d.index, GAINLESS.has(bands[d.index].type) ? { freq } : { freq, gainDb: clampGain(yToDb(d.y, HEIGHT)) });
  };

  const onPointerEnd = (event: PointerEvent<SVGSVGElement>) => {
    pointers.current.delete(event.pointerId);
    if (drag.current?.pointer === event.pointerId) drag.current = undefined;
    if (pointers.current.size < 2) pinch.current = undefined;
  };

  const onDoubleClick = (event: MouseEvent<SVGSVGElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const index = nearestPoint(points, event.clientX - rect.left, event.clientY - rect.top, HIT_FINE);
    if (index >= 0 && bands[index].on && !GAINLESS.has(bands[index].type)) onBand(index, { gainDb: 0 });
  };

  const onKeyDown = (event: KeyboardEvent<SVGSVGElement>) => {
    const digit = Number(event.key);
    if (Number.isInteger(digit) && digit >= 1 && digit <= bands.length) {
      event.preventDefault();
      onSelect(digit - 1);
      return;
    }
    const band = bands[selected];
    if (!band) return;
    if (event.key === " " || event.key === "Enter") {
      event.preventDefault();
      onBand(selected, { on: !band.on });
      return;
    }
    if (!band.on) return;
    const fine = event.shiftKey;
    const gainless = GAINLESS.has(band.type);
    let update: Partial<EqBand> | undefined;
    switch (event.key) {
      case "ArrowLeft":
      case "ArrowRight":
        update = { freq: stepFreq(band.freq, (event.key === "ArrowLeft" ? -1 : 1) * (fine ? 0.25 : 1), fmax) };
        break;
      case "ArrowUp":
      case "ArrowDown":
        if (!gainless) update = { gainDb: clampGain(band.gainDb + (event.key === "ArrowDown" ? -1 : 1) * (fine ? 0.1 : 0.5)) };
        break;
      case "PageUp":
      case "PageDown":
        update = { q: stepQ(band.q, (event.key === "PageDown" ? -1 : 1) * (fine ? FINE : 1)) };
        break;
    }
    if (!update) return;
    event.preventDefault();
    onBand(selected, update);
  };

  const sections = eqOn && width ? bands.filter((band) => band.on).flatMap((band) => bandSections(band, rate)) : [];
  const steps = Math.max(64, Math.round(width / 2));
  let curve = "";
  for (let i = 0; i <= steps && width; i++) {
    const f = fmin * Math.pow(fmax / fmin, i / steps);
    const db = sections.length ? magnitudeDb(sections, f, rate) : 0;
    curve += `${i ? "L" : "M"}${x(f).toFixed(1)},${dbToYOpen(db, HEIGHT).toFixed(1)}`;
  }
  const active = bands[selected];
  let selectedArea = "";
  if (active?.on && eqOn && width) {
    const own = bandSections(active, rate);
    const zero = dbToY(0, HEIGHT).toFixed(1);
    selectedArea = `M0,${zero}`;
    for (let i = 0; i <= steps; i++) {
      const f = fmin * Math.pow(fmax / fmin, i / steps);
      selectedArea += `L${x(f).toFixed(1)},${dbToYOpen(magnitudeDb(own, f, rate), HEIGHT).toFixed(1)}`;
    }
    selectedArea += `L${width},${zero}Z`;
  }
  const describe = (band: EqBand, index: number) =>
    `Band ${index + 1} ${band.on ? "" : "(off) "}${EQ_LABELS[band.type]} ${fmtFreq(band.freq)} Hz` +
    `${GAINLESS.has(band.type) ? "" : ` ${fmtDb(band.gainDb)} dB`} Q ${band.q.toFixed(2)}`;

  return (
    <div ref={box} className={`mix-eq-view ${eqOn ? "" : "mix-eq-bypassed"}`}>
      <Spectrum player={player} trackId={trackId} playing={playing} width={width} fmin={fmin} fmax={fmax} />
      <svg
        ref={svg}
        className="mix-eq-curve"
        width={width || undefined}
        height={HEIGHT}
        tabIndex={0}
        role="application"
        aria-roledescription="EQ curve"
        aria-label={
          `Equalizer curve of ${name}. ${active ? describe(active, selected) : ""}. ` +
          "Keys 1 to 8 select a band, Space switches it, arrows change frequency and gain, Page Up and Page Down change Q, Shift for fine steps."
        }
        data-testid="eq-curve"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
        onLostPointerCapture={onPointerEnd}
        onDoubleClick={onDoubleClick}
        onKeyDown={onKeyDown}
      >
        {[100, 1000, 10_000].map((f) => (
          <g key={f} className="mix-eq-grid">
            <line x1={x(f)} x2={x(f)} y1={0} y2={HEIGHT} />
            <text x={x(f) + 2} y={HEIGHT - 3}>
              {fmtFreq(f)}
            </text>
          </g>
        ))}
        {[-12, 0, 12].map((db) => (
          <line key={db} className="mix-eq-grid" x1={0} x2={width} y1={dbToY(db, HEIGHT)} y2={dbToY(db, HEIGHT)} />
        ))}
        <defs>
          <clipPath id={clipId}>
            <rect x={0} y={0} width={width} height={HEIGHT} />
          </clipPath>
        </defs>
        {/* Cuts and notches leave the box instead of running along its edge. */}
        <g clipPath={`url(#${clipId})`}>
          {selectedArea && <path className="mix-eq-band-area" d={selectedArea} />}
          <path className="mix-eq-line" d={curve} data-testid="eq-line" />
        </g>
        {bands.map((band, index) => {
          const point = points[index];
          if (!point) return null;
          return (
            <g
              key={index}
              className={`mix-eq-point ${band.on ? "mix-eq-point-on" : ""} ${index === selected ? "mix-eq-point-selected" : ""}`}
              data-testid={`eq-point-${index + 1}`}
              data-on={band.on}
            >
              <circle cx={point.x} cy={point.y} r={index === selected ? 7 : 6} />
              <text x={point.x} y={point.y + 3}>
                {index + 1}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

export function EqEditor({
  name,
  bands,
  eqOn,
  rate,
  player,
  trackId,
  playing,
  onChange,
  onToggle,
}: {
  name: string;
  bands: EqBand[];
  eqOn: boolean;
  rate: number;
  player: RefObject<MixPlayer | undefined>;
  trackId: string;
  playing: boolean;
  // Updaters see the latest bands, so quick successive edits never undo each other.
  onChange: (update: (bands: EqBand[]) => EqBand[]) => void;
  onToggle: (on: boolean) => void;
}) {
  const [selected, setSelected] = useState(() =>
    Math.max(
      0,
      bands.findIndex((band) => band.on),
    ),
  );
  const update = (index: number, band: Partial<EqBand>) =>
    onChange((current) => current.map((b, i) => (i === index ? { ...b, ...band } : b)));
  return (
    <section className="mix-editor-section mix-eq" aria-label={`Equalizer of ${name}`}>
      <div className="mix-editor-head">
        <h4>Equalizer</h4>
        <button
          type="button"
          className={`mix-insert mix-toggle ${eqOn ? "mix-on" : ""}`}
          aria-pressed={eqOn}
          aria-label={`Equalizer of ${name} on`}
          title="Bypass the whole equalizer"
          onClick={() => onToggle(!eqOn)}
        >
          {eqOn ? "On" : "Off"}
        </button>
        <button type="button" className="button-text" onClick={() => onChange((current) => current.map((_, i) => defaultBand(i)))}>
          Reset
        </button>
      </div>
      <EqCurve
        name={name}
        bands={bands}
        eqOn={eqOn}
        rate={rate}
        selected={selected}
        player={player}
        trackId={trackId}
        playing={playing}
        onSelect={setSelected}
        onBand={update}
      />
      <div className="mix-bands">
        {bands.map((band, index) => (
          <div
            key={index}
            className={`mix-band ${band.on ? "mix-band-on" : ""} ${index === selected ? "mix-band-selected" : ""}`}
            data-testid={`eq-band-${index + 1}`}
            onFocusCapture={() => setSelected(index)}
            onPointerDownCapture={() => setSelected(index)}
          >
            <div className="mix-band-head">
              <button
                type="button"
                className={`mix-insert ${band.on ? "mix-on" : ""}`}
                aria-pressed={band.on}
                aria-label={`Band ${index + 1} on`}
                onClick={() => update(index, { on: !band.on })}
              >
                {index + 1}
              </button>
              <select
                aria-label={`Band ${index + 1} type`}
                value={band.type}
                onChange={(event) => update(index, { type: event.target.value as EqType })}
              >
                {EQ_TYPES.map((type) => (
                  <option key={type} value={type}>
                    {EQ_LABELS[type]}
                  </option>
                ))}
              </select>
            </div>
            <Param
              label={`Band ${index + 1} freq`}
              value={band.freq}
              min={LIMITS.freq[0]}
              max={LIMITS.freq[1]}
              log
              format={(f) => `${fmtFreq(f)} Hz`}
              onChange={(freq) => update(index, { freq })}
            />
            <Param
              label={`Band ${index + 1} gain`}
              value={band.gainDb}
              min={LIMITS.eqGainDb[0]}
              max={LIMITS.eqGainDb[1]}
              step={0.1}
              disabled={GAINLESS.has(band.type)}
              format={(g) => `${fmtDb(g)} dB`}
              reset={0}
              onChange={(gainDb) => update(index, { gainDb })}
            />
            <Param
              label={`Band ${index + 1} Q`}
              value={band.q}
              min={LIMITS.q[0]}
              max={LIMITS.q[1]}
              log
              format={(q) => q.toFixed(2)}
              reset={0.71}
              onChange={(q) => update(index, { q })}
            />
          </div>
        ))}
      </div>
    </section>
  );
}
