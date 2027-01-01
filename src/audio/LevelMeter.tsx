import { Fragment, useEffect, useRef, useState } from "react";
import { peakToMeter, type LevelBus } from "./levels";

const STALE_MS = 600;
const DECAY_PER_FRAME = 0.015;

// One bar per channel, animated straight from the bus (no React state per frame).
export function LevelMeter({
  bus,
  active,
  label,
  compact = false,
}: {
  bus: LevelBus;
  active: boolean;
  label: string;
  compact?: boolean;
}) {
  const [channels, setChannels] = useState(Math.max(1, bus.peaks.length));
  const fills = useRef<(HTMLDivElement | null)[]>([]);
  const meterRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let frame = 0;
    const shown: number[] = [];
    const draw = () => {
      const fresh = performance.now() - bus.updatedAt < STALE_MS;
      const peaks = active && fresh ? bus.peaks : [];
      if (peaks.length && peaks.length !== channels) setChannels(peaks.length);
      let loudest = 0;
      fills.current.forEach((fill, channel) => {
        if (!fill) return;
        const target = peakToMeter(peaks[channel] ?? 0);
        const previous = shown[channel] ?? 0;
        const value = target > previous ? target : Math.max(target, previous - DECAY_PER_FRAME);
        shown[channel] = value;
        loudest = Math.max(loudest, value);
        fill.style.width = `${Math.max(3, value * 100)}%`;
        fill.classList.toggle("meter-warm", value > 0.7 && value <= 0.9);
        fill.classList.toggle("meter-hot", value > 0.9);
      });
      meterRef.current?.setAttribute("aria-valuenow", String(Math.round(loudest * 100)));
      frame = requestAnimationFrame(draw);
    };
    draw();
    return () => cancelAnimationFrame(frame);
  }, [bus, active, channels]);

  return (
    <div
      ref={meterRef}
      className={`meter-stack ${compact ? "meter-compact" : ""} ${channels > 1 ? "meter-stereo" : ""}`}
      data-channels={channels}
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={0}
    >
      {Array.from({ length: channels }, (_, channel) => (
        <Fragment key={channel}>
          {channels === 2 && (
            <span className="meter-side" aria-hidden="true">
              {channel === 0 ? "L" : "R"}
            </span>
          )}
          <div className={`meter-track ${active ? "meter-active" : ""}`}>
            <div className="meter-fill" ref={(element) => void (fills.current[channel] = element)} />
            <span className="meter-mark mark-one" />
            <span className="meter-mark mark-two" />
          </div>
        </Fragment>
      ))}
    </div>
  );
}

export function channelText(channels: number | undefined): string {
  if (!channels) return "—";
  return channels > 1 ? "Stereo" : "Mono";
}
