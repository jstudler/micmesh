import { describe, expect, it, vi } from "vitest";
import { applyChannelCommand } from "../../src/audio/channels";
import type { InputManager } from "../../src/audio/inputs";

function fakeManager() {
  return {
    renameChannel: vi.fn(),
    start: vi.fn(async () => undefined),
    release: vi.fn(),
    removeChannel: vi.fn(),
    select: vi.fn(),
    addChannel: vi.fn(async () => undefined),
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
    expect(manager.start).toHaveBeenCalledWith("c1", { auto: true });
    expect(manager.release).toHaveBeenCalledWith("c1");
    expect(manager.select).toHaveBeenCalledWith("c1", "d2");
    expect(manager.addChannel).toHaveBeenCalledWith({ auto: true });
    expect(manager.removeChannel).toHaveBeenCalledWith("c2");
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
    ] as const) {
      applyChannelCommand(asManager, command, true);
    }
    applyChannelCommand(asManager, { a: "rename", id: "c1", name: "Drums" }, true);
    expect(manager.start).not.toHaveBeenCalled();
    expect(manager.release).not.toHaveBeenCalled();
    expect(manager.removeChannel).not.toHaveBeenCalled();
    expect(manager.select).not.toHaveBeenCalled();
    expect(manager.addChannel).not.toHaveBeenCalled();
    expect(manager.renameChannel).toHaveBeenCalledWith("c1", "Drums");
  });
});
