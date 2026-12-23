import { createBrowserToolkit } from "./browser-runner.js";
import { createMcpToolkit } from "./mcp-runner.js";
import { BENCHMARK_SYSTEM_PROMPT, describeProviderModel, executeProviderTurn } from "./providers.js";
import { writeBenchmarkArtifacts } from "./reporters.js";
import { evaluateRegressions, summarizeRunnerRuns } from "./stats.js";
import type {
  BenchmarkConfig,
  BenchmarkMcpTarget,
  BenchmarkReport,
  BenchmarkRunnerKind,
  BenchmarkTask,
  BenchmarkToolkit,
  BenchmarkVerifyResult,
  ProviderExecutionResult,
  TaskRunRecord,
} from "./types.js";

const DEFAULT_REPETITIONS = 3;
const DEFAULT_MAX_STEPS = 12;

export interface RunBenchmarkOptions {
  readonly outDir?: string;
  readonly failOnRegression?: boolean;
  /** Called after every run, for example to show progress. */
  readonly onRun?: (run: TaskRunRecord, progress: { readonly done: number; readonly total: number }) => void;
}

export class BenchmarkRegressionError extends Error {
  readonly report: BenchmarkReport;

  constructor(report: BenchmarkReport) {
    const details = report.regression.violations
      .map((violation) => `- [${violation.runner}/${violation.metric}] ${violation.message}`)
      .join("\n");
    super(`Benchmark regression check failed:\n${details}`);
    this.name = "BenchmarkRegressionError";
    this.report = report;
  }
}

function resolveTalvyMcpTarget(config: BenchmarkConfig): BenchmarkMcpTarget | undefined {
  if (config.talvyMcp !== undefined) {
    return config.talvyMcp;
  }
  if (config.mcpUrl !== undefined) {
    return {
      transport: "http",
      url: config.mcpUrl,
      ...(config.mcpHeaders !== undefined ? { headers: config.mcpHeaders } : {}),
    };
  }
  return undefined;
}

function resolveRunners(config: BenchmarkConfig): readonly BenchmarkRunnerKind[] {
  if (config.runners !== undefined) {
    return config.runners;
  }
  const inferred: BenchmarkRunnerKind[] = [];
  if (config.appUrl !== undefined) {
    inferred.push("browser");
  }
  if (config.baselineMcp !== undefined) {
    inferred.push("baseline-mcp");
  }
  if (resolveTalvyMcpTarget(config) !== undefined) {
    inferred.push("talvy");
  }
  return inferred;
}

function resolveMcpTargetForRunner(
  config: BenchmarkConfig,
  runner: BenchmarkRunnerKind,
): BenchmarkMcpTarget | undefined {
  switch (runner) {
    case "talvy":
      return resolveTalvyMcpTarget(config);
    case "baseline-mcp":
      return config.baselineMcp;
    case "browser":
      return undefined;
    default: {
      const _exhaustive: never = runner;
      return _exhaustive;
    }
  }
}

export function defineBenchmark(config: BenchmarkConfig): BenchmarkConfig {
  if (config.tasks.length === 0) {
    throw new Error("Benchmark configuration must include at least one task.");
  }

  const seenTaskIds = new Set<string>();
  for (const task of config.tasks) {
    if (task.id.trim().length === 0) {
      throw new Error("Benchmark task id must be a non-empty string.");
    }
    if (seenTaskIds.has(task.id)) {
      throw new Error(`Duplicate benchmark task id: ${task.id}`);
    }
    seenTaskIds.add(task.id);
  }

  if (
    config.repetitions !== undefined &&
    (!Number.isInteger(config.repetitions) || config.repetitions < 1)
  ) {
    throw new Error("Benchmark repetitions must be a positive integer.");
  }

  if (
    config.maxSteps !== undefined &&
    (!Number.isInteger(config.maxSteps) || config.maxSteps < 1)
  ) {
    throw new Error("Benchmark maxSteps must be a positive integer.");
  }

  const runners = resolveRunners(config);
  if (runners.length === 0) {
    throw new Error(
      "Benchmark configuration must configure at least one runner target (appUrl, mcpUrl/talvyMcp, or baselineMcp).",
    );
  }

  const seenRunners = new Set<BenchmarkRunnerKind>();
  for (const runner of runners) {
    if (seenRunners.has(runner)) {
      throw new Error(`Duplicate benchmark runner: ${runner}`);
    }
    seenRunners.add(runner);

    switch (runner) {
      case "browser":
        if (config.appUrl === undefined || config.appUrl.trim().length === 0) {
          throw new Error("Runner 'browser' requires 'appUrl' to be configured.");
        }
        break;
      case "talvy":
        if (resolveTalvyMcpTarget(config) === undefined) {
          throw new Error(
            "Runner 'talvy' requires 'talvyMcp' or 'mcpUrl' to be configured.",
          );
        }
        break;
      case "baseline-mcp":
        if (config.baselineMcp === undefined) {
          throw new Error(
            "Runner 'baseline-mcp' requires 'baselineMcp' to be configured.",
          );
        }
        break;
      default: {
        const _exhaustive: never = runner;
        return _exhaustive;
      }
    }
  }

  return config;
}

function createNoopToolkit(): BenchmarkToolkit {
  return {
    tools: {},
    callTool: async (name) => {
      throw new Error(`No toolkit available for tool '${name}' under claude-cli runner.`);
    },
    getToolCalls: () => [],
    close: async () => undefined,
  };
}

function readCookieHeader(config: BenchmarkConfig): string | undefined {
  return config.mcpHeaders?.["cookie"] ?? config.mcpHeaders?.["Cookie"];
}

async function openToolkitForRunner(
  config: BenchmarkConfig,
  runner: BenchmarkRunnerKind,
): Promise<BenchmarkToolkit> {
  if (config.provider.kind === "claude-cli") {
    return createNoopToolkit();
  }

  switch (runner) {
    case "browser": {
      if (config.appUrl === undefined) {
        throw new Error("Runner 'browser' requires 'appUrl' to be configured.");
      }
      const cookieHeader = readCookieHeader(config);
      return createBrowserToolkit({
        appUrl: config.appUrl,
        ...(cookieHeader !== undefined ? { cookieHeader } : {}),
      });
    }
    case "talvy": {
      const target = resolveTalvyMcpTarget(config);
      if (target === undefined) {
        throw new Error(
          "Runner 'talvy' requires 'talvyMcp' or 'mcpUrl' to be configured.",
        );
      }
      return createMcpToolkit(target);
    }
    case "baseline-mcp": {
      if (config.baselineMcp === undefined) {
        throw new Error(
          "Runner 'baseline-mcp' requires 'baselineMcp' to be configured.",
        );
      }
      return createMcpToolkit(config.baselineMcp);
    }
    default: {
      const _exhaustive: never = runner;
      return _exhaustive;
    }
  }
}

function toMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The record of a run that `reset` or a missing server kept from starting. The model was never asked. */
function recordFailedStart(
  runner: BenchmarkRunnerKind,
  task: BenchmarkTask,
  repetition: number,
  error: unknown,
): TaskRunRecord {
  const message = `The run could not start: ${toMessage(error)}`;
  return {
    taskId: task.id,
    runner,
    repetition,
    passed: false,
    wrongWrite: false,
    reason: message,
    error: message,
    answer: "",
    uncachedInputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    durationMs: 0,
    toolCallCount: 0,
    toolCalls: [],
  };
}

/** One attempt at one task. It gets its own browser page or MCP connection, with the headers that `reset` left. */
async function runTask(
  config: BenchmarkConfig,
  runner: BenchmarkRunnerKind,
  task: BenchmarkTask,
  repetition: number,
  maxSteps: number,
): Promise<TaskRunRecord> {
  await config.reset?.({ taskId: task.id, runner, repetition });
  const toolkit = await openToolkitForRunner(config, runner);
  try {
    const mcpTarget = resolveMcpTargetForRunner(config, runner);
    const cookieHeader = readCookieHeader(config);
    let turn: ProviderExecutionResult;

    const startedAt = performance.now();
    try {
      turn = await executeProviderTurn({
        provider: config.provider,
        runner,
        task,
        toolkit,
        maxSteps,
        ...(config.appUrl !== undefined ? { appUrl: config.appUrl } : {}),
        ...(cookieHeader !== undefined ? { cookieHeader } : {}),
        ...(mcpTarget !== undefined ? { mcpTarget } : {}),
      });
    } catch (error) {
      turn = {
        answer: "",
        uncachedInputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        error: toMessage(error),
      };
    }
    const durationMs = performance.now() - startedAt;
    const { toolCalls = toolkit.getToolCalls(), error: turnError, ...measured } = turn;

    let error = turnError;
    let verdict: BenchmarkVerifyResult;
    try {
      const state = await config.getState?.();
      const raw = await task.verify({
        taskId: task.id,
        runner,
        answer: turn.answer,
        toolCalls,
        ...(state !== undefined ? { state } : {}),
      });
      verdict = typeof raw === "boolean" ? { passed: raw } : raw;
    } catch (verifyError) {
      const message = toMessage(verifyError);
      error = turnError === undefined ? message : `${turnError} (and the result could not be checked: ${message})`;
      verdict = { passed: false };
    }

    // A run that broke off can still have changed something, so its writes count too.
    const reason = error ?? verdict.reason;
    return {
      taskId: task.id,
      runner,
      repetition,
      passed: error === undefined && verdict.passed,
      wrongWrite: verdict.wrongWrite ?? false,
      ...(reason !== undefined ? { reason } : {}),
      ...(error !== undefined ? { error } : {}),
      ...measured,
      totalTokens: turn.uncachedInputTokens + turn.cachedInputTokens + turn.outputTokens,
      durationMs,
      toolCallCount: toolCalls.length,
      toolCalls,
    };
  } finally {
    await toolkit.close();
  }
}

export async function runBenchmark(
  config: BenchmarkConfig,
  options?: RunBenchmarkOptions,
): Promise<BenchmarkReport> {
  defineBenchmark(config);

  const runners = resolveRunners(config);
  const repetitions = config.repetitions ?? DEFAULT_REPETITIONS;
  const maxSteps = config.maxSteps ?? DEFAULT_MAX_STEPS;
  const plannedRuns = repetitions * config.tasks.length * runners.length;
  const runs: TaskRunRecord[] = [];

  const describeRuns = (): BenchmarkReport => {
    const report: Omit<BenchmarkReport, "regression"> = {
      name: config.name ?? "Talvy Benchmark",
      generatedAt: new Date().toISOString(),
      repetitions,
      plannedRuns,
      providerKind: config.provider.kind,
      model: describeProviderModel(config.provider),
      setup: {
        systemPrompt: BENCHMARK_SYSTEM_PROMPT,
        maxSteps,
        tasks: config.tasks.map(({ id, prompt }) => ({ id, prompt })),
      },
      runners,
      summaries: runners.map((runner) => summarizeRunnerRuns(runner, runs)),
      runs: [...runs],
    };
    return { ...report, regression: evaluateRegressions(report, config.thresholds) };
  };
  let report = describeRuns();

  for (let repetition = 1; repetition <= repetitions; repetition += 1) {
    for (const [taskIndex, task] of config.tasks.entries()) {
      // The runners take turns and swap places, so a slow minute of the API or a warm cache does not favor one of them.
      const first = (repetition - 1 + taskIndex) % runners.length;
      for (const runner of [...runners.slice(first), ...runners.slice(0, first)]) {
        let run: TaskRunRecord;
        try {
          run = await runTask(config, runner, task, repetition, maxSteps);
        } catch (error) {
          // Before the first run nothing has been spent, so a wrong address should stop the benchmark right here.
          if (runs.length === 0) {
            throw error;
          }
          run = recordFailedStart(runner, task, repetition, error);
        }
        runs.push(run);
        report = describeRuns();
        if (options?.outDir !== undefined) {
          await writeBenchmarkArtifacts(report, { outDir: options.outDir });
        }
        options?.onRun?.(run, { done: runs.length, total: plannedRuns });
      }
    }
  }

  if (options?.failOnRegression === true && !report.regression.passed) {
    throw new BenchmarkRegressionError(report);
  }

  return report;
}
