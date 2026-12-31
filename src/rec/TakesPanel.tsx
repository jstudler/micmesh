import { useState } from "react";
import { downloadTake } from "./recorder";
import type { Recorder } from "./useRecorder";

export function formatDuration(frames: number, sampleRate: number): string {
  const total = Math.floor(frames / (sampleRate || 1));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const mmss = `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  return hours ? `${hours}:${mmss}` : mmss;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function TakesPanel({ recorder }: { recorder: Recorder }) {
  const [busy, setBusy] = useState("");
  const { takes, active } = recorder;

  return (
    <div className="device-card takes-card">
      <div className="level-heading">
        <div>
          <p className="card-kicker">ON THIS DEVICE</p>
          <h3>{takes.length ? `${takes.length} recording${takes.length === 1 ? "" : "s"}` : "No recordings yet"}</h3>
        </div>
        {active && (
          <span className="rec-tag">
            <span className="rec-dot" />
            REC {formatDuration(active.frames, active.sampleRate)}
          </span>
        )}
      </div>
      {recorder.error && <p className="mic-message message-error">{recorder.error}</p>}
      {takes.length > 0 && (
        <ul className="take-list">
          {takes.map((take) => (
            <li key={take.fileId} className="take-row">
              <div className="take-main">
                <strong>{take.name}</strong>
                <span>
                  {formatDuration(take.frames, take.sampleRate)} · {(take.sampleRate / 1000).toFixed(1)} kHz ·{" "}
                  {take.channels === 2 ? "stereo" : "mono"} · {formatBytes(take.bytes)}
                  {take.gaps > 0 ? ` · ${take.gaps} dropout${take.gaps === 1 ? "" : "s"}` : ""}
                </span>
              </div>
              <div className="take-actions">
                <button
                  className="button button-secondary button-inline"
                  type="button"
                  disabled={busy === take.fileId}
                  onClick={() => {
                    setBusy(take.fileId);
                    void downloadTake(take).finally(() => setBusy(""));
                  }}
                >
                  WAV ↓
                </button>
                <button
                  className="button-text"
                  type="button"
                  onClick={() => {
                    if (confirm(`Delete “${take.name}” from this device?`)) void recorder.remove(take.fileId);
                  }}
                >
                  Delete
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
