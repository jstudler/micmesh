// Messages exchanged over the signaling WebSocket (client <-> Session Durable Object).

export const HOST_ID = "host";

export const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const CODE_LENGTH = 6;

export const MAX_LABEL_LENGTH = 60;
export const MAX_NAME_LENGTH = 40;

export type PeerSummary = { peerId: string; name: string };

export type IceServer = { urls: string | string[]; username?: string; credential?: string };
export type IceConfig = { iceServers: IceServer[]; turn: boolean };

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

// Opening a socket: the Worker sends a `challenge`, the device answers with
// `auth` (its signature over `socketChallenge(...)`), then gets `welcome`.
export type ClientMessage =
  | { type: "auth"; sig: string }
  | { type: "signal"; to: string; data: SignalPayload }
  | { type: "rename"; name: string }
  | { type: "label"; label: string };

export type ErrorCode = "session-not-found" | "not-host" | "bad-request" | "auth-failed" | "rate-limited" | "session-full";

export type ServerMessage =
  | { type: "challenge"; nonce: string }
  | { type: "welcome"; peerId: string; peers: PeerSummary[]; hostOnline: boolean; label: string; ice: IceConfig }
  | { type: "label"; label: string }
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
  return code.length === CODE_LENGTH && [...code].every((char) => CODE_ALPHABET.includes(char));
}

export function formatCode(code: string): string {
  return `${code.slice(0, 3)}-${code.slice(3)}`;
}

// Formats a partly typed code as the user types: letters only from the code
// alphabet, a dash after the third character, at most 7 characters.
export function formatCodeInput(input: string): string {
  const chars = [...input.toUpperCase()]
    .filter((char) => CODE_ALPHABET.includes(char))
    .slice(0, CODE_LENGTH)
    .join("");
  return chars.length > 3 ? `${chars.slice(0, 3)}-${chars.slice(3)}` : chars;
}

export function cleanText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  // Control characters and bidi overrides would let a name disguise itself.
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

// Bounds for relayed signals. Real SDP for three data channels is a few KiB.
export const MAX_SDP_LENGTH = 32 * 1024;
const MAX_CANDIDATE_LENGTH = 1024;
const LINK_ID = /^[A-Za-z0-9-]{1,64}$/;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const optionalText = (value: unknown, max: number): value is string | null | undefined =>
  value === undefined || value === null || (typeof value === "string" && value.length <= max);

// Checks a signal's exact shape and sizes and returns a clean copy (unknown
// fields dropped), or undefined. Used by the Worker before relaying and by
// clients before handing it to WebRTC.
export function parseSignal(value: unknown): SignalPayload | undefined {
  if (!isObject(value)) return undefined;
  if (value.restart === true) return { restart: true };
  if (typeof value.linkId !== "string" || !LINK_ID.test(value.linkId)) return undefined;
  const linkId = value.linkId;
  if ("description" in value) {
    const description = value.description;
    if (!isObject(description) || (description.type !== "offer" && description.type !== "answer")) return undefined;
    if (typeof description.sdp !== "string" || description.sdp.length > MAX_SDP_LENGTH) return undefined;
    return { linkId, description: { type: description.type, sdp: description.sdp } };
  }
  if (!("candidate" in value)) return undefined;
  const candidate = value.candidate;
  if (candidate === null) return { linkId, candidate: null };
  if (!isObject(candidate) || typeof candidate.candidate !== "string" || candidate.candidate.length > MAX_CANDIDATE_LENGTH)
    return undefined;
  const { sdpMid, sdpMLineIndex, usernameFragment } = candidate;
  if (!optionalText(sdpMid, 64) || !optionalText(usernameFragment, 256)) return undefined;
  if (!(
    sdpMLineIndex === undefined ||
    sdpMLineIndex === null ||
    (Number.isInteger(sdpMLineIndex) && (sdpMLineIndex as number) >= 0 && (sdpMLineIndex as number) < 64)
  )) {
    return undefined;
  }
  return {
    linkId,
    candidate: {
      candidate: candidate.candidate,
      ...(sdpMid !== undefined && { sdpMid }),
      ...(sdpMLineIndex !== undefined && { sdpMLineIndex: sdpMLineIndex as number | null }),
      ...(usernameFragment !== undefined && { usernameFragment }),
    },
  };
}
