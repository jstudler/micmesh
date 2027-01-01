// Reaper project (.rpp): plain text, one chunk per line. Relative FILE paths
// resolve against the folder of the .rpp.

import { clamp, dbToGain, DEFAULT_TEMPO, num, type DawProject } from "./types";
import { cleanName, oneLine } from "./xml";

// RPP strings may be delimited by ", ' or `; pick one the value doesn't contain.
export function rppString(value: string): string {
  let text = oneLine(value);
  const quote = ['"', "'", "`"].find((q) => !text.includes(q));
  if (quote) return `${quote}${text}${quote}`;
  text = text.replace(/`/g, "'");
  return `\`${text}\``;
}

export function reaperProject(project: DawProject): string {
  const tempo = project.tempo ?? DEFAULT_TEMPO;
  const lines = [
    `<REAPER_PROJECT 0.1 "7.0" 0`,
    `  SAMPLERATE ${Math.round(project.sampleRate)} 1 0`,
    `  TEMPO ${num(tempo)} 4 4`,
    `  MASTER_VOLUME 1 0 -1 -1 1`,
  ];
  for (const stem of project.stems) {
    const name = rppString(cleanName(stem.name));
    const volume = num(clamp(dbToGain(stem.gainDb), 0, 3.981));
    lines.push(
      `  <TRACK`,
      `    NAME ${name}`,
      `    VOLPAN ${volume} ${num(clamp(stem.pan, -1, 1))} -1 -1 1`,
      `    MUTESOLO ${stem.mute ? 1 : 0} 0 0`,
      `    NCHAN 2`,
      `    <ITEM`,
      `      POSITION 0`,
      `      LENGTH ${num(stem.frames / project.sampleRate)}`,
      `      NAME ${name}`,
      `      <SOURCE WAVE`,
      `        FILE ${rppString(stem.file)}`,
      `      >`,
      `    >`,
      `  >`,
    );
  }
  lines.push(`>`, ``);
  return lines.join("\n");
}
