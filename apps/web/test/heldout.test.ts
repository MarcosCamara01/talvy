import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { median, summarizeRunnerRuns, type BenchmarkReport, type RunnerSummary } from "@talvy/benchmark";
import { describe, expect, it } from "vitest";

/** USD per million input and output tokens, without the prompt cache. */
const MODELS = [
  { model: "Claude Sonnet 5.6", short: "Sonnet", file: "heldout-desk-sonnet", prices: { input: 2, output: 10 } },
  { model: "Claude Haiku 5.5", short: "Haiku", file: "heldout-desk-haiku", prices: { input: 0.1, output: 0.5 } },
];

const read = (path: string): string => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
const readReport = (file: string): BenchmarkReport => JSON.parse(read(`benchmarks/${file}.json`));

const runsOf = ({ runs }: BenchmarkReport, runner: string) => runs.filter((run) => run.runner === runner);
const failedCalls = (report: BenchmarkReport, runner: string): number =>
  runsOf(report, runner).flatMap((run) => run.toolCalls.filter((call) => call.isError)).length;
const uncachedCost = (report: BenchmarkReport, runner: string, prices: { input: number; output: number }): number =>
  runsOf(report, runner).reduce(
    (sum, run) =>
      sum +
      ((run.uncachedInputTokens + run.cachedInputTokens) * prices.input + run.outputTokens * prices.output) / 1e6,
    0,
  );

const whole = (value: number): string => Math.round(value).toLocaleString("en-US");
const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;
const dollars = (usd: number): string => `$${usd.toFixed(4)}`;

/** The rows of a README table, with one column for each runner. */
function renderRows(report: BenchmarkReport, prices: { input: number; output: number }): string {
  const rows: readonly (readonly [string, (s: RunnerSummary) => string])[] = [
    ["Success rate", (s) => `${(s.successRate * 100).toFixed(1).replace(".0", "")}% (${s.passedRuns} of ${s.totalRuns})`],
    ["Wrong writes", (s) => String(s.wrongWrites)],
    ["Failed tool calls", (s) => String(failedCalls(report, s.runner))],
    ["Total tokens, median", (s) => whole(s.medianTotalTokens)],
    ["Tool calls, median", (s) => String(s.medianToolCalls)],
    ["Time, median", (s) => seconds(s.medianLatencyMs)],
    ["Time, 95th percentile", (s) => seconds(s.p95LatencyMs)],
    ["Cost of all runs", (s) => dollars(s.totalCostUsd)],
    ["Cost without prompt caching", (s) => dollars(uncachedCost(report, s.runner, prices))],
  ];
  return rows.map(([label, cell]) => `| ${label} | ${report.summaries.map(cell).join(" | ")} |`).join("\n");
}

describe("the held-out benchmark", () => {
  it("is on the website with the numbers of the published runs", async () => {
    const summary = MODELS.map(({ model, file }) => {
      const report = readReport(file);
      return {
        model,
        runners: report.summaries.map((s) => ({
          runner: s.runner,
          passed: s.passedRuns,
          runs: s.totalRuns,
          tokens: Math.round(s.medianTotalTokens),
          milliseconds: Math.round(s.medianLatencyMs),
          costUsd: Number(s.totalCostUsd.toFixed(4)),
          failedCalls: failedCalls(report, s.runner),
        })),
      };
    });
    await expect(`${JSON.stringify(summary, null, 2)}\n`).toMatchFileSnapshot("../src/heldout/heldout.json");
  });

  it.each(MODELS)("is in the README with the numbers of the $short runs", ({ short, file, prices }) => {
    const report = readReport(file);
    const tasks = report.setup.tasks
      .map(({ id }) => {
        const cells = report.runners.map((runner) => {
          const same = runsOf(report, runner).filter((run) => run.taskId === id);
          return `${whole(median(same.map((run) => run.totalTokens)))} in ${seconds(median(same.map((run) => run.durationMs)))}`;
        });
        return `| ${short}, \`${id}\` | ${cells.join(" | ")} |`;
      })
      .join("\n");

    const readme = read("README.md");
    expect(readme).toContain(renderRows(report, prices));
    expect(readme).toContain(tasks);
  });
});

describe("the run after the fixes", () => {
  const raw = read("benchmarks/heldout-desk-haiku-rerun-6e4eac8.json");
  const report: BenchmarkReport = JSON.parse(raw);
  const [handWritten, talvy] = report.summaries;
  if (handWritten === undefined || talvy === undefined) throw new Error("The run has two runners.");

  it("is the original file, with the frozen tasks and every run once", () => {
    expect(createHash("sha256").update(raw).digest("hex")).toBe(
      "9d114b5a32682457466a9210cb7dc0cfadf979c68178d2b15898db7eaf55ea89",
    );
    expect(raw).not.toMatch(/\/Users\/|\/home\/|\/private\/|talvy_session|heldout_session|bearer |sk-ant-|\w@[\w-]+\.\w/i);
    expect(report.setup).toEqual(readReport("heldout-desk-haiku").setup);
    expect(report.runners).toEqual(["baseline-mcp", "talvy"]);
    expect(new Set(report.runs.map((run) => `${run.repetition} ${run.taskId} ${run.runner}`)).size).toBe(48);
    expect(report.runs).toHaveLength(48);
    expect(report.summaries).toEqual(report.runners.map((runner) => summarizeRunnerRuns(runner, runsOf(report, runner))));
  });

  it("is in the README and on the website with its own numbers", () => {
    const change = (key: "medianTotalTokens" | "medianLatencyMs" | "totalCostUsd"): string =>
      `${Math.abs((talvy[key] / handWritten[key] - 1) * 100).toFixed(1)}%`;
    const readme = read("README.md");
    expect(readme).toContain(renderRows(report, { input: 0.1, output: 0.5 }));
    expect(readme).toContain(`It took ${change("medianLatencyMs")} longer and cost ${change("totalCostUsd")} more. It used ${change("medianTotalTokens")} fewer tokens`);
    const page = read("apps/web/src/sections/Heldout.tsx");
    expect(page).toContain(`used ${change("medianTotalTokens")} fewer tokens than the other server. It still took ${change("medianLatencyMs")} longer and cost ${change("totalCostUsd")} more.`);
  });
});
