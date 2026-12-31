import type { ReactNode } from "react";
import { navigate } from "./router";

export function Layout({ note, children }: { note: string; children: ReactNode }) {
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
        <span className="topbar-note">
          <span className="status-dot" />
          {note}
        </span>
      </header>
      {children}
      <footer className="footer">
        <span>
          micmesh <span className="footer-version">EARLY ACCESS BUILD</span>
        </span>
        <span>Built for the room you’re in.</span>
      </footer>
    </main>
  );
}
