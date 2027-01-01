export const MAX_TAKE_NAME = 64;

// Collapses whitespace, strips control characters and limits the length; empty → fallback.
export function cleanTakeName(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const name = raw
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return name ? [...name].slice(0, MAX_TAKE_NAME).join("").trim() : fallback;
}

// "Take N" for the first N ≥ count + 1 not in use.
export function nextTakeName(names: readonly string[]): string {
  const used = new Set(names);
  let number = names.length + 1;
  while (used.has(`Take ${number}`)) number += 1;
  return `Take ${number}`;
}
