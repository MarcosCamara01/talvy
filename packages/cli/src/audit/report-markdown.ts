import { formatCategoryScore, formatLocation } from "./report-text.js";
import type { AuditReport } from "./types.js";

function escapeMarkdown(value: string) {
  return value.replace(/[\r\n\u2028\u2029]+/g, " ").replace(/[\\`*_[\]<>|#@!&~:]/g, (char) => `&#${char.charCodeAt(0)};`);
}

export function formatAuditMarkdown(report: AuditReport): string {
  const surfaceParts: string[] = [];
  if (report.coverage.staticPages !== undefined && report.coverage.staticPages.found > 0) {
    surfaceParts.push(`${report.coverage.staticPages.found} static page${report.coverage.staticPages.found === 1 ? "" : "s"}`);
  }
  if (report.coverage.clientActions !== undefined && report.coverage.clientActions.found > 0) {
    surfaceParts.push(`${report.coverage.clientActions.found} client action${report.coverage.clientActions.found === 1 ? "" : "s"}`);
  }
  const lines = [
    "## Talvy audit",
    "",
    report.score === null ? "No score" : `**${report.score}/100**`,
    ...(surfaceParts.length > 0 ? [`_Audited: ${surfaceParts.join(", ")}_`] : []),
    ...report.notJudged.map((message) => "- " + escapeMarkdown(message)),
    "",
    "| Category | Score |",
    "| --- | ---: |",
    ...report.categories.map((row) => `| ${escapeMarkdown(row.title)} | ${formatCategoryScore(row)} |`),
  ];
  for (const step of report.steps) {
    lines.push("", `### ${escapeMarkdown(step.title)} (${step.severity})`, "");
    for (const { message, location } of step.findings) {
      lines.push("- " + escapeMarkdown(location ? formatLocation(location) + " " + message : message));
    }
  }
  if (report.notes.length) lines.push("", "### Notes", "", ...report.notes.map(({ message }) => "- " + escapeMarkdown(message)));
  return lines.join("\n");
}
