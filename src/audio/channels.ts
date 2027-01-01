import type { InputDevice } from "./context";
import type { InputManager, InputsState, MicStatus } from "./inputs";
import { isChannelMode, isInputIndex, type ChannelMode } from "./routing";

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
  // Requested layout and first input (0-based).
  mode?: ChannelMode;
  firstInput?: number;
  // Channels the chosen interface delivers, once known.
  inputCount?: number;
  // Recorded channels while live; 1 for "stereo" on a mono input.
  width?: 1 | 2;
  muted?: boolean;
};

export type DeviceInputs = {
  channels: ChannelInfo[];
  devices: (InputDevice & { inputs?: number })[];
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
  | { a: "mode"; id: string; mode: ChannelMode }
  | { a: "input"; id: string; index: number }
  | { a: "add" };

const CHANNEL_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_DEVICE_ID = 512;
const MAX_NAME = 200;

const isId = (value: unknown): value is string => typeof value === "string" && CHANNEL_ID.test(value);

// Commands also arrive from the network (host → guest): accept only the
// exact shapes above, nothing more.
export function parseChannelCommand(value: unknown): ChannelCommand | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return undefined;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort().join(",");
  const { a, id } = record;
  switch (a) {
    case "add":
      return keys === "a" ? { a } : undefined;
    case "on":
    case "off":
    case "remove":
      return keys === "a,id" && isId(id) ? { a, id } : undefined;
    case "select": {
      const { deviceId } = record;
      return keys === "a,deviceId,id" && isId(id) && typeof deviceId === "string" && deviceId.length <= MAX_DEVICE_ID
        ? { a, id, deviceId }
        : undefined;
    }
    case "rename": {
      const { name } = record;
      return keys === "a,id,name" && isId(id) && typeof name === "string" && name.length <= MAX_NAME
        ? { a, id, name }
        : undefined;
    }
    case "mode": {
      const { mode } = record;
      return keys === "a,id,mode" && isId(id) && isChannelMode(mode) ? { a, id, mode } : undefined;
    }
    case "input": {
      const { index } = record;
      return keys === "a,id,index" && isId(id) && isInputIndex(index) ? { a, id, index } : undefined;
    }
    default:
      return undefined;
  }
}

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
      mode: channel.mode,
      firstInput: channel.firstInput,
      inputCount: channel.inputCount,
      width: channel.width,
      muted: channel.muted || undefined,
    })),
    devices: state.devices
      .filter((device) => device.deviceId)
      .map((device) => ({ ...device, inputs: manager.inputCount(device.deviceId) })),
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
export function applyChannelCommand(manager: InputManager, input: ChannelCommand, locked: boolean, fromUser = false) {
  const command = parseChannelCommand(input);
  if (!command) return;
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
    case "mode":
      return manager.setMode(command.id, command.mode);
    case "input":
      return manager.setInput(command.id, command.index);
    case "add":
      return void manager.addChannel({ auto: !fromUser });
  }
}
