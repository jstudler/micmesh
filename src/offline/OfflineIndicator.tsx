import { createPortal } from "react-dom";
import { useOfflineStatus, type OfflineStatus } from "./state";
import "./offline.css";

const LABELS: Record<Exclude<OfflineStatus, "off">, { text: string; title: string }> = {
  preparing: {
    text: "Preparing offline editing…",
    title: "Saving the app on this device so Align, Mix and Bounce work without a connection",
  },
  ready: {
    text: "Ready for offline editing",
    title: "Align, Mix preview and Bounce work without a connection for takes collected on this device",
  },
  outdated: {
    text: "Reload to keep offline editing",
    title: "A newer version was saved for offline use; reload while online to switch to it",
  },
  failed: { text: "Offline editing unavailable", title: "The app could not be saved on this device for offline use" },
};

export function OfflineIndicator() {
  const status = useOfflineStatus();
  if (status === "off") return null;
  const { text, title } = LABELS[status];
  return createPortal(
    <div className={`offline-chip offline-chip-${status}`} role="status" data-testid="offline-status" data-state={status} title={title}>
      {text}
    </div>,
    document.body,
  );
}
