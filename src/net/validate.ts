import type { ChannelInfo, DeviceInputs } from "../audio/channels";
import type { MicStatus } from "../audio/inputs";
import { MAX_INPUTS } from "../audio/routing";
import type { RecState } from "./channel";

// Strict readers for what an accepted guest reports to the host. Anything
// that doesn't fit is dropped, so a misbehaving guest can't break the console.

const MAX_LIST = 32;
const MAX_ID = 128;
const MAX_TEXT = 200;
const STATUSES: readonly MicStatus[] = ["idle", "requesting", "ready", "recovering", "unsupported", "error"];

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown, max = MAX_TEXT): string | undefined => (typeof value === "string" ? value.slice(0, max) : undefined);
const id = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 && value.length <= MAX_ID ? value : undefined;
const int = (value: unknown, min: number, max: number): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : undefined;

function parseChannel(value: unknown): ChannelInfo | undefined {
  if (!isRecord(value)) return undefined;
  const channelId = id(value.id);
  const status = STATUSES.includes(value.status as MicStatus) ? (value.status as MicStatus) : undefined;
  if (!channelId || !status) return undefined;
  return {
    id: channelId,
    name: text(value.name, 64) ?? "",
    deviceId: text(value.deviceId, MAX_ID) ?? "",
    status,
    message: text(value.message),
    sampleRate: int(value.sampleRate, 8_000, 384_000),
    channelCount: int(value.channelCount, 1, MAX_INPUTS),
    mode: value.mode === "mono" || value.mode === "stereo" ? value.mode : undefined,
    firstInput: int(value.firstInput, 0, MAX_INPUTS - 1),
    inputCount: int(value.inputCount, 1, MAX_INPUTS),
    width: value.width === 1 || value.width === 2 ? value.width : undefined,
    muted: value.muted === true ? true : undefined,
  };
}

export function parseDeviceInputs(value: unknown): DeviceInputs | undefined {
  if (!isRecord(value) || !Array.isArray(value.channels) || !Array.isArray(value.devices)) return undefined;
  const channels = value.channels.slice(0, MAX_LIST).map(parseChannel);
  if (channels.some((channel) => !channel)) return undefined;
  const devices: DeviceInputs["devices"] = [];
  for (const device of value.devices.slice(0, MAX_LIST)) {
    if (!isRecord(device) || typeof device.deviceId !== "string" || device.deviceId.length > MAX_ID) return undefined;
    devices.push({
      deviceId: device.deviceId,
      label: text(device.label) ?? "",
      inputs: int(device.inputs, 1, MAX_INPUTS),
    });
  }
  return {
    channels: channels as ChannelInfo[],
    devices,
    blocked: value.blocked === true,
    permissionGranted: value.permissionGranted === true,
    canAddChannel: value.canAddChannel === true,
    locked: value.locked === true,
    hint: text(value.hint),
  };
}

// Channel id → peaks (0..1), at most a few channels of two peaks each.
export function parseLevels(value: unknown): [string, number[]][] {
  if (!isRecord(value)) return [];
  const out: [string, number[]][] = [];
  for (const [channelId, peaks] of Object.entries(value).slice(0, MAX_LIST)) {
    if (!id(channelId) || !Array.isArray(peaks)) continue;
    const clean = peaks.slice(0, 2).map((peak) => (typeof peak === "number" && Number.isFinite(peak) ? Math.min(1, Math.max(0, peak)) : 0));
    out.push([channelId, clean]);
  }
  return out;
}

export function parseRecState(value: unknown): RecState | undefined {
  if (!isRecord(value)) return undefined;
  const state = value.state;
  if (state !== "recording" && state !== "stopped" && state !== "error") return undefined;
  return {
    state,
    takeId: id(value.takeId),
    frames: int(value.frames, 0, Number.MAX_SAFE_INTEGER),
    sampleRate: int(value.sampleRate, 8_000, 384_000),
    tracks: int(value.tracks, 0, MAX_LIST),
    message: text(value.message),
  };
}
