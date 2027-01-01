// Throughput, share done and time left for the tracks the host is receiving.

export type TransferSample = { id: string; received: number; total: number; pending: boolean };

export type TransferStats = {
  // Smoothed bytes per second.
  rate: number;
  received: number;
  total: number;
  // 0…1 of the current batch.
  fraction: number;
  // Seconds; undefined while unknown.
  eta?: number;
};

// Time constant of the rate's exponential moving average.
export const RATE_TAU_MS = 3_000;
// Below this the rate counts as stalled and no time left is shown.
const MIN_RATE = 1;
// The first moments of a batch are too noisy for a time estimate.
const WARMUP_MS = 1_500;

export function emaStep(previous: number, sample: number, dtMs: number, tauMs = RATE_TAU_MS): number {
  if (!(dtMs > 0)) return previous;
  const alpha = 1 - Math.exp(-dtMs / tauMs);
  return previous + alpha * (sample - previous);
}

// A batch lasts while anything is pending; tracks that finish stay in it so
// the percentage doesn't jump back when one completes.
export class TransferMeter {
  private batch = new Map<string, { received: number; total: number }>();
  private lastReceived?: number;
  private lastAt = 0;
  private startedAt = 0;
  private rate = 0;

  sample(now: number, tracks: readonly TransferSample[]): TransferStats | undefined {
    if (!tracks.some((track) => track.pending)) {
      this.batch.clear();
      this.lastReceived = undefined;
      this.rate = 0;
      return undefined;
    }
    if (!this.batch.size) this.startedAt = now;
    for (const track of tracks) {
      if (track.pending || this.batch.has(track.id)) {
        this.batch.set(track.id, { received: Math.max(0, track.received), total: Math.max(0, track.total, track.received) });
      }
    }
    const live = new Set(tracks.map((track) => track.id));
    for (const id of this.batch.keys()) if (!live.has(id)) this.batch.delete(id);

    let received = 0;
    let total = 0;
    for (const entry of this.batch.values()) {
      received += entry.received;
      total += entry.total;
    }
    if (this.lastReceived === undefined) {
      this.lastReceived = received;
      this.lastAt = now;
    } else if (now > this.lastAt) {
      const dt = now - this.lastAt;
      const instant = (Math.max(0, received - this.lastReceived) * 1000) / dt;
      this.rate = emaStep(this.rate, instant, dt);
      this.lastReceived = received;
      this.lastAt = now;
    }
    const remaining = Math.max(0, total - received);
    const eta = this.rate >= MIN_RATE && now - this.startedAt >= WARMUP_MS && remaining > 0 ? remaining / this.rate : undefined;
    return { rate: this.rate, received, total, fraction: total ? Math.min(1, received / total) : 0, eta };
  }
}

export function formatRate(bytesPerSecond: number): string {
  if (bytesPerSecond < 1024 * 1024) return `${Math.round(bytesPerSecond / 1024)} KB/s`;
  return `${(bytesPerSecond / 1024 / 1024).toFixed(1)} MB/s`;
}

export function formatEta(seconds: number): string {
  const total = Math.ceil(seconds);
  if (total < 60) return `${total} s left`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes}:${String(total % 60).padStart(2, "0")} left`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min left`;
}
