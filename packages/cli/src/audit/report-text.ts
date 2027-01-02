import { CRITICAL_SCORE_CAP } from "./rubric.js";
import {
  CHARS_PER_TOKEN,
  ESTIMATED_CHILDREN_PER_ROW,
  ESTIMATED_ROWS,
  savedShare,
} from "./tokens.js";
import type {
  AuditCategoryReport,
  AuditCheckReport,
  AuditCoverage,
  AuditedPage,
  AuditedProject,
  AuditFinding,
  AuditLocation,
  AuditReport,
  AuditStep,
} from "./types.js";

const MAX_LISTED = 5;
const MAX_TOKEN_ROWS = 8;

export function formatNumber(value: number): string {
  return value.toLocaleString("en-US");
}

export function formatSaving(before: number, after: number): string {
  const share = savedShare(before, after);
  return share === null ? "none" : `${Math.floor(share * 100)}%`;
}

export function formatBytes(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

const singleLine = (text: string): string => text.replace(/[\r\n\u2028\u2029]+/g, " ");

export function formatLocation(location: AuditLocation): string {
  const file = singleLine(location.file);
  return location.line === undefined ? file : `${file}:${location.line}`;
}

export function formatPassed({ passed, total, notJudged }: AuditCheckReport): string {
  // A page earns part of its only unit, so a count would read "0.5 of 1".
  const share = Number.isInteger(passed) ? `${passed} of ${total}` : `${Math.floor((passed / total) * 100)}%`;
  return notJudged === 0 ? share : `${share}, ${notJudged} not judged`;
}

export function formatCategoryScore({ score, verdict }: AuditCategoryReport): string {
  switch (verdict) {
    case "scored":
      return String(score);
    case "notJudged":
      return "not judged";
    case "notApplicable":
      return "nothing to check";
    default: {
      const _exhaustive: never = verdict;
      return _exhaustive;
    }
  }
}

const COVERAGE_ROWS = [
  ["tables", "Tables"],
  ["entities", "Talvy entities"],
  ["scopes", "Row filters"],
  ["routes", "API routes"],
  ["handlers", "Other handlers"],
] as const;

export function describeCoverageCounts(
  coverage: AuditCoverage,
): ReadonlyArray<readonly [label: string, found: string, judged: string]> {
  const rows: Array<readonly [label: string, found: string, judged: string]> = COVERAGE_ROWS.map(
    ([key, label]) => [
      label,
      formatNumber(coverage[key].found),
      coverage[key].found === 0 ? "-" : formatNumber(coverage[key].judged),
    ],
  );
  if (coverage.staticPages !== undefined && coverage.staticPages.found > 0) {
    rows.push([
      "Static pages",
      formatNumber(coverage.staticPages.found),
      formatNumber(coverage.staticPages.judged),
    ]);
  }
  if (coverage.clientActions !== undefined && coverage.clientActions.found > 0) {
    rows.push([
      "Client actions",
      formatNumber(coverage.clientActions.found),
      formatNumber(coverage.clientActions.judged),
    ]);
  }
  return rows;
}

export function describePackages({ packages }: AuditCoverage): string | null {
  return packages.length === 0 ? null : `Packages read too: ${packages.join(", ")}.`;
}

export const NOT_JUDGED_NOTE = "This is not a low score. The audit did not see enough of the app to give one.";

export function describeAudit(report: AuditReport): string {
  return singleLine(report.project?.name ?? report.page?.url ?? "");
}

export function describeProject(project: AuditedProject): string {
  const count = (amount: number, noun: string): string => `${amount} ${noun}${amount === 1 ? "" : "s"}`;
  const staticPages = project.staticPages ?? 0;
  const clientActions = project.clientActions ?? 0;

  if (staticPages === 0 && clientActions === 0) {
    return `${project.framework} app with ${count(project.tables, "table")}, ${project.entities} Talvy ${project.entities === 1 ? "entity" : "entities"} and ${count(project.routes, "API route")}`;
  }

  if (project.tables === 0 && project.entities === 0 && project.routes === 0) {
    if (clientActions > 0 && staticPages > 0) {
      return `Static site with ${count(staticPages, "HTML page")} and ${count(clientActions, "client action")}`;
    }
    if (clientActions > 0) {
      return `${project.framework} client-action app with ${count(clientActions, "client action")}`;
    }
    return `Static site with ${count(staticPages, "HTML page")}`;
  }

  const extras: string[] = [];
  if (staticPages > 0) {
    extras.push(count(staticPages, "static page"));
  }
  if (clientActions > 0) {
    extras.push(count(clientActions, "client action"));
  }
  return `${project.framework} app with ${count(project.tables, "table")}, ${project.entities} Talvy ${project.entities === 1 ? "entity" : "entities"}, ${count(project.routes, "API route")} and ${extras.join(" and ")}`;
}

export const ESTIMATE_NOTE = `Estimates for ${ESTIMATED_ROWS} rows with typical value lengths, ${ESTIMATED_CHILDREN_PER_ROW} children per row and ${CHARS_PER_TOKEN} characters per token.`;

export function describePageFacts(page: AuditedPage): ReadonlyArray<readonly [label: string, value: string]> {
  return [
    ["Rendered HTML", formatBytes(page.htmlBytes)],
    ["Accessibility snapshot", `about ${formatNumber(page.snapshotTokens)} tokens`],
    ["Interactive controls", formatNumber(page.interactiveControls)],
    [
      "Talvy manifest",
      page.manifest === null
        ? "not found"
        : `${page.manifest.name} (${page.manifest.entities} ${page.manifest.entities === 1 ? "entity" : "entities"})`,
    ],
    [
      "WebMCP tools",
      page.webMcpTools === null
        ? "not checked"
        : page.webMcpTools.length === 0
          ? "none"
          : page.webMcpTools.join(", "),
    ],
  ];
}

export function describePageSaving(page: AuditedPage): string {
  const share = savedShare(page.snapshotTokens, page.talvyTokens);
  return share === null
    ? `One Talvy answer costs about ${formatNumber(page.talvyTokens)} tokens. This page is so small that reading it costs no more.`
    : `One Talvy answer costs about ${formatNumber(page.talvyTokens)} tokens, ${formatSaving(page.snapshotTokens, page.talvyTokens)} less than reading this page once.`;
}

function formatTable(rows: ReadonlyArray<readonly string[]>): readonly string[] {
  const widths = (rows[0] ?? []).map((_, column) =>
    Math.max(...rows.map((row) => (row[column] ?? "").length)),
  );
  return rows.map((row) =>
    row
      .map((cell, column) =>
        column === 0 ? cell.padEnd(widths[column] ?? 0) : cell.padStart(widths[column] ?? 0),
      )
      .join("  "),
  );
}

function listFindings(findings: ReadonlyArray<Pick<AuditFinding, "message" | "location">>, indent: string): readonly string[] {
  const lines = findings
    .slice(0, MAX_LISTED)
    .map(
      (finding) =>
        `${indent}- ${singleLine(finding.message)}${finding.location === undefined ? "" : ` (${formatLocation(finding.location)})`}`,
    );
  const hidden = findings.length - lines.length;
  return hidden > 0 ? [...lines, `${indent}- ${hidden} more in the --json and --html reports.`] : lines;
}

function formatMark({ passed, total, notJudged }: AuditCheckReport): string {
  return passed === total ? "[ok]" : passed + notJudged === total ? "[??]" : "[  ]";
}

/** Without a total there is nothing to add points to. */
function formatPoints({ points }: AuditStep): string {
  return points === null ? "" : ` (+${points} points)`;
}

export function formatAuditText(report: AuditReport): string {
  const title = `Talvy audit: ${describeAudit(report)}`;
  const lines = [title, "=".repeat(title.length)];
  if (report.project !== null) {
    lines.push(describeProject(report.project));
  }

  lines.push("", "What the audit saw", ...formatTable([["", "Found", "Judged"], ...describeCoverageCounts(report.coverage)]));
  const packages = describePackages(report.coverage);
  if (packages !== null) {
    lines.push(packages);
  }
  if (report.coverage.gaps.length > 0) {
    lines.push("Not seen:", ...report.coverage.gaps.flatMap((gap) => listFindings([gap], "")));
  }

  if (report.score === null) {
    lines.push("", "Agent Readiness Score: not judged", ...report.notJudged.map((reason) => `- ${reason}`), NOT_JUDGED_NOTE);
  } else {
    lines.push("", `Agent Readiness Score: ${report.score} of 100`);
  }
  if (report.score !== null && report.uncappedScore !== null && report.score < report.uncappedScore) {
    lines.push(
      `A critical finding keeps the score at ${CRITICAL_SCORE_CAP} or less. Without it the score would be ${report.uncappedScore}.`,
    );
  }

  lines.push(
    "",
    ...formatTable([
      ["Category", "Score", "Weight"],
      ...report.categories.map((category) => [
        category.title,
        formatCategoryScore(category),
        String(category.weight),
      ]),
    ]),
  );
  for (const check of report.categories.flatMap((category) => category.checks)) {
    lines.push(`${formatMark(check)} ${check.title}: ${formatPassed(check)}`);
  }

  if (report.steps.length > 0) {
    lines.push("", "What to do next");
    for (const [index, step] of report.steps.entries()) {
      lines.push(
        `${index + 1}. ${step.severity === "critical" ? "CRITICAL: " : ""}${step.title}${formatPoints(step)}`,
        ...listFindings(step.findings, "   "),
        ...(step.example?.split("\n").map((line) => `       ${line}`) ?? []),
      );
    }
  }

  if (report.project !== null && report.project.tokens.length > 0) {
    lines.push(
      "",
      ...formatTable([
        ["Tokens", "Raw rows", "With children", "Talvy", "Saving"],
        ...report.project.tokens
          .slice(0, MAX_TOKEN_ROWS)
          .map((item) => [
            item.name,
            formatNumber(item.rawTokens),
            item.rawTokensWithChildren === null ? "-" : formatNumber(item.rawTokensWithChildren),
            formatNumber(item.talvyTokens),
            formatSaving(item.rawTokens, item.talvyTokens),
          ]),
      ]),
      ESTIMATE_NOTE,
    );
  }

  if (report.page !== null) {
    lines.push(
      "",
      `Live page: ${report.page.url}`,
      ...formatTable(describePageFacts(report.page).map(([label, value]) => [`${label}:`, value])),
      describePageSaving(report.page),
    );
  }

  if (report.notes.length > 0) {
    lines.push("", "Worth knowing", ...listFindings(report.notes, ""));
  }
  // The names come from the audited code and from the page. None of them may drive the terminal.
  return lines.join("\n").replace(/[^\P{Cc}\n]|\p{Cf}/gu, " ");
}
