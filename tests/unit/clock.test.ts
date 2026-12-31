import { describe, expect, it } from "vitest";
import { ClockEstimator } from "../../src/net/channel";

describe("ClockEstimator", () => {
  it("is empty without samples", () => {
    expect(new ClockEstimator().estimate()).toBeUndefined();
  });

  it("takes the offset from the fastest round trip", () => {
    const clock = new ClockEstimator();
    const offset = 250;
    // Symmetric 2 ms trip, then slow trips whose delay is all on the way back.
    clock.add(1000, 1001 + offset, 1002);
    clock.add(2000, 2001 + offset, 2040);
    clock.add(3000, 3001 + offset, 3080);
    const estimate = clock.estimate()!;
    expect(estimate.offsetMs).toBeCloseTo(offset, 6);
    expect(estimate.rttMs).toBe(40);
    expect(estimate.samples).toBe(3);
  });

  it("ignores negative round trips and keeps a sliding window", () => {
    const clock = new ClockEstimator();
    clock.add(10, 5, 5);
    expect(clock.estimate()).toBeUndefined();
    for (let i = 0; i < 40; i++) clock.add(i * 100, i * 100 + 5, i * 100 + 10);
    expect(clock.estimate()!.samples).toBe(30);
  });
});
