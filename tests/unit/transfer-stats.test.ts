import { describe, expect, it } from "vitest";
import { MAX_TAKE_NAME, cleanTakeName, nextTakeName } from "../../src/rec/takeName";
import { TransferMeter, emaStep, formatEta, formatRate } from "../../src/rec/transferStats";

const MB = 1024 * 1024;

describe("transfer meter", () => {
  it("smooths the rate and estimates the time left", () => {
    const meter = new TransferMeter();
    expect(meter.sample(0, [{ id: "a", received: 0, total: 10 * MB, pending: true }])).toMatchObject({
      rate: 0,
      fraction: 0,
      eta: undefined,
    });
    let stats;
    for (let t = 1; t <= 4; t += 1) stats = meter.sample(t * 1000, [{ id: "a", received: t * MB, total: 10 * MB, pending: true }]);
    expect(stats!.fraction).toBeCloseTo(0.4);
    // Approaches 1 MB/s from below.
    expect(stats!.rate).toBeGreaterThan(0.6 * MB);
    expect(stats!.rate).toBeLessThan(MB);
    expect(stats!.eta).toBeGreaterThan(6);
    expect(stats!.eta).toBeLessThan(10);
  });

  it("decays when idle and hides the estimate once stalled", () => {
    const meter = new TransferMeter();
    meter.sample(0, [{ id: "a", received: 0, total: 10 * MB, pending: true }]);
    meter.sample(2000, [{ id: "a", received: 2 * MB, total: 10 * MB, pending: true }]);
    let stats;
    for (let t = 3; t <= 60; t += 1) stats = meter.sample(t * 1000, [{ id: "a", received: 2 * MB, total: 10 * MB, pending: true }]);
    expect(stats!.rate).toBeLessThan(1);
    expect(stats!.eta).toBeUndefined();
  });

  it("keeps finished tracks in the batch and resets when nothing is pending", () => {
    const meter = new TransferMeter();
    meter.sample(0, [
      { id: "a", received: 0, total: MB, pending: true },
      { id: "b", received: 0, total: MB, pending: true },
    ]);
    const stats = meter.sample(1000, [
      { id: "a", received: MB, total: MB, pending: false },
      { id: "b", received: 0, total: MB, pending: true },
    ]);
    expect(stats!.fraction).toBeCloseTo(0.5);
    expect(meter.sample(2000, [{ id: "a", received: MB, total: MB, pending: false }])).toBeUndefined();
    // Completed tracks from before don't count towards a new batch.
    const next = meter.sample(3000, [
      { id: "a", received: MB, total: MB, pending: false },
      { id: "c", received: 0, total: MB, pending: true },
    ]);
    expect(next).toMatchObject({ received: 0, total: MB, rate: 0 });
  });

  it("ignores zero or negative time steps", () => {
    expect(emaStep(5, 100, 0)).toBe(5);
    expect(emaStep(5, 100, -1)).toBe(5);
  });

  it("formats rates and durations", () => {
    expect(formatRate(2.4 * MB)).toBe("2.4 MB/s");
    expect(formatRate(512 * 1024)).toBe("512 KB/s");
    expect(formatEta(12.2)).toBe("13 s left");
    expect(formatEta(95)).toBe("1:35 left");
    expect(formatEta(3 * 3600 + 120)).toBe("3 h 2 min left");
  });
});

describe("take names", () => {
  it("trims, collapses whitespace, limits length and falls back when empty", () => {
    expect(cleanTakeName("  Verse \n  one ", "Take 1")).toBe("Verse one");
    expect(cleanTakeName("   ", "Take 1")).toBe("Take 1");
    expect(cleanTakeName(undefined, "Take 1")).toBe("Take 1");
    expect(cleanTakeName("a\u0000b", "x")).toBe("ab");
    expect(cleanTakeName("x".repeat(100), "y")).toHaveLength(MAX_TAKE_NAME);
  });

  it("suggests the next free take number", () => {
    expect(nextTakeName([])).toBe("Take 1");
    expect(nextTakeName(["Take 1", "Take 2"])).toBe("Take 3");
    expect(nextTakeName(["Intro", "Take 2"])).toBe("Take 3");
    expect(nextTakeName(["Take 2"])).toBe("Take 3");
  });
});
