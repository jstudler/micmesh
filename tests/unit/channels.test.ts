import { describe, expect, it, vi } from "vitest";
import { applyChannelCommand, parseChannelCommand } from "../../src/audio/channels";
import type { InputManager } from "../../src/audio/inputs";

function fakeManager() {
  return {
    renameChannel: vi.fn(),
    start: vi.fn(async () => undefined),
    release: vi.fn(),
    removeChannel: vi.fn(),
    select: vi.fn(),
    addChannel: vi.fn(async () => undefined),
    setMode: vi.fn(),
    setInput: vi.fn(),
  };
}

describe("applyChannelCommand", () => {
  it("routes each command to the input manager", () => {
    const manager = fakeManager();
    const asManager = manager as unknown as InputManager;
    applyChannelCommand(asManager, { a: "on", id: "c1" }, false);
    applyChannelCommand(asManager, { a: "off", id: "c1" }, false);
    applyChannelCommand(asManager, { a: "select", id: "c1", deviceId: "d2" }, false);
    applyChannelCommand(asManager, { a: "add" }, false);
    applyChannelCommand(asManager, { a: "remove", id: "c2" }, false);
    applyChannelCommand(asManager, { a: "mode", id: "c1", mode: "stereo" }, false);
    applyChannelCommand(asManager, { a: "input", id: "c1", index: 3 }, false);
    expect(manager.start).toHaveBeenCalledWith("c1", { auto: true });
    expect(manager.release).toHaveBeenCalledWith("c1");
    expect(manager.select).toHaveBeenCalledWith("c1", "d2");
    expect(manager.addChannel).toHaveBeenCalledWith({ auto: true });
    expect(manager.removeChannel).toHaveBeenCalledWith("c2");
    expect(manager.setMode).toHaveBeenCalledWith("c1", "stereo");
    expect(manager.setInput).toHaveBeenCalledWith("c1", 3);
  });

  it("ignores malformed commands from the network", () => {
    const manager = fakeManager();
    applyChannelCommand(manager as unknown as InputManager, { a: "input", id: "c1", index: 1.5 } as never, false);
    applyChannelCommand(manager as unknown as InputManager, { a: "mode", id: "c1", mode: "surround" } as never, false);
    expect(manager.setInput).not.toHaveBeenCalled();
    expect(manager.setMode).not.toHaveBeenCalled();
  });

  it("lets a click on the device itself show a permission prompt", () => {
    const manager = fakeManager();
    applyChannelCommand(manager as unknown as InputManager, { a: "on", id: "c1" }, false, true);
    expect(manager.start).toHaveBeenCalledWith("c1", { auto: false });
  });

  it("refuses layout changes while recording but still renames", () => {
    const manager = fakeManager();
    const asManager = manager as unknown as InputManager;
    for (const command of [
      { a: "on", id: "c1" },
      { a: "off", id: "c1" },
      { a: "remove", id: "c1" },
      { a: "select", id: "c1", deviceId: "d2" },
      { a: "add" },
      { a: "mode", id: "c1", mode: "stereo" },
      { a: "input", id: "c1", index: 2 },
    ] as const) {
      applyChannelCommand(asManager, command, true);
    }
    applyChannelCommand(asManager, { a: "rename", id: "c1", name: "Drums" }, true);
    expect(manager.start).not.toHaveBeenCalled();
    expect(manager.release).not.toHaveBeenCalled();
    expect(manager.removeChannel).not.toHaveBeenCalled();
    expect(manager.select).not.toHaveBeenCalled();
    expect(manager.addChannel).not.toHaveBeenCalled();
    expect(manager.setMode).not.toHaveBeenCalled();
    expect(manager.setInput).not.toHaveBeenCalled();
    expect(manager.renameChannel).toHaveBeenCalledWith("c1", "Drums");
  });
});

describe("parseChannelCommand", () => {
  it("accepts exactly the known shapes", () => {
    for (const command of [
      { a: "add" },
      { a: "on", id: "ch1" },
      { a: "select", id: "ch1", deviceId: "abc" },
      { a: "rename", id: "ch1", name: "Kick" },
      { a: "mode", id: "ch1", mode: "mono" },
      { a: "mode", id: "chdeadbeef", mode: "stereo" },
      { a: "input", id: "ch1", index: 0 },
      { a: "input", id: "ch1", index: 63 },
    ]) {
      expect(parseChannelCommand(command)).toEqual(command);
    }
  });

  it("rejects wrong types, ranges, extra keys and odd objects", () => {
    for (const value of [
      null,
      "on",
      [],
      { a: "fly", id: "ch1" },
      { a: "on" },
      { a: "on", id: 5 },
      { a: "on", id: "../x" },
      { a: "on", id: "x".repeat(65) },
      { a: "add", id: "ch1" },
      { a: "mode", id: "ch1", mode: "Stereo" },
      { a: "mode", id: "ch1" },
      { a: "input", id: "ch1", index: -1 },
      { a: "input", id: "ch1", index: 64 },
      { a: "input", id: "ch1", index: "2" },
      { a: "input", id: "ch1", index: Number.NaN },
      { a: "input", id: "ch1", index: 2, extra: true },
      { a: "select", id: "ch1", deviceId: "x".repeat(600) },
      { a: "rename", id: "ch1", name: 42 },
      JSON.parse('{"a":"on","id":"ch1","__proto__":{"x":1}}'),
      Object.assign(Object.create({ polluted: true }), { a: "on", id: "ch1" }),
    ]) {
      expect(parseChannelCommand(value)).toBeUndefined();
    }
  });
});
