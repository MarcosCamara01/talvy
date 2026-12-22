"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { z } from "zod";
import { columnsBoard } from "../board/board";
import { columnsPose } from "../board/scenes";
import type { Director } from "../board/stage";
import { COLUMNS, DEFAULT_EXPOSED, SENSITIVE, type ColumnName } from "../demo/columns";
import { BoardCanvas, type BoardStatus } from "../ui/BoardCanvas";
import { Sql } from "../ui/Sql";
import { usePointerTilt } from "../ui/usePointerTilt";

const KEY: ColumnName = "id";
const LANE_SECONDS = 0.5;
const CLOSED_NOTE = "talvy init leaves wholesaleCostCents closed because its name matches “wholesale”. The key is always sent.";
const sensitiveLane = COLUMNS.findIndex((column) => column.name === SENSITIVE);
const responseSchema = z.object({ sql: z.string() });

export function Expose({ firstQuery, longestQuery }: { firstQuery: string; longestQuery: string }): ReactElement {
  const board = useMemo(() => columnsBoard(COLUMNS.length), []);
  const [exposed, setExposed] = useState<readonly ColumnName[]>(DEFAULT_EXPOSED);
  const [sql, setSql] = useState(firstQuery);
  const [failed, setFailed] = useState(false);
  const [status, setStatus] = useState<BoardStatus>("loading");
  const open = useRef<number[]>(COLUMNS.map((column) => (DEFAULT_EXPOSED.includes(column.name) ? 1 : 0)));
  const { tilt, step } = usePointerTilt();

  useEffect(() => {
    const request = new AbortController();
    const query = new URLSearchParams(exposed.map((name) => ["column", name]));
    fetch(`/api/expose?${query}`, { signal: request.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        setSql(responseSchema.parse(await res.json()).sql);
        setFailed(false);
      })
      .catch((error: unknown) => {
        if (!request.signal.aborted) {
          console.warn("Could not fetch the query.", error);
          setFailed(true);
        }
      });
    return () => request.abort();
  }, [exposed]);

  const direct = useCallback<Director>(
    (dt, { width, height }) => {
      step(dt);
      const most = dt / LANE_SECONDS;
      open.current = open.current.map((amount, i) => {
        const goal = exposed.includes((COLUMNS[i] as (typeof COLUMNS)[number]).name) ? 1 : 0;
        return amount + Math.min(most, Math.max(-most, goal - amount));
      });
      return columnsPose(board, { width, height, rowPx: height / COLUMNS.length, open: open.current, sensitive: sensitiveLane, tilt: tilt.current[0] });
    },
    [board, exposed, step, tilt],
  );

  const toggle = (name: ColumnName): void =>
    setExposed((now) => COLUMNS.map((column) => column.name).filter((column) => (column === name ? !now.includes(column) : now.includes(column))));

  const leaking = exposed.includes(SENSITIVE);
  return (
    <section id="expose" className="section">
      <header className="section-head">
        <h2>If you don’t expose it, it never leaves.</h2>
        <p className="lead">Every column starts closed. Open one and it joins the query, the card and the model’s answer.</p>
      </header>
      <div className="panel lanes" data-board={status}>
        <div className="lanes-head label"><span>products</span><span>what an agent receives</span></div>
        <div className="lanes-body">
          <BoardCanvas board={board} direct={direct} onStatus={setStatus} />
          <ul>
            {COLUMNS.map(({ name, value }) => {
              const on = exposed.includes(name);
              return (
                <li key={name} data-on={on} data-sensitive={name === SENSITIVE}>
                  <button type="button" role="switch" aria-checked={on} disabled={name === KEY} onClick={() => toggle(name)}>
                    <i aria-hidden="true" />
                    {name}
                  </button>
                  <b aria-hidden="true" />
                  <span className="value">{on ? value : "not sent"}</span>
                </li>
              );
            })}
          </ul>
        </div>
        <div className="lanes-sql">
          <Sql sql={sql} longest={longestQuery} label="Query Talvy sends" />
          <p className="label steady" data-warn={leaking || failed} data-longest={CLOSED_NOTE} role="status">
            <span>
              {failed
                ? "The query could not be refreshed. It may not match the lanes above."
                : leaking
                  ? "Your supplier cost is now readable by every agent that connects."
                  : CLOSED_NOTE}
            </span>
          </p>
        </div>
      </div>
    </section>
  );
}
