import type { LinkState, Route } from "../net/peer";
import type { SignalingStatus } from "../net/signaling";

export const ROUTE_TEXT: Record<Route["kind"], string> = {
  lan: "Direct · LAN",
  internet: "Direct · Internet",
  relayed: "Relayed · TURN",
  unknown: "Direct",
};

export const LINK_TEXT: Record<LinkState | "waiting", string> = {
  waiting: "Waiting",
  connecting: "Connecting…",
  connected: "Connected",
  disconnected: "Interrupted",
  failed: "Failed",
  closed: "Closed",
};

export const SIGNALING_TEXT: Record<SignalingStatus, string> = {
  connecting: "Connecting…",
  open: "Online",
  reconnecting: "Reconnecting…",
  rejected: "Rejected",
  replaced: "Open elsewhere",
  closed: "Offline",
};

export function stateClass(state: LinkState | "waiting" | SignalingStatus): string {
  if (state === "connected" || state === "open") return "state-ready";
  if (state === "failed" || state === "rejected" || state === "replaced") return "state-error";
  return "state-idle";
}

export function formatMs(value: number | undefined, digits = 0): string {
  return value === undefined ? "—" : `${value.toFixed(digits)} ms`;
}
