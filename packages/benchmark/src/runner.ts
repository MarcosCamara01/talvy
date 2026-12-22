import { createBrowserToolkit } from "./browser-runner.js";
import { createMcpToolkit } from "./mcp-runner.js";
import { describeProviderModel, executeProviderTurn } from "./providers.js";
import { writeBenchmarkArtifacts } from "./reporters.js";
import { evaluateRegressions, summarizeRunnerRuns } from "./stats.js";
import type {
  BenchmarkConfig,
  BenchmarkMcpTarget,
  BenchmarkReport,
  BenchmarkRunnerKind,
  BenchmarkToolkit,
  BenchmarkVerifyResult,
  TaskRunRecord,
} from "./types.js";

const DEFAULT_REPETITIONS = 3;
const DEFAULT_MAX_STEPS = 12;

export interface RunBenchmarkOptions {
  readonly outDir?: string;
  readonly failOnRegression?: boolean;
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
    clearToolCalls: () => undefined,
    close: async () => undefined,
  };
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
      const cookieHeader = config.mcpHeaders?.["cookie"] ?? config.mcpHeaders?.["Cookie"];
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

function normalizeVerifyResult(
  raw: BenchmarkVerifyResult | boolean,
): BenchmarkVerifyResult {
  if (typeof raw === "boolean") {
    return { passed: raw };
  }
  return raw;
}

export async function runBenchmark(
  config: BenchmarkConfig,
  options?: RunBenchmarkOptions,
): Promise<BenchmarkReport> {
  defineBenchmark(config);

  const runners = resolveRunners(config);
  const repetitions = config.repetitions ?? DEFAULT_REPETITIONS;
  const maxSteps = config.maxSteps ?? DEFAULT_MAX_STEPS;
  const runs: TaskRunRecord[] = [];

  for (const runner of runners) {
    const mcpTarget = resolveMcpTargetForRunner(config, runner);
    const toolkit = await openToolkitForRunner(config, runner);

    try {
      for (let repetition = 1; repetition <= repetitions; repetition += 1) {
        for (const task of config.tasks) {
          if (config.reset !== undefined) {
            await config.reset({ taskId: task.id, runner, repetition });
          }
          if (toolkit.resetPage !== undefined) {
            await toolkit.resetPage();
          }
          toolkit.clearToolCalls();

          const startedAt = performance.now();
          let answer = "";
          let uncachedInputTokens = 0;
          let cachedInputTokens = 0;
          let outputTokens = 0;
          let costUsd = 0;
          let executionError: string | undefined;
          let providerToolCalls: readonly import("./types.js").BenchmarkToolCallLog[] | undefined;

          const cookieHeader =
            config.mcpHeaders?.["cookie"] ?? config.mcpHeaders?.["Cookie"];

          try {
            const turn = await executeProviderTurn({
              provider: config.provider,
              runner,
              task,
              toolkit,
              maxSteps,
              ...(config.appUrl !== undefined ? { appUrl: config.appUrl } : {}),
              ...(cookieHeader !== undefined ? { cookieHeader } : {}),
              ...(mcpTarget !== undefined ? { mcpTarget } : {}),
            });
            answer = turn.answer;
            uncachedInputTokens = turn.uncachedInputTokens;
            cachedInputTokens = turn.cachedInputTokens;
            outputTokens = turn.outputTokens;
            costUsd = turn.costUsd;
            providerToolCalls = turn.toolCalls;
            if (turn.error !== undefined) {
              executionError = turn.error;
            }
          } catch (error) {
            executionError = error instanceof Error ? error.message : String(error);
          }

          const durationMs = performance.now() - startedAt;
          const toolCalls = providerToolCalls ?? toolkit.getToolCalls();

          let verifyResult: BenchmarkVerifyResult;
          if (executionError !== undefined) {
            verifyResult = { passed: false, reason: executionError };
          } else {
            try {
              const state =
                config.getState !== undefined ? await config.getState() : undefined;
              const rawVerify = await task.verify({
                taskId: task.id,
                runner,
                answer,
                toolCalls,
                ...(state !== undefined ? { state } : {}),
              });
              verifyResult = normalizeVerifyResult(rawVerify);
            } catch (verifyError) {
              const verifyMessage =
                verifyError instanceof Error ? verifyError.message : String(verifyError);
              executionError = verifyMessage;
              verifyResult = { passed: false, reason: verifyMessage };
            }
          }

          runs.push({
            taskId: task.id,
            runner,
            repetition,
            passed: verifyResult.passed,
            wrongWrite: verifyResult.wrongWrite ?? false,
            ...(verifyResult.reason !== undefined
              ? { reason: verifyResult.reason }
              : {}),
            ...(executionError !== undefined ? { error: executionError } : {}),
            answer,
            durationMs,
            toolCalls,
            toolCallCount: toolCalls.length,
            uncachedInputTokens,
            cachedInputTokens,
            outputTokens,
            totalTokens: uncachedInputTokens + cachedInputTokens + outputTokens,
            costUsd,
          });
        }
      }
    } finally {
      await toolkit.close();
    }
  }

  const summaries = runners.map((runner) => summarizeRunnerRuns(runner, runs));

  const partialReport: Omit<BenchmarkReport, "regression"> = {
    name: config.name ?? "Talvy Benchmark",
    generatedAt: new Date().toISOString(),
    repetitions,
    providerKind: config.provider.kind,
    model: describeProviderModel(config.provider),
    runners,
    summaries,
    runs,
  };

  const regression = evaluateRegressions(partialReport, config.thresholds);
  const report: BenchmarkReport = {
    ...partialReport,
    regression,
  };

  if (options?.outDir !== undefined) {
    await writeBenchmarkArtifacts(report, { outDir: options.outDir });
  }

  if (options?.failOnRegression === true && !report.regression.passed) {
    throw new BenchmarkRegressionError(report);
  }

  return report;
}
