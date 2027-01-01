// Which inputs of an audio interface a channel records. Inputs are 0-based
// here and shown 1-based ("In 3", "In 1/2").

export type ChannelMode = "mono" | "stereo";

// Upper bound for input numbers accepted from the network or storage.
export const MAX_INPUTS = 64;

export type InputOption = { index: number; label: string };

export type Route = {
  // Effective layout; stereo falls back to mono when the input has one channel.
  mode: ChannelMode;
  // First input used (even for stereo).
  index: number;
  // Interface inputs feeding the recorded channels, in order.
  picks: number[];
  // Why the request could not be met as asked.
  note?: string;
};

export function isChannelMode(value: unknown): value is ChannelMode {
  return value === "mono" || value === "stereo";
}

export function isInputIndex(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value < MAX_INPUTS;
}

// Sanitized channel count reported for an input (unknown → 1).
export function inputCountOf(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(1, Math.min(MAX_INPUTS, Math.floor(value))) : 1;
}

export function inputLabel(mode: ChannelMode, index: number): string {
  return mode === "stereo" ? `In ${index + 1}/${index + 2}` : `In ${index + 1}`;
}

// Selectable inputs for a mode: every input for mono, whole pairs for stereo.
export function inputOptions(mode: ChannelMode, count: number): InputOption[] {
  const total = inputCountOf(count);
  const options: InputOption[] = [];
  if (mode === "mono") for (let index = 0; index < total; index++) options.push({ index, label: inputLabel(mode, index) });
  else for (let index = 0; index + 1 < total; index += 2) options.push({ index, label: inputLabel(mode, index) });
  return options;
}

// Maps a requested mode and input onto what the interface delivers.
export function resolveRoute(mode: ChannelMode, index: number, count: number): Route {
  const total = inputCountOf(count);
  if (mode === "stereo") {
    if (total < 2) {
      return {
        mode: "mono",
        index: 0,
        picks: [0],
        note: "Stereo isn’t available: this input delivers only 1 channel. Recording mono.",
      };
    }
    const pairs = inputOptions("stereo", total);
    const wanted = isInputIndex(index) ? index - (index % 2) : 0;
    const pair = pairs.find((option) => option.index === wanted) ?? pairs[0];
    return { mode, index: pair.index, picks: [pair.index, pair.index + 1] };
  }
  const pick = isInputIndex(index) && index < total ? index : 0;
  return { mode, index: pick, picks: [pick] };
}

// Inputs a channel occupies on its interface.
export function inputsTaken(mode: ChannelMode, index: number): number[] {
  return mode === "stereo" ? [index, index + 1] : [index];
}

// First mono input of an interface no other channel uses.
export function freeInput(count: number, taken: Iterable<number>): number | undefined {
  const used = new Set(taken);
  for (let index = 0; index < inputCountOf(count); index++) if (!used.has(index)) return index;
  return undefined;
}
