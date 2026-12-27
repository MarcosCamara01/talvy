import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { median, summarizeRunnerRuns, type BenchmarkReport, type RunnerSummary } from "@talvy/benchmark";
import { describe, expect, it } from "vitest";

/** USD per million input and output tokens, without the prompt cache. */
const DESK_MODELS = [
  { model: "Claude Sonnet 5.6", short: "Sonnet", file: "heldout-desk-sonnet", prices: { input: 2, output: 10 } },
  { model: "Claude Haiku 5.5", short: "Haiku", file: "heldout-desk-haiku", prices: { input: 0.1, output: 0.5 } },
];

const FREIGHT_MODELS = [
  { id: "opus", model: "Claude Opus 5.6", short: "Opus 5.6", file: "heldout-freight-opus", prices: { input: 4, output: 20 } },
  { id: "sonnet", model: "Claude Sonnet 5.6", short: "Sonnet 5.6", file: "heldout-freight-sonnet", prices: { input: 2, output: 10 } },
  { id: "haiku", model: "Claude Haiku 5.5", short: "Haiku 5.5", file: "heldout-freight-haiku", prices: { input: 0.1, output: 0.5 } },
];

const FREIGHT_V07_MODELS = [
  { id: "opus", model: "Claude Opus 5.6", short: "Opus 5.6", file: "v0.7/heldout-freight-opus", prices: { input: 4, output: 20 } },
  { id: "sonnet", model: "Claude Sonnet 5.6", short: "Sonnet 5.6", file: "v0.7/heldout-freight-sonnet", prices: { input: 2, output: 10 } },
  { id: "haiku", model: "Claude Haiku 5.5", short: "Haiku 5.5", file: "v0.7/heldout-freight-haiku", prices: { input: 0.1, output: 0.5 } },
];

const SCALE_MODELS = [
  { id: "sonnet", model: "Claude Sonnet 5.6", file: "scale-15-sonnet", prices: { input: 2, output: 10 } },
  { id: "haiku", model: "Claude Haiku 5.5", file: "scale-15-haiku", prices: { input: 0.1, output: 0.5 } },
];

interface ReportWithMeta extends BenchmarkReport {
  readonly toolDefinitions?: Readonly<Record<string, { readonly toolCount: number; readonly totalChars: number }>>;
}

const read = (path: string): string => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
const readReport = (file: string): ReportWithMeta => JSON.parse(read(`benchmarks/${file}.json`));

const runsOf = ({ runs }: BenchmarkReport, runner: string) => runs.filter((run) => run.runner === runner);
const failedCalls = (report: BenchmarkReport, runner: string): number =>
  runsOf(report, runner).flatMap((run) => run.toolCalls.filter((call) => call.isError)).length;
const leaksOf = (report: BenchmarkReport, runner: string): number =>
  runsOf(report, runner).reduce((sum, run) => sum + ((run as { readonly leaks?: number }).leaks ?? 0), 0);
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

describe("the held-out freight and scale-15 benchmarks", () => {
  it("matches the published freight and scale-15 benchmark JSON on the website", async () => {
    const summarizeFreight = (models: typeof FREIGHT_MODELS) =>
      models.map(({ id, model, short, file, prices }) => {
        const report = readReport(file);
        return {
          id,
          model,
          short,
          totalRuns: report.runs.length,
          runners: report.summaries.map((s) => ({
            runner: s.runner,
            passed: s.passedRuns,
            runs: s.totalRuns,
            wrongWrites: s.wrongWrites,
            leaks: leaksOf(report, s.runner),
            tokens: Math.round(s.medianTotalTokens),
            toolCalls: s.medianToolCalls,
            milliseconds: Math.round(s.medianLatencyMs),
            p95Milliseconds: Math.round(s.p95LatencyMs),
            costUsd: Number(s.totalCostUsd.toFixed(6)),
            uncachedCostUsd: Number(uncachedCost(report, s.runner, prices).toFixed(6)),
            failedCalls: failedCalls(report, s.runner),
          })),
        };
      });

    const freight = summarizeFreight(FREIGHT_MODELS);
    const freightV07 = summarizeFreight(FREIGHT_V07_MODELS);

    const scale15 = SCALE_MODELS.map(({ id, model, file, prices }) => {
      const report = readReport(file);
      return {
        id,
        model,
        totalRuns: report.runs.length,
        runners: report.summaries.map((s) => {
          const defs = report.toolDefinitions?.[s.runner];
          if (!defs) throw new Error(`Missing toolDefinitions for ${s.runner} in ${file}`);
          return {
            runner: s.runner,
            toolCount: defs.toolCount,
            definitionChars: defs.totalChars,
            passed: s.passedRuns,
            runs: s.totalRuns,
            wrongWrites: s.wrongWrites,
            tokens: Math.round(s.medianTotalTokens),
            toolCalls: s.medianToolCalls,
            milliseconds: Math.round(s.medianLatencyMs),
            costUsd: Number(s.totalCostUsd.toFixed(4)),
            uncachedCostUsd: Number(uncachedCost(report, s.runner, prices).toFixed(4)),
            failedCalls: failedCalls(report, s.runner),
          };
        }),
      };
    });

    await expect(`${JSON.stringify({ freight, freightV07, scale15 }, null, 2)}\n`).toMatchFileSnapshot("../src/heldout/benchmarks.json");
  });

  it("discloses both v0.6 gaps and verified v0.7 rerun results honestly in Heldout.tsx", () => {
    const page = read("apps/web/src/sections/Heldout.tsx");
    expect(page).toContain("65.0% more than hand-written MCP on Opus");
    expect(page).toContain("68.8% more on Sonnet");
    expect(page).toContain("89.5% more on Haiku");
    expect(page).toContain("Opus -0.1%, Sonnet +10.4%, Haiku +56.2%");
    expect(page).toContain("3 vs 40 tools");
  });
});

describe("the held-out support desk benchmark", () => {
  it("matches the published support-desk snapshot", async () => {
    const summary = DESK_MODELS.map(({ model, file }) => {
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

  it.each(DESK_MODELS)("is in the README with the numbers of the $short runs", ({ short, file, prices }) => {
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

    const benchmarks = read("docs/benchmarks.md");
    expect(benchmarks).toContain(renderRows(report, prices));
    expect(benchmarks).toContain(tasks);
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

  it("is in the README with its own numbers", () => {
    const change = (key: "medianTotalTokens" | "medianLatencyMs" | "totalCostUsd"): string =>
      `${Math.abs((talvy[key] / handWritten[key] - 1) * 100).toFixed(1)}%`;
    const benchmarks = read("docs/benchmarks.md");
    expect(benchmarks).toContain(renderRows(report, { input: 0.1, output: 0.5 }));
    expect(benchmarks).toContain(`It took ${change("medianLatencyMs")} longer and cost ${change("totalCostUsd")} more. It used ${change("medianTotalTokens")} fewer tokens`);
  });
});

it("distinguishes the historical scale sample and the blind freight baseline from the rerun", () => {
  const page = read("apps/web/src/sections/Heldout.tsx");
  expect(page).not.toContain("Above 8 entities");
  expect(page).not.toContain("held-out runs");
  expect(page).toContain("v0.5");
  expect(read("docs/migrating-from-custom-mcp.md")).toContain("v0.5");
  expect(read("docs/launch-notes.md")).toContain("v0.5");
});
