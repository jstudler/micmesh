// Device identity: one ECDSA P-256 key pair per browser. The public key is
// sent as base64url of its raw (uncompressed point) form; its SHA-256 hash in
// base64url is the device's key id (a guest's peer id, the host's link hash).
// Used by the browser and the signaling Worker (WebCrypto in both).

export const KEY_ALGORITHM = { name: "ECDSA", namedCurve: "P-256" } as const;
export const SIGN_ALGORITHM = { name: "ECDSA", hash: "SHA-256" } as const;
export const PUBLIC_KEY_PATTERN = /^[A-Za-z0-9_-]{87}$/;
export const KEY_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

const encoder = new TextEncoder();

export async function sha256(data: string | Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  const bytes = typeof data === "string" ? encoder.encode(data) : data;
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

export async function keyIdOf(publicKey: string): Promise<string> {
  return toBase64Url(await sha256(fromBase64Url(publicKey)));
}

export async function importPublicKey(publicKey: string): Promise<CryptoKey | undefined> {
  if (!PUBLIC_KEY_PATTERN.test(publicKey)) return undefined;
  try {
    return await crypto.subtle.importKey("raw", fromBase64Url(publicKey), KEY_ALGORITHM, false, ["verify"]);
  } catch {
    return undefined;
  }
}

export async function verifySignature(publicKey: string, message: string, signature: string): Promise<boolean> {
  const key = await importPublicKey(publicKey);
  if (!key || typeof signature !== "string" || signature.length > 200) return false;
  try {
    return await crypto.subtle.verify(SIGN_ALGORITHM, key, fromBase64Url(signature), encoder.encode(message));
  } catch {
    return false;
  }
}

export async function signWith(privateKey: CryptoKey, message: string): Promise<string> {
  return toBase64Url(new Uint8Array(await crypto.subtle.sign(SIGN_ALGORITHM, privateKey, encoder.encode(message))));
}

// What a device signs to prove it holds its key to the signaling Worker.
export function socketChallenge(code: string, role: "host" | "guest", nonce: string): string {
  return `micmesh-signaling/1\n${code}\n${role}\n${nonce}`;
}

// What host and guest sign over a peer link: the DTLS fingerprints of the
// offer (guest) and answer (host) as each side actually used them. A man in
// the middle has to swap fingerprints, so the transcripts no longer match.
export function linkTranscript(code: string, offerFingerprints: string, answerFingerprints: string): string {
  return `micmesh-link/1\n${code}\n${offerFingerprints}\n${answerFingerprints}`;
}

export function linkStatement(role: "host" | "guest", transcript: string): string {
  return `${role}\n${transcript}`;
}

export function sdpFingerprints(sdp: string | undefined): string {
  const found = new Set<string>();
  for (const match of (sdp ?? "").matchAll(/^a=fingerprint:(\S+)\s+([0-9A-Fa-f:]+)\s*$/gm)) {
    found.add(`${match[1].toLowerCase()} ${match[2].toUpperCase()}`);
  }
  return [...found].sort().join(",");
}

// Six digits both screens can show for a manual comparison.
export async function safetyCode(transcript: string): Promise<string> {
  const hash = await sha256(transcript);
  const value = ((hash[0] << 24) | (hash[1] << 16) | (hash[2] << 8) | hash[3]) >>> 0;
  const digits = String(value % 1_000_000).padStart(6, "0");
  return `${digits.slice(0, 3)} ${digits.slice(3)}`;
}
