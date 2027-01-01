import { describe, expect, it } from "vitest";
import type { TakeAlignment } from "../../src/align/model";
import { defaultMix, defaultTrackMix } from "../../src/mix/params";
import { engineSettings, mixPlan, trackName } from "../../src/mix/plan";
import { loadMix, saveMix } from "../../src/mix/store";
import { makeManifest } from "../helpers/manifest";

class MemoryStorage {
  data = new Map<string, string>();
  full = false;
  getItem(key: string) {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    if (this.full) throw new DOMException("full", "QuotaExceededError");
    this.data.set(key, value);
  }
  removeItem(key: string) {
    this.data.delete(key);
  }
}

const store = () => new MemoryStorage() as unknown as Storage & MemoryStorage;

describe("mix persistence", () => {
  it("round-trips per take under micmesh.mix.<takeId>", () => {
    const s = store();
    const mix = defaultMix();
    mix.master.gainDb = -4;
    mix.tracks.a = { ...defaultTrackMix("Vocals"), pan: -0.5, mute: true };
    mix.tracks.a.eq[2] = { on: true, type: "bell", freq: 500, gainDb: 3, q: 2 };
    saveMix("take-1", mix, s);
    expect([...s.data.keys()]).toEqual(["micmesh.mix.take-1"]);
    expect(loadMix("take-1", s)).toEqual(JSON.parse(JSON.stringify(mix)));
    expect(loadMix("take-2", s)).toEqual(defaultMix());
  });

  it("sanitizes hostile or corrupt stored settings", () => {
    const s = store();
    s.data.set("micmesh.mix.t", "{not json");
    expect(loadMix("t", s)).toEqual(defaultMix());
    s.data.set(
      "micmesh.mix.t",
      JSON.stringify({
        master: { gainDb: 1e9 },
        tracks: { a: { gainDb: "x", pan: 9, eq: [{ on: true, type: "evil", freq: -1 }], compressor: { ratio: 1e6 } } },
      }).replace('"tracks":{', '"tracks":{"__proto__":{"polluted":true},'),
    );
    const mix = loadMix("t", s);
    expect(mix.master.gainDb).toBe(12);
    expect(Object.keys(mix.tracks)).toEqual(["a"]);
    expect(mix.tracks.a).toMatchObject({ gainDb: 0, pan: 1, compressor: { ratio: 20 } });
    expect(mix.tracks.a.eq[0]).toMatchObject({ on: true, type: "lowcut48", freq: 20 });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("survives a full storage", () => {
    const s = store();
    s.full = true;
    expect(() => saveMix("t", defaultMix(), s)).not.toThrow();
  });
});

describe("mix plan", () => {
  const ref = makeManifest({ trackId: "ref", deviceName: "Mac", channelName: "Mic 1", sampleRate: 48_000, frames: 480_000, channels: 2 });
  const guest = makeManifest({ trackId: "g", deviceName: "Phone", channelName: "Mic", sampleRate: 44_100, frames: 441_000 });
  const off = makeManifest({ trackId: "off", frames: 48_000 });
  const tracks = [ref, guest, off].map((manifest) => ({ root: "tracks" as const, manifest }));

  it("uses identity placement without an alignment", () => {
    const plan = mixPlan(tracks, undefined);
    expect(plan.aligned).toBe(false);
    expect(plan.rate).toBe(48_000);
    expect(plan.tracks.map((t) => [t.id, t.mapping, t.channels, t.defaultName])).toEqual([
      ["ref", { a: 0, b: 1 }, 2, "Mac · Mic 1"],
      ["g", { a: 0, b: 1 }, 1, "Phone · Mic"],
      ["off", { a: 0, b: 1 }, 1, "Mac · Mic 1"],
    ]);
    expect(plan.frames).toBe(480_000);
  });

  it("applies mapping, polarity, include, trim and names from the alignment", () => {
    const alignment: TakeAlignment = {
      v: 1,
      takeId: "take-1",
      referenceTrackId: "ref",
      projectRate: 96_000,
      tracks: {
        ref: { polarity: 1, include: true, manual: { a: 5, b: 1.1 } },
        g: { polarity: -1, include: true, manual: { a: -0.5, b: 1.00001 }, gainDb: 99, name: "  Lead  " },
        off: { polarity: 1, include: false },
      },
    };
    const plan = mixPlan(tracks, alignment);
    expect(plan.aligned).toBe(true);
    expect(plan.rate).toBe(96_000);
    expect(plan.tracks.map((t) => t.id)).toEqual(["ref", "g"]);
    const [r, g] = plan.tracks;
    expect(r.mapping).toEqual({ a: 0, b: 1 });
    expect(g).toMatchObject({ mapping: { a: -0.5, b: 1.00001 }, gain: -1, trimDb: 48, defaultName: "Lead" });
    expect(plan.start).toBeCloseTo(0, 9);
    expect(plan.frames).toBe(Math.ceil(((10 + 0.5) / 1.00001) * 96_000));
  });

  it("prefers the mix name and feeds the trim to the engine as normalize gain", () => {
    const plan = mixPlan(tracks, undefined);
    const mix = defaultMix();
    mix.tracks.g = { ...defaultTrackMix("Guitar"), gainDb: -3 };
    expect(trackName(mix, plan.tracks[1])).toBe("Guitar");
    expect(trackName(mix, plan.tracks[0])).toBe("Mac · Mic 1");
    const live = engineSettings(mix, [
      { id: "ref", trimDb: 2 },
      { id: "g", trimDb: -6 },
    ]);
    expect(live.tracks.ref.normalizeDb).toBe(2);
    expect(live.tracks.g).toMatchObject({ normalizeDb: -6, gainDb: -3 });
    expect(mix.tracks.g.normalizeDb).toBe(0);
  });
});
