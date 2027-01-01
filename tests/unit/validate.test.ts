import { describe, expect, it } from "vitest";
import { parseDeviceInputs, parseLevels, parseRecState } from "../../src/net/validate";

const channel = { id: "ch1", name: "Mic", deviceId: "default", status: "ready", mode: "stereo", firstInput: 2, width: 2 };
const inputs = { channels: [channel], devices: [{ deviceId: "default", label: "Built-in", inputs: 2 }], blocked: false, permissionGranted: true, canAddChannel: true, locked: false };

describe("guest reports", () => {
  it("keeps well-formed device info", () => {
    expect(parseDeviceInputs({ t: "info", ...inputs })).toMatchObject({ channels: [channel], devices: inputs.devices, permissionGranted: true });
  });

  it("drops info that would break the host console", () => {
    expect(parseDeviceInputs({ ...inputs, channels: null })).toBeUndefined();
    expect(parseDeviceInputs({ ...inputs, devices: "x" })).toBeUndefined();
    expect(parseDeviceInputs({ ...inputs, channels: [{ ...channel, status: "pwned" }] })).toBeUndefined();
    expect(parseDeviceInputs({ ...inputs, channels: [{ ...channel, id: 5 }] })).toBeUndefined();
    expect(parseDeviceInputs("info")).toBeUndefined();
  });

  it("caps sizes and drops out-of-range fields", () => {
    const parsed = parseDeviceInputs({
      ...inputs,
      channels: Array.from({ length: 1000 }, (_, i) => ({ ...channel, id: `c${i}`, name: "n".repeat(10_000), firstInput: -3, width: 7 })),
    })!;
    expect(parsed.channels).toHaveLength(32);
    expect(parsed.channels[0].name).toHaveLength(64);
    expect(parsed.channels[0].firstInput).toBeUndefined();
    expect(parsed.channels[0].width).toBeUndefined();
  });

  it("clamps levels and ignores junk", () => {
    expect(parseLevels({ ch1: [0.5, 9, -1, 0.2], ch2: "loud", "": [1] })).toEqual([["ch1", [0.5, 1]]]);
    expect(parseLevels({ ch1: [Number.NaN] })).toEqual([["ch1", [0]]]);
    expect(parseLevels(null)).toEqual([]);
    expect(parseLevels([[1]])).toEqual([]);
  });

  it("reads recording state", () => {
    expect(parseRecState({ t: "rec-state", state: "recording", takeId: "take-1", frames: 480, tracks: 2 })).toEqual({
      state: "recording",
      takeId: "take-1",
      frames: 480,
      sampleRate: undefined,
      tracks: 2,
      message: undefined,
    });
    expect(parseRecState({ state: "hacked" })).toBeUndefined();
    expect(parseRecState({ state: "stopped", frames: -1, takeId: {} })).toMatchObject({ state: "stopped", frames: undefined, takeId: undefined });
  });
});
