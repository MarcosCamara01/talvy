import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  median,
  summarizeRunnerRuns,
  type BenchmarkReport,
  type ModelRequestUsage,
  type RunnerSummary,
} from "../src/index.js";

const RUNNERS = ["browser", "baseline-mcp", "talvy"] as const;
const LABELS: Readonly<Record<string, string>> = { browser: "browser", "baseline-mcp": "hand-written", talvy: "Talvy" };

/** USD per million tokens. A cache write lasts one hour here: https://platform.claude.com/docs/en/about-claude/pricing */
const MODELS = [
  { model: "Sonnet", file: "store-200-sonnet", modelId: "claude-sonnet-5-6", input: 2, write: 4, cached: 0.1, output: 10 },
  { model: "Haiku", file: "store-200-haiku", modelId: "claude-haiku-5-5", input: 0.1, write: 0.2, cached: 0.01, output: 0.5 },
];

const read = (path: string): string => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");

const whole = (value: number): string => Math.round(value).toLocaleString("en-US");
const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;

const ROWS: readonly (readonly [label: string, cell: (summary: RunnerSummary) => string])[] = [
  ["Success rate", (s) => `${Math.round(s.successRate * 100)}% (${s.passedRuns} of ${s.totalRuns})`],
  ["Wrong writes", (s) => String(s.wrongWrites)],
  ["Uncached input tokens, median", (s) => whole(s.medianUncachedInputTokens)],
  ["Total tokens, median", (s) => whole(s.medianTotalTokens)],
  ["Tool calls, median", (s) => String(s.medianToolCalls)],
  ["Time, median", (s) => seconds(s.medianLatencyMs)],
  ["Time, 95th percentile", (s) => seconds(s.p95LatencyMs)],
  ["Cost of all runs", (s) => `$${s.totalCostUsd.toFixed(4)}`],
];

function renderTable(summaries: readonly RunnerSummary[]): string {
  return [
    "| | Browser | Hand-written MCP | Talvy MCP |",
    "| --- | ---: | ---: | ---: |",
    ...ROWS.map(([label, cell]) => `| ${label} | ${summaries.map(cell).join(" | ")} |`),
  ].join("\n");
}

function renderTaskRows(model: string, { runs, runners, setup }: BenchmarkReport): string {
  const rows = setup.tasks.map(({ id }) => {
    const cells = runners.map((runner) => {
      const same = runs.filter((run) => run.taskId === id && run.runner === runner);
      const tokens = median(same.map((run) => run.totalTokens));
      return `${whole(tokens)} in ${seconds(median(same.map((run) => run.durationMs)))}`;
    });
    return `| ${model}, \`${id}\` | ${cells.join(" | ")} |`;
  });
  return rows.join("\n");
}

function sumOf(requests: readonly ModelRequestUsage[]): Record<"plain" | "written" | "cached" | "output", number> {
  const sum = (key: keyof ModelRequestUsage): number => requests.reduce((total, request) => total + request[key], 0);
  const written = sum("cacheWriteTokens");
  return {
    plain: sum("uncachedInputTokens") - written,
    written,
    cached: sum("cachedInputTokens"),
    output: sum("outputTokens"),
  };
}

function renderRequestRows(model: string, { runs, runners }: BenchmarkReport): string {
  const rows = runners.map((runner) => {
    const same = runs.filter((run) => run.runner === runner);
    const requests = same.flatMap((run) => run.requests ?? []);
    const { plain, written, cached, output } = sumOf(requests);
    const costUsd = same.reduce((total, run) => total + run.costUsd, 0) / requests.length;
    const tokens = [plain, written, cached, output].map((sum) => whole(sum / requests.length));
    return `| ${model}, ${LABELS[runner]} | ${requests.length} | ${tokens.join(" | ")} | $${costUsd.toFixed(5)} |`;
  });
  return rows.join("\n");
}

describe.each(MODELS)("the published results of Claude $model", ({ model, file, modelId, ...usd }) => {
  const raw = read(`benchmarks/${file}.json`);
  const report: BenchmarkReport = JSON.parse(raw);

  it("hold every run once, with summaries that follow from the runs", () => {
    const expected = [1, 2, 3].flatMap((repetition) =>
      report.setup.tasks.flatMap(({ id }) => RUNNERS.map((runner) => `${repetition} ${id} ${runner}`)),
    );
    expect(expected).toHaveLength(36);
    expect(report.plannedRuns).toBe(36);
    expect(report.runs.map((run) => `${run.repetition} ${run.taskId} ${run.runner}`).toSorted()).toEqual(expected.toSorted());
    expect(new Set(report.runs.map((run) => run.modelId))).toEqual(new Set([modelId]));
    expect(report.summaries).toEqual(
      RUNNERS.map((runner) => summarizeRunnerRuns(runner, report.runs.filter((run) => run.runner === runner))),
    );
  });

  it("follow from the single requests and the list prices", () => {
    for (const { requests = [], ...run } of report.runs) {
      const { plain, written, cached, output } = sumOf(requests);
      expect([run.uncachedInputTokens, run.cachedInputTokens, run.outputTokens]).toEqual([plain + written, cached, output]);
      expect(run.costUsd * 1e6).toBeCloseTo(
        plain * usd.input + written * usd.write + cached * usd.cached + output * usd.output,
        2,
      );
    }
  });

  it("are the numbers in the README", () => {
    const readme = read("README.md");
    expect(readme).toContain(renderTable(report.summaries));
    expect(readme).toContain(renderTaskRows(model, report));
    expect(readme).toContain(renderRequestRows(model, report));
  });

  it("give away nothing about the machine or the sessions they ran on", () => {
    for (const text of [raw, read(`benchmarks/${file}.html`)]) {
      expect(text).not.toMatch(/\/Users\/|\/home\/|\/private\/|talvy_session|bearer |sk-ant-|\w@[\w-]+\.\w/i);
    }
  });
});
