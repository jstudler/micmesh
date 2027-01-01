import { useSyncExternalStore } from "react";

// "off": not supported or not started yet (dev server, no service workers).
// "outdated": a newer build took over; this page's files are no longer cached.
export type OfflineStatus = "off" | "preparing" | "ready" | "outdated" | "failed";

let status: OfflineStatus = "off";
const listeners = new Set<() => void>();

export function getOfflineStatus(): OfflineStatus {
  return status;
}

export function setOfflineStatus(next: OfflineStatus) {
  if (next === status) return;
  status = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useOfflineStatus(): OfflineStatus {
  return useSyncExternalStore(subscribe, getOfflineStatus, getOfflineStatus);
}
