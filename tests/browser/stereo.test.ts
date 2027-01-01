import { beforeEach, describe, expect, it } from "vitest";
import RecorderWorker from "../../src/rec/recorder.worker.ts?worker";
import { OpfsTrackSource } from "../../src/align/source";
import { trackWav } from "../../src/rec/recorder";
import { TRACKS_DIR, type StartMessage, type TrackManifest, type WorkerEvent } from "../../src/rec/types";
import { clearAll } from "../../src/store/opfs";
import { sine, until } from "../helpers/tracks";

const RATE = 8000;
const BATCH = 4096;

beforeEach(() => clearAll());

// Records `frames` of the given planes through the recorder worker, the way the capture worklet feeds it.
async function recordStereo(trackId: string, left: Float32Array, right: Float32Array): Promise<TrackManifest> {
  const worker = new RecorderWorker();
  const events: WorkerEvent[] = [];
  worker.onmessage = (event: MessageEvent<WorkerEvent>) => events.push(event.data);
  const pipe = new MessageChannel();
  const start: StartMessage = {
    type: "start",
    port: pipe.port2,
    channels: 2,
    base: {
      trackId,
      takeId: "take-1",
      takeName: "Take 1",
      deviceId: "host",
      deviceName: "Mac",
      channelId: "ch1",
      channelName: "Stereo",
      inputs: [0, 1],
      userAgent: "test",
    },
  };
  worker.postMessage(start, [pipe.port2]);
  await until(() => events.some((event) => event.type === "started"));
  pipe.port1.postMessage({ type: "format", channels: 2, sampleRate: RATE, startFrame: 0 });
  for (let frame = 0; frame < left.length; frame += BATCH) {
    const end = Math.min(left.length, frame + BATCH);
    pipe.port1.postMessage({ type: "data", planes: [left.slice(frame, end), right.slice(frame, end)], frame, gaps: 0 });
  }
  pipe.port1.postMessage({ type: "end", gaps: 0 });
  const done = await until(() => events.find((event) => event.type === "done"));
  worker.terminate();
  return (done as { manifest: TrackManifest }).manifest;
}

describe("stereo tracks", () => {
  it("records and reads both channels", async () => {
    const frames = RATE * 3;
    const left = sine(frames, RATE, 440);
    const right = sine(frames, RATE, 1000);
    const manifest = await recordStereo("take-1.host.ch1.stereo", left, right);
    expect(manifest.channels).toBe(2);
    expect(manifest.liveChannels).toBeUndefined();
    expect(manifest.bytes).toBe(frames * 6);

    const wav = new DataView(await (await trackWav(TRACKS_DIR, manifest)).arrayBuffer());
    expect(wav.getUint16(22, true)).toBe(2);
    expect(wav.byteLength).toBe(44 + frames * 6);

    const source = await OpfsTrackSource.open(TRACKS_DIR, manifest);
    expect(source.channels).toBe(2);
    const [l, r] = await source.read(1000, 500);
    expect(l[10]).toBeCloseTo(left[1010], 5);
    expect(r[10]).toBeCloseTo(right[1010], 5);
    const mono = await source.readMono(1000, 500);
    expect(mono[10]).toBeCloseTo((left[1010] + right[1010]) / 2, 5);
  });

  it("marks a take with one dead side as auto-mono and reads only the live side", async () => {
    const frames = RATE * 2;
    const right = sine(frames, RATE, 440);
    const left = new Float32Array(frames).fill(0.00005);
    const manifest = await recordStereo("take-1.host.ch1.automono", left, right);
    expect(manifest.channels).toBe(2);
    expect(manifest.liveChannels).toEqual([1]);

    const source = await OpfsTrackSource.open(TRACKS_DIR, manifest);
    expect(source.channels).toBe(1);
    const planes = await source.read(0, 400);
    expect(planes).toHaveLength(1);
    expect(planes[0][123]).toBeCloseTo(right[123], 5);
    expect((await source.readMono(0, 400))[123]).toBeCloseTo(right[123], 5);
  });
});
