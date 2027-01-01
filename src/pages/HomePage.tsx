import { useState, type FormEvent } from "react";
import { Layout } from "../Layout";
import { navigate } from "../router";
import { CODE_LENGTH, formatCodeInput, isValidCode, normalizeCode } from "../../shared/protocol";
import { loadHostSession } from "../net/storage";

export function HomePage() {
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const savedSession = loadHostSession();

  const join = (event: FormEvent) => {
    event.preventDefault();
    const normalized = normalizeCode(code);
    if (!isValidCode(normalized)) {
      setError(`Enter the ${CODE_LENGTH}-character code shown on the host.`);
      return;
    }
    navigate(`/join/${normalized}`);
  };

  return (
    <Layout note="LOCAL-FIRST RECORDING">
      <section className="hero">
        <div className="hero-copy">
          <p className="eyebrow">EVERY MIC. ONE SESSION.</p>
          <h1>
            Make room
            <br />
            for <span>every track.</span>
          </h1>
          <p className="hero-description">
            Turn the phones and microphones around you into separate tracks.
            Bring them together to mix.
          </p>
          <div className="feature-chips" aria-label="App features">
            <span>Multi-device</span>
            <span>Local-first recording</span>
            <span>Browser-based</span>
          </div>
        </div>

        <div className="studio-art" aria-hidden="true">
          <div className="orbit orbit-one" />
          <div className="orbit orbit-two" />
          <div className="orbit orbit-three" />
          <div className="record-disc">
            <div className="disc-groove groove-one" />
            <div className="disc-groove groove-two" />
            <div className="disc-groove groove-three" />
            <div className="disc-center">
              <span>mm</span>
            </div>
          </div>
          <span className="art-label label-one">01 / HOST</span>
          <span className="art-label label-two">02 / DEVICES</span>
          <span className="art-label label-three">03 / TAKE</span>
        </div>
      </section>

      <section className="workspace" aria-labelledby="start-title">
        <div className="workspace-heading">
          <div>
            <p className="eyebrow">START OR JOIN</p>
            <h2 id="start-title">What is this device doing?</h2>
          </div>
        </div>

        <div className="setup-grid">
          <div className="device-card start-card">
            <p className="card-kicker">HOST</p>
            <h3>Run the session</h3>
            <p className="card-copy">
              Use a laptop or desktop. It collects every track, aligns them, and
              mixes. Other devices join with a QR code or a code.
            </p>
            <button className="button button-primary" type="button" onClick={() => navigate("/host")}>
              {savedSession ? "Resume hosting" : "Host a session"}
              <span aria-hidden="true">→</span>
            </button>
          </div>

          <form className="level-card start-card" onSubmit={join}>
            <p className="card-kicker">GUEST</p>
            <h3>Join as a microphone</h3>
            <p className="card-copy">
              Scan the host’s QR code, or type the code it shows.
            </p>
            <label className="select-label" htmlFor="join-code">
              Session code
            </label>
            <input
              id="join-code"
              className="text-input code-input"
              value={code}
              onChange={(event) => {
                setCode(formatCodeInput(event.target.value));
                setError("");
              }}
              placeholder="ABC-DEF"
              autoComplete="off"
              autoCapitalize="characters"
              inputMode="text"
              enterKeyHint="go"
              spellCheck={false}
              maxLength={CODE_LENGTH + 2}
            />
            <button className="button button-secondary" type="submit">
              Join session <span aria-hidden="true">→</span>
            </button>
            <p className="mic-message message-error" role="alert">
              {error}
            </p>
          </form>
        </div>
      </section>
    </Layout>
  );
}
