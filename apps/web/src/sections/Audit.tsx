"use client";

import { useId, useRef, useState, type KeyboardEvent, type ReactElement } from "react";
import { AUDIT_SCENARIOS, type AuditScenario, type AuditVerdict, type FindingSeverity } from "../audit/scenarios";
import { CopyCommand } from "../ui/CopyCommand";
import { longest } from "../ui/format";

const LONGEST_COMMAND = longest(AUDIT_SCENARIOS.map((scenario) => scenario.command));

function severityLabel(severity: FindingSeverity): string {
  switch (severity) {
    case "critical":
      return "Critical";
    case "warn":
      return "Check";
    case "ok":
      return "Pass";
    default: {
      const _exhaustive: never = severity;
      return _exhaustive;
    }
  }
}

function VerdictBadge({ verdict }: { verdict: AuditVerdict }): ReactElement {
  switch (verdict.kind) {
    case "scored":
      return (
        <div className="audit-score" data-tone={verdict.score >= 80 ? "good" : "bad"}>
          <span className="label">Agent Readiness Score</span>
          <strong>{verdict.score} / 100</strong>
          <p className="audit-score-note">
            {verdict.capReason ?? "All four categories passed with 100% static coverage."}
          </p>
        </div>
      );
    case "not_judged":
      return (
        <div className="audit-score" data-tone="neutral">
          <span className="label">Agent Readiness Score</span>
          <strong>not judged</strong>
          <p className="audit-score-note">{verdict.note}</p>
        </div>
      );
    default: {
      const _exhaustive: never = verdict;
      return _exhaustive;
    }
  }
}

function ScenarioPanel({
  scenario,
  active,
  id,
  labelledBy,
}: {
  scenario: AuditScenario;
  active: boolean;
  id: string;
  labelledBy: string;
}): ReactElement {
  return (
    <article
      role="tabpanel"
      id={id}
      aria-labelledby={labelledBy}
      data-active={active}
      inert={!active}
      className="audit-panel"
    >
      <div className="audit-summary">
        <div className="audit-head">
          <VerdictBadge verdict={scenario.verdict} />
          <dl className="audit-coverage" aria-label="Static coverage">
            <div>
              <dt className="label">Schema coverage</dt>
              <dd>{scenario.coveragePercent === null ? "Unknown" : `${scenario.coveragePercent}%`}</dd>
            </div>
            <div>
              <dt className="label">CI exit code</dt>
              <dd data-exit={scenario.exitCode}>{scenario.exitCode}</dd>
            </div>
            {scenario.coverageRows.map((row) => (
              <div key={row.label}>
                <dt className="label">{row.label}</dt>
                <dd>
                  {row.judged} of {row.found}
                </dd>
              </div>
            ))}
          </dl>
        </div>
        <p className="audit-project label">{scenario.projectSummary}</p>
        <ul className="audit-findings">
          {scenario.findings.map((finding) => (
            <li key={`${finding.category}-${finding.title}`} data-severity={finding.severity}>
              <div className="audit-finding-meta">
                <span className="audit-badge" data-severity={finding.severity}>
                  {severityLabel(finding.severity)}
                </span>
                <span className="label">{finding.category}</span>
                <span className="label audit-location">{finding.location}</span>
              </div>
              <p className="audit-finding-title">{finding.title}</p>
              <p className="audit-finding-detail">{finding.detail}</p>
            </li>
          ))}
        </ul>
      </div>
      <div className="audit-terminal">
        <div className="audit-terminal-bar label">
          <span>CLI report excerpt</span>
          <span>Reads code, never runs it</span>
        </div>
        <pre className="code plain" tabIndex={0} aria-label={`Audit terminal output for ${scenario.tabLabel}`}>
          {scenario.terminalOutput}
        </pre>
      </div>
    </article>
  );
}

export function Audit(): ReactElement {
  const base = useId();
  const [index, setIndex] = useState(0);
  const tabList = useRef<HTMLDivElement>(null);
  const activeScenario = AUDIT_SCENARIOS[index] ?? AUDIT_SCENARIOS[0];
  if (!activeScenario) throw new Error("AUDIT_SCENARIOS must not be empty.");

  const onKeyDown = (event: KeyboardEvent): void => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
    if (step === undefined) return;
    event.preventDefault();
    const next = (index + step + AUDIT_SCENARIOS.length) % AUDIT_SCENARIOS.length;
    setIndex(next);
    tabList.current?.querySelectorAll<HTMLButtonElement>("[role=tab]")[next]?.focus();
  };

  return (
    <section id="audit" className="section">
      <header className="section-head">
        <h2>Audit your repo before an agent touches it.</h2>
        <p className="lead">
          Run <code>npx @talvy/cli audit</code> to check Drizzle or Prisma code, static sites, and client actions for missing owner filters and exposed credentials. The audit withholds the score if it can judge fewer than 80% of tables, routes, allowlists or ownership checks.
        </p>
      </header>
      <div className="audit-toolbar">
        <div ref={tabList} className="row" role="tablist" aria-label="Audit simulator scenarios" onKeyDown={onKeyDown}>
          {AUDIT_SCENARIOS.map((scenario, i) => (
            <button
              key={scenario.id}
              type="button"
              role="tab"
              id={`${base}-${scenario.id}`}
              aria-controls={`${base}-${scenario.id}-panel`}
              aria-selected={i === index}
              tabIndex={i === index ? 0 : -1}
              className="chip"
              onClick={() => setIndex(i)}
            >
              {scenario.tabLabel}
            </button>
          ))}
        </div>
      </div>
      <div className="panel audit-shell">
        <CopyCommand command={activeScenario.command} longest={LONGEST_COMMAND} />
        <div className="audit-stack">
          {AUDIT_SCENARIOS.map((scenario, i) => (
            <ScenarioPanel
              key={scenario.id}
              scenario={scenario}
              active={i === index}
              id={`${base}-${scenario.id}-panel`}
              labelledBy={`${base}-${scenario.id}`}
            />
          ))}
        </div>
      </div>
    </section>
  );
}
