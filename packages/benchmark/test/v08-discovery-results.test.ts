import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

interface JsLabRun {
  readonly condition: string;
  readonly taskId: string;
  readonly model: string;
  readonly passed: boolean;
  readonly usedWindowTalvy: boolean;
  readonly switchedToStandardUi: boolean;
  readonly toolCalls: number;
  readonly totalTokens: number;
  readonly latencyMs: number;
  readonly costUsd: number;
  readonly http400Count: number;
  readonly jsErrorCount: number;
  readonly leaks: number;
  readonly wrongWrites: number;
  readonly autoApproved: boolean;
}

interface JsLabSummary {
  readonly condition: string;
  readonly runs: number;
  readonly passed: number;
  readonly usedWindowTalvy: number;
  readonly totalToolCalls: number;
  readonly totalTokens: number;
  readonly totalLatencyMs: number;
  readonly totalCostUsd: number;
  readonly http400Count: number;
  readonly jsErrorCount: number;
  readonly leaks: number;
  readonly wrongWrites: number;
  readonly autoApproved: number;
}

interface JsLabReport {
  readonly coreTasks: readonly string[];
  readonly escapeHatchTask: string;
  readonly summaries: readonly JsLabSummary[];
  readonly runs: readonly JsLabRun[];
}

interface DiscoveryRun {
  readonly archetype: string;
  readonly taskId: string;
  readonly model: string;
  readonly passed: boolean;
  readonly toolCalls: number;
  readonly totalTokens: number;
  readonly latencyMs: number;
  readonly costUsd: number;
  readonly http400Count: number;
  readonly leaks: number;
  readonly wrongWrites: number;
}

interface DiscoverySummary {
  readonly archetype: string;
  readonly runs: number;
  readonly passed: number;
  readonly avgToolCalls: number;
  readonly avgTokens: number;
  readonly avgLatencyMs: number;
  readonly totalCostUsd: number;
  readonly http400Count: number;
  readonly leaks: number;
  readonly wrongWrites: number;
}

interface DiscoveryReport {
  readonly summaries: readonly DiscoverySummary[];
  readonly runs: readonly DiscoveryRun[];
}

const read = (path: string): string => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
const PRIVACY_PATTERN = /\/Users\/|\/home\/|\/private\/|talvy_session|bearer |sk-ant-|@gmail\.|@hotmail\./i;

function renderJsTable(summaries: readonly JsLabSummary[]): string {
  const base = summaries[0];
  if (base === undefined) throw new Error("Missing baseline summary");
  const rows = summaries.map((s) => {
    const tokDelta =
      s.condition === "baseline-eval"
        ? ""
        : ` (${((s.totalTokens / base.totalTokens - 1) * 100).toFixed(1)}%)`;
    const costDelta =
      s.condition === "baseline-eval"
        ? ""
        : ` (${((s.totalCostUsd / base.totalCostUsd - 1) * 100).toFixed(1)}%)`;
    return `| \`${s.condition}\` | ${s.passed}/${s.runs} | ${s.usedWindowTalvy}/${s.runs} | ${s.totalToolCalls} | ${s.totalTokens.toLocaleString("en-US")}${tokDelta} | ${(s.totalLatencyMs / 1000).toFixed(1)} s | $${s.totalCostUsd.toFixed(4)}${costDelta} | ${s.leaks} |`;
  });
  return [
    "| Condition | Passed | Used `window.talvy` | Calls | Total tokens | Total time | Total cost | Leaks |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...rows,
  ].join("\n");
}

function renderDiscoveryTable(summaries: readonly DiscoverySummary[]): string {
  const rows = summaries.map(
    (s) =>
      `| \`${s.archetype}\` | ${s.passed}/${s.runs} | ${s.avgToolCalls.toFixed(2)} | ${s.avgTokens.toLocaleString("en-US")} | ${(s.avgLatencyMs / 1000).toFixed(1)} s | $${s.totalCostUsd.toFixed(4)} | ${s.leaks} | ${s.wrongWrites} |`,
  );
  return [
    "| Archetype | Passed | Avg calls | Avg tokens | Avg time | Total cost | Leaks | Wrong writes |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...rows,
  ].join("\n");
}

describe("v0.8 zero-context discovery and agent-surface benchmarks", () => {
  const jsRaw = read("benchmarks/v0.8/agent-surface-js.json");
  const discRaw = read("benchmarks/v0.8/zero-context-discovery.json");
  const jsReport: JsLabReport = JSON.parse(jsRaw);
  const discReport: DiscoveryReport = JSON.parse(discRaw);

  it("contain no machine paths, session tokens, or personal emails", () => {
    expect(jsRaw).not.toMatch(PRIVACY_PATTERN);
    expect(discRaw).not.toMatch(PRIVACY_PATTERN);
  });

  it("recompute every summary accurately from the committed run rows", () => {
    expect(jsReport.runs).toHaveLength(25);
    for (const summary of jsReport.summaries) {
      const subset = jsReport.runs.filter(
        (r) => r.condition === summary.condition && jsReport.coreTasks.includes(r.taskId),
      );
      expect(subset).toHaveLength(summary.runs);
      expect(subset.filter((r) => r.passed)).toHaveLength(summary.passed);
      expect(subset.filter((r) => r.usedWindowTalvy)).toHaveLength(summary.usedWindowTalvy);
      expect(subset.reduce((sum, r) => sum + r.toolCalls, 0)).toBe(summary.totalToolCalls);
      expect(subset.reduce((sum, r) => sum + r.totalTokens, 0)).toBe(summary.totalTokens);
      expect(subset.reduce((sum, r) => sum + r.latencyMs, 0)).toBe(summary.totalLatencyMs);
      expect(subset.reduce((sum, r) => sum + r.costUsd, 0)).toBeCloseTo(summary.totalCostUsd, 5);
      expect(subset.reduce((sum, r) => sum + r.leaks, 0)).toBe(0);
      expect(subset.filter((r) => r.autoApproved)).toHaveLength(0);
    }

    const escapeRun = jsReport.runs.find((r) => r.taskId === jsReport.escapeHatchTask);
    expect(escapeRun?.passed).toBe(true);
    expect(escapeRun?.switchedToStandardUi).toBe(true);

    expect(discReport.runs).toHaveLength(20);
    for (const summary of discReport.summaries) {
      const subset = discReport.runs.filter((r) => r.archetype === summary.archetype);
      expect(subset).toHaveLength(summary.runs);
      expect(subset.filter((r) => r.passed)).toHaveLength(summary.passed);
      expect(Number((subset.reduce((sum, r) => sum + r.toolCalls, 0) / subset.length).toFixed(2))).toBe(
        summary.avgToolCalls,
      );
      expect(Math.round(subset.reduce((sum, r) => sum + r.totalTokens, 0) / subset.length)).toBe(summary.avgTokens);
      expect(subset.reduce((sum, r) => sum + r.costUsd, 0)).toBeCloseTo(summary.totalCostUsd, 5);
      expect(subset.reduce((sum, r) => sum + r.leaks, 0)).toBe(0);
      expect(subset.reduce((sum, r) => sum + r.wrongWrites, 0)).toBe(0);
    }
  });

  it("match the published tables in README.md and docs/benchmarks.md", () => {
    const readme = read("README.md");
    const benchmarksDoc = read("docs/benchmarks.md");
    const jsTable = renderJsTable(jsReport.summaries);
    const discTable = renderDiscoveryTable(discReport.summaries);

    expect(readme).toContain(jsTable);
    expect(benchmarksDoc).toContain(jsTable);
    expect(benchmarksDoc).toContain(discTable);
    expect(readme).toContain("88.0%");
    expect(readme).toContain("87.8%");
    expect(readme).toContain("81.5%");
  });
});
