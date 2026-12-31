import { useEffect, useState } from "react";
import type { ChannelCommand, ChannelInfo, DeviceInputs } from "./channels";
import type { MicStatus } from "./inputs";
import { channelText, LevelMeter } from "./LevelMeter";
import type { LevelBus } from "./levels";

const STATUS_TEXT: Record<MicStatus, string> = {
  idle: "Off",
  requesting: "Requesting access…",
  ready: "Live",
  recovering: "Reconnecting…",
  unsupported: "Unsupported input",
  error: "Needs attention",
};

export function micStatusText(status: MicStatus, blocked?: boolean, muted?: boolean): string {
  if (status === "ready" && blocked) return "Audio paused";
  if (status === "ready" && muted) return "Muted by system";
  return STATUS_TEXT[status];
}

export function micStatusClass(status: MicStatus, blocked?: boolean, muted?: boolean): string {
  if (status === "ready" && (blocked || muted)) return "state-warning";
  if (status === "recovering") return "state-warning";
  return `state-${status}`;
}

export function rateText(sampleRate: number | undefined): string {
  return sampleRate ? `${(sampleRate / 1000).toFixed(1)} kHz` : "—";
}

export function DeviceSelect({
  id,
  devices,
  value,
  used,
  onChange,
  disabled,
  emptyText,
}: {
  id: string;
  devices: { deviceId: string; label: string }[];
  value: string;
  // Inputs taken by other channels of the same device.
  used?: Set<string>;
  onChange: (deviceId: string) => void;
  disabled: boolean;
  emptyText: string;
}) {
  const known = devices.some((device) => device.deviceId === value);
  return (
    <div className="select-wrap">
      <select
        id={id}
        aria-label="Audio input"
        value={known ? value : ""}
        onChange={(event) => onChange(event.target.value)}
        disabled={disabled || !devices.length}
      >
        {devices.length ? (
          <>
            {!known && <option value="">Default input</option>}
            {devices.map((device) => (
              <option
                key={device.deviceId || device.label}
                value={device.deviceId}
                disabled={device.deviceId !== value && used?.has(device.deviceId)}
              >
                {device.label}
                {device.deviceId !== value && used?.has(device.deviceId) ? " (in use)" : ""}
              </option>
            ))}
          </>
        ) : (
          <option value="">{emptyText}</option>
        )}
      </select>
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path d="m3.5 6 4.5 4 4.5-4" />
      </svg>
    </div>
  );
}

// Text field that commits on Enter or blur, and follows outside changes.
function NameField({
  value,
  label,
  className,
  disabled,
  onCommit,
}: {
  value: string;
  label: string;
  className: string;
  disabled?: boolean;
  onCommit: (name: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const commit = () => {
    const trimmed = draft.replace(/\s+/g, " ").trim();
    if (trimmed && trimmed !== value) onCommit(trimmed);
    else setDraft(value);
  };
  return (
    <input
      className={className}
      aria-label={label}
      value={draft}
      maxLength={40}
      disabled={disabled}
      autoComplete="off"
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") event.currentTarget.blur();
        if (event.key === "Escape") {
          setDraft(value);
          event.currentTarget.blur();
        }
      }}
    />
  );
}

export type DeviceCardProps = {
  // Unique per device; prefixes element ids.
  id: string;
  name: string;
  tag: string;
  inputs?: DeviceInputs;
  connected: boolean;
  // A click on this device (may show a permission prompt) vs. a remote command.
  local: boolean;
  levels: (channelId: string) => LevelBus;
  onCommand: (command: ChannelCommand) => void;
  onRename?: (name: string) => void;
  onResume?: () => void;
  // Shown under the device name, e.g. connection or recording state.
  note?: string;
};

// One device with all its channels.
export function DeviceCard(props: DeviceCardProps) {
  const { id, name, tag, inputs, connected, local, onCommand, onRename, note } = props;
  const locked = Boolean(inputs?.locked);
  const used = new Set(inputs?.channels.map((channel) => channel.deviceId) ?? []);

  return (
    <li className={`device-group ${connected ? "" : "input-offline"}`} data-testid={`device-${id}`}>
      <div className="device-group-head">
        <div className="input-name">
          {onRename ? (
            <NameField className="name-input device-name-input" label="Device name" value={name} onCommit={onRename} disabled={!connected} />
          ) : (
            <strong>{name}</strong>
          )}
          <span className="input-tag">{tag}</span>
        </div>
        {note && <span className="device-note">{note}</span>}
      </div>
      {!inputs ? (
        <p className="mic-message">{connected ? "Waiting for the device’s inputs…" : "Not connected."}</p>
      ) : (
        <>
          {inputs.blocked && inputs.channels.some((channel) => channel.status === "ready") && (
            <div className="notice device-notice">
              <p>
                {local
                  ? "The browser paused audio. Click anywhere on the page to resume."
                  : "Audio is paused on the device. Tap its screen to resume."}
              </p>
              {local && props.onResume && (
                <button className="button button-primary button-inline" type="button" onClick={props.onResume}>
                  Start audio ▶
                </button>
              )}
            </div>
          )}
          <ul className="input-list">
            {inputs.channels.map((channel) => (
              <ChannelRow
                key={channel.id}
                deviceKey={id}
                channel={channel}
                inputs={inputs}
                used={used}
                connected={connected}
                local={local}
                bus={props.levels(channel.id)}
                onCommand={onCommand}
              />
            ))}
          </ul>
          <div className="device-group-foot">
            <button
              className="button-text"
              type="button"
              onClick={() => onCommand({ a: "add" })}
              disabled={!connected || locked || !inputs.canAddChannel}
              title={inputs.canAddChannel ? undefined : "Every input is already used by a channel."}
            >
              + Add channel
            </button>
            {inputs.hint && <p className="mic-message mic-hint">{inputs.hint}</p>}
          </div>
        </>
      )}
    </li>
  );
}

function ChannelRow({
  deviceKey,
  channel,
  inputs,
  used,
  connected,
  local,
  bus,
  onCommand,
}: {
  deviceKey: string;
  channel: ChannelInfo;
  inputs: DeviceInputs;
  used: Set<string>;
  connected: boolean;
  local: boolean;
  bus: LevelBus;
  onCommand: (command: ChannelCommand) => void;
}) {
  const { status } = channel;
  const on = status === "ready" || status === "recovering";
  const live = connected && status === "ready" && !inputs.blocked;
  const locked = inputs.locked;
  const label = inputs.devices.find((device) => device.deviceId === channel.deviceId)?.label;
  const otherUsed = new Set([...used].filter((deviceId) => deviceId !== channel.deviceId));
  const message = locked && connected ? "Locked while recording." : channel.message;

  return (
    <li className="input-row" data-testid={`channel-${deviceKey}-${channel.id}`}>
      <div className="input-head">
        <NameField
          className="name-input"
          label="Channel name"
          value={channel.name}
          disabled={!connected}
          onCommit={(name) => onCommand({ a: "rename", id: channel.id, name })}
        />
        <span className={`connection-state ${connected ? micStatusClass(status, inputs.blocked, channel.muted) : "state-closed"}`}>
          <span className="state-indicator" />
          {connected ? micStatusText(status, inputs.blocked, channel.muted) : "Offline"}
        </span>
      </div>
      <LevelMeter bus={bus} active={live} label={`${channel.name} input level`} compact />
      <p className="input-meta">
        {rateText(channel.sampleRate)} · {channelText(channel.channelCount)}
        {label ? ` · ${label}` : ""}
      </p>
      <div className="input-controls">
        <DeviceSelect
          id={`input-${deviceKey}-${channel.id}`}
          devices={inputs.devices}
          value={channel.deviceId}
          used={otherUsed}
          onChange={(deviceId) => onCommand({ a: "select", id: channel.id, deviceId })}
          disabled={!connected || locked || status === "requesting"}
          emptyText={
            !connected
              ? "Not connected"
              : inputs.permissionGranted
                ? "No inputs found"
                : local
                  ? "Allow access to list inputs"
                  : "Waiting for microphone access"
          }
        />
        <div className="channel-buttons">
          <button
            className={on ? "button button-secondary" : "button button-primary"}
            type="button"
            onClick={() => onCommand({ a: on ? "off" : "on", id: channel.id })}
            disabled={!connected || locked || status === "requesting"}
          >
            {status === "requesting" ? (
              <>
                <span className="spinner" />
                Connecting…
              </>
            ) : on ? (
              "Turn off"
            ) : local && !inputs.permissionGranted ? (
              "Allow microphone"
            ) : (
              "Turn on"
            )}
          </button>
          {inputs.channels.length > 1 && (
            <button
              className="button button-secondary channel-remove"
              type="button"
              aria-label={`Remove ${channel.name}`}
              onClick={() => onCommand({ a: "remove", id: channel.id })}
              disabled={!connected || locked}
            >
              ✕
            </button>
          )}
        </div>
      </div>
      <p className={`mic-message message-${status}`} role="status">
        {message}
      </p>
    </li>
  );
}
