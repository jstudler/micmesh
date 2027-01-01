import { keyIdOf, linkStatement, linkTranscript, safetyCode, verifySignature } from "../../shared/identity";
import type { ChannelMessage } from "./channel";
import type { Identity } from "./identity";
import type { PeerLink } from "./peer";

export type LinkProof = { keyId: string; safety: string };

function transcriptOf(link: PeerLink, code: string): string | undefined {
  const fingerprints = link.fingerprints();
  if (!fingerprints?.offer || !fingerprints.answer) return undefined;
  return linkTranscript(code, fingerprints.offer, fingerprints.answer);
}

export async function makeHello(identity: Identity, link: PeerLink, code: string, role: "host" | "guest"): Promise<ChannelMessage | undefined> {
  const transcript = transcriptOf(link, code);
  if (!transcript) return undefined;
  return { t: "hello", key: identity.publicKey, sig: await identity.sign(linkStatement(role, transcript)) };
}

// Checks the other side's hello: a valid signature by `key` over this side's
// view of the link. Returns its key id and the safety code, or undefined.
export async function checkHello(
  message: Extract<ChannelMessage, { t: "hello" }>,
  link: PeerLink,
  code: string,
  role: "host" | "guest",
): Promise<LinkProof | undefined> {
  const transcript = transcriptOf(link, code);
  if (!transcript || typeof message.key !== "string" || typeof message.sig !== "string") return undefined;
  if (!(await verifySignature(message.key, linkStatement(role, transcript), message.sig))) return undefined;
  return { keyId: await keyIdOf(message.key), safety: await safetyCode(transcript) };
}

export type HostTrust = "checking" | "verified" | "unverified" | "failed";

// Guest side: the host is verified if its key matches the one pinned for
// this session (from the QR link, or from an earlier visit) or one this
// device trusted before. A first contact by typed code is "unverified".
export function judgeHost(keyId: string, pinned: string | undefined, trusted: boolean): HostTrust {
  if (pinned && pinned !== keyId) return "failed";
  return pinned === keyId || trusted ? "verified" : "unverified";
}
