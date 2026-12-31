import { describe, expect, it } from "vitest";
import { collectionTakes, takeRows } from "../../src/rec/CollectionPanel";
import { formatBytes, formatDuration, groupByTake, trackSummary } from "../../src/rec/TakesPanel";
import { uniqueNames, projectJson } from "../../src/rec/exporter";
import { isTrackComplete, receivedSegments, type InboxTrack } from "../../src/transfer/receiver";
import { segmentName } from "../../src/rec/types";
import { makeManifest } from "../helpers/manifest";

describe("formatting", () => {
  it("formats durations", () => {
    expect(formatDuration(0, 48_000)).toBe("00:00");
    expect(formatDuration(48_000 * 75, 48_000)).toBe("01:15");
    expect(formatDuration(44_100 * 3725, 44_100)).toBe("1:02:05");
    expect(formatDuration(100, 0)).toBe("01:40");
  });

  it("formats sizes", () => {
    expect(formatBytes(10 * 1024)).toBe("10 KB");
    expect(formatBytes(5.5 * 1024 * 1024)).toBe("5.5 MB");
    expect(formatBytes(2 * 1024 ** 3)).toBe("2.00 GB");
  });

  it("summarizes a track", () => {
    const track = makeManifest({ channels: 2, gaps: 1, state: "interrupted" }, [48_000 * 10]);
    expect(trackSummary(track)).toBe("00:10 · 48.0 kHz · stereo · 1.4 MB · 1 dropout · interrupted");
  });
});

describe("groupByTake", () => {
  it("groups tracks, newest take first", () => {
    const a1 = makeManifest({ trackId: "a1", takeId: "a", startedAt: 10 });
    const b1 = makeManifest({ trackId: "b1", takeId: "b", startedAt: 20 });
    const a2 = makeManifest({ trackId: "a2", takeId: "a", startedAt: 5 });
    const groups = groupByTake([a1, b1, a2], (track) => track);
    expect(groups.map((group) => group.takeId)).toEqual(["b", "a"]);
    expect(groups[1].tracks.map((track) => track.trackId)).toEqual(["a1", "a2"]);
    expect(groups[1].startedAt).toBe(5);
  });
});

describe("host collection", () => {
  const inbox = (manifest: ReturnType<typeof makeManifest> | undefined, files: [string, number][]): InboxTrack => ({
    manifest,
    files: new Map(files),
  });

  it("counts a track as complete only with a final manifest and every segment at full size", () => {
    const manifest = makeManifest({ deviceId: "guest1" }, [100, 50]);
    const full: [string, number][] = [
      [segmentName(0), 300],
      [segmentName(1), 150],
    ];
    expect(isTrackComplete(inbox(manifest, full))).toBe(true);
    expect(isTrackComplete(inbox(manifest, [full[0], [segmentName(1), 149]]))).toBe(false);
    expect(isTrackComplete(inbox({ ...manifest, state: "recording" }, full))).toBe(false);
    expect(isTrackComplete(inbox(undefined, full))).toBe(false);
    expect(receivedSegments(inbox(manifest, [full[0]]))).toBe(1);
    expect(receivedSegments(inbox(undefined, [...full, ["manifest.json", 10]]))).toBe(2);
  });

  it("lists own, received and missing tracks of a take", () => {
    const own = makeManifest({ trackId: "own", deviceId: "host", deviceName: "Mac" }, [100]);
    const guest = makeManifest({ trackId: "g1", deviceId: "guest1", deviceName: "Old name" }, [100]);
    const take = {
      takeId: "take-1",
      name: "Take 1",
      startedAt: 1,
      session: {
        takeId: "take-1",
        name: "Take 1",
        startedAt: 1,
        devices: {
          guest1: { name: "Phone" },
          guest2: { name: "Tablet", tracks: 2 },
          guest3: { name: "Broken", state: "error" as const, message: "No mic" },
        },
      },
    };
    const rows = takeRows(take, [own], [inbox(guest, [[segmentName(0), 300]])], { guest1: "Peter's iPhone" });
    expect(rows.map((row) => [row.device, row.kind, row.state])).toEqual([
      ["Mac", "done", "On host ✓"],
      ["Peter's iPhone", "done", "Collected ✓"],
      ["Tablet", "pending", "Waiting for upload"],
      ["Broken", "error", "No mic"],
    ]);
    expect(rows[2].channel).toBe("2 channels");
  });

  it("shows partial uploads as receiving", () => {
    const guest = makeManifest({ trackId: "g1", deviceId: "guest1", state: "recording" }, [100, 100]);
    const take = { takeId: "take-1", name: "Take 1", startedAt: 1 };
    const [row] = takeRows(take, [], [inbox(guest, [[segmentName(0), 300]])], {});
    expect(row.kind).toBe("pending");
    expect(row.state).toBe("Receiving · 1/2");
  });

  it("merges session takes with takes found only on disk", () => {
    const session = [{ takeId: "t1", name: "Take 1", startedAt: 10, devices: {} }];
    const orphan = makeManifest({ takeId: "t2", takeName: "Take 2", startedAt: 20 });
    const takes = collectionTakes(session, [orphan], [{ manifest: makeManifest({ takeId: "t1" }) }]);
    expect(takes.map((take) => take.takeId)).toEqual(["t2", "t1"]);
    expect(takes[1].session).toBe(session[0]);
  });
});

describe("export naming", () => {
  it("gives every file in an archive a unique, safe name", () => {
    const track = makeManifest({ takeName: "Take 1", deviceName: "Peter/iPhone", channelName: "Mic: 1" });
    const names = uniqueNames([
      { root: "tracks", manifest: track },
      { root: "inbox", manifest: track },
      { root: "inbox", manifest: { ...track, channelName: "Room" } },
    ]);
    expect(names).toEqual([
      "Take 1 - Peter_iPhone - Mic_ 1.wav",
      "Take 1 - Peter_iPhone - Mic_ 1 (2).wav",
      "Take 1 - Peter_iPhone - Room.wav",
    ]);
  });

  it("writes project metadata without segment lists", () => {
    const track = makeManifest({ confirmedAt: 5 }, [100]);
    const project = projectJson("Take 1", [{ root: "tracks", manifest: track }], ["a.wav"], { session: { x: 1 } });
    expect(project).toMatchObject({ format: "micmesh-take", take: "Take 1", session: { x: 1 } });
    expect(project.tracks[0]).toMatchObject({ file: "a.wav", trackId: track.trackId, sampleRate: 48_000 });
    expect(project.tracks[0]).not.toHaveProperty("segments");
    expect(project.tracks[0]).not.toHaveProperty("confirmedAt");
  });
});
