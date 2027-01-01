import { beforeEach, describe, expect, it } from "vitest";
import RecorderWorker from "../../src/rec/recorder.worker.ts?worker";
import { finalizeStaleTracks, listTracks, readManifest, trackWav } from "../../src/rec/recorder";
import { TRACKS_DIR, segmentName, type StartMessage, type TrackManifest, type WorkerEvent } from "../../src/rec/types";
import { toPcm24 } from "../../src/rec/wav";
import { crc32 } from "../../src/store/crc32";
import { CleanupError, clearAll, directory, readFile, removePath } from "../../src/store/opfs";
import { setWriterFactory, writeFile } from "../../src/store/writer";
import { sine, until } from "../helpers/tracks";

const RATE = 8000;
const BATCH = 4096;

beforeEach(() => clearAll());

describe("OPFS storage", () => {
  it("writes, replaces and removes files", async () => {
    await writeFile(["a", "b", "c.txt"], "first");
    await writeFile(["a", "b", "c.txt"], "2nd");
    const dir = await directory(["a", "b"]);
    expect(await (await readFile(dir!, "c.txt"))!.text()).toBe("2nd");
    await removePath(["a"]);
    expect(await directory(["a"])).toBeUndefined();
    // Already gone is fine.
    await removePath(["a"]);
  });

  it("reports storage failures instead of treating them as missing data", async () => {
    await writeFile(["a", "c.txt"], "x");
    const proto = FileSystemDirectoryHandle.prototype;
    const original = proto.getDirectoryHandle;
    proto.getDirectoryHandle = () => Promise.reject(new DOMException("disk on fire", "InvalidStateError"));
    try {
      await expect(directory(["a"])).rejects.toThrow("disk on fire");
    } finally {
      proto.getDirectoryHandle = original;
    }
    const dir = await directory(["a"]);
    const getFile = proto.getFileHandle;
    proto.getFileHandle = () => Promise.reject(new DOMException("denied", "NotAllowedError"));
    try {
      await expect(readFile(dir!, "c.txt")).rejects.toThrow("denied");
    } finally {
      proto.getFileHandle = getFile;
    }
    expect(await readFile(dir!, "missing.txt")).toBeUndefined();
  });

  it("finishes a cleanup and reports what it could not delete", async () => {
    await writeFile(["keep", "x.txt"], "x");
    await writeFile(["gone", "y.txt"], "y");
    const proto = FileSystemDirectoryHandle.prototype;
    const original = proto.removeEntry;
    proto.removeEntry = function (this: FileSystemDirectoryHandle, name: string, options?: FileSystemRemoveOptions) {
      if (name === "keep") return Promise.reject(new DOMException("locked", "NoModificationAllowedError"));
      return original.call(this, name, options);
    };
    let error: unknown;
    try {
      await clearAll();
    } catch (caught) {
      error = caught;
    } finally {
      proto.removeEntry = original;
    }
    expect(error).toBeInstanceOf(CleanupError);
    expect((error as CleanupError).failed).toEqual(["keep"]);
    expect((error as CleanupError).message).toMatch(/1 of 2/);
    expect(await directory(["gone"])).toBeUndefined();
    expect(await directory(["keep"])).toBeDefined();
    await expect(removePath(["keep"])).resolves.toBeUndefined();
  });

  it("fails pending writes when the writer worker crashes, then recovers", async () => {
    const crashing = URL.createObjectURL(new Blob(["onmessage = () => { throw new Error('boom'); };"], { type: "text/javascript" }));
    setWriterFactory(() => new Worker(crashing));
    try {
      await expect(writeFile(["w", "a.txt"], "a")).rejects.toThrow(/Storage writer stopped/);
    } finally {
      setWriterFactory();
      URL.revokeObjectURL(crashing);
    }
    await writeFile(["w", "a.txt"], "ok");
    expect(await (await readFile((await directory(["w"]))!, "a.txt"))!.text()).toBe("ok");
  });
});

// Drives the recorder worker the way the capture worklet does.
async function startWorker(trackId: string) {
  const worker = new RecorderWorker();
  const events: WorkerEvent[] = [];
  worker.onmessage = (event: MessageEvent<WorkerEvent>) => events.push(event.data);
  const pipe = new MessageChannel();
  const start: StartMessage = {
    type: "start",
    port: pipe.port2,
    base: {
      trackId,
      sessionCode: "ABCDEF",
      takeId: "take-1",
      takeName: "Take 1",
      deviceId: "host",
      deviceName: "Mac",
      channelId: "ch1",
      channelName: "Mic 1",
      userAgent: "test",
    },
  };
  worker.postMessage(start, [pipe.port2]);
  await until(() => events.some((event) => event.type === "started"));
  const port = pipe.port1;
  port.postMessage({ type: "format", channels: 1, sampleRate: RATE, startFrame: 0 });
  let frame = 0;
  const feed = (frames: number) => {
    for (let done = 0; done < frames; done += BATCH) {
      const count = Math.min(BATCH, frames - done);
      port.postMessage({ type: "data", planes: [sine(count, RATE, 440, frame)], frame, gaps: 0 });
      frame += count;
    }
  };
  return { worker, events, port, feed };
}

describe("recorder worker", () => {
  it("writes ~10 s segments with checksums and a manifest", async () => {
    const { worker, events, port, feed } = await startWorker("take-1.host.ch1.aaaaaa");
    const frames = RATE * 25 + 123;
    feed(frames);
    port.postMessage({ type: "end", gaps: 0 });
    const done = await until(() => events.find((event) => event.type === "done"));
    worker.terminate();
    const manifest = (done as { manifest: TrackManifest }).manifest;

    expect(manifest.state).toBe("complete");
    expect(manifest.frames).toBe(frames);
    expect(manifest.sampleRate).toBe(RATE);
    // Segments close at the first batch boundary past 10 s.
    expect(manifest.segments.map((segment) => segment.frames).reduce((a, b) => a + b)).toBe(frames);
    expect(manifest.segments.length).toBe(3);
    for (const segment of manifest.segments.slice(0, 2)) {
      expect(segment.frames).toBeGreaterThanOrEqual(RATE * 10);
      expect(segment.frames).toBeLessThan(RATE * 10 + BATCH);
    }
    expect(events.filter((event) => event.type === "segment")).toHaveLength(3);

    const dir = await directory([TRACKS_DIR, manifest.trackId]);
    for (const segment of manifest.segments) {
      const file = await readFile(dir!, segmentName(segment.seq));
      const data = new Uint8Array(await file!.arrayBuffer());
      expect(data.length).toBe(segment.bytes);
      expect(crc32(data)).toBe(segment.crc);
    }
    expect(await readManifest(TRACKS_DIR, manifest.trackId)).toEqual(manifest);
    // Timing points about once per second of audio.
    expect(manifest.timing.length).toBeGreaterThanOrEqual(25);
  });

  it("assembles the segments into one WAV with every sample intact", async () => {
    const { worker, events, port, feed } = await startWorker("take-1.host.ch1.bbbbbb");
    const frames = RATE * 12;
    feed(frames);
    port.postMessage({ type: "end", gaps: 0 });
    const { manifest } = (await until(() => events.find((event) => event.type === "done"))) as { manifest: TrackManifest };
    worker.terminate();

    const wav = new Uint8Array(await (await trackWav(TRACKS_DIR, manifest)).arrayBuffer());
    expect(wav.length).toBe(44 + frames * 3);
    expect(crc32(wav.subarray(44))).toBe(crc32(toPcm24([sine(frames, RATE)])));
  });

  it("recovers a track whose page died mid-take, keeping the open segment", async () => {
    const trackId = "take-1.host.ch1.cccccc";
    const { worker, feed } = await startWorker(trackId);
    feed(RATE * 13);
    await until(async () => ((await readManifest(TRACKS_DIR, trackId))?.segments.length ?? 0) >= 1);
    // Let the open segment's writes land, then check a live track is left alone.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await finalizeStaleTracks()).toEqual([]);

    worker.terminate();
    const finalized = await until(async () => {
      const result = await finalizeStaleTracks();
      return result.length ? result : undefined;
    });
    const manifest = finalized[0];
    expect(manifest.state).toBe("interrupted");
    expect(manifest.segments.length).toBe(2);
    expect(manifest.frames).toBe(RATE * 13);
    expect((await listTracks(TRACKS_DIR))[0].state).toBe("interrupted");
  });
});
