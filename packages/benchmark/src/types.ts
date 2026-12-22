import type { LanguageModel, ToolSet } from "ai";

export type BenchmarkRunnerKind = "browser" | "talvy" | "baseline-mcp";

export type BenchmarkMcpTarget =
  | {
      readonly transport: "http";
      readonly url: string;
      readonly headers?: Readonly<Record<string, string>>;
    }
  | {
      readonly transport: "stdio";
      readonly command: string;
      readonly args?: readonly string[];
      readonly env?: Readonly<Record<string, string>>;
    };

export interface ModelPricing {
  readonly inputPerMillionUsd: number;
  readonly cachedInputPerMillionUsd?: number;
  readonly outputPerMillionUsd: number;
}

export interface TokenUsage {
  readonly uncachedInputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
}

export interface BenchmarkToolCallLog {
  readonly name: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly durationMs: number;
  readonly isError: boolean;
  readonly resultPreview?: string;
}

export interface BenchmarkVerifyContext {
  readonly taskId: string;
  readonly runner: BenchmarkRunnerKind;
  readonly answer: string;
  readonly toolCalls: readonly BenchmarkToolCallLog[];
  readonly state?: unknown;
}

export interface BenchmarkVerifyResult {
  readonly passed: boolean;
  readonly wrongWrite?: boolean;
  readonly reason?: string;
}

export interface BenchmarkTask {
  readonly id: string;
  readonly prompt: string;
  readonly verify: (
    ctx: BenchmarkVerifyContext,
  ) => Promise<BenchmarkVerifyResult | boolean> | BenchmarkVerifyResult | boolean;
}

export type MockRunnerExecutor = (input: {
  readonly runner: BenchmarkRunnerKind;
  readonly task: BenchmarkTask;
  readonly tools: ToolSet;
  readonly callTool: (name: string, args: Record<string, unknown>) => Promise<unknown>;
}) => Promise<{
  readonly answer: string;
  readonly uncachedInputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
}>;

export type BenchmarkProviderConfig =
  | {
      readonly kind: "anthropic";
      readonly model: string;
      readonly apiKey?: string;
      readonly pricing?: ModelPricing;
    }
  | {
      readonly kind: "openai";
      readonly model: string;
      readonly apiKey?: string;
      readonly pricing?: ModelPricing;
    }
  | {
      readonly kind: "openai-compatible";
      readonly model: string;
      readonly baseUrl: string;
      readonly apiKey?: string;
      readonly providerName?: string;
      readonly pricing?: ModelPricing;
    }
  | {
      readonly kind: "claude-cli";
      readonly model?: string;
      readonly claudePath?: string;
      readonly timeoutMs?: number;
    }
  | {
      readonly kind: "mock";
      readonly model?: LanguageModel;
      readonly execute?: MockRunnerExecutor;
      readonly pricing?: ModelPricing;
    };

export interface RegressionThresholds {
  readonly maxLatencyRegressionPct?: number;
  readonly maxTokenRegressionPct?: number;
  readonly minSuccessRate?: number;
  readonly maxWrongWrites?: number;
}

export interface BenchmarkResetContext {
  readonly taskId: string;
  readonly runner: BenchmarkRunnerKind;
  readonly repetition: number;
}

export interface BenchmarkConfig {
  readonly name?: string;
  readonly appUrl?: string;
  readonly mcpUrl?: string;
  readonly mcpHeaders?: Readonly<Record<string, string>>;
  readonly talvyMcp?: BenchmarkMcpTarget;
  readonly baselineMcp?: BenchmarkMcpTarget;
  readonly runners?: readonly BenchmarkRunnerKind[];
  readonly repetitions?: number;
  readonly maxSteps?: number;
  readonly provider: BenchmarkProviderConfig;
  readonly reset?: (ctx: BenchmarkResetContext) => Promise<void> | void;
  readonly getState?: () => Promise<unknown> | unknown;
  readonly tasks: readonly BenchmarkTask[];
  readonly thresholds?: RegressionThresholds;
}

export interface BenchmarkToolkit {
  readonly tools: ToolSet;
  readonly callTool: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  readonly getToolCalls: () => readonly BenchmarkToolCallLog[];
  readonly clearToolCalls: () => void;
  readonly resetPage?: () => Promise<void>;
  readonly close: () => Promise<void>;
}

export interface ProviderExecutionResult extends TokenUsage {
  readonly answer: string;
  readonly costUsd: number;
  readonly error?: string;
  readonly toolCalls?: readonly BenchmarkToolCallLog[];
}

export interface TaskRunRecord {
  readonly taskId: string;
  readonly runner: BenchmarkRunnerKind;
  readonly repetition: number;
  readonly passed: boolean;
  readonly wrongWrite: boolean;
  readonly reason?: string;
  readonly error?: string;
  readonly answer: string;
  readonly durationMs: number;
  readonly toolCalls: readonly BenchmarkToolCallLog[];
  readonly toolCallCount: number;
  readonly uncachedInputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly costUsd: number;
}

export interface RunnerSummary {
  readonly runner: BenchmarkRunnerKind;
  readonly totalRuns: number;
  readonly passedRuns: number;
  readonly failedRuns: number;
  readonly erroredRuns: number;
  readonly successRate: number;
  readonly wrongWrites: number;
  readonly medianLatencyMs: number;
  readonly p95LatencyMs: number;
  readonly medianToolCalls: number;
  readonly medianUncachedInputTokens: number;
  readonly medianCachedInputTokens: number;
  readonly medianOutputTokens: number;
  readonly medianTotalTokens: number;
  readonly totalCostUsd: number;
  readonly medianCostUsd: number;
}

export type RegressionMetric = "successRate" | "wrongWrites" | "latency" | "tokens";

export interface RegressionViolation {
  readonly runner: BenchmarkRunnerKind;
  readonly metric: RegressionMetric;
  readonly actual: number;
  readonly threshold: number;
  readonly message: string;
}

export interface RegressionCheckResult {
  readonly passed: boolean;
  readonly violations: readonly RegressionViolation[];
}

export interface BenchmarkReport {
  readonly name: string;
  readonly generatedAt: string;
  readonly repetitions: number;
  readonly providerKind: BenchmarkProviderConfig["kind"];
  readonly model: string;
  readonly runners: readonly BenchmarkRunnerKind[];
  readonly summaries: readonly RunnerSummary[];
  readonly runs: readonly TaskRunRecord[];
  readonly regression: RegressionCheckResult;
}
