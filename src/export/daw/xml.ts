// Everything except the characters XML 1.0 allows (tab, LF, CR, U+0020–U+D7FF,
// U+E000–U+FFFD, U+10000–U+10FFFF); lone surrogates included.
const ILLEGAL_XML = /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu;
const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
  "\t": "&#9;",
  "\n": "&#10;",
  "\r": "&#13;",
};

// Safe for both text content and attribute values.
export function xmlEscape(value: string): string {
  return value.replace(ILLEGAL_XML, "").replace(/[&<>"'\t\n\r]/g, (c) => ESCAPES[c]);
}

// Control characters, line breaks and illegal characters become spaces.
export function oneLine(value: string): string {
  return value.replace(ILLEGAL_XML, " ").replace(/[\p{Cc}\u2028\u2029]/gu, " ");
}

// Display name: one line, whitespace collapsed.
export function cleanName(value: string): string {
  return oneLine(value).replace(/\s+/g, " ").trim();
}

// One-line string without double quotes (Audacity LOF).
export function quoteSafe(value: string): string {
  return oneLine(value).replace(/"/g, "”");
}

// Base name usable as a file name on every OS.
export function fileSafe(value: string, fallback = "micmesh"): string {
  const safe = cleanName(value)
    .replace(/[\\/:*?"<>|]/g, "-")
    .replace(/^[.\s]+|[.\s]+$/g, "")
    .slice(0, 100);
  return safe || fallback;
}
