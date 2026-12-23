import type {
  BenchmarkProviderConfig,
  BenchmarkReport,
  BenchmarkRunnerKind,
  ModelPricing,
  RegressionCheckResult,
  RegressionThresholds,
  RegressionViolation,
  RunnerSummary,
  TaskRunRecord,
  TokenUsage,
} from "./types.js";

function sortAscending(values: readonly number[]): number[] {
  return [...values].sort((a, b) => a - b);
}

export function median(values: readonly number[]): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = sortAscending(values);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid] ?? 0;
  }
  const left = sorted[mid - 1] ?? 0;
  const right = sorted[mid] ?? 0;
  return (left + right) / 2;
}

export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) {
    return 0;
  }
  const clamped = Math.min(100, Math.max(0, p));
  const sorted = sortAscending(values);
  if (sorted.length === 1) {
    return sorted[0] ?? 0;
  }
  const rank = (clamped / 100) * (sorted.length - 1);
  const lowerIndex = Math.floor(rank);
  const upperIndex = Math.ceil(rank);
  const lower = sorted[lowerIndex] ?? 0;
  const upper = sorted[upperIndex] ?? lower;
  const weight = rank - lowerIndex;
  return lower + (upper - lower) * weight;
}

function pricingForModelName(model: string): ModelPricing | undefined {
  const normalized = model.toLowerCase();
  if (normalized.includes("opus")) {
    return {
      inputPerMillionUsd: 15,
      cachedInputPerMillionUsd: 1.5,
      outputPerMillionUsd: 75,
    };
  }
  if (normalized.includes("haiku")) {
    return {
      inputPerMillionUsd: 0.8,
      cachedInputPerMillionUsd: 0.08,
      outputPerMillionUsd: 4,
    };
  }
  if (normalized.includes("sonnet") || normalized.includes("claude")) {
    return {
      inputPerMillionUsd: 3,
      cachedInputPerMillionUsd: 0.3,
      outputPerMillionUsd: 15,
    };
  }
  if (normalized.includes("gpt-4o-mini") || normalized.includes("gpt-4.1-mini")) {
    return {
      inputPerMillionUsd: 0.15,
      cachedInputPerMillionUsd: 0.075,
      outputPerMillionUsd: 0.6,
    };
  }
  if (normalized.includes("gpt-4.1")) {
    return {
      inputPerMillionUsd: 2,
      cachedInputPerMillionUsd: 0.5,
      outputPerMillionUsd: 8,
    };
  }
  if (normalized.includes("gpt-4o")) {
    return {
      inputPerMillionUsd: 2.5,
      cachedInputPerMillionUsd: 1.25,
      outputPerMillionUsd: 10,
    };
  }
  if (normalized.includes("o4-mini") || normalized.includes("o3-mini")) {
    return {
      inputPerMillionUsd: 1.1,
      cachedInputPerMillionUsd: 0.275,
      outputPerMillionUsd: 4.4,
    };
  }
  if (normalized.includes("o3")) {
    return {
      inputPerMillionUsd: 10,
      cachedInputPerMillionUsd: 2.5,
      outputPerMillionUsd: 40,
    };
  }
  return undefined;
}

/** Claude Code reports the cost itself. */
export function defaultModelPricing(
  provider: Exclude<BenchmarkProviderConfig, { readonly kind: "claude-cli" }>,
): ModelPricing {
  switch (provider.kind) {
    case "anthropic": {
      if (provider.pricing !== undefined) {
        return provider.pricing;
      }
      return (
        pricingForModelName(provider.model) ?? {
          inputPerMillionUsd: 3,
          cachedInputPerMillionUsd: 0.3,
          outputPerMillionUsd: 15,
        }
      );
    }
    case "openai": {
      if (provider.pricing !== undefined) {
        return provider.pricing;
      }
      return (
        pricingForModelName(provider.model) ?? {
          inputPerMillionUsd: 2.5,
          cachedInputPerMillionUsd: 1.25,
          outputPerMillionUsd: 10,
        }
      );
    }
    case "openai-compatible": {
      if (provider.pricing !== undefined) {
        return provider.pricing;
      }
      return (
        pricingForModelName(provider.model) ?? {
          inputPerMillionUsd: 1,
          cachedInputPerMillionUsd: 0.25,
          outputPerMillionUsd: 4,
        }
      );
    }
    case "mock": {
      if (provider.pricing !== undefined) {
        return provider.pricing;
      }
      return {
        inputPerMillionUsd: 0,
        cachedInputPerMillionUsd: 0,
        outputPerMillionUsd: 0,
      };
    }
    default: {
      const _exhaustive: never = provider;
      return _exhaustive;
    }
  }
}

export function estimateCostUsd(usage: TokenUsage, pricing: ModelPricing): number {
  const cachedInputRate =
    pricing.cachedInputPerMillionUsd ?? pricing.inputPerMillionUsd * 0.1;
  const uncachedCost =
    (Math.max(0, usage.uncachedInputTokens) / 1_000_000) * pricing.inputPerMillionUsd;
  const cachedCost =
    (Math.max(0, usage.cachedInputTokens) / 1_000_000) * cachedInputRate;
  const outputCost =
    (Math.max(0, usage.outputTokens) / 1_000_000) * pricing.outputPerMillionUsd;
  return uncachedCost + cachedCost + outputCost;
}

export function summarizeRunnerRuns(
  runner: BenchmarkRunnerKind,
  runs: readonly TaskRunRecord[],
): RunnerSummary {
  const matching = runs.filter((run) => run.runner === runner);
  const totalRuns = matching.length;
  const passedRuns = matching.filter((run) => run.passed).length;
  const failedRuns = totalRuns - passedRuns;
  const erroredRuns = matching.filter((run) => run.error !== undefined).length;
  const wrongWrites = matching.filter((run) => run.wrongWrite).length;
  // Include all runs that recorded real model usage (including failed/max-turn runs),
  // excluding only zero-token transport/spawn crashes from medians so crashes never look cheap.
  const measuredRuns = matching.filter(
    (run) => run.error === undefined || run.totalTokens > 0 || run.costUsd > 0,
  );
  const metricSample = measuredRuns.length > 0 ? measuredRuns : matching;
  // The time limit can end a run before the model says anything. It has no tokens to count, but it did take that long.
  const latencies = matching
    .filter((run) => metricSample.includes(run) || run.timedOut === true)
    .map((run) => run.durationMs);
  const toolCounts = metricSample.map((run) => run.toolCallCount);
  const uncachedInputs = metricSample.map((run) => run.uncachedInputTokens);
  const cachedInputs = metricSample.map((run) => run.cachedInputTokens);
  const outputs = metricSample.map((run) => run.outputTokens);
  const totals = metricSample.map((run) => run.totalTokens);
  const costs = metricSample.filter((run) => run.costUnknown !== true).map((run) => run.costUsd);
  const totalCostUsd = matching.reduce((sum, run) => sum + run.costUsd, 0);

  return {
    runner,
    totalRuns,
    passedRuns,
    failedRuns,
    erroredRuns,
    successRate: totalRuns === 0 ? 0 : passedRuns / totalRuns,
    wrongWrites,
    medianLatencyMs: median(latencies),
    p95LatencyMs: percentile(latencies, 95),
    medianToolCalls: median(toolCounts),
    medianUncachedInputTokens: median(uncachedInputs),
    medianCachedInputTokens: median(cachedInputs),
    medianOutputTokens: median(outputs),
    medianTotalTokens: median(totals),
    totalCostUsd,
    medianCostUsd: median(costs),
    unknownCostRuns: matching.filter((run) => run.costUnknown === true).length,
  };
}

export function evaluateRegressions(
  report: Omit<BenchmarkReport, "regression">,
  thresholds?: RegressionThresholds,
): RegressionCheckResult {
  if (thresholds === undefined) {
    return { passed: true, violations: [] };
  }

  const violations: RegressionViolation[] = [];
  const summaryByRunner = new Map<BenchmarkRunnerKind, RunnerSummary>(
    report.summaries.map((summary) => [summary.runner, summary]),
  );

  const talvySummary = summaryByRunner.get("talvy");
  const qualityTargets =
    talvySummary !== undefined ? [talvySummary] : [...report.summaries];

  if (thresholds.minSuccessRate !== undefined) {
    for (const summary of qualityTargets) {
      if (summary.successRate < thresholds.minSuccessRate) {
        violations.push({
          runner: summary.runner,
          metric: "successRate",
          actual: summary.successRate,
          threshold: thresholds.minSuccessRate,
          message: `${summary.runner} success rate ${(summary.successRate * 100).toFixed(1)}% is below minimum ${(thresholds.minSuccessRate * 100).toFixed(1)}%`,
        });
      }
    }
  }

  if (thresholds.maxWrongWrites !== undefined) {
    for (const summary of qualityTargets) {
      if (summary.wrongWrites > thresholds.maxWrongWrites) {
        violations.push({
          runner: summary.runner,
          metric: "wrongWrites",
          actual: summary.wrongWrites,
          threshold: thresholds.maxWrongWrites,
          message: `${summary.runner} recorded ${summary.wrongWrites} wrong write(s), exceeding limit ${thresholds.maxWrongWrites}`,
        });
      }
    }
  }

  const baselineSummary =
    summaryByRunner.get("browser") ?? summaryByRunner.get("baseline-mcp");

  if (talvySummary !== undefined && baselineSummary !== undefined) {
    if (
      thresholds.maxLatencyRegressionPct !== undefined &&
      baselineSummary.medianLatencyMs > 0
    ) {
      const regressionPct =
        ((talvySummary.medianLatencyMs - baselineSummary.medianLatencyMs) /
          baselineSummary.medianLatencyMs) *
        100;
      if (regressionPct > thresholds.maxLatencyRegressionPct) {
        violations.push({
          runner: "talvy",
          metric: "latency",
          actual: regressionPct,
          threshold: thresholds.maxLatencyRegressionPct,
          message: `talvy median latency regression ${regressionPct.toFixed(1)}% vs ${baselineSummary.runner} exceeds limit ${thresholds.maxLatencyRegressionPct.toFixed(1)}%`,
        });
      }
    }

    if (
      thresholds.maxTokenRegressionPct !== undefined &&
      baselineSummary.medianTotalTokens > 0
    ) {
      const regressionPct =
        ((talvySummary.medianTotalTokens - baselineSummary.medianTotalTokens) /
          baselineSummary.medianTotalTokens) *
        100;
      if (regressionPct > thresholds.maxTokenRegressionPct) {
        violations.push({
          runner: "talvy",
          metric: "tokens",
          actual: regressionPct,
          threshold: thresholds.maxTokenRegressionPct,
          message: `talvy median token regression ${regressionPct.toFixed(1)}% vs ${baselineSummary.runner} exceeds limit ${thresholds.maxTokenRegressionPct.toFixed(1)}%`,
        });
      }
    }
  }

  return {
    passed: violations.length === 0,
    violations,
  };
}
