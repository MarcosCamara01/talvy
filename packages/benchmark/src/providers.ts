import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { generateText, stepCountIs, type LanguageModel, type LanguageModelUsage } from "ai";
import { z } from "zod";
import { defaultModelPricing, estimateCostUsd } from "./stats.js";
import type {
  BenchmarkMcpTarget,
  BenchmarkProviderConfig,
  BenchmarkRunnerKind,
  BenchmarkTask,
  BenchmarkToolkit,
  ProviderExecutionResult,
  TokenUsage,
} from "./types.js";

const execFileAsync = promisify(execFile);

const DEFAULT_CLAUDE_CLI_TIMEOUT_MS = 120_000;

export interface ExecuteProviderTurnInput {
  readonly provider: BenchmarkProviderConfig;
  readonly runner: BenchmarkRunnerKind;
  readonly task: BenchmarkTask;
  readonly toolkit: BenchmarkToolkit;
  readonly maxSteps: number;
  readonly mcpTarget?: BenchmarkMcpTarget;
}

const claudeCliOutputSchema = z.object({
  result: z.string().optional(),
  is_error: z.boolean().optional(),
  total_cost_usd: z.number().optional(),
  usage: z
    .object({
      input_tokens: z.number().optional(),
      cache_read_input_tokens: z.number().optional(),
      cache_creation_input_tokens: z.number().optional(),
      output_tokens: z.number().optional(),
    })
    .optional(),
});

export function describeProviderModel(provider: BenchmarkProviderConfig): string {
  switch (provider.kind) {
    case "anthropic":
    case "openai":
    case "openai-compatible":
      return provider.model;
    case "claude-cli":
      return provider.model ?? "claude-cli-default";
    case "mock": {
      if (provider.execute !== undefined) {
        return "mock-executor";
      }
      if (provider.model !== undefined) {
        return typeof provider.model === "string"
          ? provider.model
          : provider.model.modelId;
      }
      return "mock";
    }
    default: {
      const _exhaustive: never = provider;
      return _exhaustive;
    }
  }
}

function buildSystemPrompt(runner: BenchmarkRunnerKind): string {
  switch (runner) {
    case "browser":
      return "You are completing a benchmark task via browser tools. Start with browser_snapshot to inspect controls, perform only the actions requested by the task, and provide a concise final answer.";
    case "talvy":
      return "You are completing a benchmark task via Talvy MCP tools. Use the available structured tools directly to read or modify only what the task requests, and provide a concise final answer.";
    case "baseline-mcp":
      return "You are completing a benchmark task via MCP tools. Use the available tools accurately to satisfy the task and provide a concise final answer.";
    default: {
      const _exhaustive: never = runner;
      return _exhaustive;
    }
  }
}

function extractUsageTokens(usage: LanguageModelUsage): TokenUsage {
  const cachedInputTokens = usage.inputTokenDetails.cacheReadTokens ?? 0;
  const cacheWriteTokens = usage.inputTokenDetails.cacheWriteTokens ?? 0;
  const uncachedInputTokens =
    usage.inputTokenDetails.noCacheTokens !== undefined
      ? usage.inputTokenDetails.noCacheTokens + cacheWriteTokens
      : Math.max(0, (usage.inputTokens ?? 0) - cachedInputTokens);
  const outputTokens = usage.outputTokens ?? 0;

  return {
    uncachedInputTokens,
    cachedInputTokens,
    outputTokens,
  };
}

async function runWithLanguageModel(input: {
  readonly model: LanguageModel;
  readonly provider: BenchmarkProviderConfig;
  readonly runner: BenchmarkRunnerKind;
  readonly task: BenchmarkTask;
  readonly toolkit: BenchmarkToolkit;
  readonly maxSteps: number;
}): Promise<ProviderExecutionResult> {
  const result = await generateText({
    model: input.model,
    system: buildSystemPrompt(input.runner),
    prompt: input.task.prompt,
    tools: input.toolkit.tools,
    stopWhen: stepCountIs(input.maxSteps),
  });

  const tokens = extractUsageTokens(result.usage);
  const pricing = defaultModelPricing(input.provider);

  return {
    answer: result.text,
    uncachedInputTokens: tokens.uncachedInputTokens,
    cachedInputTokens: tokens.cachedInputTokens,
    outputTokens: tokens.outputTokens,
    costUsd: estimateCostUsd(tokens, pricing),
  };
}

function buildClaudeMcpConfig(target: BenchmarkMcpTarget): Record<string, unknown> {
  switch (target.transport) {
    case "http":
      return {
        mcpServers: {
          benchmark: {
            type: "http",
            url: target.url,
            ...(target.headers !== undefined ? { headers: { ...target.headers } } : {}),
          },
        },
      };
    case "stdio":
      return {
        mcpServers: {
          benchmark: {
            command: target.command,
            ...(target.args !== undefined ? { args: [...target.args] } : {}),
            ...(target.env !== undefined ? { env: { ...target.env } } : {}),
          },
        },
      };
    default: {
      const _exhaustive: never = target;
      return _exhaustive;
    }
  }
}

async function runWithClaudeCli(
  provider: Extract<BenchmarkProviderConfig, { readonly kind: "claude-cli" }>,
  task: BenchmarkTask,
  mcpTarget?: BenchmarkMcpTarget,
): Promise<ProviderExecutionResult> {
  let tempDir: string | undefined;
  const args = [
    "-p",
    task.prompt,
    "--output-format",
    "json",
    "--no-session-persistence",
    "--strict-mcp-config",
  ];

  if (provider.model !== undefined) {
    args.push("--model", provider.model);
  }

  try {
    if (mcpTarget !== undefined) {
      tempDir = await mkdtemp(join(tmpdir(), "talvy-bench-claude-"));
      const configPath = join(tempDir, "mcp-config.json");
      await writeFile(
        configPath,
        JSON.stringify(buildClaudeMcpConfig(mcpTarget), null, 2),
        "utf8",
      );
      args.push("--mcp-config", configPath);
    }

    const { stdout } = await execFileAsync("claude", args, {
      timeout: provider.timeoutMs ?? DEFAULT_CLAUDE_CLI_TIMEOUT_MS,
      maxBuffer: 10 * 1024 * 1024,
    });

    const parsedJson: unknown = JSON.parse(stdout.trim());
    const parsed = claudeCliOutputSchema.parse(parsedJson);

    if (parsed.is_error === true) {
      throw new Error(parsed.result ?? "Claude CLI returned an error result");
    }

    const cachedInputTokens = parsed.usage?.cache_read_input_tokens ?? 0;
    const uncachedInputTokens =
      (parsed.usage?.input_tokens ?? 0) +
      (parsed.usage?.cache_creation_input_tokens ?? 0);
    const outputTokens = parsed.usage?.output_tokens ?? 0;

    const tokens: TokenUsage = {
      uncachedInputTokens,
      cachedInputTokens,
      outputTokens,
    };

    const costUsd =
      parsed.total_cost_usd ?? estimateCostUsd(tokens, defaultModelPricing(provider));

    return {
      answer: parsed.result ?? "",
      uncachedInputTokens,
      cachedInputTokens,
      outputTokens,
      costUsd,
    };
  } finally {
    if (tempDir !== undefined) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

export async function executeProviderTurn(
  input: ExecuteProviderTurnInput,
): Promise<ProviderExecutionResult> {
  const { provider, runner, task, toolkit, maxSteps, mcpTarget } = input;

  switch (provider.kind) {
    case "anthropic": {
      const { createAnthropic } = await import("@ai-sdk/anthropic");
      const client = createAnthropic(
        provider.apiKey !== undefined ? { apiKey: provider.apiKey } : {},
      );
      return runWithLanguageModel({
        model: client(provider.model),
        provider,
        runner,
        task,
        toolkit,
        maxSteps,
      });
    }

    case "openai": {
      const { createOpenAI } = await import("@ai-sdk/openai");
      const client = createOpenAI(
        provider.apiKey !== undefined ? { apiKey: provider.apiKey } : {},
      );
      return runWithLanguageModel({
        model: client(provider.model),
        provider,
        runner,
        task,
        toolkit,
        maxSteps,
      });
    }

    case "openai-compatible": {
      const { createOpenAICompatible } = await import("@ai-sdk/openai-compatible");
      const client = createOpenAICompatible({
        name: provider.providerName ?? "openai-compatible",
        baseURL: provider.baseUrl,
        ...(provider.apiKey !== undefined ? { apiKey: provider.apiKey } : {}),
      });
      return runWithLanguageModel({
        model: client(provider.model),
        provider,
        runner,
        task,
        toolkit,
        maxSteps,
      });
    }

    case "claude-cli":
      return runWithClaudeCli(provider, task, mcpTarget);

    case "mock": {
      if (provider.execute !== undefined) {
        const result = await provider.execute({
          runner,
          task,
          tools: toolkit.tools,
          callTool: toolkit.callTool,
        });
        const tokens: TokenUsage = {
          uncachedInputTokens: result.uncachedInputTokens,
          cachedInputTokens: result.cachedInputTokens,
          outputTokens: result.outputTokens,
        };
        return {
          answer: result.answer,
          uncachedInputTokens: result.uncachedInputTokens,
          cachedInputTokens: result.cachedInputTokens,
          outputTokens: result.outputTokens,
          costUsd: estimateCostUsd(tokens, defaultModelPricing(provider)),
        };
      }

      if (provider.model !== undefined) {
        return runWithLanguageModel({
          model: provider.model,
          provider,
          runner,
          task,
          toolkit,
          maxSteps,
        });
      }

      throw new Error(
        "Mock provider configuration requires either 'execute' or 'model'.",
      );
    }

    default: {
      const _exhaustive: never = provider;
      return _exhaustive;
    }
  }
}
