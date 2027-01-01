import { describe, expect, it } from "vitest";
import { freeInput, inputCountOf, inputOptions, resolveRoute } from "../../src/audio/routing";

describe("input routing", () => {
  it("lists single inputs for mono and whole pairs for stereo", () => {
    expect(inputOptions("mono", 3).map((option) => option.label)).toEqual(["In 1", "In 2", "In 3"]);
    expect(inputOptions("stereo", 5)).toEqual([
      { index: 0, label: "In 1/2" },
      { index: 2, label: "In 3/4" },
    ]);
    expect(inputOptions("stereo", 1)).toEqual([]);
  });

  it("picks exactly the chosen input or pair", () => {
    expect(resolveRoute("mono", 2, 4)).toEqual({ mode: "mono", index: 2, picks: [2] });
    expect(resolveRoute("stereo", 2, 4)).toEqual({ mode: "stereo", index: 2, picks: [2, 3] });
    // An odd start snaps to its pair.
    expect(resolveRoute("stereo", 3, 4).picks).toEqual([2, 3]);
  });

  it("falls back when the interface has fewer inputs", () => {
    expect(resolveRoute("mono", 5, 2)).toEqual({ mode: "mono", index: 0, picks: [0] });
    expect(resolveRoute("stereo", 4, 2).picks).toEqual([0, 1]);
    const degraded = resolveRoute("stereo", 0, 1);
    expect(degraded.mode).toBe("mono");
    expect(degraded.picks).toEqual([0]);
    expect(degraded.note).toMatch(/only 1 channel/);
  });

  it("sanitizes reported channel counts and finds free inputs", () => {
    expect([inputCountOf(undefined), inputCountOf(0), inputCountOf(2.7), inputCountOf(1e9), inputCountOf(Number.NaN)]).toEqual([1, 1, 2, 64, 1]);
    expect(freeInput(4, [0, 1, 3])).toBe(2);
    expect(freeInput(2, [0, 1])).toBeUndefined();
  });
});
