import { describe, expect, it } from "vitest";
import { autoMonoChannels, channelLayoutText, liveChannelsOf } from "../../src/rec/types";
import { toPcm24, wavHeader } from "../../src/rec/wav";
import { manifestProblem } from "../../src/transfer/manifest";
import { makeManifest } from "../helpers/manifest";

describe("auto-mono", () => {
  it("keeps the live side when the other stays below -80 dBFS", () => {
    expect(autoMonoChannels([0.5, 0.00009])).toEqual([0]);
    expect(autoMonoChannels([0, 0.2])).toEqual([1]);
    expect(autoMonoChannels([0.5, 0.0002])).toBeUndefined();
    expect(autoMonoChannels([0, 0])).toBeUndefined();
    expect(autoMonoChannels([0.5])).toBeUndefined();
  });

  it("describes and validates the live channels", () => {
    expect(channelLayoutText({ channels: 2, liveChannels: [0] })).toBe("auto-mono (L only)");
    expect(channelLayoutText({ channels: 2, liveChannels: [1] })).toBe("auto-mono (R only)");
    expect(channelLayoutText({ channels: 2 })).toBe("stereo");
    expect(channelLayoutText({ channels: 1 })).toBe("mono");
    expect(liveChannelsOf({ channels: 2, liveChannels: [1] })).toEqual([1]);
    expect(liveChannelsOf({ channels: 2, liveChannels: [2] })).toEqual([0, 1]);
    expect(liveChannelsOf({ channels: 2, liveChannels: [0, 1] })).toEqual([0, 1]);
    expect(liveChannelsOf({ channels: 1, liveChannels: [0] })).toEqual([0]);
  });
});

describe("stereo WAV", () => {
  it("interleaves L/R frames under a 2-channel header", () => {
    const left = new Float32Array([0.5, -0.5, 0.25]);
    const right = new Float32Array([0, 0.125, -1]);
    const pcm = toPcm24([left, right]);
    const header = new DataView(wavHeader(48_000, 2, 3).buffer);
    expect(header.getUint16(22, true)).toBe(2);
    expect(header.getUint32(40, true)).toBe(pcm.length);
    const sample = (frame: number, channel: number) => {
      const i = (frame * 2 + channel) * 3;
      return ((pcm[i] | (pcm[i + 1] << 8) | (pcm[i + 2] << 16)) << 8) >> 8;
    };
    expect([sample(0, 0), sample(0, 1), sample(2, 1)]).toEqual([Math.round(0.5 * 0x7fffff), 0, -0x800000]);
  });
});

describe("received manifests", () => {
  it("accepts mono and stereo tracks", () => {
    expect(manifestProblem(makeManifest({}, [100]), makeManifest().trackId)).toBeUndefined();
    const stereo = makeManifest({ channels: 2, liveChannels: [0], inputs: [2, 3] }, []);
    stereo.segments = [{ seq: 0, startFrame: 0, frames: 100, bytes: 600, crc: 1 }];
    expect(manifestProblem(stereo, stereo.trackId)).toBeUndefined();
  });

  it("rejects layouts the host cannot read", () => {
    const id = makeManifest().trackId;
    expect(manifestProblem(makeManifest({ channels: 3 }), id)).toMatch(/channel count/);
    expect(manifestProblem(makeManifest({ channels: 2 }, [100]), id)).toMatch(/segment/);
    expect(manifestProblem(makeManifest({ channels: 2, liveChannels: [0, 1] }), id)).toMatch(/live/);
    expect(manifestProblem(makeManifest({ channels: 2, liveChannels: [5] }), id)).toMatch(/live/);
    expect(manifestProblem(makeManifest({ sampleRate: 0 }), id)).toMatch(/sample rate/);
    expect(manifestProblem(makeManifest({ trackId: "other" }), id)).toBe("Bad manifest.");
    expect(manifestProblem([], id)).toBe("Bad manifest.");
  });
});
