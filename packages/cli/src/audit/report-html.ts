import { escapeHtml } from "@talvy/benchmark";
import {
  describeAudit,
  describeCoverageCounts,
  describePackages,
  describePageFacts,
  describePageSaving,
  describeProject,
  ESTIMATE_NOTE,
  formatCategoryScore,
  formatLocation,
  formatNumber,
  formatPassed,
  formatSaving,
  NOT_JUDGED_NOTE,
} from "./report-text.js";
import { AUDIT_CATEGORIES, CRITICAL_SCORE_CAP, MIN_JUDGED_SHARE } from "./rubric.js";
import type { TokenEstimate } from "./tokens.js";
import type {
  AuditCategoryReport,
  AuditCoverage,
  AuditedPage,
  AuditFinding,
  AuditReport,
  AuditStep,
} from "./types.js";

const MAX_CHART_ROWS = 8;

const STYLES = `
  :root {
    color-scheme: light dark;
    --bg: #f8fafc; --card: #ffffff; --border: #e2e8f0; --text: #0f172a; --muted: #475569;
    --talvy: #0d9488; --track: #ccece8; --raw: #d97706;
    --critical-bg: #fee2e2; --critical-text: #991b1b; --code: #f1f5f9;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0b1120; --card: #111827; --border: #263244; --text: #e5e9f0; --muted: #a3afc0;
      --talvy: #14a394; --track: #17383a; --raw: #d97706;
      --critical-bg: #4c1414; --critical-text: #fecaca; --code: #0b1120;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 32px 20px 56px; background: var(--bg); color: var(--text);
    font: 15px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  main { max-width: 960px; margin: 0 auto; }
  h1 { margin: 0; font-size: 26px; overflow-wrap: anywhere; }
  h2 { margin: 36px 0 12px; font-size: 18px; }
  h3 { margin: 0; font-size: 15px; }
  p { margin: 0; }
  .muted { color: var(--muted); font-size: 14px; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 20px; }
  .summary { display: grid; grid-template-columns: 220px 1fr; gap: 32px; margin-top: 24px; }
  .score { font-size: 72px; line-height: 1; font-weight: 700; letter-spacing: -0.02em; }
  .row { display: grid; grid-template-columns: 190px 1fr 74px; gap: 12px; align-items: center; padding: 5px 0; }
  .score.words { font-size: 34px; }
  .reasons { margin-top: 10px; }
  .reasons li, .gaps li { padding: 3px 0; overflow-wrap: anywhere; }
  .gaps { margin-top: 8px; }
  .value { text-align: right; font-weight: 600; font-variant-numeric: tabular-nums; }
  .meter { height: 8px; border-radius: 4px; background: var(--track); overflow: hidden; }
  .meter > span { display: block; height: 100%; border-radius: 4px; background: var(--talvy); }
  .checks { display: grid; grid-template-columns: repeat(2, 1fr); gap: 16px; }
  ul { margin: 0; padding: 0; list-style: none; }
  .checks li { display: grid; grid-template-columns: 18px 1fr auto; gap: 6px; padding: 4px 0; font-size: 14px; }
  .step { margin-bottom: 12px; }
  .step header { display: flex; justify-content: space-between; gap: 16px; align-items: baseline; }
  .step .points { flex: none; color: var(--muted); font-size: 14px; }
  .tag { display: inline-block; margin-left: 6px; padding: 1px 8px; border-radius: 6px; background: var(--critical-bg); color: var(--critical-text); font-size: 13px; font-weight: 600; }
  .findings { margin-top: 8px; }
  .findings li { padding: 3px 0; overflow-wrap: anywhere; }
  code, pre { font: 13px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  .findings code { color: var(--muted); }
  pre { margin: 12px 0 0; padding: 12px; border-radius: 8px; background: var(--code); border: 1px solid var(--border); overflow-x: auto; }
  .legend { display: flex; gap: 20px; margin-bottom: 14px; font-size: 14px; }
  .legend i { display: inline-block; width: 10px; height: 10px; margin-right: 7px; border-radius: 3px; }
  .pair { display: grid; grid-template-columns: 150px 1fr; gap: 12px; align-items: center; margin-bottom: 12px; }
  .pair > span { overflow-wrap: anywhere; font-size: 14px; }
  .bar { display: flex; align-items: center; gap: 8px; font-size: 13px; line-height: 14px; font-variant-numeric: tabular-nums; }
  .bar + .bar { margin-top: 2px; }
  .bar i { display: block; height: 14px; min-width: 2px; border-radius: 0 4px 4px 0; }
  .raw { background: var(--raw); }
  .talvy { background: var(--talvy); }
  .scroll { overflow-x: auto; }
  table { width: 100%; margin: 18px 0 12px; border-collapse: collapse; font-size: 14px; }
  th, td { padding: 7px 10px; border-bottom: 1px solid var(--border); text-align: right; font-variant-numeric: tabular-nums; }
  th { color: var(--muted); font-weight: 600; }
  th:first-child, td:first-child { min-width: 110px; padding-left: 0; text-align: left; overflow-wrap: anywhere; }
  td:last-child, th:last-child { padding-right: 0; }
  dl { display: grid; grid-template-columns: max-content 1fr; gap: 6px 20px; margin: 0 0 14px; }
  dt { color: var(--muted); }
  dd { margin: 0; overflow-wrap: anywhere; }
  @media (max-width: 680px) {
    .summary { grid-template-columns: 1fr; gap: 20px; }
    .checks, dl { grid-template-columns: 1fr; }
    dl { gap: 0; }
    dd { margin-bottom: 8px; }
    table { font-size: 13px; }
    th, td { padding: 7px 5px; }
    th:first-child, td:first-child { min-width: 72px; }
    .row { grid-template-columns: 1fr 74px; }
    .row .meter { grid-column: 1 / -1; grid-row: 2; }
    .pair { grid-template-columns: 1fr; gap: 4px; }
  }
`;

function renderCategoryMeter(category: AuditCategoryReport): string {
  const { title, weight, score } = category;
  // An empty track would read as a zero.
  const meter =
    score === null
      ? "<span></span>"
      : `<div class="meter" role="meter" aria-label="${title}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${score}"><span style="width:${score}%"></span></div>`;
  return `<div class="row">
      <span>${title} <span class="muted">${weight}%</span></span>
      ${meter}
      <span class="value">${formatCategoryScore(category)}</span>
    </div>`;
}

function renderChecks(category: AuditCategoryReport): string {
  const items = category.checks.map((check) => {
    const mark = check.passed === check.total ? "✓" : check.passed + check.notJudged === check.total ? "?" : "○";
    return `<li><span aria-hidden="true">${mark}</span><span>${escapeHtml(check.title)}</span><span class="muted">${formatPassed(check)}</span></li>`;
  });
  return `<section class="card">
      <h3>${category.title}</h3>
      ${items.length === 0 ? `<p class="muted">${category.verdict === "notJudged" ? "Not judged." : "Nothing to check here."}</p>` : `<ul>${items.join("")}</ul>`}
    </section>`;
}

function renderFindings(findings: ReadonlyArray<Pick<AuditFinding, "message" | "location">>): string {
  const items = findings.map(
    ({ message, location }) =>
      `<li>${escapeHtml(message)}${location === undefined ? "" : ` <code>${escapeHtml(formatLocation(location))}</code>`}</li>`,
  );
  return `<ul class="findings">${items.join("")}</ul>`;
}

function renderStep(step: AuditStep, position: number): string {
  return `<section class="card step">
      <header>
        <h3>${position}. ${escapeHtml(step.title)}${step.severity === "critical" ? ' <span class="tag">⚠ Critical</span>' : ""}</h3>
        ${step.points === null ? "" : `<span class="points">+${step.points} points</span>`}
      </header>
      ${renderFindings(step.findings)}
      ${step.example === undefined ? "" : `<pre>${escapeHtml(step.example)}</pre>`}
    </section>`;
}

function renderCoverage(coverage: AuditCoverage): string {
  const packages = describePackages(coverage);
  return `<h2>What the audit saw</h2>
  <div class="card">
    <div class="scroll"><table>
      <thead><tr><th></th><th>Found</th><th>Judged</th></tr></thead>
      <tbody>${describeCoverageCounts(coverage)
        .map(([label, found, judged]) => `<tr><td>${label}</td><td>${found}</td><td>${judged}</td></tr>`)
        .join("")}</tbody>
    </table></div>
    ${packages === null ? "" : `<p class="muted">${escapeHtml(packages)}</p>`}
    ${coverage.gaps.length === 0 ? "" : `<h3>Not seen</h3><div class="gaps">${renderFindings(coverage.gaps)}</div>`}
  </div>`;
}

function renderScore({ score, uncappedScore, notJudged }: AuditReport): string {
  if (score === null || uncappedScore === null) {
    return `<p><span class="score words">Not judged</span></p>
      <ul class="reasons">${notJudged.map((reason) => `<li>${escapeHtml(reason)}</li>`).join("")}</ul>
      <p class="muted">${NOT_JUDGED_NOTE}</p>`;
  }
  return `<p><span class="score">${score}</span> of 100</p>
      ${score < uncappedScore ? `<p class="muted">A critical finding keeps the score at ${CRITICAL_SCORE_CAP} or less. Without it the score would be ${uncappedScore}.</p>` : ""}`;
}

function renderTokens(tokens: readonly TokenEstimate[]): string {
  const charted = tokens.slice(0, MAX_CHART_ROWS);
  const longest = Math.max(...charted.flatMap((item) => [item.rawTokens, item.talvyTokens]));
  // The longest bar leaves room for its own number.
  const bar = (kind: "raw" | "talvy", label: string, value: number): string =>
    `<div class="bar" title="${label}: ${formatNumber(value)} tokens"><i class="${kind}" style="width:${((value / longest) * 86).toFixed(2)}%"></i>${formatNumber(value)}</div>`;

  return `<h2>Tokens to read a list</h2>
    <div class="card">
      <div class="legend"><span><i class="raw"></i>Raw rows</span><span><i class="talvy"></i>Talvy</span></div>
      ${charted
        .map(
          (item) =>
            `<div class="pair"><span>${escapeHtml(item.name)}</span><div>${bar("raw", "Raw rows", item.rawTokens)}${bar("talvy", "Talvy", item.talvyTokens)}</div></div>`,
        )
        .join("")}
      <div class="scroll"><table>
        <thead><tr><th>Entity</th><th>Raw rows</th><th>With children</th><th>Talvy</th><th>Saving</th></tr></thead>
        <tbody>${tokens
          .map(
            (item) =>
              `<tr><td>${escapeHtml(item.name)}</td><td>${formatNumber(item.rawTokens)}</td><td>${item.rawTokensWithChildren === null ? "-" : formatNumber(item.rawTokensWithChildren)}</td><td>${formatNumber(item.talvyTokens)}</td><td>${formatSaving(item.rawTokens, item.talvyTokens)}</td></tr>`,
          )
          .join("")}</tbody>
      </table></div>
      <p class="muted">${ESTIMATE_NOTE}</p>
    </div>`;
}

function renderPage(page: AuditedPage): string {
  return `<h2>Live page</h2>
    <div class="card">
      <dl>
        <dt>Address</dt><dd>${escapeHtml(page.url)}</dd>
        ${describePageFacts(page)
          .map(([label, value]) => `<dt>${label}</dt><dd>${escapeHtml(value)}</dd>`)
          .join("")}
      </dl>
      <p>${describePageSaving(page)}</p>
    </div>`;
}

/** One file with no scripts and no requests, so it can be attached to a build or sent to someone. */
export function formatAuditHtml(report: AuditReport): string {
  const name = escapeHtml(describeAudit(report));
  const { project, page } = report;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
  <title>Talvy audit: ${name}</title>
  <style>${STYLES}</style>
</head>
<body>
<main>
  <h1>Talvy audit: ${name}</h1>
  <p class="muted">${project === null ? "" : `${escapeHtml(describeProject(project))}. `}${report.generatedAt.slice(0, 10)}</p>

  ${renderCoverage(report.coverage)}

  <div class="card summary">
    <div>
      <p class="muted">Agent Readiness Score</p>
      ${renderScore(report)}
    </div>
    <div>${report.categories.map(renderCategoryMeter).join("")}</div>
  </div>

  ${report.steps.length === 0 ? "" : `<h2>What to do next</h2>${report.steps.map((step, index) => renderStep(step, index + 1)).join("")}`}
  ${project === null || project.tokens.length === 0 ? "" : renderTokens(project.tokens)}
  ${page === null ? "" : renderPage(page)}

  <h2>What was checked</h2>
  <div class="checks">${report.categories.map(renderChecks).join("")}</div>
  ${report.notes.length === 0 ? "" : `<h2>Worth knowing</h2><div class="card">${renderFindings(report.notes)}</div>`}

  <h2>How the score works</h2>
  <p class="muted">The 100 points are split into ${new Intl.ListFormat("en").format(AUDIT_CATEGORIES.map(({ title, weight }) => `${title.toLowerCase()} (${weight})`))}. Each check earns the share of its cases that pass. A case that the audit found and could not judge counts as one that did not pass. Categories with nothing to check are left out, and the others share their points. There is no total when the audit knows of tables or entities that it could not read, or when it could judge less than ${MIN_JUDGED_SHARE * 100}% of the tables, of the lists of fields or of the places with rows that belong to someone. While an agent can read private data, the score is ${CRITICAL_SCORE_CAP} or less. The code was read, not run.</p>
</main>
</body>
</html>
`;
}
