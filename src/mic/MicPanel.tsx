import { channelText, LevelMeter } from "./LevelMeter";
import { MIN_SAMPLE_RATE, type MicStatus, type Microphone } from "./useMicrophone";

const STATUS_TEXT: Record<MicStatus, string> = {
  idle: "Mic off",
  requesting: "Requesting access…",
  ready: "Microphone ready",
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

export function MicStatusPill({ mic }: { mic: Microphone }) {
  return (
    <span className={`connection-state ${micStatusClass(mic.status, mic.blocked, mic.muted)}`}>
      <span className="state-indicator" />
      {micStatusText(mic.status, mic.blocked, mic.muted)}
    </span>
  );
}

export function rateText(sampleRate: number | undefined): string {
  return sampleRate ? `${(sampleRate / 1000).toFixed(1)} kHz` : "—";
}

// Button that turns a mic on/off, or unlocks paused audio.
export function MicToggle({ mic, locked }: { mic: Microphone; locked: boolean }) {
  const { status } = mic;
  const on = status === "ready" || status === "recovering";
  if (status === "ready" && mic.blocked) {
    return (
      <button className="button button-primary" type="button" onClick={() => void mic.resume()}>
        Tap to start audio
        <span aria-hidden="true">▶</span>
      </button>
    );
  }
  return (
    <button
      className={on ? "button button-secondary" : "button button-primary"}
      type="button"
      onClick={() => (on ? mic.release() : void mic.start(mic.selectedId || undefined))}
      disabled={locked || status === "requesting" || (!mic.devices.length && mic.permissionGranted)}
    >
      {status === "requesting" ? (
        <>
          <span className="spinner" />
          Connecting…
        </>
      ) : on ? (
        "Release microphone"
      ) : mic.permissionGranted ? (
        "Turn on microphone"
      ) : (
        "Allow microphone access"
      )}
      {!on && status !== "requesting" && <span aria-hidden="true">↗</span>}
    </button>
  );
}

export function DeviceSelect({
  id,
  devices,
  value,
  onChange,
  disabled,
  emptyText,
}: {
  id: string;
  devices: { deviceId: string; label: string }[];
  value: string;
  onChange: (deviceId: string) => void;
  disabled: boolean;
  emptyText: string;
}) {
  const known = devices.some((device) => device.deviceId === value);
  return (
    <div className="select-wrap">
      <select id={id} value={known ? value : ""} onChange={(event) => onChange(event.target.value)} disabled={disabled || !devices.length}>
        {devices.length ? (
          <>
            {!known && <option value="">Default microphone</option>}
            {devices.map((device) => (
              <option key={device.deviceId || device.label} value={device.deviceId}>
                {device.label}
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

export function MicPanel({ mic, locked = false }: { mic: Microphone; locked?: boolean }) {
  const { status, sampleRate } = mic;
  const live = status === "ready" && !mic.blocked;

  return (
    <div className="setup-grid">
      <div className="device-card">
        <div className="card-title-row">
          <div className="icon-tile" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none">
              <rect x="8" y="3" width="8" height="13" rx="4" stroke="currentColor" strokeWidth="1.6" />
              <path
                d="M5 11.5a7 7 0 0 0 14 0M12 18.5V22m-4 0h8"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
              />
            </svg>
          </div>
          <div>
            <p className="card-kicker">INPUT DEVICE</p>
            <h3>Choose a microphone</h3>
          </div>
        </div>

        <label className="select-label" htmlFor="microphone">
          Available microphones
        </label>
        <DeviceSelect
          id="microphone"
          devices={mic.devices.filter((device) => device.deviceId)}
          value={mic.selectedId}
          onChange={mic.select}
          disabled={locked || mic.isRefreshing || status === "requesting"}
          emptyText={mic.permissionGranted ? "No microphones found" : "Allow access to list microphones"}
        />

        <MicToggle mic={mic} locked={locked} />
        <p className={`mic-message message-${status}`} role="status">
          {locked
            ? "Microphone is locked while recording."
            : mic.blocked && status === "ready"
              ? "The browser paused audio. Tap anywhere on the page to resume."
              : mic.message || "Your browser will ask for microphone permission. Audio stays on this device."}
        </p>
        {mic.hint && <p className="mic-message mic-hint">{mic.hint}</p>}
      </div>

      <div className="level-card">
        <div className="level-heading">
          <div>
            <p className="card-kicker">INPUT LEVEL</p>
            <h3>Make a sound</h3>
          </div>
          <span className="live-tag">
            <span className={live ? "live-dot active" : "live-dot"} />
            {live ? "LIVE" : "WAITING"}
          </span>
        </div>
        <p className="level-description">Speak or tap near the mic. Keep peaks out of the red.</p>
        <LevelMeter bus={mic.levels} active={live} label="Microphone input level" />
        <div className="meter-scale">
          <span>−60</span>
          <span>−40</span>
          <span>−20</span>
          <span>0 dBFS</span>
        </div>
        <div className="signal-info">
          <span className="signal-icon" aria-hidden="true">⌁</span>
          <span>
            {sampleRate
              ? `Browser reports · ${rateText(sampleRate)} · ${channelText(mic.channels)}`
              : "Input rate · Waiting for microphone"}
          </span>
          <span className={`rate-badge ${sampleRate && sampleRate >= MIN_SAMPLE_RATE ? "rate-good" : ""}`}>
            {!sampleRate ? "WAITING" : sampleRate >= MIN_SAMPLE_RATE ? "MEETS MINIMUM" : "BELOW MINIMUM"}
          </span>
        </div>
      </div>
    </div>
  );
}
