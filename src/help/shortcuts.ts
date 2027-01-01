import { useEffect, useRef } from "react";

export const REPO_URL = "https://github.com/jstudler/micmesh";

export type Shortcut = {
  // Values of KeyboardEvent.key, matched case-insensitively.
  keys: string[];
  // How the keys are shown in the help, e.g. "1–4".
  label: string;
  description: string;
  run: (key: string) => void;
};

// Shortcuts never fire while typing, with Ctrl/Alt/⌘ held, or on repeats.
export function isTyping(target: EventTarget | null): boolean {
  if (typeof HTMLElement === "undefined" || !(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true;
  if (target instanceof HTMLInputElement) return !["button", "checkbox", "radio", "range", "submit"].includes(target.type);
  return false;
}

export function matchShortcut(
  event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "repeat" | "target">,
  shortcuts: Shortcut[],
) {
  if (event.ctrlKey || event.metaKey || event.altKey || event.repeat || isTyping(event.target)) return undefined;
  const key = event.key.toLowerCase();
  return shortcuts.find((shortcut) => shortcut.keys.some((candidate) => candidate.toLowerCase() === key));
}

export function useShortcuts(shortcuts: Shortcut[], enabled = true) {
  const latest = useRef(shortcuts);
  useEffect(() => {
    latest.current = shortcuts;
  });
  useEffect(() => {
    if (!enabled) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const shortcut = matchShortcut(event, latest.current);
      if (!shortcut) return;
      event.preventDefault();
      shortcut.run(event.key);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [enabled]);
}
