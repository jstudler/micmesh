// Reaper project (.rpp): plain text, one chunk per line. Relative FILE paths
// resolve against the folder of the .rpp.
//
// A mix sets only REAPER's native track controls: volume, pan, mute, solo,
// polarity (IPHASE) and width (WIDTH, in stereo-pan mode, at most 100 %);
// the master gets its volume only.
// EQ, compressor and saturator are not written: ReaEQ and ReaComp store their
// settings as undocumented binary chunks.

import { clamp, DEFAULT_TEMPO, faderGain, num, type DawProject, type DawStem } from "./types";
import { cleanName, oneLine } from "./xml";

// RPP strings may be delimited by ", ' or `; pick one the value doesn't contain.
export function rppString(value: string): string {
  let text = oneLine(value);
  const quote = ['"', "'", "`"].find((q) => !text.includes(q));
  if (quote) return `${quote}${text}${quote}`;
  text = text.replace(/`/g, "'");
  return `\`${text}\``;
}

// Linear, REAPER's fader tops out at +12 dB.
const volume = (gainDb: number) => num(clamp(faderGain(gainDb), 0, 3.981));

// Stereo pan mode (5) carries a width of -100 … 100 %; wider is not possible.
function width(stem: DawStem): string[] {
  const value = stem.chain?.width ?? 1;
  if (stem.channels !== 2 || Math.abs(value - 1) < 1e-6) return [];
  return [`    PANMODE 5`, `    WIDTH ${num(clamp(value, 0, 1))}`];
}

export function reaperProject(project: DawProject): string {
  const tempo = project.tempo ?? DEFAULT_TEMPO;
  const master = project.master;
  const lines = [
    `<REAPER_PROJECT 0.1 "7.0" 0`,
    `  SAMPLERATE ${Math.round(project.sampleRate)} 1 0`,
    `  TEMPO ${num(tempo)} 4 4`,
    `  MASTER_VOLUME ${volume(master?.gainDb ?? 0)} 0 -1 -1 1`,
  ];
  for (const stem of project.stems) {
    const name = rppString(cleanName(stem.name));
    lines.push(
      `  <TRACK`,
      `    NAME ${name}`,
      `    VOLPAN ${volume(stem.gainDb)} ${num(clamp(stem.pan, -1, 1))} -1 -1 1`,
      `    MUTESOLO ${stem.mute ? 1 : 0} ${stem.solo ? 1 : 0} 0`,
      `    IPHASE ${stem.chain?.invert ? 1 : 0}`,
      ...width(stem),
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
