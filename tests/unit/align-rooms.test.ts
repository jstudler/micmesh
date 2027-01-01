import { describe, expect, it } from "vitest";
import { composeMapping, normalizeGainDb, offsetMs } from "../../src/align/model";
import { planRooms, type RoomTrack } from "../../src/align/rooms";

const tracks: RoomTrack[] = [
  { trackId: "h1", deviceId: "host", host: true, seconds: 60 },
  { trackId: "h2", deviceId: "host", host: true, seconds: 62 },
  { trackId: "g1", deviceId: "guest", host: false, seconds: 61 },
  { trackId: "r1", deviceId: "remote", host: false, seconds: 50 },
  { trackId: "r2", deviceId: "remote", host: false, seconds: 70 },
  { trackId: "s1", deviceId: "solo", host: false, seconds: 30 },
];

describe("planRooms", () => {
  it("puts every track in one room by default, aligned to the chosen reference", () => {
    expect(planRooms(tracks, undefined, "g1")).toEqual([{ room: "Room 1", referenceTrackId: "g1", trackIds: ["h1", "h2", "r1", "r2", "s1"], main: true }]);
  });

  it("aligns other rooms to their own reference and lists the main room first", () => {
    const rooms = { host: "Studio", guest: "Studio", remote: "Hall", solo: "Booth" };
    expect(planRooms(tracks, rooms, "h1")).toEqual([
      { room: "Studio", referenceTrackId: "h1", trackIds: ["h2", "g1"], main: true },
      { room: "Hall", referenceTrackId: "r2", trackIds: ["r1"], main: false },
      { room: "Booth", referenceTrackId: "s1", trackIds: [], main: false },
    ]);
  });

  it("prefers host tracks over longer ones as a room reference", () => {
    const rooms = { host: "B", guest: "A", remote: "B", solo: "A" };
    const plans = planRooms(tracks, rooms, "g1");
    expect(plans[0]).toMatchObject({ room: "A", referenceTrackId: "g1", trackIds: ["s1"], main: true });
    expect(plans[1]).toMatchObject({ room: "B", referenceTrackId: "h2", trackIds: ["h1", "r1", "r2"], main: false });
  });

  it("ignores inherited keys and unknown devices fall into the default room", () => {
    const rooms = JSON.parse('{"__proto__": {"guest": "X"}, "remote": "Far"}') as Record<string, string>;
    const plans = planRooms(tracks, rooms, "h1");
    expect(plans.map((plan) => plan.room)).toEqual(["Room 1", "Far"]);
  });
});

describe("composeMapping", () => {
  it("chains track→room reference and room reference→global reference", () => {
    const inner = { a: -0.5, b: 1 + 20e-6 };
    const outer = { a: 2, b: 1 - 10e-6 };
    const composed = composeMapping(inner, outer);
    for (const g of [0, 10, 100]) {
      const room = outer.a + outer.b * g;
      expect(composed.a + composed.b * g).toBeCloseTo(inner.a + inner.b * room, 12);
    }
    expect(offsetMs(composeMapping(inner, { a: 0, b: 1 }))).toBeCloseTo(offsetMs(inner), 9);
  });
});

describe("normalizeGainDb", () => {
  it("puts the peak at −3 dBFS and leaves silence alone", () => {
    expect(normalizeGainDb(10 ** (-3 / 20))).toBe(0);
    expect(normalizeGainDb(0.1)).toBeCloseTo(17, 2);
    expect(normalizeGainDb(1)).toBe(-3);
    expect(normalizeGainDb(0)).toBeUndefined();
    expect(normalizeGainDb(Number.NaN)).toBeUndefined();
    expect(normalizeGainDb(1e-9)).toBe(40);
  });
});
