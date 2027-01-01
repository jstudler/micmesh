import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { trapFocus } from "./HelpOverlay";

export type TourStep = {
  // Value of the `data-tour` attribute of the element to highlight. Missing
  // elements (e.g. a card that isn't shown yet) give a centred step.
  target: string;
  title: string;
  body: string;
  // Runs before the step is shown, e.g. to switch to the tab holding the target.
  before?: () => void;
};

type Rect = { top: number; left: number; width: number; height: number };
const PAD = 6;
const CARD_WIDTH = 320;
const CARD_HEIGHT = 190;

export function Tour({ steps, onClose }: { steps: TourStep[]; onClose: (finished: boolean) => void }) {
  const [index, setIndex] = useState(0);
  const [rect, setRect] = useState<Rect | undefined>();
  const card = useRef<HTMLDivElement>(null);
  const step = steps[index];
  const last = index === steps.length - 1;

  useLayoutEffect(() => {
    step.before?.();
  }, [step]);

  useEffect(() => {
    let frame = 0;
    let scrolled = false;
    const measure = () => {
      const element = document.querySelector<HTMLElement>(`[data-tour="${step.target}"]`);
      if (element && !scrolled) {
        element.scrollIntoView({ block: "center" });
        scrolled = true;
      }
      const box = element?.getBoundingClientRect();
      setRect((current) => {
        if (!box || box.width === 0) return undefined;
        const next = { top: box.top - PAD, left: box.left - PAD, width: box.width + PAD * 2, height: box.height + PAD * 2 };
        return current && Object.entries(next).every(([key, value]) => current[key as keyof Rect] === value) ? current : next;
      });
      frame = requestAnimationFrame(measure);
    };
    frame = requestAnimationFrame(measure);
    return () => cancelAnimationFrame(frame);
  }, [step]);

  useEffect(() => {
    card.current?.focus();
  }, [index]);

  const go = (next: number) => {
    if (next >= steps.length) onClose(true);
    else setIndex(Math.max(0, next));
  };

  const viewport = { width: window.innerWidth, height: window.innerHeight };
  const width = Math.min(CARD_WIDTH, viewport.width - 24);
  let position: React.CSSProperties;
  if (!rect) position = { top: "50%", left: "50%", transform: "translate(-50%, -50%)", width };
  else {
    const below = rect.top + rect.height + 12;
    const left = Math.min(Math.max(12, rect.left), viewport.width - width - 12);
    if (below + CARD_HEIGHT < viewport.height) position = { top: below, left, width };
    else if (rect.top - 12 - CARD_HEIGHT > 0) position = { bottom: viewport.height - rect.top + 12, left, width };
    // Tall targets: the card floats over the bottom of the screen.
    else position = { bottom: 12, right: 12, width };
  }

  return (
    <div className="tour" data-testid="tour">
      {rect ? (
        <div className="tour-spotlight" style={{ top: rect.top, left: rect.left, width: rect.width, height: rect.height }} />
      ) : (
        <div className="tour-shade" />
      )}
      <div
        ref={card}
        className="tour-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="tour-title"
        aria-describedby="tour-body"
        tabIndex={-1}
        style={position}
        onKeyDown={(event) => {
          if (event.key === "Escape") onClose(false);
          else if (event.key === "ArrowRight") go(index + 1);
          else if (event.key === "ArrowLeft") go(index - 1);
          else if (event.key === "Tab") trapFocus(event, card.current);
          else return;
          event.preventDefault();
          event.stopPropagation();
        }}
      >
        <p className="card-kicker">
          TOUR · {index + 1} / {steps.length}
        </p>
        <h3 id="tour-title">{step.title}</h3>
        <p id="tour-body">{step.body}</p>
        <div className="tour-actions">
          <button className="button-text" type="button" onClick={() => onClose(false)}>
            Skip tour
          </button>
          <span>
            {index > 0 && (
              <button className="button button-secondary button-inline" type="button" onClick={() => go(index - 1)}>
                Back
              </button>
            )}
            <button className="button button-primary button-inline" type="button" onClick={() => go(index + 1)}>
              {last ? "Done" : "Next"}
            </button>
          </span>
        </div>
      </div>
    </div>
  );
}
