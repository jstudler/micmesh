import { useEffect, useRef, useState } from "react";
import { MAX_TAKE_NAME, cleanTakeName } from "./takeName";

// Inline take name, styled like device and channel names: outlined on hover
// and focus, commits on Enter or blur, Escape restores the previous name.
export function TakeNameField({
  value,
  onCommit,
  label = "Take name",
  className = "",
  testId,
}: {
  value: string;
  onCommit: (name: string) => void;
  label?: string;
  className?: string;
  testId?: string;
}) {
  const [draft, setDraft] = useState(value);
  const cancelled = useRef(false);
  useEffect(() => setDraft(value), [value]);
  const commit = () => {
    if (cancelled.current) {
      cancelled.current = false;
      setDraft(value);
      return;
    }
    const name = cleanTakeName(draft, value);
    setDraft(name);
    if (name !== value) onCommit(name);
  };
  return (
    <input
      className={`name-input take-name-input ${className}`.trim()}
      aria-label={label}
      title="Rename take"
      data-testid={testId}
      value={draft}
      maxLength={MAX_TAKE_NAME}
      autoComplete="off"
      spellCheck={false}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") event.currentTarget.blur();
        if (event.key === "Escape") {
          cancelled.current = true;
          event.currentTarget.blur();
        }
      }}
    />
  );
}
