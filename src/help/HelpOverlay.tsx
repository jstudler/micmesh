import { useEffect, useMemo, useRef } from "react";
import guide from "../../docs/user-guide.md?raw";
import { Blocks, parseGuide } from "./markdown";
import { REPO_URL, type Shortcut } from "./shortcuts";

const GUIDE = parseGuide(guide);

type Props = {
  onClose: () => void;
  onTour?: () => void;
  shortcuts: Shortcut[];
  // Section to scroll to when opening, e.g. "keyboard-shortcuts".
  section?: string;
};

export function HelpOverlay({ onClose, onTour, shortcuts, section }: Props) {
  const dialog = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const sections = useMemo(() => GUIDE.sections, []);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialog.current?.focus();
    if (section) body.current?.querySelector(`#help-${section}`)?.scrollIntoView();
    return () => previous?.focus?.();
  }, [section]);

  const show = (id: string) => body.current?.querySelector(`#help-${id}`)?.scrollIntoView({ behavior: "smooth", block: "start" });

  return (
    <div className="help-backdrop" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div
        ref={dialog}
        className="help-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="help-title"
        tabIndex={-1}
        data-testid="help-overlay"
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            onClose();
          } else if (event.key === "Tab") trapFocus(event, dialog.current);
        }}
      >
        <header className="help-head">
          <div>
            <p className="card-kicker">HELP</p>
            <h2 id="help-title">{GUIDE.title || "Micmesh help"}</h2>
          </div>
          <div className="help-actions">
            {onTour && (
              <button className="button button-secondary button-inline" type="button" onClick={onTour}>
                Take the tour
              </button>
            )}
            <a className="button button-secondary button-inline" href={REPO_URL} target="_blank" rel="noopener noreferrer">
              GitHub ↗
            </a>
            <button className="help-close" type="button" aria-label="Close help" onClick={onClose}>
              ×
            </button>
          </div>
        </header>
        <div className="help-main">
          <nav className="help-nav" aria-label="Help sections">
            <button type="button" onClick={() => show("shortcuts-here")}>
              Shortcuts here
            </button>
            {sections.map((entry) => (
              <button key={entry.id} type="button" onClick={() => show(entry.id)}>
                {entry.title}
              </button>
            ))}
          </nav>
          <div className="help-body" ref={body}>
            <section id="help-shortcuts-here" aria-labelledby="help-shortcuts-here-title" data-testid="help-shortcuts">
              <h3 id="help-shortcuts-here-title">Shortcuts on this page</h3>
              <dl className="help-keys">
                {shortcuts.map((shortcut) => (
                  <div key={shortcut.label + shortcut.description}>
                    <dt>
                      <kbd>{shortcut.label}</kbd>
                    </dt>
                    <dd>{shortcut.description}</dd>
                  </div>
                ))}
              </dl>
            </section>
            {sections.map((entry) => (
              <section key={entry.id} id={`help-${entry.id}`} aria-labelledby={`help-${entry.id}-title`}>
                <h3 id={`help-${entry.id}-title`}>{entry.title}</h3>
                <Blocks blocks={entry.blocks} />
              </section>
            ))}
            <p className="help-footer">
              Version {__BUILD__.commit} ·{" "}
              <a href={REPO_URL} target="_blank" rel="noopener noreferrer">
                Source and issues on GitHub
              </a>
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}

export function trapFocus(event: { shiftKey: boolean; preventDefault: () => void }, root: HTMLElement | null) {
  if (!root) return;
  const items = [...root.querySelectorAll<HTMLElement>("a[href], button:not([disabled]), [tabindex]:not([tabindex='-1'])")];
  if (!items.length) return;
  const first = items[0];
  const last = items[items.length - 1];
  const active = document.activeElement;
  if (event.shiftKey && (active === first || active === root)) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus();
  }
}
