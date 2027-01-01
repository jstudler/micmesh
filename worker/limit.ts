// "burst/seconds": `burst` attempts at once, then one more every `seconds`.
// "n/0" turns the limit off (used by the e2e server).
export function parseLimit(value: string | undefined): { burst: number; seconds: number } {
  const match = /^\s*(\d+)\s*\/\s*(\d+(?:\.\d+)?)\s*$/.exec(value ?? "");
  if (!match) return { burst: 5, seconds: 10 };
  return { burst: Math.max(1, Number(match[1])), seconds: Math.max(0, Number(match[2])) };
}

export class TokenBucket {
  private tokens = Number.NaN;
  private updated = 0;

  private refill(burst: number, seconds: number, now: number) {
    if (Number.isNaN(this.tokens) || seconds === 0) this.tokens = burst;
    else this.tokens = Math.min(burst, this.tokens + (now - this.updated) / (seconds * 1000));
    this.updated = now;
  }

  allowed(burst: number, seconds: number, now = Date.now()): { ok: boolean; retryAfter: number } {
    this.refill(burst, seconds, now);
    const ok = this.tokens >= 1;
    return { ok, retryAfter: ok ? 0 : Math.ceil((1 - this.tokens) * seconds) };
  }

  take(burst: number, seconds: number, now = Date.now()) {
    this.refill(burst, seconds, now);
    this.tokens = Math.max(0, this.tokens - 1);
  }
}
