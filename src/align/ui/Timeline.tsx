import { useEffect, useLayoutEffect, useRef, useState, type HTMLAttributes, type ReactNode } from "react";
import type { Mapping } from "../model";
import type { Overview } from "../protocol";

export type Lane = {
  id: string;
  colour: string;
  mapping: Mapping;
  // Track length in seconds.
  seconds: number;
  // Linear display gain including polarity.
  gain: number;
  dimmed: boolean;
  draggable: boolean;
  overview?: Overview;
  head: ReactNode;
  attrs?: HTMLAttributes<HTMLLIElement> & Record<`data-${string}`, string>;
};

export type LaneGroup = { key: string; label?: ReactNode; lanes: Lane[] };

// Left edge in reference seconds and zoom in CSS pixels per second.
export type View = { start: number; pps: number };

export type Playback = { context: AudioContext; startedAt: number; from: number };

const LANE_HEIGHT = 64;
const RULER_HEIGHT = 26;
const MAX_PPS = 4000;
const MAX_CONTENT_PX = 30_000_000;
const STEPS = [0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600];

function clockLabel(seconds: number, step: number): string {
  const sign = seconds < -1e-9 ? "−" : "";
  const value = Math.abs(seconds);
  const minutes = Math.floor(value / 60);
  const digits = step >= 1 ? 0 : step >= 0.1 ? 1 : step >= 0.01 ? 2 : 3;
  const rest = (value - minutes * 60).toFixed(digits).padStart(digits ? digits + 3 : 2, "0");
  return `${sign}${minutes}:${rest}`;
}

function setupCanvas(canvas: HTMLCanvasElement, height: number) {
  const ratio = window.devicePixelRatio || 1;
  const width = Math.max(1, Math.round(canvas.clientWidth * ratio));
  const h = Math.round(height * ratio);
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== h) canvas.height = h;
  const context = canvas.getContext("2d");
  context?.clearRect(0, 0, width, h);
  return { context, width, height: h, ratio };
}

function drawRuler(canvas: HTMLCanvasElement, view: View, origin: number) {
  const { context, width, height, ratio } = setupCanvas(canvas, RULER_HEIGHT);
  if (!context) return;
  const step = STEPS.find((s) => s * view.pps >= 80) ?? 3600;
  const first = Math.ceil((view.start - origin) / step) * step;
  context.strokeStyle = "#4a4e45";
  context.fillStyle = "#9b9e91";
  context.font = `${10 * ratio}px ui-monospace, monospace`;
  context.beginPath();
  for (let i = 0, t = first; (t + origin - view.start) * view.pps * ratio < width && i < 1000; i++, t = first + i * step) {
    const x = Math.round((t + origin - view.start) * view.pps * ratio) + 0.5;
    context.moveTo(x, height * 0.45);
    context.lineTo(x, height);
    context.fillText(clockLabel(t, step), x + 3 * ratio, height * 0.4);
    for (let k = 1; k < 5; k++) {
      const minor = x + (k * step * view.pps * ratio) / 5;
      context.moveTo(minor, height * 0.78);
      context.lineTo(minor, height);
    }
  }
  context.stroke();
}

function drawLane(canvas: HTMLCanvasElement, lane: Lane, view: View) {
  const { context, width, height, ratio } = setupCanvas(canvas, LANE_HEIGHT);
  if (!context) return;
  const pps = view.pps * ratio;
  const { a, b } = lane.mapping;
  const x0 = (-a / b - view.start) * pps;
  const x1 = ((lane.seconds - a) / b - view.start) * pps;
  const left = Math.max(0, Math.floor(x0));
  const right = Math.min(width, Math.ceil(x1));
  if (right <= left) return;
  context.globalAlpha = lane.dimmed ? 0.35 : 1;
  context.fillStyle = `${lane.colour}22`;
  context.strokeStyle = `${lane.colour}88`;
  context.lineWidth = ratio;
  context.fillRect(left, 1, right - left, height - 2);
  context.strokeRect(x0, 0.5 * ratio, x1 - x0, height - ratio);
  const overview = lane.overview;
  if (overview) {
    const mid = height / 2;
    const scale = (height / 2 - 2 * ratio) * Math.abs(lane.gain);
    const flip = lane.gain < 0;
    const buckets = overview.max.length;
    context.fillStyle = lane.colour;
    context.beginPath();
    for (let x = left; x < right; x++) {
      const t = view.start + x / pps;
      const from = Math.max(0, Math.floor((a + b * t) / overview.bucketSeconds));
      const to = Math.min(buckets, Math.max(from + 1, Math.floor((a + b * (t + 1 / pps)) / overview.bucketSeconds)));
      let lo = 0;
      let hi = 0;
      for (let i = from; i < to; i++) {
        if (overview.min[i] < lo) lo = overview.min[i];
        if (overview.max[i] > hi) hi = overview.max[i];
      }
      if (flip) [lo, hi] = [-hi, -lo];
      const top = mid - Math.min(1, hi) * scale;
      const bottom = mid - Math.max(-1, lo) * scale;
      context.rect(x, top, 1, Math.max(ratio, bottom - top));
    }
    context.fill();
  }
  context.globalAlpha = 1;
}

export function fitView(span: { start: number; end: number }, width: number): View {
  const duration = Math.max(1e-3, span.end - span.start);
  return { start: span.start, pps: Math.max(1e-3, width / duration) };
}

export function clampView(view: View, span: { start: number; end: number }, width: number): View {
  const duration = Math.max(1e-3, span.end - span.start);
  const fit = fitView(span, width).pps;
  const pps = Math.min(Math.max(view.pps, fit * 0.5), Math.max(fit, Math.min(MAX_PPS, MAX_CONTENT_PX / duration)));
  const visible = width / pps;
  const start = visible >= duration ? span.start : Math.min(Math.max(view.start, span.start), span.end - visible);
  return { start, pps };
}

export function Timeline({
  groups,
  span,
  origin,
  view,
  onView,
  onWidth,
  playhead,
  playback,
  onSeek,
  onDrag,
}: {
  groups: LaneGroup[];
  span: { start: number; end: number };
  // Reference seconds shown as 0:00 (the first sample of the exported stems).
  origin: number;
  view: View;
  onView: (view: View) => void;
  onWidth: (width: number) => void;
  playhead: number;
  playback?: Playback;
  onSeek: (seconds: number) => void;
  // Accumulated drag in milliseconds; done on release (ms 0 = nothing moved).
  onDrag: (laneId: string, ms: number, done: boolean) => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const ruler = useRef<HTMLCanvasElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const canvases = useRef(new Map<string, HTMLCanvasElement>());
  const drag = useRef<{ id: string; pointer: number; lastX: number; ms: number; moved: boolean }>(undefined);
  const [width, setWidth] = useState(0);
  const viewRef = useRef(view);
  viewRef.current = view;

  useLayoutEffect(() => {
    const element = ruler.current;
    if (!element) return;
    const observer = new ResizeObserver(() => {
      setWidth(element.clientWidth);
      onWidth(element.clientWidth);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [onWidth]);

  const lanes = groups.flatMap((group) => group.lanes);
  useEffect(() => {
    if (!width) return;
    if (ruler.current) drawRuler(ruler.current, view, origin);
    for (const lane of lanes) {
      const canvas = canvases.current.get(lane.id);
      if (canvas) drawLane(canvas, lane, view);
    }
  });

  // Playhead lines are moved directly so playback does not re-render the lanes.
  const placeHeads = (seconds: number) => {
    const x = (seconds - viewRef.current.start) * viewRef.current.pps;
    root.current?.querySelectorAll<HTMLElement>(".align-playhead").forEach((line) => {
      line.style.transform = `translateX(${x}px)`;
      line.hidden = x < 0 || x > (line.parentElement?.clientWidth ?? 0);
    });
  };
  useLayoutEffect(() => placeHeads(playhead));
  useEffect(() => {
    if (!playback) return;
    let frame = 0;
    const tick = () => {
      placeHeads(playback.from + playback.context.currentTime - playback.startedAt);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(frame);
      placeHeads(playhead);
    };
  }, [playback]);

  const contentWidth = Math.max(width, (span.end - span.start) * view.pps);
  useEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const target = (view.start - span.start) * view.pps;
    if (Math.abs(element.scrollLeft - target) > 1) element.scrollLeft = target;
  }, [view, span.start, contentWidth]);

  // ctrl/⌘ + wheel zooms around the pointer; horizontal or shift + wheel scrolls.
  useEffect(() => {
    const element = root.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      const current = viewRef.current;
      const area = (event.target as HTMLElement).closest(".align-lane-view, .align-ruler-view");
      if (!area) return;
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        const offset = event.clientX - area.getBoundingClientRect().left;
        const at = current.start + offset / current.pps;
        const pps = current.pps * Math.exp(-event.deltaY * 0.002);
        onView({ pps, start: at - offset / pps });
        return;
      }
      const dx = event.shiftKey && !event.deltaX ? event.deltaY : event.deltaX;
      if (dx && (event.shiftKey || Math.abs(dx) > Math.abs(event.deltaY))) {
        event.preventDefault();
        onView({ ...current, start: current.start + dx / current.pps });
      }
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, [onView]);

  const timeAt = (event: { clientX: number; currentTarget: Element }) =>
    view.start + (event.clientX - event.currentTarget.getBoundingClientRect().left) / view.pps;

  return (
    <div className="align-timeline" ref={root}>
      <div className="align-ruler">
        <div className="align-lane-spacer" />
        <div className="align-ruler-view">
          <canvas ref={ruler} className="align-ruler-canvas" aria-label="Time ruler" onPointerDown={(event) => onSeek(timeAt(event))} />
          <div className="align-playhead" aria-hidden />
        </div>
      </div>
      <ul className="align-lanes">
        {groups.map((group) => [
          group.label && (
            <li key={`room-${group.key}`} className="align-room" data-testid={`align-room-${group.key}`}>
              {group.label}
            </li>
          ),
          ...group.lanes.map((lane) => (
            <li key={lane.id} className={`align-lane${lane.dimmed ? " align-lane-dimmed" : ""}`} {...lane.attrs}>
              <div className="align-lane-head">{lane.head}</div>
              <div className="align-lane-view">
                <canvas
                  ref={(element) => {
                    if (element) canvases.current.set(lane.id, element);
                    else canvases.current.delete(lane.id);
                  }}
                  className={`align-lane-canvas${lane.draggable ? " align-lane-draggable" : ""}`}
                  aria-label="Track waveform"
                  onPointerDown={(event) => {
                    const t = timeAt(event);
                    const { a, b } = lane.mapping;
                    const inside = t >= -a / b && t <= (lane.seconds - a) / b;
                    if (!lane.draggable || !inside) return onSeek(t);
                    event.currentTarget.setPointerCapture(event.pointerId);
                    drag.current = { id: lane.id, pointer: event.pointerId, lastX: event.clientX, ms: 0, moved: false };
                  }}
                  onPointerMove={(event) => {
                    const state = drag.current;
                    if (!state || state.pointer !== event.pointerId) return;
                    const dx = event.clientX - state.lastX;
                    if (!dx) return;
                    state.lastX = event.clientX;
                    state.ms += (dx / view.pps) * 1000 * (event.shiftKey ? 0.1 : 1);
                    state.moved = true;
                    onDrag(state.id, state.ms, false);
                  }}
                  onPointerUp={(event) => {
                    const state = drag.current;
                    if (!state || state.pointer !== event.pointerId) return;
                    drag.current = undefined;
                    onDrag(state.id, state.moved ? state.ms : 0, true);
                    if (!state.moved) onSeek(timeAt(event));
                  }}
                  onPointerCancel={() => {
                    const state = drag.current;
                    drag.current = undefined;
                    if (state) onDrag(state.id, 0, true);
                  }}
                />
                <div className="align-playhead" aria-hidden />
              </div>
            </li>
          )),
        ])}
      </ul>
      <div className="align-scroll-row">
        <div className="align-lane-spacer" />
        <div
          className="align-scroll"
          ref={scroller}
          aria-hidden
          onScroll={(event) => {
            const start = span.start + event.currentTarget.scrollLeft / view.pps;
            if (Math.abs(start - view.start) * view.pps > 1) onView({ ...view, start });
          }}
        >
          <div style={{ width: contentWidth, height: 1 }} />
        </div>
      </div>
    </div>
  );
}
