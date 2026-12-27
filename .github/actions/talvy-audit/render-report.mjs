#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const FAIL_ON_VALUES = Object.freeze(["none", "critical", "high", "medium"]);

const SEVERITY_RANK = Object.freeze({
  critical: 3,
  high: 2,
  medium: 1,
  low: 0,
  info: -1,
});

const FAIL_ON_RANK = Object.freeze({
  none: Number.POSITIVE_INFINITY,
  critical: 3,
  high: 2,
  medium: 1,
});

const MAX_FINDINGS_PER_STEP = 5;
const MAX_COMMENT_CHARS = 60_000;
const NOT_JUDGED_NOTE =
  "This is not a low score. The audit did not see enough of the app to give one.";

const COVERAGE_ROWS = Object.freeze([
  ["tables", "Tables"],
  ["entities", "Talvy entities"],
  ["scopes", "Row filters"],
  ["routes", "API routes"],
  ["handlers", "Other handlers"],
]);

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readString(value, fallback = "") {
  return typeof value === "string" ? value : fallback;
}

function readNumberOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function normalizeWorkingDirectory(raw) {
  const cleaned = readString(raw, ".")
    .trim()
    .replaceAll("\\", "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/\/+$/, "");
  return cleaned === "" || cleaned === "." ? "." : cleaned;
}

export function buildCommentMarker(workingDirectory) {
  const normalized = normalizeWorkingDirectory(workingDirectory)
    .replaceAll("--", "-")
    .replaceAll(">", "")
    .replaceAll("<", "");
  return `<!-- talvy-audit-comment:dir=${normalized} -->`;
}

export function parseFailOn(raw) {
  const normalized = readString(raw, "critical").trim().toLowerCase();
  if (!FAIL_ON_VALUES.includes(normalized)) {
    throw new Error(
      `Invalid fail-on value "${raw}". Expected one of: ${FAIL_ON_VALUES.join(", ")}.`,
    );
  }
  return normalized;
}

export function sanitizeInline(text) {
  return readString(text)
    .replace(/[\p{Cc}\p{Cf}]+/gu, " ")
    .replace(/<!--|-->/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function escapeTableCell(text) {
  return sanitizeInline(text).replaceAll("|", "\\|");
}

function formatLocation(location) {
  if (!isRecord(location) || typeof location.file !== "string") {
    return null;
  }
  const file = sanitizeInline(location.file);
  if (file === "") {
    return null;
  }
  return typeof location.line === "number" && Number.isInteger(location.line)
    ? `${file}:${location.line}`
    : file;
}

/**
 * Maps both v0.6 severities (critical/warning/info) and explicit v0.7 severities
 * (critical/high/medium/low/info) onto one ordered scale for fail-on gating.
 */
export function normalizeSeverity(rawSeverity, checkId = "") {
  const value = readString(rawSeverity).trim().toLowerCase();
  if (value === "critical" || value === "high" || value === "medium" || value === "low" || value === "info") {
    return value;
  }
  if (value === "warning") {
    if (checkId.startsWith("exposure-") || checkId.startsWith("isolation-")) {
      return "high";
    }
    return "medium";
  }
  return "medium";
}

function parseCount(raw) {
  if (!isRecord(raw)) {
    return { found: 0, judged: 0 };
  }
  return {
    found: typeof raw.found === "number" && Number.isFinite(raw.found) ? raw.found : 0,
    judged: typeof raw.judged === "number" && Number.isFinite(raw.judged) ? raw.judged : 0,
  };
}

function parseFinding(raw, fallbackCheck = "", fallbackSeverity = "warning") {
  if (!isRecord(raw)) {
    return null;
  }
  const check = readString(raw.check, fallbackCheck);
  const rawSeverity = readString(raw.severity, fallbackSeverity);
  const severity = normalizeSeverity(rawSeverity, check);
  const message = sanitizeInline(raw.message);
  if (message === "") {
    return null;
  }
  return {
    check,
    rawSeverity,
    severity,
    message,
    location: formatLocation(raw.location),
  };
}

export function parseAuditReport(raw) {
  if (!isRecord(raw)) {
    throw new Error("Invalid audit report: expected a JSON object.");
  }

  const rawCoverage = isRecord(raw.coverage) ? raw.coverage : {};
  const coverage = {
    tables: parseCount(rawCoverage.tables),
    entities: parseCount(rawCoverage.entities),
    routes: parseCount(rawCoverage.routes),
    handlers: parseCount(rawCoverage.handlers),
    scopes: parseCount(rawCoverage.scopes),
    packages: Array.isArray(rawCoverage.packages)
      ? rawCoverage.packages.filter((item) => typeof item === "string").map(sanitizeInline)
      : [],
    gaps: Array.isArray(rawCoverage.gaps)
      ? rawCoverage.gaps
          .filter(isRecord)
          .map((gap) => ({
            area: readString(gap.area, "code"),
            blocksTotal: gap.blocksTotal === true,
            message: sanitizeInline(gap.message),
            location: formatLocation(gap.location),
          }))
          .filter((gap) => gap.message !== "")
      : [],
  };

  const categories = Array.isArray(raw.categories)
    ? raw.categories.filter(isRecord).map((category) => ({
        id: readString(category.id),
        title: sanitizeInline(category.title),
        weight: typeof category.weight === "number" ? category.weight : 0,
        verdict: readString(category.verdict, category.score === null ? "notJudged" : "scored"),
        score: readNumberOrNull(category.score),
        checks: Array.isArray(category.checks)
          ? category.checks.filter(isRecord).map((check) => ({
              id: readString(check.id),
              title: sanitizeInline(check.title),
              passed: typeof check.passed === "number" ? check.passed : 0,
              total: typeof check.total === "number" ? check.total : 0,
              notJudged: typeof check.notJudged === "number" ? check.notJudged : 0,
            }))
          : [],
      }))
    : [];

  const steps = Array.isArray(raw.steps)
    ? raw.steps.filter(isRecord).map((step) => {
        const check = readString(step.check);
        const rawSeverity = readString(step.severity, "warning");
        const stepFindings = Array.isArray(step.findings)
          ? step.findings
              .map((finding) => parseFinding(finding, check, rawSeverity))
              .filter((finding) => finding !== null)
          : [];
        const highestSeverity = stepFindings.reduce((best, finding) => {
          return SEVERITY_RANK[finding.severity] > SEVERITY_RANK[best] ? finding.severity : best;
        }, normalizeSeverity(rawSeverity, check));
        return {
          check,
          rawSeverity,
          severity: highestSeverity,
          title: sanitizeInline(step.title),
          points: readNumberOrNull(step.points),
          findings: stepFindings,
        };
      })
    : [];

  const notes = Array.isArray(raw.notes)
    ? raw.notes.map((note) => parseFinding(note, "", "info")).filter((note) => note !== null)
    : [];

  const topLevelFindings =
    steps.length === 0 && Array.isArray(raw.findings)
      ? raw.findings.map((finding) => parseFinding(finding)).filter((finding) => finding !== null)
      : [];

  const findings = [
    ...steps.flatMap((step) =>
      step.findings.length > 0
        ? step.findings
        : [
            {
              check: step.check,
              rawSeverity: step.rawSeverity,
              severity: step.severity,
              message: step.title,
              location: null,
            },
          ],
    ),
    ...topLevelFindings,
  ];

  const project = isRecord(raw.project)
    ? {
        name: sanitizeInline(raw.project.name),
        framework: sanitizeInline(raw.project.framework),
        tables: typeof raw.project.tables === "number" ? raw.project.tables : 0,
        entities: typeof raw.project.entities === "number" ? raw.project.entities : 0,
        routes: typeof raw.project.routes === "number" ? raw.project.routes : 0,
      }
    : null;

  const page = isRecord(raw.page)
    ? {
        url: sanitizeInline(raw.page.url),
        title: sanitizeInline(raw.page.title),
      }
    : null;

  const notJudged = Array.isArray(raw.notJudged)
    ? raw.notJudged.filter((item) => typeof item === "string").map(sanitizeInline).filter(Boolean)
    : [];

  return {
    schemaVersion: typeof raw.schemaVersion === "number" ? raw.schemaVersion : null,
    generatedAt: readString(raw.generatedAt),
    score: readNumberOrNull(raw.score),
    uncappedScore: readNumberOrNull(raw.uncappedScore),
    notJudged,
    coverage,
    categories,
    steps,
    notes,
    findings,
    project,
    page,
  };
}

export function countFindingsBySeverity(findings) {
  const counts = { critical: 0, high: 0, medium: 0, low: 0, info: 0, actionable: 0 };
  for (const finding of findings) {
    if (finding.severity in counts) {
      counts[finding.severity] += 1;
    }
    if (SEVERITY_RANK[finding.severity] >= SEVERITY_RANK.low) {
      counts.actionable += 1;
    }
  }
  return counts;
}

export function determineAuditStatus(report, counts = countFindingsBySeverity(report.findings)) {
  if (report.score === null) {
    return "not-judged";
  }
  if (counts.actionable > 0 || report.steps.length > 0) {
    return "failed";
  }
  return "passed";
}

export function evaluateFailOn(findings, failOnRaw) {
  const failOn = parseFailOn(failOnRaw);
  const counts = countFindingsBySeverity(findings);
  const threshold = FAIL_ON_RANK[failOn];
  const matched = findings.filter((finding) => SEVERITY_RANK[finding.severity] >= threshold);
  const passed = matched.length === 0;
  const reason =
    failOn === "none"
      ? "fail-on is set to none"
      : passed
        ? `0 findings at or above ${failOn}`
        : `${matched.length} finding${matched.length === 1 ? "" : "s"} at or above ${failOn}`;

  return {
    failOn,
    counts,
    matchedCount: matched.length,
    passed,
    exitCode: passed ? 0 : 1,
    reason,
  };
}

function formatCategoryScore(category) {
  if (category.verdict === "scored" && category.score !== null) {
    return `${category.score}/100`;
  }
  if (category.verdict === "notApplicable") {
    return "nothing to check";
  }
  return "not judged";
}

function formatPlural(count, singular, plural = `${singular}s`) {
  return `${count} ${count === 1 ? singular : plural}`;
}

function formatStatusLabel(auditStatus) {
  if (auditStatus === "passed") return "Passed";
  if (auditStatus === "not-judged") return "Not judged";
  return "Action required";
}

function stripStickyMarkers(markdown) {
  return markdown.replace(/<!--\s*talvy-audit-comment:[^>]*-->/g, "").trim();
}

function truncateComment(markdown) {
  if (markdown.length <= MAX_COMMENT_CHARS) {
    return markdown;
  }
  const suffix = "\n\n_Report truncated to fit GitHub's comment size limit. Inspect the workflow JSON artifact for full details._\n";
  return `${markdown.slice(0, MAX_COMMENT_CHARS - suffix.length).trimEnd()}${suffix}`;
}

export function renderMarkdownReport({
  report,
  workingDirectory = ".",
  failOn = "critical",
  cliMarkdown = null,
}) {
  const normalizedDir = normalizeWorkingDirectory(workingDirectory);
  const marker = buildCommentMarker(normalizedDir);
  const evaluation = evaluateFailOn(report.findings, failOn);
  const auditStatus = determineAuditStatus(report, evaluation.counts);
  const { counts } = evaluation;

  const cleanedCliMarkdown = typeof cliMarkdown === "string" ? stripStickyMarkers(cliMarkdown) : "";
  if (cleanedCliMarkdown !== "") {
    const gateLine = `**CI policy:** \`fail-on: ${evaluation.failOn}\` (${evaluation.passed ? "passed" : "failed"}, ${evaluation.reason}).`;
    const body = `${marker}\n${cleanedCliMarkdown}\n\n---\n${gateLine}\n`;
    return {
      marker,
      auditStatus,
      evaluation,
      markdown: truncateComment(body),
    };
  }

  const targetName = report.project?.name || report.page?.url || normalizedDir;
  const scoreDisplay = report.score === null ? "not judged" : `${report.score}/100`;
  const gateDisplay = evaluation.passed ? "gate passed" : "gate failed";

  const lines = [
    marker,
    `## Talvy audit: ${escapeTableCell(targetName)}`,
    "",
    `**Status:** ${formatStatusLabel(auditStatus)} | **Score:** ${scoreDisplay} | **Policy:** \`fail-on: ${evaluation.failOn}\` (${gateDisplay})`,
  ];

  if (report.project !== null) {
    lines.push(
      "",
      `${report.project.framework} app in \`${normalizedDir}\` with ${formatPlural(report.project.tables, "table")}, ${formatPlural(report.project.entities, "Talvy entity", "Talvy entities")}, and ${formatPlural(report.project.routes, "API route")}.`,
    );
  } else if (report.page !== null) {
    lines.push("", `Live page audited: ${report.page.url}`);
  }

  const countParts = [
    `${counts.critical} critical`,
    `${counts.high} high`,
    `${counts.medium} medium`,
  ];
  if (counts.low > 0) {
    countParts.push(`${counts.low} low`);
  }
  lines.push("", `**Findings:** ${countParts.join(", ")}.`);

  if (report.score !== null && report.uncappedScore !== null && report.score < report.uncappedScore) {
    lines.push(
      "",
      `> A critical finding caps the score at ${report.score}/100. Without it, the score would be ${report.uncappedScore}/100.`,
    );
  }

  if (auditStatus === "not-judged") {
    lines.push("", `> ${NOT_JUDGED_NOTE}`);
    if (report.notJudged.length > 0) {
      lines.push("", "### Why this audit was not judged", "");
      for (const reason of report.notJudged) {
        lines.push(`- ${reason}`);
      }
    }
  }

  if (report.categories.length > 0) {
    lines.push("", "| Category | Score | Weight |", "| --- | ---: | ---: |");
    for (const category of report.categories) {
      lines.push(
        `| ${escapeTableCell(category.title)} | ${formatCategoryScore(category)} | ${category.weight} |`,
      );
    }
  }

  if (report.steps.length > 0) {
    lines.push("", "### Findings to address", "");
    for (const step of report.steps) {
      const points = step.points === null ? "" : ` (+${step.points} points)`;
      lines.push(`- **[${step.severity.toUpperCase()}]** ${step.title}${points}`);
      const shown = step.findings.slice(0, MAX_FINDINGS_PER_STEP);
      for (const finding of shown) {
        const loc = finding.location === null ? "" : ` (\`${finding.location}\`)`;
        lines.push(`  - ${finding.message}${loc}`);
      }
      const hidden = step.findings.length - shown.length;
      if (hidden > 0) {
        lines.push(`  - ${hidden} more in the JSON report.`);
      }
    }
  } else if (report.findings.length > 0) {
    lines.push("", "### Findings to address", "");
    for (const finding of report.findings.slice(0, MAX_FINDINGS_PER_STEP * 2)) {
      const loc = finding.location === null ? "" : ` (\`${finding.location}\`)`;
      lines.push(`- **[${finding.severity.toUpperCase()}]** ${finding.message}${loc}`);
    }
  } else if (auditStatus === "passed") {
    lines.push("", "No actionable findings.");
  }

  if (report.coverage.gaps.length > 0) {
    lines.push("", "### Coverage gaps", "");
    for (const gap of report.coverage.gaps) {
      const loc = gap.location === null ? "" : ` (\`${gap.location}\`)`;
      lines.push(`- ${gap.message}${loc}`);
    }
  }

  lines.push(
    "",
    "<details>",
    "<summary>Coverage details</summary>",
    "",
    "| Surface | Found | Judged |",
    "| --- | ---: | ---: |",
  );
  for (const [key, label] of COVERAGE_ROWS) {
    const count = report.coverage[key];
    const judgedDisplay = count.found === 0 ? "-" : String(count.judged);
    lines.push(`| ${label} | ${count.found} | ${judgedDisplay} |`);
  }
  if (report.coverage.packages.length > 0) {
    lines.push("", `Workspace packages read: ${report.coverage.packages.join(", ")}.`);
  }
  lines.push("</details>");

  if (report.notes.length > 0) {
    lines.push("", "<details>", `<summary>Worth knowing (${report.notes.length})</summary>`, "");
    for (const note of report.notes) {
      const loc = note.location === null ? "" : ` (\`${note.location}\`)`;
      lines.push(`- ${note.message}${loc}`);
    }
    lines.push("</details>");
  }

  return {
    marker,
    auditStatus,
    evaluation,
    markdown: truncateComment(`${lines.join("\n")}\n`),
  };
}

export function findStickyComment(comments, marker, author = "github-actions[bot]") {
  if (!Array.isArray(comments)) {
    return null;
  }
  for (const comment of comments) {
    if (isRecord(comment) && comment.user?.login === author && typeof comment.body === "string" && comment.body.startsWith(marker)) {
      return comment;
    }
  }
  return null;
}

export function resolvePullRequestNumber(env = process.env, explicitPrNumber = null) {
  if (explicitPrNumber !== null && explicitPrNumber !== undefined && explicitPrNumber !== "") {
    const parsed = Number(explicitPrNumber);
    if (Number.isInteger(parsed) && parsed > 0) {
      return parsed;
    }
    throw new Error(`Invalid pull request number: "${explicitPrNumber}".`);
  }
  const eventPath = env.GITHUB_EVENT_PATH;
  if (!eventPath || !existsSync(eventPath)) {
    return null;
  }
  try {
    const payload = JSON.parse(readFileSync(eventPath, "utf8"));
    const prNumber =
      payload?.pull_request?.number ??
      (payload?.issue?.pull_request ? payload.issue.number : null);
    return Number.isInteger(prNumber) && prNumber > 0 ? prNumber : null;
  } catch {
    return null;
  }
}

function hasNextLink(linkHeader) {
  return typeof linkHeader === "string" && /<[^>]+>;\s*rel="next"/.test(linkHeader);
}

export async function upsertStickyComment({
  apiUrl = "https://api.github.com",
  repository,
  prNumber,
  author,
  token,
  marker,
  body,
  fetchImpl = fetch,
}) {
  if (!repository || !repository.includes("/")) {
    throw new Error(`Invalid repository "${repository}". Expected "owner/repo".`);
  }
  if (!token) {
    return { action: "skipped-no-token", commentId: null, url: null };
  }
  const baseUrl = apiUrl.replace(/\/+$/, "");
  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": "2022-11-28",
    "Content-Type": "application/json",
    "User-Agent": "talvy-audit-action",
  };

  let existing = null;
  for (let page = 1; page <= 20; page += 1) {
    const listUrl = `${baseUrl}/repos/${repository}/issues/${prNumber}/comments?per_page=100&page=${page}`;
    const response = await fetchImpl(listUrl, { method: "GET", headers });
    if (response.status === 403) {
      return { action: "skipped-forbidden", commentId: null, url: null };
    }
    if (!response.ok) {
      throw new Error(`GitHub API list comments failed (${response.status}): ${await response.text()}`);
    }
    const comments = await response.json();
    existing = findStickyComment(comments, marker, author);
    if (existing !== null) {
      break;
    }
    if (!Array.isArray(comments) || comments.length < 100 || !hasNextLink(response.headers?.get?.("link"))) {
      break;
    }
  }

  if (existing !== null) {
    if (existing.body === body) {
      return { action: "unchanged", commentId: existing.id, url: existing.html_url ?? null };
    }
    const patchUrl = `${baseUrl}/repos/${repository}/issues/comments/${existing.id}`;
    const response = await fetchImpl(patchUrl, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ body }),
    });
    if (response.status === 403) {
      return { action: "skipped-forbidden", commentId: existing.id, url: existing.html_url ?? null };
    }
    if (!response.ok) {
      throw new Error(`GitHub API update comment failed (${response.status}): ${await response.text()}`);
    }
    const updated = await response.json();
    return { action: "updated", commentId: updated.id, url: updated.html_url ?? null };
  }

  const createUrl = `${baseUrl}/repos/${repository}/issues/${prNumber}/comments`;
  const response = await fetchImpl(createUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({ body }),
  });
  if (response.status === 403) {
    return { action: "skipped-forbidden", commentId: null, url: null };
  }
  if (!response.ok) {
    throw new Error(`GitHub API create comment failed (${response.status}): ${await response.text()}`);
  }
  const created = await response.json();
  return { action: "created", commentId: created.id, url: created.html_url ?? null };
}

function parseCliArgs(argv) {
  const options = {
    jsonPath: null,
    markdownPath: null,
    outPath: null,
    workingDirectory: ".",
    failOn: "critical",
    comment: false,
    prNumber: null,
    githubOutput: process.env.GITHUB_OUTPUT ?? null,
    stepSummary: process.env.GITHUB_STEP_SUMMARY ?? null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--comment") {
      options.comment = true;
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined) {
      throw new Error(`Missing value for ${token}.`);
    }
    switch (token) {
      case "--json":
        options.jsonPath = value;
        i += 1;
        break;
      case "--markdown":
        options.markdownPath = value;
        i += 1;
        break;
      case "--out":
        options.outPath = value;
        i += 1;
        break;
      case "--working-directory":
        options.workingDirectory = value;
        i += 1;
        break;
      case "--fail-on":
        options.failOn = value;
        i += 1;
        break;
      case "--pr-number":
        options.prNumber = value;
        i += 1;
        break;
      case "--github-output":
        options.githubOutput = value;
        i += 1;
        break;
      case "--step-summary":
        options.stepSummary = value;
        i += 1;
        break;
      default:
        throw new Error(`Unknown option: ${token}`);
    }
  }

  if (!options.jsonPath) {
    throw new Error("Missing required --json <path> argument.");
  }
  return options;
}

function writeGithubOutput(outputPath, entries) {
  if (!outputPath) {
    return;
  }
  const lines = Object.entries(entries).map(([key, value]) => `${key}=${value}`);
  appendFileSync(outputPath, `${lines.join("\n")}\n`, "utf8");
}

export async function runCli(argv = process.argv.slice(2), env = process.env, fetchImpl = fetch) {
  const options = parseCliArgs(argv);
  const rawJson = JSON.parse(readFileSync(options.jsonPath, "utf8"));
  const report = parseAuditReport(rawJson);
  const cliMarkdown =
    options.markdownPath && existsSync(options.markdownPath)
      ? readFileSync(options.markdownPath, "utf8")
      : null;

  const { marker, auditStatus, evaluation, markdown } = renderMarkdownReport({
    report,
    workingDirectory: options.workingDirectory,
    failOn: options.failOn,
    cliMarkdown,
  });

  if (options.outPath) {
    writeFileSync(options.outPath, markdown, "utf8");
  } else {
    process.stdout.write(markdown);
  }

  if (options.stepSummary) {
    appendFileSync(options.stepSummary, `${markdown}\n`, "utf8");
  }

  let commentAction = "skipped";
  if (options.comment) {
    const prNumber = resolvePullRequestNumber(env, options.prNumber);
    if (prNumber === null) {
      commentAction = "skipped-not-pr";
    } else if (!env.GITHUB_REPOSITORY) {
      commentAction = "skipped-no-repo";
    } else {
      const result = await upsertStickyComment({
        apiUrl: env.GITHUB_API_URL || "https://api.github.com",
        repository: env.GITHUB_REPOSITORY,
        prNumber,
        author: env.COMMENT_AUTHOR,
        token: env.GITHUB_TOKEN || "",
        marker,
        body: markdown,
        fetchImpl,
      });
      commentAction = result.action;
      if (result.action === "skipped-forbidden") {
        process.stderr.write(
          "::warning::Could not post PR comment (HTTP 403). Grant pull-requests: write permission to enable sticky comments.\n",
        );
      }
    }
  }

  writeGithubOutput(options.githubOutput, {
    score: report.score === null ? "not-judged" : String(report.score),
    status: auditStatus,
    "critical-count": String(evaluation.counts.critical),
    "high-count": String(evaluation.counts.high),
    "medium-count": String(evaluation.counts.medium),
    "gate-passed": String(evaluation.passed),
    "comment-action": commentAction,
  });

  if (!evaluation.passed) {
    process.stderr.write(`Talvy audit failed policy fail-on=${evaluation.failOn}: ${evaluation.reason}.\n`);
  }

  return evaluation.exitCode;
}

function isDirectExecution() {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  return import.meta.url === pathToFileURL(resolve(entry)).href;
}

if (isDirectExecution()) {
  runCli()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}
