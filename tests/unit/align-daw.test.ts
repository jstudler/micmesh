import { describe, expect, it } from "vitest";
import { alignmentToDaw, stemFileNames, type DawTrackInput } from "../../src/align/daw";
import type { TakeAlignment } from "../../src/align/model";
import { dawFiles, projectFolder } from "../../src/export/daw";
import { defaultMix, defaultTrackMix } from "../../src/mix/params";

const alignment: TakeAlignment = {
  v: 1,
  takeId: "t",
  referenceTrackId: "a",
  projectRate: 44_100,
  tracks: {
    a: { polarity: 1, include: true, gainDb: 4.5, name: "Lead vocal" },
    b: { polarity: -1, include: true, mute: true },
    c: { polarity: 1, include: true, name: "  " },
  },
};

const inputs: DawTrackInput[] = [
  { trackId: "a", label: "Host · Mic", channels: 1, file: "01 Lead vocal.wav", lane: 0 },
  { trackId: "b", label: "Guest · Left/Right", channels: 2, file: "02 Guest.wav", lane: 1 },
  { trackId: "c", label: "Phone · Mic", channels: 6, file: "03 Phone.wav", lane: 8 },
];

describe("alignmentToDaw", () => {
  it("maps names, files, mute, channels and colours; gain stays out of the faders when baked into the stems", () => {
    const project = alignmentToDaw("Take 1", inputs, alignment, 441_000);
    expect(project).toMatchObject({ name: "Take 1", sampleRate: 44_100, frames: 441_000 });
    expect(project.stems.map(({ file, name, channels, mute, gainDb, frames }) => ({ file, name, channels, mute, gainDb, frames }))).toEqual(
      [
        { file: "Samples/Recorded/01 Lead vocal.wav", name: "Lead vocal", channels: 1, mute: false, gainDb: 0, frames: 441_000 },
        { file: "Samples/Recorded/02 Guest.wav", name: "Guest · Left/Right", channels: 2, mute: true, gainDb: 0, frames: 441_000 },
        { file: "Samples/Recorded/03 Phone.wav", name: "Phone · Mic", channels: 2, mute: false, gainDb: 0, frames: 441_000 },
      ],
    );
    expect(project.stems.map((stem) => stem.colour)).toEqual([4, 7, 1]);
  });

  it("puts the virtual gain on the faders for raw stems", () => {
    const project = alignmentToDaw("", inputs, alignment, 10, { gainInStems: false });
    expect(project.name).toBe("micmesh take");
    expect(project.stems.map((stem) => stem.gainDb)).toEqual([4.5, 0, 0]);
  });

  it("produces every DAW project file referencing the stems", () => {
    const files = dawFiles(alignmentToDaw("Take 1", inputs, alignment, 441_000));
    expect(files.map((file) => file.path)).toEqual([
      "Take 1.als",
      "Take 1.rpp",
      "Take 1.sesx",
      "Take 1.lof",
      "README.txt",
      "Ableton Project Info/About.txt",
    ]);
    expect(String(files[1].data)).toContain('"Samples/Recorded/02 Guest.wav"');
    expect(String(files[3].data)).toContain("Samples/Recorded/01 Lead vocal.wav");
  });
});

describe("alignmentToDaw with a mix", () => {
  it("takes names, faders, pan, mute, solo and chains from the mix; the alignment mute and trim are not reapplied", () => {
    const mix = defaultMix();
    mix.master.gainDb = -2;
    mix.master.width = 0.5;
    mix.tracks.a = { ...defaultTrackMix("Vox"), gainDb: -4, pan: 0.3, solo: true, normalizeDb: 4.5, invert: true };
    mix.tracks.b = { ...defaultTrackMix(" "), mute: false };
    const project = alignmentToDaw("Take 1", inputs, alignment, 441_000, { mix });
    expect(project.stems.map(({ name, gainDb, pan, mute, solo }) => ({ name, gainDb, pan, mute, solo }))).toEqual([
      { name: "Vox", gainDb: -4, pan: 0.3, mute: false, solo: true },
      { name: "Guest · Left/Right", gainDb: 0, pan: 0, mute: false, solo: false },
      { name: "Phone · Mic", gainDb: 0, pan: 0, mute: false, solo: false },
    ]);
    expect(project.stems[0].chain).toMatchObject({ invert: true, eqOn: true });
    expect(project.stems[0].chain).not.toHaveProperty("normalizeDb");
    expect(project.stems[2].chain?.eq).toHaveLength(8);
    expect(project.master).toMatchObject({ gainDb: -2, chain: { width: 0.5 } });
  });

  it("has no chains or master without a mix", () => {
    const project = alignmentToDaw("Take 1", inputs, alignment, 10);
    expect(project.master).toBeUndefined();
    expect(project.stems.every((stem) => stem.chain === undefined)).toBe(true);
  });
});

describe("projectFolder", () => {
  it("names the folder like Live does", () => {
    expect(projectFolder("Take 1")).toBe("Take 1 Project");
    expect(projectFolder("a/b")).toBe("a-b Project");
  });
});

describe("stemFileNames", () => {
  it("numbers stems in lane order and strips unsafe characters", () => {
    expect(stemFileNames(["Host · Mic", 'a/b:c*"?', "", "x".repeat(200)])).toEqual([
      "01 Host · Mic.wav",
      "02 a_b_c___.wav",
      "03 Track.wav",
      `04 ${"x".repeat(80)}.wav`,
    ]);
  });
});
