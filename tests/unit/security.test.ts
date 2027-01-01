import { describe, expect, it } from "vitest";
import {
  KEY_ALGORITHM,
  keyIdOf,
  linkStatement,
  linkTranscript,
  safetyCode,
  sdpFingerprints,
  signWith,
  socketChallenge,
  toBase64Url,
  verifySignature,
} from "../../shared/identity";
import { cleanText, formatCodeInput } from "../../shared/protocol";
import { judgeHost } from "../../src/net/trust";
import { TokenBucket, parseLimit } from "../../worker/limit";

async function newKey() {
  const pair = (await crypto.subtle.generateKey(KEY_ALGORITHM, true, ["sign", "verify"])) as CryptoKeyPair;
  const publicKey = toBase64Url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
  return { publicKey, privateKey: pair.privateKey };
}

const SDP = (fp: string) => `v=0\r\na=fingerprint:sha-256 ${fp}\r\nm=application 9\r\na=fingerprint:sha-256 ${fp}\r\n`;

describe("device keys", () => {
  it("verify only the signed message and key", async () => {
    const key = await newKey();
    const other = await newKey();
    const message = socketChallenge("ABCDEF", "guest", "n1");
    const sig = await signWith(key.privateKey, message);
    expect(await verifySignature(key.publicKey, message, sig)).toBe(true);
    expect(await verifySignature(other.publicKey, message, sig)).toBe(false);
    expect(await verifySignature(key.publicKey, socketChallenge("ABCDEF", "host", "n1"), sig)).toBe(false);
    expect(await verifySignature(key.publicKey, socketChallenge("ABCDEG", "guest", "n1"), sig)).toBe(false);
    expect(await verifySignature("not a key", message, sig)).toBe(false);
    expect(await verifySignature(key.publicKey, message, "garbage!")).toBe(false);
  });

  it("derive a stable 43-character key id", async () => {
    const key = await newKey();
    const id = await keyIdOf(key.publicKey);
    expect(id).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await keyIdOf(key.publicKey)).toBe(id);
  });
});

describe("link transcript", () => {
  it("collects every DTLS fingerprint once, in a stable order", () => {
    expect(sdpFingerprints(SDP("AB:CD"))).toBe("sha-256 AB:CD");
    expect(sdpFingerprints(SDP("FF:00") + SDP("AB:CD"))).toBe("sha-256 AB:CD,sha-256 FF:00");
    expect(sdpFingerprints(undefined)).toBe("");
  });

  it("binds the statement to the role, so a hello can't be reflected", async () => {
    const key = await newKey();
    const transcript = linkTranscript("ABCDEF", "sha-256 AA", "sha-256 BB");
    const sig = await signWith(key.privateKey, linkStatement("guest", transcript));
    expect(await verifySignature(key.publicKey, linkStatement("guest", transcript), sig)).toBe(true);
    expect(await verifySignature(key.publicKey, linkStatement("host", transcript), sig)).toBe(false);
  });

  it("changes when a relay swaps in its own certificate", async () => {
    const key = await newKey();
    const direct = linkTranscript("ABCDEF", "sha-256 AA", "sha-256 BB");
    const relayed = linkTranscript("ABCDEF", "sha-256 AA", "sha-256 EE");
    const sig = await signWith(key.privateKey, linkStatement("host", direct));
    expect(await verifySignature(key.publicKey, linkStatement("host", relayed), sig)).toBe(false);
    expect(await safetyCode(direct)).not.toBe(await safetyCode(relayed));
  });

  it("shows six digits as the safety code", async () => {
    const code = await safetyCode(linkTranscript("ABCDEF", "a", "b"));
    expect(code).toMatch(/^\d{3} \d{3}$/);
    expect(await safetyCode(linkTranscript("ABCDEF", "a", "b"))).toBe(code);
  });
});

describe("host trust on the guest", () => {
  it("verifies a pinned or known host and fails on a different key", () => {
    expect(judgeHost("k1", "k1", false)).toBe("verified");
    expect(judgeHost("k1", undefined, true)).toBe("verified");
    expect(judgeHost("k1", undefined, false)).toBe("unverified");
    expect(judgeHost("k2", "k1", true)).toBe("failed");
  });
});

describe("join rate limit", () => {
  it("allows a burst, then one attempt per interval", () => {
    const bucket = new TokenBucket();
    const t0 = 1_000_000;
    for (let i = 0; i < 5; i += 1) {
      expect(bucket.allowed(5, 10, t0).ok).toBe(true);
      bucket.take(5, 10, t0);
    }
    expect(bucket.allowed(5, 10, t0)).toEqual({ ok: false, retryAfter: 10 });
    expect(bucket.allowed(5, 10, t0 + 5_000)).toEqual({ ok: false, retryAfter: 5 });
    expect(bucket.allowed(5, 10, t0 + 10_000).ok).toBe(true);
    bucket.take(5, 10, t0 + 10_000);
    expect(bucket.allowed(5, 10, t0 + 10_000).ok).toBe(false);
    // Long idle refills only up to the burst.
    for (let i = 0; i < 5; i += 1) bucket.take(5, 10, t0 + 1_000_000);
    expect(bucket.allowed(5, 10, t0 + 1_000_000).ok).toBe(false);
  });

  it("parses the setting and falls back to 5 per 10 s", () => {
    expect(parseLimit("3/60")).toEqual({ burst: 3, seconds: 60 });
    expect(parseLimit(" 1000 / 0 ")).toEqual({ burst: 1000, seconds: 0 });
    expect(parseLimit(undefined)).toEqual({ burst: 5, seconds: 10 });
    expect(parseLimit("lots")).toEqual({ burst: 5, seconds: 10 });
    const off = new TokenBucket();
    for (let i = 0; i < 50; i += 1) off.take(1, 0, 0);
    expect(off.allowed(1, 0, 0).ok).toBe(true);
  });
});

describe("typed input", () => {
  it("formats codes as they are typed", () => {
    expect(formatCodeInput("abc")).toBe("ABC");
    expect(formatCodeInput("abcd")).toBe("ABC-D");
    expect(formatCodeInput("abc-def-ghi")).toBe("ABC-DEF");
    expect(formatCodeInput("a0o1il bc")).toBe("ABC");
  });

  it("strips control and bidi characters from names", () => {
    expect(cleanText("  Peter\u202e's\n  phone\u0007 ", 40)).toBe("Peter's phone");
    expect(cleanText(42, 40)).toBe("");
    expect(cleanText("x".repeat(80), 40)).toHaveLength(40);
  });
});
