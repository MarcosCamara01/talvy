"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactElement } from "react";
import { gateBoard } from "../board/board";
import { gateMarbles, RESTING, stepGate, type Phase } from "../board/gate";
import { gatePose, gateReach } from "../board/scenes";
import type { Director } from "../board/stage";
import { race } from "../race/race";
import { BoardCanvas, type BoardStatus } from "../ui/BoardCanvas";
import { longest } from "../ui/format";
import { Still } from "../ui/Still";
import { usePointerTilt } from "../ui/usePointerTilt";

const HOLD_SECONDS = 1.1;
const RELEASE_SECONDS = 0.25;
const { gate } = race;

const LOG: Record<Phase, readonly [string, string]> = {
  waiting: [`${gate.tool} → ${gate.status}`, gate.summary],
  confirmed: [`200 ${gate.confirmed}`, "The order is placed and the confirmation is spent."],
  refused: [`${gate.replayStatus} ${gate.replayCode}`, "The same confirmation cannot run twice."],
};

const LONGEST_CODE = longest(Object.values(LOG).map(([code]) => code));
const LONGEST_DETAIL = longest(Object.values(LOG).map(([, detail]) => detail));

export function Gate(): ReactElement {
  const board = useMemo(() => gateBoard(), []);
  const [phase, setPhase] = useState<Phase>("waiting");
  const [status, setStatus] = useState<BoardStatus>("loading");
  const button = useRef<HTMLButtonElement>(null);
  const controls = useRef<HTMLDivElement>(null);
  const advanced = useRef(false);
  const holding = useRef(false);
  const held = useRef(0);
  const scene = useRef(RESTING);
  const { tilt, step } = usePointerTilt();

  const advance = useCallback((next: Phase): void => {
    advanced.current = true;
    setPhase(next);
  }, []);

  // Each phase swaps the buttons, so focus has to follow or the keyboard starts again from the top of the page.
  useEffect(() => {
    if (!advanced.current) return;
    advanced.current = false;
    controls.current?.querySelector("button")?.focus({ preventScroll: true });
  }, [phase]);

  useEffect(() => {
    if (phase !== "waiting") return;
    let raf = 0;
    let last = performance.now();
    const tick = (now: number): void => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      held.current = Math.min(1, Math.max(0, held.current + (holding.current ? dt / HOLD_SECONDS : -dt / RELEASE_SECONDS)));
      button.current?.style.setProperty("--held", held.current.toFixed(3));
      if (held.current >= 1) {
        holding.current = false;
        advance("confirmed");
        return;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [phase, advance]);

  const direct = useCallback<Director>(
    (dt, { width, height }) => {
      step(dt);
      scene.current = stepGate(scene.current, { dt, phase, held: held.current, reach: gateReach(width) });
      const { open, ink } = scene.current;
      return gatePose(board, { width, height, open, ink, marbles: gateMarbles(scene.current), tilt: tilt.current });
    },
    [board, phase, step, tilt],
  );

  const hold = (on: boolean): void => void (holding.current = on);
  const keyHold = (on: boolean) => (event: KeyboardEvent): void => {
    if (event.key !== " " && event.key !== "Enter") return;
    event.preventDefault();
    hold(on);
  };
  const reset = (): void => {
    held.current = 0;
    advance("waiting");
  };

  const [code, detail] = LOG[phase];
  return (
    <section id="gate" className="gate" data-board={status} data-phase={phase}>
      <div className="section">
        <header className="section-head">
          <h2>Some gates need a person.</h2>
          <p className="lead">An agent can fill the cart on its own. Checkout waits for you, and each confirmation works once.</p>
        </header>
      </div>
      <div className="gate-stage">
        <Still name={phase === "confirmed" ? "gate-open" : "gate-closed"} alt="" width={1440} height={480} loading="lazy" />
        <BoardCanvas board={board} direct={direct} onStatus={setStatus} />
      </div>
      <div className="section gate-panel">
        <div className="gate-log" role="status">
          <p className="mono steady" data-longest={LONGEST_CODE}><span>{code}</span></p>
          <p className="steady" data-longest={LONGEST_DETAIL}><span>{detail}</span></p>
        </div>
        {/* A key still down from the hold must not press the button that takes its place. The keys keep React from turning one button
            into the next, which would let the end of a hold click it. */}
        <div ref={controls} className="row" onKeyDown={(event) => event.repeat && event.preventDefault()}>
          {phase === "waiting" ? (
            <button
              key="hold"
              ref={button}
              type="button"
              className="button hold"
              onPointerDown={(event) => {
                event.currentTarget.setPointerCapture(event.pointerId);
                hold(true);
              }}
              onPointerUp={() => hold(false)}
              onPointerCancel={() => hold(false)}
              onContextMenu={(event) => event.preventDefault()}
              onKeyDown={keyHold(true)}
              onKeyUp={keyHold(false)}
              onBlur={() => hold(false)}
            >
              <i aria-hidden="true" />
              <span>Hold to confirm</span>
            </button>
          ) : (
            <>
              {phase === "confirmed" ? <button key="again" type="button" className="button" onClick={() => advance("refused")}>Send it again</button> : null}
              <button key="reset" type="button" className="button quiet" onClick={reset}>Start over</button>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
