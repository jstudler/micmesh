import { useCallback, useEffect, useState } from "react";
import { clearAll, requestPersistence, storageInfo, storageSummary, type StorageInfo } from "../store/opfs";
import { formatBytes } from "./TakesPanel";

// Disk usage of this origin, persistence and a way to wipe every recording.
export function StoragePanel({ onCleared, disabled }: { onCleared: () => void; disabled: boolean }) {
  const [info, setInfo] = useState<StorageInfo>({});
  const [cleanup, setCleanup] = useState("");
  const refresh = useCallback(() => void storageInfo().then(setInfo), []);

  useEffect(() => {
    refresh();
    const timer = window.setInterval(refresh, 10_000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  return (
    <div className="device-card storage-row" data-testid="storage-panel">
      <div>
        <p className="card-kicker">STORAGE</p>
        <p className="mic-message">
          <span title="Estimates from the browser. The limit is what this site may use, not the free space on the disk.">
            {storageSummary(info, formatBytes)}
          </span>{" "}
          · {info.persisted ? "Protected from automatic cleanup" : "The browser may clear it when space runs low"}
        </p>
      </div>
      <div className="take-actions">
        {!info.persisted && (
          <button className="button-text" type="button" onClick={() => void requestPersistence().then(refresh)}>
            Keep recordings
          </button>
        )}
        <button
          className="button-text"
          type="button"
          disabled={disabled}
          onClick={() => {
            if (!confirm("Delete every recording stored on this device? This cannot be undone.")) return;
            setCleanup("");
            void clearAll()
              .catch((error: unknown) => setCleanup(error instanceof Error ? error.message : "Some recordings could not be deleted."))
              .finally(() => {
                onCleared();
                refresh();
              });
          }}
        >
          Clear all recordings
        </button>
      </div>
      {cleanup && (
        <p className="notice notice-error storage-error" role="alert" data-testid="storage-error">
          Cleanup incomplete: {cleanup}
        </p>
      )}
    </div>
  );
}
