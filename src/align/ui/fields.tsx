import { useEffect, useRef, useState } from "react";

export function NumberField({
  label,
  value,
  digits,
  disabled,
  className = "",
  onCommit,
}: {
  label: string;
  value: number;
  digits: number;
  disabled?: boolean;
  className?: string;
  onCommit: (value: number) => void;
}) {
  const [text, setText] = useState(value.toFixed(digits));
  useEffect(() => setText(value.toFixed(digits)), [value, digits]);
  const commit = () => {
    const parsed = Number(text.replace(",", ".").replace("−", "-"));
    if (text.trim() && Number.isFinite(parsed)) onCommit(parsed);
    else setText(value.toFixed(digits));
  };
  return (
    <input
      className={`text-input align-number ${className}`}
      aria-label={label}
      title={label}
      inputMode="decimal"
      disabled={disabled}
      value={text}
      onChange={(event) => setText(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") commit();
      }}
    />
  );
}

export function NameField({ value, placeholder, onCommit }: { value: string; placeholder: string; onCommit: (value: string) => void }) {
  const [text, setText] = useState(value);
  const cancelled = useRef(false);
  useEffect(() => setText(value), [value]);
  const commit = () => {
    if (cancelled.current) {
      cancelled.current = false;
      setText(value);
    } else if (text !== value) onCommit(text);
  };
  return (
    <input
      className="align-name"
      aria-label="Track name"
      title="Rename track"
      maxLength={80}
      placeholder={placeholder}
      value={text}
      onChange={(event) => setText(event.target.value)}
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
