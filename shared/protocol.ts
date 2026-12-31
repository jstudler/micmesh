// Messages exchanged over the signaling WebSocket (client <-> room Durable Object).

export const HOST_ID = "host";

export const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const CODE_LENGTH = 6;

export type PeerSummary = { peerId: string; name: string };

export type IceCandidateData = {
  candidate: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
  usernameFragment?: string | null;
};

// `linkId` identifies one peer-connection attempt so stale signals are dropped.
// The host sends `restart` to ask a guest for a fresh offer (e.g. after reload).
export type SignalPayload =
  | { linkId: string; description: { type: "offer" | "answer"; sdp: string } }
  | { linkId: string; candidate: IceCandidateData | null }
  | { restart: true };

export type ClientMessage =
  | { type: "signal"; to: string; data: SignalPayload }
  | { type: "rename"; name: string };

export type ErrorCode = "room-not-found" | "not-host" | "bad-request";

export type ServerMessage =
  | { type: "welcome"; peerId: string; peers: PeerSummary[]; hostOnline: boolean }
  | { type: "peer-joined"; peer: PeerSummary }
  | { type: "peer-updated"; peer: PeerSummary }
  | { type: "peer-left"; peerId: string }
  | { type: "host-online" }
  | { type: "host-offline" }
  | { type: "signal"; from: string; data: SignalPayload }
  | { type: "error"; code: ErrorCode; message: string };

// Close codes 4000-4999 are reserved for applications.
export const CLOSE_REPLACED = 4000;
export const CLOSE_REJECTED = 4400;

export function normalizeCode(input: string): string {
  return input.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function isValidCode(code: string): boolean {
  return (
    code.length === CODE_LENGTH &&
    [...code].every((char) => CODE_ALPHABET.includes(char))
  );
}

export function formatCode(code: string): string {
  return `${code.slice(0, 3)}-${code.slice(3)}`;
}
