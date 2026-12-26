"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactElement } from "react";
import { gateBoard } from "../board/board";
import { gateMarbles, RESTING, stepGate } from "../board/gate";
import { gatePose, gateReach } from "../board/scenes";
import type { Director } from "../board/stage";
import {
  ALL_RECEIPT_STRINGS,
  IRREVERSIBLE_ACTIONS,
  actionSpec,
  boardPhaseFor,
  receiptFor,
  type ApprovalState,
  type IrreversibleActionId,
  type TenantId,
} from "../demo/approval";
import { BoardCanvas, type BoardStatus } from "../ui/BoardCanvas";
import { longest } from "../ui/format";
import { Still } from "../ui/Still";
import { usePointerTilt } from "../ui/usePointerTilt";

const HOLD_SECONDS = 1.1;
const RELEASE_SECONDS = 0.25;

const LONGEST_CODE = longest(ALL_RECEIPT_STRINGS.map((item) => item.code));
const LONGEST_DETAIL = longest(ALL_RECEIPT_STRINGS.map((item) => item.detail));
const LONGEST_SUMMARY = longest([
  ...IRREVERSIBLE_ACTIONS.map((item) => item.summary),
  "Hidden by fail-closed tenant scope (org_globex cannot read org_acme confirmations).",
]);
const LONGEST_TARGET = longest([
  ...IRREVERSIBLE_ACTIONS.map((item) => item.targetLabel),
  "0 rows returned for WHERE tenant_id = 'org_globex'",
]);
const LONGEST_LOCK = longest([
  ...IRREVERSIBLE_ACTIONS.map((item) => item.stateLock),
  "not readable",
]);

const TENANTS: readonly { readonly id: TenantId; readonly label: string }[] = [
  { id: "org_acme", label: "org_acme (owner)" },
  { id: "org_globex", label: "org_globex (other tenant)" },
];

export function Gate(): ReactElement {
  const board = useMemo(() => gateBoard(), []);
  const [tenant, setTenant] = useState<TenantId>("org_acme");
  const [state, setState] = useState<ApprovalState>({ kind: "idle", actionId: "place_order" });
  const [status, setStatus] = useState<BoardStatus>("loading");
  const button = useRef<HTMLButtonElement>(null);
  const controls = useRef<HTMLDivElement>(null);
  const advanced = useRef(false);
  const holding = useRef(false);
  const held = useRef(0);
  const scene = useRef(RESTING);
  const { tilt, step } = usePointerTilt();

  const spec = actionSpec(state.actionId);
  const phase = boardPhaseFor(state, tenant);
  const receipt = receiptFor(state, tenant);
  const isCrossTenant = tenant === "org_globex";
  const canHold = !isCrossTenant && state.kind === "awaiting";

  const transition = useCallback((next: ApprovalState, focusNext = true): void => {
    advanced.current = focusNext;
    holding.current = false;
    held.current = 0;
    setState(next);
  }, []);

  useEffect(() => {
    if (!advanced.current) return;
    advanced.current = false;
    controls.current?.querySelector("button")?.focus({ preventScroll: true });
  }, [state, tenant]);

  useEffect(() => {
    if (!canHold) return;
    let raf = 0;
    let last = performance.now();
    const tick = (now: number): void => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      held.current = Math.min(1, Math.max(0, held.current + (holding.current ? dt / HOLD_SECONDS : -dt / RELEASE_SECONDS)));
      button.current?.style.setProperty("--held", held.current.toFixed(3));
      if (held.current >= 1) {
        holding.current = false;
        transition({ kind: "confirmed", actionId: state.actionId });
        return;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [canHold, state.actionId, transition]);

  const direct = useCallback<Director>(
    (dt, { width, height }) => {
      step(dt);
      scene.current = stepGate(scene.current, { dt, phase, held: canHold ? held.current : 0, reach: gateReach(width) });
      const { open, ink } = scene.current;
      return gatePose(board, { width, height, open, ink, marbles: gateMarbles(scene.current), tilt: tilt.current });
    },
    [board, canHold, phase, step, tilt],
  );

  const hold = (on: boolean): void => void (holding.current = on);
  const keyHold = (on: boolean) => (event: KeyboardEvent): void => {
    if (event.key !== " " && event.key !== "Enter") return;
    event.preventDefault();
    hold(on);
  };

  const selectAction = (actionId: IrreversibleActionId): void => {
    transition({ kind: "idle", actionId }, false);
  };

  const selectTenant = (nextTenant: TenantId): void => {
    holding.current = false;
    held.current = 0;
    setTenant(nextTenant);
    if (nextTenant === "org_acme" && state.kind === "tenant_denied") {
      setState({ kind: "awaiting", actionId: state.actionId });
    }
  };

  const visibleSummary = isCrossTenant
    ? "Hidden by fail-closed tenant scope (org_globex cannot read org_acme confirmations)."
    : spec.summary;

  const visibleTarget = isCrossTenant
    ? "0 rows returned for WHERE tenant_id = 'org_globex'"
    : spec.targetLabel;

  const rowsVisibleLabel = isCrossTenant
    ? "0 rows visible (isolated)"
    : state.kind === "awaiting"
      ? "1 pending confirmation"
      : state.kind === "confirmed"
        ? "1 consumed confirmation"
        : state.kind === "cancelled" || state.kind === "cancelled_refused"
          ? "1 cancelled confirmation"
          : "0 staged (ready to trigger)";

  const stateBadge = isCrossTenant
    ? state.kind === "tenant_denied"
      ? "403 FORBIDDEN"
      : "Isolated (0 rows)"
    : state.kind === "idle"
      ? "Ready to stage"
      : state.kind === "awaiting"
        ? "Awaiting approval"
        : state.kind === "confirmed"
          ? "Executed (spent)"
          : state.kind === "cancelled" || state.kind === "cancelled_refused"
            ? "Cancelled"
            : "Replay refused";

  return (
    <section id="gate" className="gate" data-board={status} data-phase={phase} data-tone={receipt.tone}>
      <div className="section">
        <header className="section-head">
          <h2>Some gates need a person.</h2>
          <p className="lead">
            Trigger an irreversible action, inspect the server-bound approval card, approve or refuse it, and switch tenants to test fail-closed isolation live in your browser.
          </p>
        </header>
      </div>
      <div className="gate-stage">
        <Still name={phase === "confirmed" ? "gate-open" : "gate-closed"} alt="" width={1440} height={480} loading="lazy" />
        <BoardCanvas board={board} direct={direct} onStatus={setStatus} />
      </div>
      <div className="section gate-body">
        <div className="panel gate-sandbox">
          <div className="gate-toolbar">
            <div className="gate-picker">
              <span className="label">Irreversible action</span>
              <div className="row" role="group" aria-label="Irreversible action">
                {IRREVERSIBLE_ACTIONS.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className="chip"
                    aria-pressed={item.id === state.actionId}
                    onClick={() => selectAction(item.id)}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>
            <div className="gate-picker">
              <span className="label">Signed-in tenant scope</span>
              <div className="row" role="group" aria-label="Signed-in tenant">
                {TENANTS.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className="chip"
                    aria-pressed={item.id === tenant}
                    onClick={() => selectTenant(item.id)}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="gate-grid">
            <div className="gate-card" aria-label="Structured approval card">
              <div className="gate-card-head">
                <span className="mono">{spec.actionName}</span>
                <span className="gate-pill" data-tone={receipt.tone}>
                  {stateBadge}
                </span>
              </div>
              <p className="gate-card-summary steady" data-longest={LONGEST_SUMMARY}>
                <span>{visibleSummary}</span>
              </p>
              <dl className="gate-meta">
                <div>
                  <dt className="label">Target record</dt>
                  <dd className="steady" data-longest={LONGEST_TARGET}>
                    <span>{visibleTarget}</span>
                  </dd>
                </div>
                <div>
                  <dt className="label">Single-use token</dt>
                  <dd className="mono">{isCrossTenant ? "redacted" : spec.tokenId}</dd>
                </div>
                <div>
                  <dt className="label">Bound row state</dt>
                  <dd className="mono steady" data-longest={LONGEST_LOCK}>
                    <span>{isCrossTenant ? "not readable" : spec.stateLock}</span>
                  </dd>
                </div>
                <div>
                  <dt className="label">Owner tenant</dt>
                  <dd className="mono">{spec.ownerTenant}</dd>
                </div>
              </dl>

              <div
                ref={controls}
                className="row gate-actions"
                onKeyDown={(event) => event.repeat && event.preventDefault()}
              >
                {isCrossTenant ? (
                  <>
                    <button
                      key="cross-tenant"
                      type="button"
                      className="button"
                      onClick={() => transition({ kind: "tenant_denied", actionId: state.actionId, callerTenant: "org_globex" })}
                    >
                      Try approving as org_globex
                    </button>
                    <button
                      key="switch-back"
                      type="button"
                      className="button quiet"
                      onClick={() => selectTenant("org_acme")}
                    >
                      Switch back to org_acme
                    </button>
                  </>
                ) : state.kind === "idle" ? (
                  <button
                    key="trigger"
                    type="button"
                    className="button"
                    onClick={() => transition({ kind: "awaiting", actionId: state.actionId })}
                  >
                    Trigger irreversible action
                  </button>
                ) : state.kind === "awaiting" ? (
                  <>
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
                    <button
                      key="refuse"
                      type="button"
                      className="button quiet"
                      onClick={() => transition({ kind: "cancelled", actionId: state.actionId })}
                    >
                      Refuse and cancel
                    </button>
                  </>
                ) : state.kind === "confirmed" ? (
                  <>
                    <button
                      key="again"
                      type="button"
                      className="button"
                      onClick={() => transition({ kind: "replay_refused", actionId: state.actionId })}
                    >
                      Send it again
                    </button>
                    <button
                      key="reset"
                      type="button"
                      className="button quiet"
                      onClick={() => transition({ kind: "idle", actionId: state.actionId })}
                    >
                      Start over
                    </button>
                  </>
                ) : state.kind === "cancelled" ? (
                  <>
                    <button
                      key="replay-cancelled"
                      type="button"
                      className="button"
                      onClick={() => transition({ kind: "cancelled_refused", actionId: state.actionId })}
                    >
                      Replay cancelled token
                    </button>
                    <button
                      key="reset-cancelled"
                      type="button"
                      className="button quiet"
                      onClick={() => transition({ kind: "idle", actionId: state.actionId })}
                    >
                      Start over
                    </button>
                  </>
                ) : (
                  <button
                    key="reset-final"
                    type="button"
                    className="button quiet"
                    onClick={() => transition({ kind: "idle", actionId: state.actionId })}
                  >
                    Start over
                  </button>
                )}
              </div>
            </div>

            <aside className="gate-receipt">
              <div className="gate-scope-box">
                <p className="label">Active fail-closed scope</p>
                <p className="mono gate-scope-sql">WHERE tenant_id = '{tenant}'</p>
                <p className="label steady" data-longest="0 staged (ready to trigger)">
                  <span>{rowsVisibleLabel}</span>
                </p>
              </div>
              <div className="gate-log" role="status">
                <p className="label">Server receipt</p>
                <p className="mono steady" data-longest={LONGEST_CODE}>
                  <span>{receipt.code}</span>
                </p>
                <p className="steady" data-longest={LONGEST_DETAIL}>
                  <span>{receipt.detail}</span>
                </p>
              </div>
            </aside>
          </div>
        </div>
      </div>
    </section>
  );
}
