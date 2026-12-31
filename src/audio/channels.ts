import type { InputDevice } from "./context";
import type { InputManager, InputsState, MicStatus } from "./inputs";

// A channel as shown in the UI and sent to the host. Plain data, so local
// and remote devices render the same way.
export type ChannelInfo = {
  id: string;
  name: string;
  deviceId: string;
  status: MicStatus;
  message?: string;
  sampleRate?: number;
  channelCount?: number;
  muted?: boolean;
};

export type DeviceInputs = {
  channels: ChannelInfo[];
  devices: InputDevice[];
  // Audio is suspended until someone taps the device's screen.
  blocked: boolean;
  permissionGranted: boolean;
  canAddChannel: boolean;
  // Recording: channel changes are refused.
  locked: boolean;
  hint?: string;
};

export type ChannelCommand =
  | { a: "on" | "off" | "remove"; id: string }
  | { a: "select"; id: string; deviceId: string }
  | { a: "rename"; id: string; name: string }
  | { a: "add" };

export function describeInputs(state: InputsState, manager: InputManager, locked: boolean): DeviceInputs {
  const permissionGranted =
    state.permission === "granted" || state.channels.some((channel) => channel.status === "ready");
  return {
    channels: state.channels.map((channel) => ({
      id: channel.id,
      name: channel.name,
      deviceId: channel.deviceId,
      status: channel.status,
      message: channel.message || undefined,
      sampleRate: channel.sampleRate,
      channelCount: channel.channelCount,
      muted: channel.muted || undefined,
    })),
    devices: state.devices.filter((device) => device.deviceId),
    blocked: state.blocked,
    permissionGranted,
    canAddChannel: manager.canAddChannel(),
    locked,
    hint: state.hint || undefined,
  };
}

// Applies a command from the local UI or the host. Recording locks the
// channel layout; renames are still allowed because they only affect labels
// of future takes. `fromUser` is a click on this device, which may show a
// permission prompt; host commands never do.
export function applyChannelCommand(manager: InputManager, command: ChannelCommand, locked: boolean, fromUser = false) {
  if (command.a === "rename") return manager.renameChannel(command.id, command.name);
  if (locked) return;
  switch (command.a) {
    case "on":
      return void manager.start(command.id, { auto: !fromUser });
    case "off":
      return manager.release(command.id);
    case "remove":
      return manager.removeChannel(command.id);
    case "select":
      return manager.select(command.id, command.deviceId);
    case "add":
      return void manager.addChannel({ auto: !fromUser });
  }
}
