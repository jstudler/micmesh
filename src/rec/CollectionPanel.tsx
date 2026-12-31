import { useState } from "react";
import type { SessionTake } from "../net/storage";
import { isTrackComplete, receivedSegments, type InboxTrack } from "../transfer/receiver";
import { AlignPanel } from "./AlignPanel";
import { exportTakeZip, exportTrackWav, type ExportTrack } from "./exporter";
import { formatDuration, trackSummary } from "./TakesPanel";
import type { TrackManifest } from "./types";

export type Row = {
  key: string;
  device: string;
  channel: string;
  manifest?: TrackManifest;
  export?: ExportTrack;
  state: string;
  kind: "done" | "pending" | "error";
};

export type CollectionTake = { takeId: string; name: string; startedAt: number; session?: SessionTake };

// Every take of the session with all its tracks: the host's own and those
// uploaded by guests, plus devices whose tracks haven't arrived yet.
export function CollectionPanel({
  takes,
  own,
  inbox,
  deviceNames,
  onDelete,
  recordingTakeId,
}: {
  takes: CollectionTake[];
  own: TrackManifest[];
  inbox: InboxTrack[];
  deviceNames: Record<string, string>;
  onDelete: (takeId: string, trackIds: { own: string[]; inbox: string[] }) => void;
  recordingTakeId?: string;
}) {
  const [busy, setBusy] = useState("");
  const [aligning, setAligning] = useState<string>();

  return (
    <div className="device-card takes-card" data-testid="collection-panel">
      <div className="level-heading">
        <div>
          <p className="card-kicker">COLLECTED ON THIS DEVICE</p>
          <h3>{takes.length ? `${takes.length} take${takes.length === 1 ? "" : "s"}` : "No takes yet"}</h3>
        </div>
      </div>
      {takes.length > 0 && (
        <ul className="take-list">
          {takes.map((take) => {
            const rows = takeRows(take, own, inbox, deviceNames);
            const ready = rows.filter((row) => row.export);
            const complete = rows.length > 0 && rows.every((row) => row.kind === "done");
            const live = take.takeId === recordingTakeId;
            const done = rows.filter((row) => row.kind === "done").length;
            return (
              <li key={take.takeId} className="take-group" data-testid={`take-${take.takeId}`}>
                <div className="take-group-head">
                  <div className="take-main">
                    <strong>{take.name}</strong>
                    <span>
                      {live
                        ? "Recording…"
                        : `${done} of ${rows.length} track${rows.length === 1 ? "" : "s"} collected`}
                      {take.session?.stoppedAt
                        ? ` · ${formatDuration(take.session.stoppedAt - take.session.startedAt, 1000)}`
                        : ""}
                    </span>
                  </div>
                  <div className="take-actions">
                    <button
                      className="button button-secondary button-inline"
                      type="button"
                      aria-pressed={aligning === take.takeId}
                      disabled={live || ready.length < 2 || ready.some((row) => row.manifest?.state === "recording")}
                      title={ready.length < 2 ? "Needs at least two collected tracks." : undefined}
                      onClick={() => setAligning((current) => (current === take.takeId ? undefined : take.takeId))}
                    >
                      Align
                    </button>
                    <button
                      className="button button-secondary button-inline"
                      type="button"
                      disabled={live || !ready.length || busy === take.takeId}
                      onClick={() => {
                        if (!complete && !confirm("Some tracks are incomplete. Missing parts are exported as silence. Continue?")) {
                          return;
                        }
                        setBusy(take.takeId);
                        void exportTakeZip(
                          take.name,
                          ready.map((row) => row.export!),
                          take.session ? { session: take.session } : undefined,
                        )
                          .catch((error: unknown) => alert(error instanceof Error ? error.message : "Export failed."))
                          .finally(() => setBusy(""));
                      }}
                    >
                      ZIP ↓
                    </button>
                    <button
                      className="button-text"
                      type="button"
                      disabled={live}
                      onClick={() => {
                        if (!confirm(`Delete “${take.name}” and all its collected tracks from this device?`)) return;
                        onDelete(take.takeId, {
                          own: own.filter((track) => track.takeId === take.takeId).map((track) => track.trackId),
                          inbox: inbox
                            .filter((track) => track.manifest?.takeId === take.takeId)
                            .map((track) => track.manifest!.trackId),
                        });
                      }}
                    >
                      Delete
                    </button>
                  </div>
                </div>
                <ul className="track-list">
                  {rows.map((row) => (
                    <li key={row.key} className="take-row" data-testid={`collected-${row.key}`} data-state={row.kind}>
                      <div className="take-main">
                        <strong>
                          {row.device} · {row.channel}
                        </strong>
                        <span>{row.manifest ? trackSummary(row.manifest) : "—"}</span>
                      </div>
                      <div className="take-actions">
                        <span className={`track-state track-state-${row.kind}`}>{row.state}</span>
                        <button
                          className="button button-secondary button-inline"
                          type="button"
                          disabled={!row.export || row.manifest?.state === "recording" || busy === row.key}
                          onClick={() => {
                            setBusy(row.key);
                            void exportTrackWav(row.export!).finally(() => setBusy(""));
                          }}
                        >
                          WAV ↓
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
                {aligning === take.takeId && !live && (
                  <AlignPanel
                    key={`${take.takeId}:${ready.map((row) => row.key).join(",")}`}
                    takeId={take.takeId}
                    takeName={take.name}
                    tracks={ready.map((row) => row.export!)}
                    clocks={take.session}
                    extra={take.session ? { session: take.session } : {}}
                    onClose={() => setAligning(undefined)}
                  />
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

export function takeRows(
  take: CollectionTake,
  own: TrackManifest[],
  inbox: InboxTrack[],
  deviceNames: Record<string, string>,
): Row[] {
  const rows: Row[] = [];
  const devicesWithTracks = new Set<string>();
  for (const manifest of own.filter((track) => track.takeId === take.takeId)) {
    devicesWithTracks.add(manifest.deviceId);
    rows.push({
      key: manifest.trackId,
      device: manifest.deviceName,
      channel: manifest.channelName,
      manifest,
      export: { root: "tracks", manifest },
      state: manifest.state === "recording" ? "Recording" : "On host ✓",
      kind: manifest.state === "recording" ? "pending" : "done",
    });
  }
  for (const track of inbox) {
    const manifest = track.manifest;
    if (!manifest || manifest.takeId !== take.takeId) continue;
    devicesWithTracks.add(manifest.deviceId);
    const complete = isTrackComplete(track);
    const received = receivedSegments(track);
    rows.push({
      key: manifest.trackId,
      device: deviceNames[manifest.deviceId] ?? manifest.deviceName,
      channel: manifest.channelName,
      manifest,
      export: { root: "inbox", manifest },
      state: complete
        ? "Collected ✓"
        : manifest.state === "recording"
          ? `Receiving · ${received}/${manifest.segments.length}`
          : `Receiving ${received}/${manifest.segments.length}`,
      kind: complete ? "done" : "pending",
    });
  }
  for (const [deviceId, device] of Object.entries(take.session?.devices ?? {})) {
    if (devicesWithTracks.has(deviceId)) continue;
    const failed = device.state === "error";
    rows.push({
      key: `${take.takeId}-${deviceId}`,
      device: deviceNames[deviceId] ?? device.name,
      channel: device.tracks ? `${device.tracks} channel${device.tracks === 1 ? "" : "s"}` : "—",
      state: failed ? device.message || "Recording failed" : "Waiting for upload",
      kind: failed ? "error" : "pending",
    });
  }
  return rows;
}

// Session takes plus any take found only on disk (e.g. the list was cleared).
export function collectionTakes(
  takes: SessionTake[],
  own: { takeId: string; takeName: string; startedAt: number }[],
  inbox: { manifest?: { takeId: string; takeName: string; startedAt: number } }[],
): CollectionTake[] {
  const result = new Map<string, CollectionTake>();
  for (const take of takes) result.set(take.takeId, { takeId: take.takeId, name: take.name, startedAt: take.startedAt, session: take });
  for (const manifest of [...own, ...inbox.flatMap((track) => (track.manifest ? [track.manifest] : []))]) {
    if (!result.has(manifest.takeId)) {
      result.set(manifest.takeId, { takeId: manifest.takeId, name: manifest.takeName, startedAt: manifest.startedAt });
    }
  }
  return [...result.values()].sort((a, b) => b.startedAt - a.startedAt);
}
