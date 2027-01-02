"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { heroBoard, heroPose, type Box } from "../board/scenes";
import type { Director } from "../board/stage";
import { CHARS_PER_SECOND, race, runnerAt, totalChars, type RaceTask, type ToolCall } from "../race/race";
import { BoardCanvas, type BoardStatus } from "../ui/BoardCanvas";
import { CopyCommand } from "../ui/CopyCommand";
import { count } from "../ui/format";
import { Still } from "../ui/Still";
import { useNarrow } from "../ui/useNarrow";
import { usePointerTilt } from "../ui/usePointerTilt";

const ARRIVAL_SECONDS = 2.2;
const HEAD_START = -0.3;
const CLEAR_SECONDS = 0.9;
/** Longest first, so the race opens on the task with the widest gap. */
const TASKS = race.tasks.toReversed();

function boxWithin(element: Element, stage: DOMRect): Box {
  const rect = element.getBoundingClientRect();
  return { x: rect.left - stage.left, y: rect.top - stage.top, width: rect.width, height: rect.height };
}

function stillShows(box: Element): boolean {
  const still = box.querySelector("img");
  return still !== null && Number(getComputedStyle(still).opacity) > 0.05;
}

const callText = (call: ToolCall): string => `${call.tool}${call.target ? ` “${call.target}”` : ""}`;
const callsText = (calls: readonly ToolCall[]): string => (calls.length === 1 ? "1 call" : `${calls.length} calls`);

/** Shows the start of a run, or its result once `done`. While the board is live, `showRunner` moves it on every frame. */
function Runner({ name, calls, done }: { name: "browser" | "talvy"; calls: readonly ToolCall[]; done: boolean }): ReactElement {
  return (
    <div className="runner" data-runner={name}>
      <span className="label">{name === "browser" ? "Browser agent" : "Talvy"}</span>
      <p className="runner-now">
        <span data-now>{done ? callsText(calls) : callText(calls[0] as ToolCall)}</span>
      </p>
      <div className="ticks">
        {calls.map((call, i) => (
          <i key={i} data-on={done ? "" : undefined} style={{ flexGrow: call.chars }} />
        ))}
      </div>
      <p className="label">
        <span data-chars>{count(done ? totalChars(calls) : 0)}</span> characters read
      </p>
    </div>
  );
}

function showRunner(root: HTMLElement, name: "browser" | "talvy", calls: readonly ToolCall[], seconds: number): number {
  const state = runnerAt(calls, seconds);
  const runner = root.querySelector(`[data-runner=${name}]`);
  const now = runner?.querySelector("[data-now]");
  const chars = runner?.querySelector("[data-chars]");
  if (!runner || !now || !chars) return state.progress;
  const call = calls[state.call];
  const text = call ? callText(call) : callsText(calls);
  if (now.textContent !== text) now.textContent = text;
  const read = count(state.chars);
  if (chars.textContent !== read) chars.textContent = read;
  runner.querySelectorAll(".ticks i").forEach((tick, i) => tick.toggleAttribute("data-on", i < state.call));
  return state.progress;
}

export function Hero(): ReactElement {
  const narrow = useNarrow();
  const board = useMemo(() => heroBoard(narrow), [narrow]);
  const [taskIndex, setTaskIndex] = useState(0);
  const [status, setStatus] = useState<BoardStatus>("loading");
  const task = TASKS[taskIndex] as RaceTask;

  const hero = useRef<HTMLElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const area = useRef<HTMLDivElement>(null);
  const line = useRef<HTMLDivElement>(null);
  const arrival = useRef<number | null>(null);
  const clock = useRef(HEAD_START);
  const shown = useRef({ browser: 0, talvy: 0 });
  const ended = useRef<{ readonly browser: number; readonly talvy: number } | null>(null);
  const collapse = useRef(0);
  const { tilt, step } = usePointerTilt();

  useEffect(() => {
    const root = hero.current;
    const pinned = stage.current;
    const thread = line.current;
    if (!root || !pinned || !thread) return;
    const page = document.documentElement;
    const measure = (): void => {
      const runway = root.offsetHeight - pinned.offsetHeight;
      const progress = runway > 1 ? Math.min(1, Math.max(0, (scrollY - root.offsetTop) / runway)) : 0;
      collapse.current = progress;
      root.style.setProperty("--p", progress.toFixed(4));
      root.dataset.view = progress < 0.3 ? "maze" : "line";
      root.toggleAttribute("data-landed", runway <= 1 || progress > 0.985);
      page.style.setProperty("--thread-top", `${root.offsetTop + root.offsetHeight - pinned.offsetHeight + thread.offsetTop}px`);
    };
    measure();
    addEventListener("scroll", measure, { passive: true });
    const resized = new ResizeObserver(measure);
    resized.observe(root);
    return () => {
      removeEventListener("scroll", measure);
      resized.disconnect();
    };
  }, [status]);

  const direct = useCallback<Director>(
    (dt, size) => {
      const root = hero.current;
      const pinned = stage.current;
      const box = area.current;
      const thread = line.current;
      if (!root || !pinned || !box || !thread) throw new Error("The hero unmounted while its board was drawing.");
      // The maze builds itself only on an empty page. Where the still already shows it, the canvas takes over from there.
      arrival.current ??= collapse.current > 0 || stillShows(box) ? 1 : 0;
      arrival.current = Math.min(1, arrival.current + dt / ARRIVAL_SECONDS);
      if (arrival.current === 1) clock.current += dt;
      if (clock.current >= 0) ended.current = null;
      shown.current = {
        browser: showRunner(root, "browser", task.browser, clock.current),
        talvy: showRunner(root, "talvy", task.talvy, clock.current),
      };
      step(dt);
      const frame = pinned.getBoundingClientRect();
      const end = boxWithin(thread, frame);
      return heroPose(board, {
        ...size,
        ...shown.current,
        last: ended.current && { ...ended.current, gone: 1 + clock.current / CLEAR_SECONDS },
        box: boxWithin(box, frame),
        line: { y: end.y + 1.5, right: end.x + end.width - 1.5 },
        arrival: arrival.current,
        collapse: collapse.current,
        tilt: tilt.current,
      });
    },
    [board, task, step, tilt],
  );

  const run = (index: number): void => {
    // While the board is still clearing, a click changes only which race comes next.
    if (clock.current > 0) {
      ended.current = shown.current;
      clock.current = -CLEAR_SECONDS;
    }
    setTaskIndex(index);
  };

  return (
    <section ref={hero} className="hero" data-board={status} data-view="maze" aria-labelledby="hero-title">
      <div ref={stage} className="hero-stage">
        <div ref={area} className="hero-board">
          <Still
            name={status === "off" ? "maze-finished" : "maze-start"}
            settled="maze-finished"
            narrow
            alt="A maze. One path winds through it while a blue line runs straight across."
            width={1980}
            height={644}
          />
        </div>
        <BoardCanvas board={board} direct={direct} onStatus={setStatus} />

        <div className="hero-copy">
          <h1 id="hero-title">To an agent, your UI is a maze.</h1>
          <p className="lead">Audit your codebase in one command, then give agents typed tools straight to your database.</p>
          <div className="row hero-actions">
            <div className="hero-command">
              <CopyCommand command="npx @talvy/cli audit" />
            </div>
            <a className="button quiet" href="#audit">Audit simulator</a>
            <a className="button quiet" href="#held-out">405-run benchmark</a>
          </div>
        </div>

        <div className="race">
          <Runner name="browser" calls={task.browser} done={status === "off"} />
          <div className="race-controls">
            <div className="row" role="group" aria-label="Task">
              {TASKS.map((t, i) => (
                <button key={t.id} type="button" className="chip" aria-pressed={i === taskIndex} onClick={() => run(i)}>
                  {t.label}
                </button>
              ))}
            </div>
            <p className="label">Recorded on the example store. Both read {count(CHARS_PER_SECOND)} characters a second.</p>
          </div>
          <Runner name="talvy" calls={task.talvy} done={status === "off"} />
        </div>

        <div className="straight">
          <h2>Talvy is the straight line.</h2>
          <p className="lead">Define an entity once over your Drizzle table. Agents call it, people click it, and nobody has to parse the page.</p>
        </div>
        <div ref={line} className="thread-turn" aria-hidden="true" />
      </div>
    </section>
  );
}
