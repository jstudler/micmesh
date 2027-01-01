import { abletonSet } from "./ableton";
import { audacityLof } from "./audacity";
import { auditionSession } from "./audition";
import { reaperProject } from "./reaper";
import type { DawProject } from "./types";
import { fileSafe } from "./xml";

export type { DawProject, DawStem } from "./types";
export { abletonSet, audacityLof, auditionSession, reaperProject };

export type DawFile = { path: string; data: string | Uint8Array };

function readme(base: string, sampleRate: number): string {
  return [
    "Project files for the stems in this folder",
    "",
    `Every stem starts at 0:00 and has the same length and sample rate`,
    `(${Math.round(sampleRate)} Hz). Keep the project files next to the stems`,
    "folder: they reference the stems by relative path.",
    "",
    `Ableton Live 12   Open ${base}.als. Clips are unwarped.`,
    `REAPER            Open ${base}.rpp.`,
    `Adobe Audition    Open ${base}.sesx.`,
    `Audacity          File > Import > Audio… and pick ${base}.lof (or open it`,
    "                  with File > Open). Track names, gain, pan and mute are",
    "                  not part of that format.",
    "Logic Pro, others Create an empty project at the same sample rate and drag",
    "                  all files from the stems folder in at the very start",
    "                  (bar 1 / 0:00), one track per file.",
    "",
    "If a project file does not open in your version of a program, import the",
    "stems directly as described for Logic Pro.",
    "",
  ].join("\n");
}

export function dawFiles(project: DawProject): DawFile[] {
  const base = fileSafe(project.name);
  return [
    { path: `${base}.als`, data: abletonSet(project) },
    { path: `${base}.rpp`, data: reaperProject(project) },
    { path: `${base}.sesx`, data: auditionSession(project) },
    { path: `${base}.lof`, data: audacityLof(project) },
    { path: "README.txt", data: readme(base, project.sampleRate) },
  ];
}
