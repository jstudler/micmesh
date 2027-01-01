// Audacity "List of Files" (.lof). Open it via File ▸ Import ▸ Audio… (or
// File ▸ Open); each file becomes a track at the given offset. The format has
// no track names, gain, pan or mute, so those are not carried over. Relative
// paths resolve against the folder of the .lof.

import type { DawProject } from "./types";
import { quoteSafe } from "./xml";

export function audacityLof(project: DawProject): string {
  return project.stems.map((stem) => `file "${quoteSafe(stem.file)}" offset 0\n`).join("");
}
