import type { IceConfig } from "../../shared/protocol";

// Used until the Worker's welcome brings the real list (with TURN, if set up).
export const FALLBACK_ICE: IceConfig = { iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }], turn: false };
