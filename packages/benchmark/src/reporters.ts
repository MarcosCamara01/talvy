import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BenchmarkReport, RunnerSummary } from "./types.js";

export interface WriteBenchmarkArtifactsOptions {
  readonly outDir: string;
  readonly jsonFileName?: string;
  readonly htmlFileName?: string;
}

export interface BenchmarkArtifactPaths {
  readonly jsonPath: string;
  readonly htmlPath: string;
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatNumber(value: number, decimals = 0): string {
  return value.toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

function formatUsd(value: number): string {
  if (value === 0) {
    return "$0.0000";
  }
  if (value < 0.01) {
    return `$${value.toFixed(6)}`;
  }
  return `$${value.toFixed(4)}`;
}

function formatPct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function formatDeltaPct(current: number, baseline: number): string {
  if (baseline === 0) {
    return current === 0 ? "0.0%" : "n/a";
  }
  const delta = ((current - baseline) / baseline) * 100;
  const sign = delta > 0 ? "+" : "";
  return `${sign}${delta.toFixed(1)}%`;
}

function renderAsciiTable(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
): string {
  const widths = headers.map((header, columnIndex) => {
    let maxWidth = header.length;
    for (const row of rows) {
      const cell = row[columnIndex] ?? "";
      if (cell.length > maxWidth) {
        maxWidth = cell.length;
      }
    }
    return maxWidth;
  });

  const formatRow = (cells: readonly string[], rightAlignNumbers: boolean): string =>
    `| ${cells
      .map((cell, index) => {
        const width = widths[index] ?? cell.length;
        return rightAlignNumbers && index > 0
          ? cell.padStart(width)
          : cell.padEnd(width);
      })
      .join(" | ")} |`;

  const separator = `+-${widths.map((width) => "-".repeat(width)).join("-+-")}-+`;

  return [
    separator,
    formatRow(headers, false),
    separator,
    ...rows.map((row) => formatRow(row, true)),
    separator,
  ].join("\n");
}

export function formatTerminalTable(report: BenchmarkReport): string {
  const lines: string[] = [];
  lines.push(`Talvy Benchmark: ${report.name}`);
  lines.push(
    `Provider: ${report.providerKind} (${report.model}) | Repetitions: ${report.repetitions} | Generated: ${report.generatedAt}`,
  );
  lines.push("");

  const headers = ["Metric", ...report.summaries.map((summary) => summary.runner)];
  const metricRows: (readonly string[])[] = [
    [
      "Uncached input tokens (median)",
      ...report.summaries.map((s) => formatNumber(s.medianUncachedInputTokens)),
    ],
    [
      "Cached input tokens (median)",
      ...report.summaries.map((s) => formatNumber(s.medianCachedInputTokens)),
    ],
    [
      "Output tokens (median)",
      ...report.summaries.map((s) => formatNumber(s.medianOutputTokens)),
    ],
    [
      "Total tokens (median)",
      ...report.summaries.map((s) => formatNumber(s.medianTotalTokens)),
    ],
    [
      "Tool calls (median)",
      ...report.summaries.map((s) => formatNumber(s.medianToolCalls, 1)),
    ],
    [
      "Median latency (ms)",
      ...report.summaries.map((s) => formatNumber(s.medianLatencyMs, 1)),
    ],
    [
      "p95 latency (ms)",
      ...report.summaries.map((s) => formatNumber(s.p95LatencyMs, 1)),
    ],
    [
      "Estimated USD cost (total)",
      ...report.summaries.map((s) => formatUsd(s.totalCostUsd)),
    ],
    [
      "Success rate",
      ...report.summaries.map(
        (s) => `${formatPct(s.successRate)} (${s.passedRuns}/${s.totalRuns})`,
      ),
    ],
    [
      "Failed / errored runs",
      ...report.summaries.map((s) => `${s.failedRuns} (${s.erroredRuns} err)`),
    ],
    ["Wrong writes", ...report.summaries.map((s) => String(s.wrongWrites))],
  ];

  lines.push(renderAsciiTable(headers, metricRows));

  const talvy = report.summaries.find((summary) => summary.runner === "talvy");
  const browser = report.summaries.find((summary) => summary.runner === "browser");

  if (talvy !== undefined && browser !== undefined) {
    lines.push("");
    lines.push("Talvy vs Browser Delta:");
    lines.push(
      `  Tokens (median total): ${formatDeltaPct(talvy.medianTotalTokens, browser.medianTotalTokens)}`,
    );
    lines.push(
      `  Uncached input tokens: ${formatDeltaPct(talvy.medianUncachedInputTokens, browser.medianUncachedInputTokens)}`,
    );
    lines.push(
      `  Tool calls (median):   ${formatDeltaPct(talvy.medianToolCalls, browser.medianToolCalls)}`,
    );
    lines.push(
      `  Latency (median ms):   ${formatDeltaPct(talvy.medianLatencyMs, browser.medianLatencyMs)}`,
    );
    lines.push(
      `  Estimated USD cost:    ${formatDeltaPct(talvy.totalCostUsd, browser.totalCostUsd)}`,
    );
  }

  const failedRuns = report.runs.filter((run) => !run.passed);
  if (failedRuns.length > 0) {
    lines.push("");
    lines.push("Failed Runs:");
    for (const run of failedRuns) {
      const detail = run.error ?? run.reason ?? "verification failed";
      lines.push(
        `  - [${run.runner}] ${run.taskId} (rep ${run.repetition}): ${detail}`,
      );
    }
  }

  lines.push("");
  if (report.regression.passed) {
    lines.push("Regression check: PASS");
  } else {
    lines.push("Regression check: FAIL");
    for (const violation of report.regression.violations) {
      lines.push(`  - [${violation.runner}/${violation.metric}] ${violation.message}`);
    }
  }

  return lines.join("\n");
}

export function formatBenchmarkJson(report: BenchmarkReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

function renderBarChart(
  title: string,
  unit: string,
  summaries: readonly RunnerSummary[],
  selector: (summary: RunnerSummary) => number,
  decimals = 0,
): string {
  const values = summaries.map((summary) => selector(summary));
  const maxValue = Math.max(...values, 1);

  const bars = summaries
    .map((summary) => {
      const value = selector(summary);
      const widthPct = Math.max(2, Math.min(100, (value / maxValue) * 100));
      const colorClass =
        summary.runner === "talvy"
          ? "bar-talvy"
          : summary.runner === "browser"
            ? "bar-browser"
            : "bar-baseline";
      return `
        <div class="bar-row">
          <div class="bar-label">${escapeHtml(summary.runner)}</div>
          <div class="bar-track">
            <div class="bar-fill ${colorClass}" style="width: ${widthPct.toFixed(1)}%"></div>
          </div>
          <div class="bar-value">${escapeHtml(formatNumber(value, decimals))}${escapeHtml(unit)}</div>
        </div>`;
    })
    .join("");

  return `
    <div class="chart-card">
      <h3>${escapeHtml(title)}</h3>
      ${bars}
    </div>`;
}

export function formatBenchmarkHtml(report: BenchmarkReport): string {
  const primary =
    report.summaries.find((summary) => summary.runner === "talvy") ??
    report.summaries[0];

  const totalCostAll = report.summaries.reduce(
    (sum, summary) => sum + summary.totalCostUsd,
    0,
  );
  const totalWrongWrites = report.summaries.reduce(
    (sum, summary) => sum + summary.wrongWrites,
    0,
  );

  const summaryRows = report.summaries
    .map(
      (summary) => `
      <tr>
        <td><strong>${escapeHtml(summary.runner)}</strong></td>
        <td class="num">${escapeHtml(formatNumber(summary.medianUncachedInputTokens))}</td>
        <td class="num">${escapeHtml(formatNumber(summary.medianCachedInputTokens))}</td>
        <td class="num">${escapeHtml(formatNumber(summary.medianOutputTokens))}</td>
        <td class="num">${escapeHtml(formatNumber(summary.medianTotalTokens))}</td>
        <td class="num">${escapeHtml(formatNumber(summary.medianToolCalls, 1))}</td>
        <td class="num">${escapeHtml(formatNumber(summary.medianLatencyMs, 1))} ms</td>
        <td class="num">${escapeHtml(formatNumber(summary.p95LatencyMs, 1))} ms</td>
        <td class="num">${escapeHtml(formatUsd(summary.totalCostUsd))}</td>
        <td class="num">${escapeHtml(formatPct(summary.successRate))} (${summary.passedRuns}/${summary.totalRuns})</td>
        <td class="num">${summary.failedRuns} (${summary.erroredRuns} err)</td>
        <td class="num">${summary.wrongWrites}</td>
      </tr>`,
    )
    .join("");

  const taskRows = report.runs
    .map(
      (run) => `
      <tr>
        <td>${escapeHtml(run.taskId)}</td>
        <td>${escapeHtml(run.runner)}</td>
        <td class="num">${run.repetition}</td>
        <td><span class="badge ${run.passed ? "badge-pass" : "badge-fail"}">${run.passed ? "PASS" : "FAIL"}</span></td>
        <td class="num">${run.wrongWrite ? "Yes" : "No"}</td>
        <td class="num">${run.toolCallCount}</td>
        <td class="num">${escapeHtml(formatNumber(run.totalTokens))}</td>
        <td class="num">${escapeHtml(formatNumber(run.durationMs, 1))} ms</td>
        <td class="num">${escapeHtml(formatUsd(run.costUsd))}</td>
        <td>${escapeHtml(run.error ?? run.reason ?? run.answer)}</td>
      </tr>`,
    )
    .join("");

  const violationBlock = report.regression.passed
    ? `<p class="status-pass">All regression thresholds passed.</p>`
    : `<ul class="violations">${report.regression.violations
        .map(
          (violation) =>
            `<li><strong>${escapeHtml(violation.runner)} / ${escapeHtml(violation.metric)}</strong>: ${escapeHtml(violation.message)}</li>`,
        )
        .join("")}</ul>`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(report.name)} - Talvy Benchmark Report</title>
  <style>
    :root {
      color-scheme: light;
      --bg: #f8fafc;
      --card: #ffffff;
      --border: #e2e8f0;
      --text: #0f172a;
      --muted: #475569;
      --talvy: #0f766e;
      --browser: #4f46e5;
      --baseline: #d97706;
      --pass-bg: #dcfce7;
      --pass-fg: #166534;
      --fail-bg: #fee2e2;
      --fail-fg: #991b1b;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 32px 24px 64px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
    }
    .container { max-width: 1120px; margin: 0 auto; }
    header { margin-bottom: 24px; }
    h1 { margin: 0 0 6px; font-size: 26px; }
    h2 { margin: 28px 0 12px; font-size: 18px; }
    h3 { margin: 0 0 12px; font-size: 14px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
    .meta { color: var(--muted); font-size: 14px; }
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
      gap: 12px;
      margin-bottom: 24px;
    }
    .kpi-card, .chart-card, .panel {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 16px;
    }
    .kpi-label { font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
    .kpi-value { font-size: 22px; font-weight: 700; margin-top: 6px; }
    .charts-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
      gap: 16px;
      margin-bottom: 24px;
    }
    .bar-row {
      display: grid;
      grid-template-columns: 96px 1fr 84px;
      align-items: center;
      gap: 10px;
      margin-bottom: 10px;
    }
    .bar-label { font-size: 13px; font-weight: 600; }
    .bar-track {
      height: 12px;
      background: #e2e8f0;
      border-radius: 999px;
      overflow: hidden;
    }
    .bar-fill { height: 100%; border-radius: 999px; }
    .bar-talvy { background: var(--talvy); }
    .bar-browser { background: var(--browser); }
    .bar-baseline { background: var(--baseline); }
    .bar-value { font-size: 13px; text-align: right; font-variant-numeric: tabular-nums; }
    .table-wrap { overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td {
      padding: 10px 12px;
      border-bottom: 1px solid var(--border);
      text-align: left;
      vertical-align: top;
    }
    th { background: #f1f5f9; font-weight: 600; white-space: nowrap; }
    td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
    .badge {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 700;
    }
    .badge-pass { background: var(--pass-bg); color: var(--pass-fg); }
    .badge-fail { background: var(--fail-bg); color: var(--fail-fg); }
    .status-pass { color: var(--pass-fg); margin: 0; font-weight: 600; }
    .violations { color: var(--fail-fg); margin: 0; padding-left: 18px; }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <h1>${escapeHtml(report.name)}</h1>
      <div class="meta">
        Provider: <strong>${escapeHtml(report.providerKind)}</strong> (${escapeHtml(report.model)})
        &middot; Repetitions: <strong>${report.repetitions}</strong>
        &middot; Generated: <strong>${escapeHtml(report.generatedAt)}</strong>
      </div>
    </header>

    <section class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label">Primary Success Rate (${escapeHtml(primary?.runner ?? "n/a")})</div>
        <div class="kpi-value">${escapeHtml(formatPct(primary?.successRate ?? 0))}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Primary Median Latency</div>
        <div class="kpi-value">${escapeHtml(formatNumber(primary?.medianLatencyMs ?? 0, 1))} ms</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Primary Median Tokens</div>
        <div class="kpi-value">${escapeHtml(formatNumber(primary?.medianTotalTokens ?? 0))}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Total Estimated Cost</div>
        <div class="kpi-value">${escapeHtml(formatUsd(totalCostAll))}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Total Wrong Writes</div>
        <div class="kpi-value">${totalWrongWrites}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">Regression Status</div>
        <div class="kpi-value">${report.regression.passed ? "PASS" : "FAIL"}</div>
      </div>
    </section>

    <section class="charts-grid">
      ${renderBarChart("Median Total Tokens", "", report.summaries, (s) => s.medianTotalTokens, 0)}
      ${renderBarChart("Median Latency", " ms", report.summaries, (s) => s.medianLatencyMs, 1)}
      ${renderBarChart("Median Tool Calls", "", report.summaries, (s) => s.medianToolCalls, 1)}
    </section>

    <section class="panel">
      <h2>Regression Check</h2>
      ${violationBlock}
    </section>

    <section class="panel" style="margin-top: 20px;">
      <h2>Runner Comparison</h2>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Runner</th>
              <th class="num">Uncached In</th>
              <th class="num">Cached In</th>
              <th class="num">Output</th>
              <th class="num">Total Tokens</th>
              <th class="num">Tool Calls</th>
              <th class="num">Median Latency</th>
              <th class="num">p95 Latency</th>
              <th class="num">Est. Cost</th>
              <th class="num">Success Rate</th>
              <th class="num">Failed (Err)</th>
              <th class="num">Wrong Writes</th>
            </tr>
          </thead>
          <tbody>${summaryRows}</tbody>
        </table>
      </div>
    </section>

    <section class="panel" style="margin-top: 20px;">
      <h2>Per-Task Runs</h2>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Task</th>
              <th>Runner</th>
              <th class="num">Rep</th>
              <th>Status</th>
              <th class="num">Wrong Write</th>
              <th class="num">Tool Calls</th>
              <th class="num">Tokens</th>
              <th class="num">Latency</th>
              <th class="num">Cost</th>
              <th>Details</th>
            </tr>
          </thead>
          <tbody>${taskRows}</tbody>
        </table>
      </div>
    </section>
  </div>
</body>
</html>
`;
}

export async function writeBenchmarkArtifacts(
  report: BenchmarkReport,
  options: WriteBenchmarkArtifactsOptions,
): Promise<BenchmarkArtifactPaths> {
  const jsonFileName = options.jsonFileName ?? "talvy-benchmark.json";
  const htmlFileName = options.htmlFileName ?? "talvy-benchmark.html";

  await mkdir(options.outDir, { recursive: true });

  const jsonPath = join(options.outDir, jsonFileName);
  const htmlPath = join(options.outDir, htmlFileName);

  await Promise.all([
    writeFile(jsonPath, formatBenchmarkJson(report), "utf8"),
    writeFile(htmlPath, formatBenchmarkHtml(report), "utf8"),
  ]);

  return { jsonPath, htmlPath };
}
