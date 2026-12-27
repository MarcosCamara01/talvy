import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  median,
  summarizeRunnerRuns,
  type BenchmarkReport,
  type ModelRequestUsage,
  type RunnerSummary,
} from "../src/index.js";
import { PRIVATE_PATTERN } from "../heldout-freight/graders.mjs";
import { planRuns } from "../heldout-freight/run.mjs";

const FROZEN_COMMIT = "db4b87756288e93e534432605f03e616048495b6";
const RUNNERS = ["browser", "baseline-mcp", "talvy"] as const;
const TOKEN_KINDS = ["plain", "written", "cached", "output"] as const;
type PerKind = Readonly<Record<(typeof TOKEN_KINDS)[number], number>>;

/** USD per million tokens. A cache write lasts one hour here. */
const MODELS = [
  {
    model: "Opus",
    file: "heldout-freight-opus",
    modelId: "claude-opus-5-6",
    prices: { plain: 4, written: 8, cached: 0.2, output: 20 },
    jsonSha256: "35374ff3b088cc85dba4df558676ecdaede730f73c0cf7e4341856c0e19e46b8",
    htmlSha256: "7fe0c5ed68e22d7629d6f87c2eaff7ddff1bdb6c2728fe0d65d38437cbd5d6a8",
    failures: [],
  },
  {
    model: "Sonnet",
    file: "heldout-freight-sonnet",
    modelId: "claude-sonnet-5-6",
    prices: { plain: 2, written: 4, cached: 0.1, output: 10 },
    jsonSha256: "c670e4ece9dedbef8dc945647169222da0d42ebb28abf03bdb95be0c200bff4d",
    htmlSha256: "2f9359fa98444d5a8a47a3b39f09fc7b1d20dca23f64c338bd49cb301160afd5",
    failures: ["move-appointment baseline-mcp 1", "move-appointment baseline-mcp 2", "move-appointment baseline-mcp 3"],
  },
  {
    model: "Haiku",
    file: "heldout-freight-haiku",
    modelId: "claude-haiku-5-5",
    prices: { plain: 0.1, written: 0.2, cached: 0.01, output: 0.5 },
    jsonSha256: "de4d5fb43ab282a16196d89f8cf29d1f6294f69ba1e941cb0fd0561f7fd0f92f",
    htmlSha256: "059c9b17771aff5b9d02ceb4be348d1964a0d20a018bf2b1526aabaf26c7c46b",
    failures: ["pay-claim baseline-mcp 1", "tender-confirmed talvy 3"],
  },
];

type Runs = BenchmarkReport["runs"];
type FreightReport = BenchmarkReport & {
  readonly frozenCommit: string;
  readonly interruptions: readonly { readonly error: string }[];
};

const read = (path: string): string => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
const readReport = (file: string): FreightReport => JSON.parse(read(`benchmarks/${file}.json`));
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
const whole = (value: number): string => Math.round(value).toLocaleString("en-US");
const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;
const mean = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0) / values.length;

function sumOf(requests: readonly ModelRequestUsage[]): PerKind {
  const sum = (key: keyof ModelRequestUsage): number => requests.reduce((total, request) => total + request[key], 0);
  const written = sum("cacheWriteTokens");
  return {
    plain: sum("uncachedInputTokens") - written,
    written,
    cached: sum("cachedInputTokens"),
    output: sum("outputTokens"),
  };
}

const costOf = (tokens: PerKind, prices: PerKind): number =>
  TOKEN_KINDS.reduce((total, kind) => total + tokens[kind] * prices[kind], 0) / 1e6;

function costWithoutCaching(runs: Runs, prices: PerKind): number {
  const { plain, written, cached, output } = sumOf(runs.flatMap((run) => run.requests ?? []));
  return costOf({ plain: plain + written + cached, written: 0, cached: 0, output }, prices);
}

function renderTable(report: BenchmarkReport, prices: PerKind): string {
  const rows: readonly (readonly [label: string, cell: (summary: RunnerSummary, runs: Runs) => string])[] = [
    ["Success rate", (s) => `${Number((s.successRate * 100).toFixed(1))}% (${s.passedRuns} of ${s.totalRuns})`],
    ["Wrong writes", (s) => String(s.wrongWrites)],
    ["Leaks", (_, runs) => String(runs.filter((run) => run.reason?.startsWith("Leak")).length)],
    ["Failed tool calls", (_, runs) => String(runs.flatMap((run) => run.toolCalls).filter((call) => call.isError).length)],
    ["Total tokens, median", (s) => whole(s.medianTotalTokens)],
    ["Total tokens, mean", (_, runs) => whole(mean(runs.map((run) => run.totalTokens)))],
    ["Tool calls, median", (s) => String(s.medianToolCalls)],
    ["Time, median", (s) => seconds(s.medianLatencyMs)],
    ["Time, 95th percentile", (s) => seconds(s.p95LatencyMs)],
    ["Cost of all runs", (s) => `$${s.totalCostUsd.toFixed(4)}`],
    ["Cost without prompt caching", (_, runs) => `$${costWithoutCaching(runs, prices).toFixed(4)}`],
  ];
  return [
    "| | Browser | Hand-written MCP | Talvy MCP |",
    "| --- | ---: | ---: | ---: |",
    ...rows.map(([label, cell]) => {
      const cells = report.summaries.map((summary) =>
        cell(summary, report.runs.filter((run) => run.runner === summary.runner)),
      );
      return `| ${label} | ${cells.join(" | ")} |`;
    }),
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

/** Every request in the order it was sent. */
function renderRequestsCsv(): string {
  const rows = MODELS.flatMap(({ file, modelId, prices }) =>
    readReport(file).runs.flatMap(({ taskId, runner, repetition, requests = [] }, run) =>
      requests.map((request, index) => {
        const tokens = sumOf([request]);
        return [
          ...[modelId, run + 1, taskId, runner, repetition, index + 1],
          ...TOKEN_KINDS.map((kind) => tokens[kind]),
          costOf(tokens, prices).toFixed(8),
        ];
      }),
    ),
  );
  const header = ["model", "run", "task", "runner", "repetition", "request"];
  const tokens = ["plain_input_tokens", "cache_write_tokens", "cache_read_tokens", "output_tokens"];
  return `${[[...header, ...tokens, "cost_usd"], ...rows].map((row) => row.join(",")).join("\n")}\n`;
}

describe.each(MODELS)("the freight desk results of Claude $model", (expected) => {
  const { model, file, modelId, prices } = expected;
  const rawJson = read(`benchmarks/${file}.json`);
  const rawHtml = read(`benchmarks/${file}.html`);
  const report = readReport(file);

  it("are the files that the runs wrote", () => {
    expect([sha256(rawJson), sha256(rawHtml)]).toEqual([expected.jsonSha256, expected.htmlSha256]);
    expect(report.frozenCommit).toBe(FROZEN_COMMIT);
    expect(new Set(report.runs.map((run) => run.modelId))).toEqual(new Set([modelId]));
    expect(report.interruptions.map(({ error }) => error)).toEqual([expect.stringContaining("5-hour limit")]);
  });

  it("hold every run once, in the planned order, with summaries that follow from the runs", () => {
    expect(report.runs.map((run) => `${run.repetition} ${run.taskId} ${run.runner}`)).toEqual(
      planRuns(3).map(({ repetition, task, runner }) => `${repetition} ${task.id} ${runner}`),
    );
    expect(report.summaries).toEqual(
      RUNNERS.map((runner) => summarizeRunnerRuns(runner, report.runs.filter((run) => run.runner === runner))),
    );
  });

  it("follow from the single requests and the list prices", () => {
    for (const { requests = [], ...run } of report.runs) {
      const tokens = sumOf(requests);
      expect([run.uncachedInputTokens, run.cachedInputTokens, run.outputTokens]).toEqual([
        tokens.plain + tokens.written,
        tokens.cached,
        tokens.output,
      ]);
      expect(run.costUsd).toBeCloseTo(costOf(tokens, prices), 8);
    }
  });

  it("have the failures that the README explains, and no wrong write or leak", () => {
    const failed = report.runs.filter((run) => !run.passed);
    expect(failed.map((run) => `${run.taskId} ${run.runner} ${run.repetition}`)).toEqual(expected.failures);
    for (const run of report.runs) {
      expect(run.wrongWrite).toBe(false);
      for (const text of [run.answer, ...run.toolCalls.map((call) => call.result)]) {
        expect(text).not.toMatch(PRIVATE_PATTERN);
      }
    }
  });

  it("are the numbers in docs/benchmarks.md", () => {
    const benchmarks = read("docs/benchmarks.md");
    expect(benchmarks).toContain(renderTable(report, prices));
    expect(benchmarks).toContain(renderTaskRows(model, report));
  });

  it("give away nothing about the machine or the sessions they ran on", () => {
    for (const text of [rawJson, rawHtml]) {
      expect(text).not.toMatch(
        /\/Users\/|\/home\/|\/private\/|talvy_session|freight_session|bearer |sk-ant-|\w@[\w-]+\.\w/i,
      );
    }
  });
});

it("the CSV file lists every request of the three models with its tokens and its cost", async () => {
  await expect(renderRequestsCsv()).toMatchFileSnapshot("../../../benchmarks/heldout-freight-requests.csv");
});
