import type { LevelBus } from "../mic/levels";
import { channelText, LevelMeter } from "../mic/LevelMeter";
import { DeviceSelect, MicToggle, micStatusClass, micStatusText, rateText } from "../mic/MicPanel";
import type { Microphone } from "../mic/useMicrophone";
import type { ChannelMessage, MicInfo } from "../net/channel";

export type RemoteInput = {
  peerId: string;
  name: string;
  connected: boolean;
  mic?: MicInfo;
  bus: LevelBus;
  send: (message: ChannelMessage) => void;
};

// Every input in the session: the host's own mic first, then each guest's,
// with live levels and source selection.
export function InputsPanel({
  mic,
  remotes,
  recording,
}: {
  mic: Microphone;
  remotes: RemoteInput[];
  recording: boolean;
}) {
  const hostLive = mic.status === "ready" && !mic.blocked;
  const hostLabel = mic.devices.find((device) => device.deviceId === mic.selectedId)?.label;

  return (
    <ul className="input-list">
      <li className="input-row">
        <div className="input-head">
          <div className="input-name">
            <strong>Host</strong>
            <span className="input-tag">THIS DEVICE</span>
          </div>
          <span className={`connection-state ${micStatusClass(mic.status, mic.blocked, mic.muted)}`}>
            <span className="state-indicator" />
            {micStatusText(mic.status, mic.blocked, mic.muted)}
          </span>
        </div>
        <LevelMeter bus={mic.levels} active={hostLive} label="Host input level" compact />
        <p className="input-meta">
          {rateText(mic.sampleRate)} · {channelText(mic.channels)}
          {hostLabel ? ` · ${hostLabel}` : ""}
        </p>
        <div className="input-controls">
          <DeviceSelect
            id="mic-host"
            devices={mic.devices.filter((device) => device.deviceId)}
            value={mic.selectedId}
            onChange={mic.select}
            disabled={recording || mic.isRefreshing || mic.status === "requesting"}
            emptyText={mic.permissionGranted ? "No microphones found" : "Allow access to list microphones"}
          />
          <MicToggle mic={mic} locked={recording} />
        </div>
        <p className={`mic-message message-${mic.status}`} role="status">
          {recording
            ? "Microphone is locked while recording."
            : mic.blocked && mic.status === "ready"
              ? "The browser paused audio. Click anywhere on the page to resume."
              : mic.message}
        </p>
        {mic.hint && <p className="mic-message mic-hint">{mic.hint}</p>}
      </li>

      {remotes.map((remote) => (
        <RemoteRow key={remote.peerId} remote={remote} recording={recording} />
      ))}
    </ul>
  );
}

function RemoteRow({ remote, recording }: { remote: RemoteInput; recording: boolean }) {
  const { mic, connected } = remote;
  const status = mic?.status ?? "idle";
  const on = status === "ready" || status === "recovering";
  const live = connected && status === "ready" && !mic?.blocked;
  const locked = recording || Boolean(mic?.locked);
  const label = mic?.devices.find((device) => device.deviceId === mic.deviceId)?.label;
  const note = !connected
    ? "Not connected."
    : mic?.blocked && status === "ready"
      ? "Audio is paused on the device. Tap its screen to resume."
      : mic?.message;

  return (
    <li className={`input-row ${connected ? "" : "input-offline"}`}>
      <div className="input-head">
        <div className="input-name">
          <strong>{remote.name}</strong>
          <span className="input-tag">GUEST</span>
        </div>
        <span
          className={`connection-state ${connected ? micStatusClass(status, mic?.blocked, mic?.muted) : "state-closed"}`}
        >
          <span className="state-indicator" />
          {connected ? micStatusText(status, mic?.blocked, mic?.muted) : "Offline"}
        </span>
      </div>
      <LevelMeter bus={remote.bus} active={live} label={`${remote.name} input level`} compact />
      <p className="input-meta">
        {rateText(mic?.sampleRate)} · {channelText(mic?.channels)}
        {label ? ` · ${label}` : ""}
      </p>
      <div className="input-controls">
        <DeviceSelect
          id={`mic-${remote.peerId}`}
          devices={(mic?.devices ?? []).filter((device) => device.deviceId)}
          value={mic?.deviceId ?? ""}
          onChange={(deviceId) => remote.send({ t: "mic", action: "select", deviceId })}
          disabled={!connected || locked || status === "requesting"}
          emptyText={connected ? "Waiting for the device’s microphone list" : "Not connected"}
        />
        <button
          className={on ? "button button-secondary" : "button button-primary"}
          type="button"
          onClick={() => remote.send({ t: "mic", action: on ? "off" : "on" })}
          disabled={!connected || locked || status === "requesting"}
        >
          {on ? "Release microphone" : "Turn on microphone"}
        </button>
      </div>
      <p className={`mic-message message-${status}`}>{locked && connected ? "Locked while recording." : note}</p>
    </li>
  );
}
