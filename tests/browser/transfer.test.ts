import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readManifest, saveManifest, trackWav } from "../../src/rec/recorder";
import { INBOX_DIR, TRACKS_DIR, type TrackManifest } from "../../src/rec/types";
import { clearAll } from "../../src/store/opfs";
import { decodeFrame, fileFrames } from "../../src/transfer/frames";
import { HOST_FULL, Receiver, isTrackComplete, type ReceiverLimits, type SpaceEstimate } from "../../src/transfer/receiver";
import { Uploader, type UploadStatus } from "../../src/transfer/uploader";
import { FakeLink } from "../helpers/fakeLink";
import { until, writeTrack } from "../helpers/tracks";

const GUEST = "guest0001";
const SESSION = "ABCDEF";
const SEGMENTS = [80_000, 80_000, 20_000];

let uploaders: Uploader[] = [];

beforeEach(() => clearAll());
afterEach(() => {
  for (const uploader of uploaders) uploader.dispose();
  uploaders = [];
});

function connect(receiver: Receiver, sessionCode = SESSION) {
  const link = new FakeLink(receiver, GUEST);
  const statuses: Record<string, UploadStatus>[] = [];
  const uploader = new Uploader({ sessionCode, link: () => link.asPeerLink(), onStatus: (status) => statuses.push(status) });
  uploaders.push(uploader);
  link.uploader = uploader;
  const last = (trackId: string) => statuses[statuses.length - 1]?.[trackId];
  return { link, uploader, statuses, last };
}

function hostReceiver(limits: Partial<ReceiverLimits> = {}, estimate?: () => Promise<SpaceEstimate>) {
  const receiver = new Receiver({ limits, estimate: estimate ?? (async () => ({})) });
  receiver.sessionCode = SESSION;
  return receiver;
}

const guestTrack = (overrides: Partial<TrackManifest> = {}) =>
  writeTrack({ trackId: "take-1.guest000.ch1.aaaaaa", deviceId: GUEST, sessionCode: SESSION, ...overrides }, SEGMENTS);

describe("upload and collection", () => {
  it("collects a finished track, verifies it and confirms it on the guest", async () => {
    const track = await guestTrack();
    const receiver = hostReceiver();
    const { uploader, last } = connect(receiver);
    uploader.kick();
    await until(() => last(track.trackId)?.confirmed);

    const inbox = receiver.get(track.trackId)!;
    expect(isTrackComplete(inbox)).toBe(true);
    expect((await readManifest(TRACKS_DIR, track.trackId))?.confirmedAt).toBeTypeOf("number");
    // The host's copy is byte-identical.
    const [own, received] = await Promise.all([trackWav(TRACKS_DIR, track), trackWav(INBOX_DIR, inbox.manifest!)]);
    expect(new Uint8Array(await received.arrayBuffer())).toEqual(new Uint8Array(await own.arrayBuffer()));
  });

  it("uploads segments while recording and finishes after stop", async () => {
    const recording = await guestTrack({ state: "recording" });
    const receiver = hostReceiver();
    const { uploader, last } = connect(receiver);
    uploader.kick();
    await until(() => last(recording.trackId)?.sent === SEGMENTS.length);
    expect(last(recording.trackId)?.confirmed).toBe(false);
    expect(isTrackComplete(receiver.get(recording.trackId)!)).toBe(false);

    await saveManifest(TRACKS_DIR, { ...recording, state: "complete" });
    uploader.kick();
    await until(() => last(recording.trackId)?.confirmed);
    expect(isTrackComplete(receiver.get(recording.trackId)!)).toBe(true);
  });

  it("resumes after the link drops without resending what the host holds", async () => {
    const track = await guestTrack();
    const receiver = hostReceiver();
    const { link, uploader, last } = connect(receiver);
    const firstFiles = new Set<string>();
    // Cut the link as soon as the second segment starts.
    link.tamper = (frame) => {
      const { header } = decodeFrame(frame.slice().buffer);
      firstFiles.add(header.n);
      if (header.n === "000001.pcm") {
        link.up = false;
        uploader.reset();
        return undefined;
      }
      return frame;
    };
    uploader.kick();
    await until(() => !link.up);
    await until(() => receiver.get(track.trackId)?.files.get("000000.pcm"));

    const resent = new Set<string>();
    link.tamper = (frame) => {
      resent.add(decodeFrame(frame.slice().buffer).header.n);
      return frame;
    };
    link.up = true;
    uploader.kick();
    await until(() => last(track.trackId)?.confirmed);
    expect(resent.has("000000.pcm")).toBe(false);
    expect([...resent].sort()).toEqual(["000001.pcm", "000002.pcm", "manifest.json"]);
  });

  it("rejects a corrupted segment and succeeds on the next pass", async () => {
    const track = await guestTrack();
    const receiver = hostReceiver();
    const { link, uploader, last } = connect(receiver);
    let corrupted = false;
    link.tamper = (frame) => {
      if (corrupted) return frame;
      corrupted = true;
      const copy = frame.slice();
      copy[copy.length - 1] ^= 0xff;
      return copy;
    };
    uploader.kick();
    await until(() => last(track.trackId)?.error);
    expect(last(track.trackId)?.error).toBe("Checksum mismatch.");
    uploader.kick();
    await until(() => last(track.trackId)?.confirmed);
  });

  it("refuses tracks from another session or claiming another device", async () => {
    const foreign = await guestTrack({ trackId: "take-1.guest000.ch1.bbbbbb", sessionCode: "ZZZZZZ" });
    const receiver = hostReceiver();
    const other = connect(receiver, "ZZZZZZ");
    other.uploader.kick();
    await until(() => other.last(foreign.trackId)?.error);
    expect(other.last(foreign.trackId)?.error).toBe("Track is from another session.");

    const spoofed = await guestTrack({ trackId: "take-1.guest000.ch1.cccccc", deviceId: "someoneelse" });
    const { uploader, last } = connect(receiver);
    uploader.kick();
    await until(() => last(spoofed.trackId)?.error);
    expect(last(spoofed.trackId)?.error).toBe("Track belongs to another device.");
    expect(receiver.get(spoofed.trackId)?.manifest).toBeUndefined();
  });

  it("rebuilds the host's index from disk after a reload", async () => {
    const track = await guestTrack();
    const receiver = hostReceiver();
    const { uploader, last } = connect(receiver);
    uploader.kick();
    await until(() => last(track.trackId)?.confirmed);

    const reloaded = new Receiver();
    await reloaded.ready();
    const inbox = reloaded.get(track.trackId);
    expect(inbox && isTrackComplete(inbox)).toBe(true);
    expect(inbox?.peerId).toBe(GUEST);
  });
});

describe("host storage limits", () => {
  const BYTES = SEGMENTS.reduce((sum, frames) => sum + frames * 3, 0);

  it("caps the number of tracks one device may send", async () => {
    const first = await guestTrack();
    const second = await guestTrack({ trackId: "take-1.guest000.ch2.bbbbbb", channelId: "ch2" });
    const receiver = hostReceiver({ tracksPerDevice: 1 });
    const { uploader, last } = connect(receiver);
    uploader.kick();
    await until(() => last(first.trackId)?.confirmed && last(second.trackId)?.error);
    expect(last(second.trackId)?.error).toBe("Too many tracks from this device.");
    expect(receiver.get(second.trackId)).toBeUndefined();
  });

  it("caps the bytes one device may store", async () => {
    const track = await guestTrack();
    const receiver = hostReceiver({ bytesPerDevice: BYTES - 1 });
    const { uploader, last } = connect(receiver);
    uploader.kick();
    await until(() => last(track.trackId)?.error);
    expect(last(track.trackId)?.error).toBe("This device reached its storage limit on the host.");
    expect(isTrackComplete(receiver.get(track.trackId)!)).toBe(false);
  });

  it("caps the segments one device may store across its tracks", async () => {
    const track = await guestTrack();
    const receiver = hostReceiver({ segmentsPerDevice: SEGMENTS.length - 1 });
    const { uploader, last } = connect(receiver);
    uploader.kick();
    await until(() => last(track.trackId)?.error);
    expect(last(track.trackId)?.error).toBe("Too many segments from this device.");
    expect(receiver.get(track.trackId)?.files.size ?? 0).toBeLessThan(SEGMENTS.length);
  });

  it("refuses segment files outside the track", async () => {
    const track = await guestTrack();
    const receiver = hostReceiver();
    const { uploader, last } = connect(receiver);
    uploader.kick();
    await until(() => last(track.trackId)?.confirmed);

    // A hostile guest sends extra tiny segments: past the finished manifest, and past any manifest's cap.
    const replies: { name?: string; ok?: boolean; error?: string }[] = [];
    const send = (trackId: string, name: string) => {
      for (const frame of fileFrames(trackId, name, new Uint8Array(3))) {
        const buffer = frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength) as ArrayBuffer;
        receiver.binary(GUEST, buffer, (message) => replies.push(message as (typeof replies)[number]));
      }
    };
    send(track.trackId, "000003.pcm");
    send("take-1.guest000.ch9.cccccc", "017280.pcm");
    await until(() => replies.length === 2);
    expect(replies.map(({ name, ok, error }) => [name, ok, error])).toEqual([
      ["000003.pcm", false, "Segment is not part of the track."],
      ["017280.pcm", false, "Segment is not part of the track."],
    ]);
    expect(receiver.get(track.trackId)!.files.has("000003.pcm")).toBe(false);
    expect(receiver.get("take-1.guest000.ch9.cccccc")).toBeUndefined();
  });

  it("keeps a free-space reserve guests cannot use", async () => {
    const track = await guestTrack();
    // Room for the first segment only once the reserve is set aside.
    const quota = 1_000_000_000;
    const reserve = quota - SEGMENTS[0] * 3 - 10;
    const receiver = hostReceiver({ reserveBytes: reserve }, async () => ({ usage: 0, quota }));
    const { uploader, last } = connect(receiver);
    uploader.kick();
    await until(() => last(track.trackId)?.error);
    expect(last(track.trackId)?.error).toBe(HOST_FULL);
    expect(receiver.get(track.trackId)?.files.size).toBe(1);
  });

  it("reports an unreadable inbox instead of showing it as empty", async () => {
    const proto = FileSystemDirectoryHandle.prototype;
    const original = proto.getDirectoryHandle;
    proto.getDirectoryHandle = () => Promise.reject(new DOMException("denied", "NotAllowedError"));
    let receiver: Receiver;
    try {
      receiver = hostReceiver();
      await receiver.ready();
    } finally {
      proto.getDirectoryHandle = original;
    }
    expect(receiver.loadError).toMatch(/Could not read received recordings: denied/);
  });
});
