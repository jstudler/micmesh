// Latest peak levels of one input (local or remote). Meters read it every
// animation frame instead of going through React state.
export class LevelBus {
  peaks: number[] = [];
  updatedAt = 0;
  private held: number[] = [];
  private listeners = new Set<() => void>();

  push(peaks: readonly number[]) {
    this.peaks = [...peaks];
    this.updatedAt = performance.now();
    peaks.forEach((peak, channel) => {
      this.held[channel] = Math.max(this.held[channel] ?? 0, peak);
    });
    for (const listener of this.listeners) listener();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // Highest peaks since the last call; used to send levels at a lower rate.
  takeHeld(): number[] {
    const held = this.held;
    this.held = [];
    return held;
  }

  clear() {
    this.peaks = [];
    this.held = [];
    this.updatedAt = 0;
  }
}

export const METER_FLOOR_DB = -60;

// Maps a peak sample to 0..1 on a dBFS scale from METER_FLOOR_DB to 0 dB.
export function peakToMeter(peak: number): number {
  if (peak <= 0) return 0;
  const db = 20 * Math.log10(peak);
  return Math.min(1, Math.max(0, (db - METER_FLOOR_DB) / -METER_FLOOR_DB));
}
