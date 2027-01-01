import { useCallback, useEffect, useRef, type RefObject } from "react";
import { peakToMeter } from "../audio/levels";
import type { LiveMeters, MixPlayer } from "./player";

const METER_STALE_MS = 300;
const METER_DECAY = 0.02;
export const GR_RANGE_DB = 24;
// Peak readouts (title, data-peak, the GR peak marker) hold their maximum this long.
const PEAK_HOLD_MS = 1500;

// The compressor transfer plot spans this many dB on both axes, in a 100 × 100 viewBox.
export const COMP_PLOT_DB = [-60, 0] as const;
export const compPlotX = (db: number) => ((db - COMP_PLOT_DB[0]) / (COMP_PLOT_DB[1] - COMP_PLOT_DB[0])) * 100;
export const compPlotY = (db: number) => 100 - compPlotX(db);

// "track"/"master": level meters. "comp": a compressor view with a GR bar, a readout and a dot on its transfer curve.
export type MeterKind = "track" | "master" | "comp";
type MeterEntry = { element: HTMLElement; kind: MeterKind; id: string; shown: number; held: number; heldAt: number };

function updateComp(entry: MeterEntry, meters: LiveMeters | undefined, now: number) {
  const meter = meters?.dynamics[entry.id];
  const gr = meter ? Math.min(0, meter.reductionDb) : 0;
  if (gr <= entry.held || now - entry.heldAt > PEAK_HOLD_MS) {
    entry.held = gr;
    entry.heldAt = now;
  }
  const element = entry.element;
  const width = (db: number) => `${Math.min(100, (-db / GR_RANGE_DB) * 100)}%`;
  const fill = element.querySelector<HTMLElement>(".mix-gr-fill");
  const peak = element.querySelector<HTMLElement>(".mix-gr-peak");
  const readout = element.querySelector<HTMLElement>(".mix-gr-value");
  if (fill) fill.style.width = width(gr);
  if (peak) {
    peak.style.right = width(entry.held);
    peak.hidden = entry.held > -0.05;
  }
  const text = `${gr > -0.05 ? "0.0" : gr.toFixed(1)} dB`;
  if (readout && readout.textContent !== text) readout.textContent = text;
  element.dataset.gr = gr.toFixed(2);
  element.dataset.grPeak = entry.held.toFixed(2);
  const dot = element.querySelector<SVGCircleElement>(".mix-comp-dot");
  if (dot) {
    const makeup = Number(element.dataset.makeup) || 0;
    const level = meter?.levelDb ?? -Infinity;
    const visible = level > COMP_PLOT_DB[0];
    dot.style.visibility = visible ? "visible" : "hidden";
    if (visible) {
      const x = Math.min(COMP_PLOT_DB[1], level);
      dot.setAttribute("cx", compPlotX(x).toFixed(2));
      dot.setAttribute("cy", compPlotY(x + gr + makeup).toFixed(2));
    }
  }
}

// One animation loop for every meter; values come straight from the player.
export function useMeters(player: RefObject<MixPlayer | undefined>) {
  const entries = useRef(new Map<string, MeterEntry>());
  useEffect(() => {
    let frame = 0;
    const update = () => {
      const meters = player.current?.meters;
      const fresh = meters && performance.now() - meters.at < METER_STALE_MS;
      const now = performance.now();
      for (const [key, entry] of entries.current) {
        if (!entry.element.isConnected) {
          entries.current.delete(key);
          continue;
        }
        if (entry.kind === "comp") {
          updateComp(entry, fresh ? meters : undefined, now);
          continue;
        }
        const fill = entry.element.firstElementChild as HTMLElement | null;
        const peak = fresh ? (entry.kind === "master" ? meters.master : (meters.tracks[entry.id] ?? 0)) : 0;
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

export type Register = ReturnType<typeof useMeters>;
