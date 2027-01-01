import { useState, type ReactNode } from "react";
import { HelpOverlay } from "./help/HelpOverlay";
import { REPO_URL, useShortcuts, type Shortcut } from "./help/shortcuts";
import { Tour, type TourStep } from "./help/Tour";
import { navigate } from "./router";

const SEEN_KEY = "micmesh.help.seen";

type Props = {
  note: string;
  children: ReactNode;
  // Page shortcuts; shown in the help next to the global ones.
  shortcuts?: Shortcut[];
  tour?: TourStep[];
};

export function Layout({ note, children, shortcuts = [], tour }: Props) {
  const [help, setHelp] = useState(false);
  const [touring, setTouring] = useState(false);
  const [seen, setSeen] = useState(() => localStorage.getItem(SEEN_KEY) === "1");
  const markSeen = () => {
    localStorage.setItem(SEEN_KEY, "1");
    setSeen(true);
  };
  const openHelp = () => {
    markSeen();
    setTouring(false);
    setHelp(true);
  };
  const startTour = () => {
    markSeen();
    setHelp(false);
    setTouring(true);
  };

  const all: Shortcut[] = [
    { keys: ["?"], label: "?", description: "Open or close help", run: () => (help ? setHelp(false) : openHelp()) },
    ...(tour?.length ? [{ keys: ["t"], label: "T", description: "Start the guided tour", run: startTour }] : []),
    ...shortcuts,
  ];
  // While help or the tour is open only "?" works; they handle Esc and arrows themselves.
  useShortcuts(help || touring ? all.slice(0, 1) : all);

  return (
    <main className="app-shell">
      <header className="topbar">
        <a
          className="wordmark"
          href="/"
          aria-label="Micmesh home"
          onClick={(event) => {
            event.preventDefault();
            navigate("/");
          }}
        >
          <span className="brand-icon" aria-hidden="true">
            <i />
            <i />
            <i />
            <i />
            <i />
          </span>
          <span>micmesh</span>
        </a>
        <span className="topbar-right">
          <span className="topbar-note">
            <span className="status-dot" />
            {note}
          </span>
          <button
            className={`help-button ${seen ? "" : "help-button-new"}`}
            type="button"
            onClick={openHelp}
            aria-keyshortcuts="?"
            title="Help and shortcuts (?)"
            data-tour="help"
          >
            <span aria-hidden="true">?</span> Help
          </button>
        </span>
      </header>
      {children}
      <footer className="footer">
        <span>
          micmesh{" "}
          <span className="footer-version" data-testid="build-version" title={`Built ${__BUILD__.time}`}>
            {__BUILD__.commit} · {__BUILD__.time.slice(0, 16).replace("T", " ")} UTC
          </span>
        </span>
        <span>
          <a className="footer-link" href={REPO_URL} target="_blank" rel="noopener noreferrer">
            GitHub
          </a>{" "}
          · Built for the room you’re in.
        </span>
      </footer>
      {help && <HelpOverlay onClose={() => setHelp(false)} onTour={tour?.length ? startTour : undefined} shortcuts={all} />}
      {touring && tour?.length && <Tour steps={tour} onClose={() => setTouring(false)} />}
    </main>
  );
}
