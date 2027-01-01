import { useState } from "react";
import type { UploadStatus } from "../transfer/uploader";
import { exportTakeZip, exportTrackWav } from "./exporter";
import { channelLayoutText, type TrackManifest } from "./types";
import type { Recorder } from "./useRecorder";

export function formatDuration(frames: number, sampleRate: number): string {
  const total = Math.floor(frames / (sampleRate || 1));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const mmss = `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  return hours ? `${hours}:${mmss}` : mmss;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

export type TakeGroup<T> = { takeId: string; takeName: string; startedAt: number; tracks: T[] };

// Newest take first; tracks keep their given order.
export function groupByTake<T>(items: T[], manifest: (item: T) => TrackManifest): TakeGroup<T>[] {
  const groups = new Map<string, TakeGroup<T>>();
  for (const item of items) {
    const meta = manifest(item);
    let group = groups.get(meta.takeId);
    if (!group) {
      group = { takeId: meta.takeId, takeName: meta.takeName, startedAt: meta.startedAt, tracks: [] };
      groups.set(meta.takeId, group);
    }
    group.startedAt = Math.min(group.startedAt, meta.startedAt);
    group.tracks.push(item);
  }
  return [...groups.values()].sort((a, b) => b.startedAt - a.startedAt);
}

export function trackSummary(track: TrackManifest): string {
  return [
    formatDuration(track.frames, track.sampleRate),
    `${(track.sampleRate / 1000).toFixed(1)} kHz`,
    channelLayoutText(track),
    formatBytes(track.bytes),
    track.gaps > 0 ? `${track.gaps} dropout${track.gaps === 1 ? "" : "s"}` : "",
    track.state === "interrupted" ? "interrupted" : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

function uploadText(track: TrackManifest, status: UploadStatus | undefined): [string, string] {
  if (track.confirmedAt || status?.confirmed) return ["On host ✓", "done"];
  if (status?.error) return [status.error, "error"];
  if (track.state === "recording") return [status ? `Uploading ${status.sent}/${status.total}` : "Recording", "pending"];
  if (status) return [`Uploading ${status.sent}/${status.total}`, "pending"];
  return ["Not uploaded", "pending"];
}

// This device's own recordings. Guests also see upload progress.
export function TakesPanel({
  recorder,
  upload,
  sessionCode,
}: {
  recorder: Recorder;
  upload?: Record<string, UploadStatus>;
  // Only tracks of this session are uploaded; others are marked as such.
  sessionCode?: string;
}) {
  const [busy, setBusy] = useState("");
  const { tracks, active } = recorder;
  const groups = groupByTake(tracks, (track) => track);
  const run = (key: string, task: () => Promise<void>) => {
    setBusy(key);
    void task()
      .catch((error: unknown) => alert(error instanceof Error ? error.message : "Export failed."))
      .finally(() => setBusy(""));
  };

  return (
    <div className="device-card takes-card" data-testid="takes-panel">
      <div className="level-heading">
        <div>
          <p className="card-kicker">ON THIS DEVICE</p>
          <h3>{groups.length ? `${groups.length} take${groups.length === 1 ? "" : "s"}` : "No recordings yet"}</h3>
        </div>
        {active && (
          <span className="rec-tag">
            <span className="rec-dot" />
            REC {formatDuration(active.frames, active.sampleRate)}
            {active.tracks > 1 ? ` · ${active.tracks} channels` : ""}
          </span>
        )}
      </div>
      {recorder.error && <p className="mic-message message-error">{recorder.error}</p>}
      {groups.length > 0 && (
        <ul className="take-list">
          {groups.map((group) => {
            const recording = group.tracks.some((track) => track.state === "recording");
            return (
              <li key={group.takeId} className="take-group">
                <div className="take-group-head">
                  <strong>{group.takeName}</strong>
                  <div className="take-actions">
                    {group.tracks.length > 1 && (
                      <button
                        className="button button-secondary button-inline"
                        type="button"
                        disabled={recording || busy === group.takeId}
                        onClick={() =>
                          run(group.takeId, () =>
                            exportTakeZip(group.takeName, group.tracks.map((manifest) => ({ root: "tracks", manifest }))),
                          )
                        }
                      >
                        ZIP ↓
                      </button>
                    )}
                    <button
                      className="button-text"
                      type="button"
                      disabled={recording}
                      onClick={() => {
                        if (confirm(`Delete “${group.takeName}” from this device?`)) {
                          void recorder.remove(group.tracks.map((track) => track.trackId));
                        }
                      }}
                    >
                      Delete
                    </button>
                  </div>
                </div>
                <ul className="track-list">
                  {group.tracks.map((track) => {
                    const [text, kind] =
                      upload && track.sessionCode === sessionCode
                        ? uploadText(track, upload[track.trackId])
                        : track.state === "recording"
                          ? ["Recording", "pending"]
                          : ["", ""];
                    return (
                      <li key={track.trackId} className="take-row" data-testid={`track-${track.trackId}`}>
                        <div className="take-main">
                          <strong>{track.channelName}</strong>
                          <span>{trackSummary(track)}</span>
                        </div>
                        <div className="take-actions">
                          {text && <span className={`track-state track-state-${kind}`}>{text}</span>}
                          <button
                            className="button button-secondary button-inline"
                            type="button"
                            disabled={track.state === "recording" || busy === track.trackId}
                            onClick={() => run(track.trackId, () => exportTrackWav({ root: "tracks", manifest: track }))}
                          >
                            WAV ↓
                          </button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
