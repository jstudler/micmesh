import { abletonSet } from "./ableton";
import { audacityLof } from "./audacity";
import { auditionSession } from "./audition";
import { reaperProject } from "./reaper";
import type { DawProject } from "./types";
import { fileSafe } from "./xml";

export type { DawChain, DawMaster, DawProject, DawStem } from "./types";
export { abletonSet, audacityLof, auditionSession, reaperProject };

export type DawFile = { path: string; data: string | Uint8Array };

// Where the audio files go inside the project folder: Live's own place for recordings.
export const SAMPLES_DIR = "Samples/Recorded";
// Its presence makes the folder a Live project, so saving the set does not create
// a new project around it. Live fills it in on first save.
export const PROJECT_INFO_DIR = "Ableton Project Info";

// Top-level folder of the export, named like the folders Live creates.
export function projectFolder(name: string): string {
  return `${fileSafe(name)} Project`;
}

function readme(base: string, sampleRate: number, mixed: boolean): string {
  const lines = [
    "Project files for the recordings in this folder",
    "",
    `Every audio file in ${SAMPLES_DIR} starts at 0:00 and has the same length`,
    `and sample rate (${Math.round(sampleRate)} Hz). Keep this folder together: the project files`,
    "reference the audio by relative path.",
    "",
    `Ableton Live 12   Open ${base}.als. Clips are unwarped. This folder is a Live`,
    "                  project, so saving the set keeps everything in it.",
    `REAPER            Open ${base}.rpp.`,
    `Adobe Audition    Open ${base}.sesx.`,
    `Audacity          File > Import > Audio… and pick ${base}.lof (or open it`,
    "                  with File > Open). Track names, gain, pan and mute are",
    "                  not part of that format.",
    "Logic Pro, others Create an empty project at the same sample rate and drag",
    `                  all files from ${SAMPLES_DIR} in at the very start`,
    "                  (bar 1 / 0:00), one track per file.",
    "",
    "If a project file does not open in your version of a program, import the",
    "audio files directly as described for Logic Pro.",
    "",
  ];
  if (mixed)
    lines.push(
      "The mix",
      "",
      "The audio files are the unprocessed recordings (aligned, with the Align",
      "tab's gain and polarity). The mix is rebuilt in each program:",
      "",
      "Ableton Live      Fader, pan, mute and solo on the mixer. Every track and",
      "                  the Main track get EQ Eight, Compressor, Saturator and",
      "                  Utility with the mix settings; switched-off parts are",
      "                  devices turned off. Live's fader stops at +6 dB, more",
      "                  gain goes to Utility. The Saturator uses Analog Clip,",
      "                  the closest curve, so it sounds similar, not identical.",
      "REAPER            Volume, pan, mute, solo, polarity and width (up to 100 %)",
      "                  on the tracks and master volume. EQ, compressor and",
      "                  saturation are not carried over.",
      "Adobe Audition    Volume, pan, mute and solo. No effects.",
      "Audacity          No mix settings.",
      "",
      "Like the programs, the Mix tab applies the fader after the effects.",
      "EQ curves and saturation are close matches, not identical.",
      "",
    );
  return lines.join("\n");
}

// Paths are relative to the project folder.
export function dawFiles(project: DawProject): DawFile[] {
  const base = fileSafe(project.name);
  const mixed = Boolean(project.master?.chain || project.stems.some((stem) => stem.chain));
  return [
    { path: `${base}.als`, data: abletonSet(project) },
    { path: `${base}.rpp`, data: reaperProject(project) },
    { path: `${base}.sesx`, data: auditionSession(project) },
    { path: `${base}.lof`, data: audacityLof(project) },
    { path: "README.txt", data: readme(base, project.sampleRate, mixed) },
    {
      path: `${PROJECT_INFO_DIR}/About.txt`,
      data: "This folder marks its parent as an Ableton Live project. Live adds its own files here.\n",
    },
  ];
}
