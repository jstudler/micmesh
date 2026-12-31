// Robust straight-line fits for (reference time, track time) pairs.

export function median(values: number[]): number {
  if (!values.length) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// Theil–Sen: the median of pairwise slopes, ignoring pairs closer than minSpan.
export function theilSen(xs: number[], ys: number[], minSpan = 0): number | undefined {
  const slopes: number[] = [];
  const stride = Math.max(1, Math.floor(xs.length / 400));
  for (let i = 0; i < xs.length; i += stride) {
    for (let j = i + 1; j < xs.length; j += stride) {
      const dx = xs[j] - xs[i];
      if (Math.abs(dx) > minSpan) slopes.push((ys[j] - ys[i]) / dx);
    }
  }
  return slopes.length ? median(slopes) : undefined;
}

export function leastSquares(xs: number[], ys: number[]): { a: number; b: number } | undefined {
  const n = xs.length;
  if (n < 2) return undefined;
  const mx = xs.reduce((sum, x) => sum + x, 0) / n;
  const my = ys.reduce((sum, y) => sum + y, 0) / n;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < n; i++) {
    sxx += (xs[i] - mx) ** 2;
    sxy += (xs[i] - mx) * (ys[i] - my);
  }
  if (sxx === 0) return undefined;
  const b = sxy / sxx;
  return { a: my - b * mx, b };
}
