import { describe, expect, it } from "vitest";
import { MAX_SDP_LENGTH, parseSignal } from "../../shared/protocol";
import { storageSummary } from "../../src/store/opfs";
import { MAX_SEGMENTS, MAX_TEXT, manifestProblem } from "../../src/transfer/manifest";
import { MAX_FILE_BYTES } from "../../src/transfer/frames";
import { crossOrigin } from "../../worker/origin";
import { makeManifest } from "../helpers/manifest";

const request = (origin?: string, url = "https://micmesh.app/api/sessions") =>
  new Request(url, { headers: origin === undefined ? {} : { Origin: origin } });

describe("crossOrigin", () => {
  it("allows the same origin and requests without an Origin header", () => {
    expect(crossOrigin(request("https://micmesh.app"))).toBe(false);
    expect(crossOrigin(request())).toBe(false);
  });

  it("refuses a different scheme, host or port", () => {
    expect(crossOrigin(request("http://micmesh.app"))).toBe(true);
    expect(crossOrigin(request("https://evil.example"))).toBe(true);
    expect(crossOrigin(request("https://micmesh.app:8443"))).toBe(true);
    expect(crossOrigin(request("http://localhost:5183", "http://localhost:5184/x"))).toBe(true);
  });

  it("allows an https page when TLS ends in front of the Worker (dev server over the LAN)", () => {
    expect(crossOrigin(request("https://192.168.1.10:5173", "http://192.168.1.10:5173/api/sessions/ABCDEF/ws"))).toBe(false);
    expect(crossOrigin(request("https://192.168.1.10:5173", "http://192.168.1.11:5173/api/sessions/ABCDEF/ws"))).toBe(true);
    expect(crossOrigin(request("https://192.168.1.10:5173", "http://192.168.1.10:5174/api/sessions/ABCDEF/ws"))).toBe(true);
  });

  it("refuses opaque and malformed origins", () => {
    expect(crossOrigin(request("ftp://micmesh.app"))).toBe(true);
    expect(crossOrigin(request("null"))).toBe(true);
    expect(crossOrigin(request("not a url"))).toBe(true);
  });
});

describe("parseSignal", () => {
  const offer = { linkId: "link-1", description: { type: "offer", sdp: "v=0" } };
  const candidate = { linkId: "link-1", candidate: { candidate: "candidate:1 1 udp 1 1.2.3.4 5 typ host", sdpMid: "0", sdpMLineIndex: 0 } };

  it("keeps valid descriptions, candidates and restarts as clean copies", () => {
    expect(parseSignal({ ...offer, extra: "dropped" })).toEqual(offer);
    expect(parseSignal(candidate)).toEqual(candidate);
    expect(parseSignal({ linkId: "link-1", candidate: null })).toEqual({ linkId: "link-1", candidate: null });
    expect(parseSignal({ restart: true })).toEqual({ restart: true });
  });

  it("rejects malformed or oversized payloads", () => {
    for (const value of [
      null,
      "text",
      [],
      {},
      { linkId: "bad id!", description: offer.description },
      { linkId: "x".repeat(65), description: offer.description },
      { linkId: "l", description: { type: "pranswer", sdp: "" } },
      { linkId: "l", description: { type: "offer", sdp: "x".repeat(MAX_SDP_LENGTH + 1) } },
      { linkId: "l", description: { type: "offer", sdp: 5 } },
      { linkId: "l", candidate: { candidate: "x".repeat(2000) } },
      { linkId: "l", candidate: { candidate: "c", sdpMLineIndex: -1 } },
      { linkId: "l", candidate: { candidate: "c", sdpMLineIndex: 1.5 } },
      { linkId: "l", candidate: "c" },
      { restart: "yes" },
    ]) {
      expect(parseSignal(value), JSON.stringify(value)?.slice(0, 80)).toBeUndefined();
    }
  });
});

describe("manifest bounds", () => {
  const id = makeManifest().trackId;

  it("caps segment count and segment size", () => {
    const many = makeManifest({}, []);
    many.segments = Array.from({ length: MAX_SEGMENTS + 1 }, (_, seq) => ({ seq, startFrame: seq, frames: 1, bytes: 3, crc: 0 }));
    expect(manifestProblem(many, id)).toMatch(/segment/);
    const big = Math.floor(MAX_FILE_BYTES / 3) + 1;
    expect(manifestProblem(makeManifest({}, [big]), id)).toMatch(/segment/);
  });

  it("caps text fields and lists", () => {
    expect(manifestProblem(makeManifest({ deviceName: "x".repeat(MAX_TEXT + 1) }), id)).toBe("Bad manifest.");
    expect(manifestProblem(makeManifest({ takeName: 5 as unknown as string }), id)).toBe("Bad manifest.");
    expect(manifestProblem(makeManifest({ inputLabel: "x".repeat(MAX_TEXT + 1) }), id)).toBe("Bad manifest.");
    expect(manifestProblem(makeManifest({ marks: "x" as unknown as [] }), id)).toMatch(/mark/);
    expect(manifestProblem(makeManifest({ timing: {} as unknown as [] }), id)).toMatch(/timing/);
  });

  it("still accepts older manifests without timing or marks", () => {
    expect(manifestProblem(makeManifest({ timing: undefined, marks: undefined }), id)).toBeUndefined();
  });
});

describe("storageSummary", () => {
  const format = (bytes: number) => `${bytes} B`;

  it("shows the quota as a limit and the estimated remaining space", () => {
    expect(storageSummary({ usage: 30, quota: 100 }, format)).toBe("About 30 B used · about 70 B left of a 100 B limit");
    expect(storageSummary({ usage: 150, quota: 100 }, format)).toContain("about 0 B left");
  });

  it("handles missing numbers", () => {
    expect(storageSummary({}, format)).toBe("Usage unknown");
    expect(storageSummary({ usage: 5 }, format)).toBe("About 5 B used");
    expect(storageSummary({ quota: 100 }, format)).toBe("Limit about 100 B");
  });
});
