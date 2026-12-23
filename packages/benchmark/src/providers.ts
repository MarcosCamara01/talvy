import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { generateText, stepCountIs, type LanguageModel, type LanguageModelUsage } from "ai";
import { z } from "zod";
import { loadOptionalPackage } from "./optional-package.js";
import { defaultModelPricing, estimateCostUsd } from "./stats.js";
import type {
  BenchmarkMcpTarget,
  BenchmarkProviderConfig,
  BenchmarkRunnerKind,
  BenchmarkTask,
  BenchmarkToolCallLog,
  BenchmarkToolkit,
  ProviderExecutionResult,
  TokenUsage,
} from "./types.js";

const DEFAULT_CLAUDE_CLI_TIMEOUT_MS = 120_000;
const CLAUDE_MCP_SERVER_NAME = "benchmark";

const TIMEOUT_KILL_GRACE_MS = 1_500;

function terminateProcessTree(child: ReturnType<typeof spawn>, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid === undefined) {
    return;
  }
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Fall back to direct child signal if process group is already gone.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Process already exited.
  }
}

export interface SpawnManagedProcessOptions {
  readonly signalTarget?: NodeJS.EventEmitter;
  readonly killGraceMs?: number;
}

export function spawnClaudeCli(
  bin: string,
  args: readonly string[],
  timeoutMs: number,
  options: SpawnManagedProcessOptions = {},
): Promise<{ readonly stdout: string; readonly stderr: string; readonly exitCode: number | null }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(bin, [...args], {
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const signalTarget = options.signalTarget ?? process;
    const killGraceMs = options.killGraceMs ?? TIMEOUT_KILL_GRACE_MS;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const scheduleForceKill = (): void => {
      if (killTimer !== undefined) {
        return;
      }
      killTimer = setTimeout(() => {
        terminateProcessTree(child, "SIGKILL");
      }, killGraceMs);
      killTimer.unref();
    };

    const detachSignalHandlers = (): void => {
      signalTarget.off("SIGINT", onSigInt);
      signalTarget.off("SIGTERM", onSigTerm);
      signalTarget.off("exit", onParentExit);
    };

    const handleParentSignal = (signal: NodeJS.Signals): void => {
      terminateProcessTree(child, "SIGTERM");
      scheduleForceKill();
      detachSignalHandlers();
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        rejectRun(new Error(`Claude CLI aborted due to parent ${signal}`));
      }
      if (signalTarget === process && process.listenerCount(signal) === 0) {
        process.kill(process.pid, signal);
      }
    };

    const onSigInt = (): void => handleParentSignal("SIGINT");
    const onSigTerm = (): void => handleParentSignal("SIGTERM");
    const onParentExit = (): void => {
      terminateProcessTree(child, "SIGTERM");
      terminateProcessTree(child, "SIGKILL");
      detachSignalHandlers();
    };

    signalTarget.on("SIGINT", onSigInt);
    signalTarget.on("SIGTERM", onSigTerm);
    signalTarget.on("exit", onParentExit);

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        detachSignalHandlers();
        terminateProcessTree(child, "SIGTERM");
        scheduleForceKill();
        rejectRun(new Error(`Claude CLI timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer | string) => {
      stdoutChunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      stderrChunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });
    child.on("error", (error) => {
      detachSignalHandlers();
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        if (killTimer !== undefined) clearTimeout(killTimer);
        rejectRun(error);
      }
    });
    child.on("close", (exitCode) => {
      detachSignalHandlers();
      if (killTimer !== undefined) clearTimeout(killTimer);
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolveRun({
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
          exitCode,
        });
      }
    });
  });
}

export interface ExecuteProviderTurnInput {
  readonly provider: BenchmarkProviderConfig;
  readonly runner: BenchmarkRunnerKind;
  readonly task: BenchmarkTask;
  readonly toolkit: BenchmarkToolkit;
  readonly maxSteps: number;
  readonly appUrl?: string;
  readonly cookieHeader?: string;
  readonly mcpTarget?: BenchmarkMcpTarget;
}

const claudeUsageSchema = z.object({
  input_tokens: z.number().optional(),
  cache_read_input_tokens: z.number().optional(),
  cache_creation_input_tokens: z.number().optional(),
  output_tokens: z.number().optional(),
});

const claudeCliResultSchema = z.object({
  type: z.literal("result").optional(),
  subtype: z.string().optional(),
  result: z.string().optional(),
  is_error: z.boolean().optional(),
  total_cost_usd: z.number().optional(),
  num_turns: z.number().int().optional(),
  usage: claudeUsageSchema.optional(),
});

const claudeStreamToolUseBlockSchema = z.object({
  type: z.literal("tool_use"),
  id: z.string().optional(),
  name: z.string(),
  input: z.record(z.string(), z.unknown()).optional(),
});

const claudeStreamToolResultBlockSchema = z.object({
  type: z.literal("tool_result"),
  tool_use_id: z.string().optional(),
  is_error: z.boolean().optional(),
});

const claudeStreamMessageEventSchema = z.object({
  type: z.enum(["assistant", "user"]),
  message: z
    .object({
      content: z.array(z.unknown()).optional(),
    })
    .optional(),
});

const loggedToolCallSchema = z.object({
  name: z.string(),
  args: z.record(z.string(), z.unknown()),
  durationMs: z.number(),
  isError: z.boolean(),
  resultPreview: z.string().optional(),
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

export function resolveBrowserMcpBridgePath(): string {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(moduleDir, "browser-mcp-stdio.js"),
    resolve(moduleDir, "../dist/browser-mcp-stdio.js"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    "Unable to locate built browser-mcp-stdio.js bridge. Run pnpm --filter @talvy/benchmark build first.",
  );
}

export function buildClaudeMcpConfig(
  target: BenchmarkMcpTarget,
  serverName = CLAUDE_MCP_SERVER_NAME,
): Record<string, unknown> {
  switch (target.transport) {
    case "http":
      return {
        mcpServers: {
          [serverName]: {
            type: "http",
            url: target.url,
            ...(target.headers !== undefined ? { headers: { ...target.headers } } : {}),
          },
        },
      };
    case "stdio":
      return {
        mcpServers: {
          [serverName]: {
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

export interface BuildClaudeCliArgsInput {
  readonly prompt: string;
  readonly runner: BenchmarkRunnerKind;
  readonly maxSteps: number;
  readonly model?: string;
  readonly mcpConfigPath?: string;
  readonly serverName?: string;
}

export function buildClaudeCliArgs(input: BuildClaudeCliArgsInput): string[] {
  const serverName = input.serverName ?? CLAUDE_MCP_SERVER_NAME;
  const args = [
    "-p",
    input.prompt,
    "--output-format",
    "stream-json",
    "--verbose",
    "--no-session-persistence",
    "--strict-mcp-config",
    // The strict config keeps built-in servers, and Claude in Chrome would act in the person's own browser.
    "--no-chrome",
    "--setting-sources",
    "",
    "--disable-slash-commands",
    "--tools",
    "",
    "--system-prompt",
    buildSystemPrompt(input.runner),
    "--max-turns",
    String(input.maxSteps),
  ];

  if (input.model !== undefined) {
    args.push("--model", input.model);
  }

  if (input.mcpConfigPath !== undefined) {
    args.push("--mcp-config", input.mcpConfigPath);
    args.push("--allowedTools", `mcp__${serverName}`);
  }

  return args;
}

function stripMcpToolPrefix(rawName: string, serverName: string): string {
  const prefix = `mcp__${serverName}__`;
  return rawName.startsWith(prefix) ? rawName.slice(prefix.length) : rawName;
}

export function parseClaudeCliStreamOutput(
  stdout: string,
  provider: Extract<BenchmarkProviderConfig, { readonly kind: "claude-cli" }>,
  serverName = CLAUDE_MCP_SERVER_NAME,
): ProviderExecutionResult {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  let finalResult: z.infer<typeof claudeCliResultSchema> | undefined;
  const toolCallsById = new Map<string, BenchmarkToolCallLog>();
  const orderedToolCalls: BenchmarkToolCallLog[] = [];

  for (const line of lines) {
    let decoded: unknown;
    try {
      decoded = JSON.parse(line);
    } catch {
      continue;
    }

    if (
      typeof decoded === "object" &&
      decoded !== null &&
      (!("type" in decoded) || decoded.type === "result")
    ) {
      const parsedResult = claudeCliResultSchema.safeParse(decoded);
      if (parsedResult.success && (parsedResult.data.type === "result" || lines.length === 1)) {
        finalResult = parsedResult.data;
        continue;
      }
    }

    const msgEvent = claudeStreamMessageEventSchema.safeParse(decoded);
    if (!msgEvent.success || msgEvent.data.message?.content === undefined) {
      continue;
    }

    for (const block of msgEvent.data.message.content) {
      const toolUse = claudeStreamToolUseBlockSchema.safeParse(block);
      if (toolUse.success) {
        const entry: BenchmarkToolCallLog = {
          name: stripMcpToolPrefix(toolUse.data.name, serverName),
          args: toolUse.data.input ?? {},
          durationMs: 0,
          isError: false,
        };
        orderedToolCalls.push(entry);
        if (toolUse.data.id !== undefined) {
          toolCallsById.set(toolUse.data.id, entry);
        }
        continue;
      }

      const toolResult = claudeStreamToolResultBlockSchema.safeParse(block);
      if (
        toolResult.success &&
        toolResult.data.tool_use_id !== undefined &&
        toolResult.data.is_error === true
      ) {
        const existing = toolCallsById.get(toolResult.data.tool_use_id);
        if (existing !== undefined) {
          const idx = orderedToolCalls.indexOf(existing);
          if (idx >= 0) {
            orderedToolCalls[idx] = { ...existing, isError: true };
          }
        }
      }
    }
  }

  if (finalResult === undefined) {
    throw new Error("Claude CLI output did not contain a valid JSON result payload.");
  }

  const cachedInputTokens = finalResult.usage?.cache_read_input_tokens ?? 0;
  const uncachedInputTokens =
    (finalResult.usage?.input_tokens ?? 0) +
    (finalResult.usage?.cache_creation_input_tokens ?? 0);
  const outputTokens = finalResult.usage?.output_tokens ?? 0;

  const tokens: TokenUsage = {
    uncachedInputTokens,
    cachedInputTokens,
    outputTokens,
  };

  const costUsd =
    finalResult.total_cost_usd ?? estimateCostUsd(tokens, defaultModelPricing(provider));

  const isErrorResult =
    finalResult.is_error === true ||
    (finalResult.subtype !== undefined && finalResult.subtype.startsWith("error"));

  const errorMessage = isErrorResult
    ? finalResult.result && finalResult.result.trim().length > 0
      ? finalResult.result
      : `Claude CLI returned ${finalResult.subtype ?? "error"} result`
    : undefined;

  return {
    answer: finalResult.result ?? "",
    uncachedInputTokens,
    cachedInputTokens,
    outputTokens,
    costUsd,
    ...(errorMessage !== undefined ? { error: errorMessage } : {}),
    toolCalls: orderedToolCalls,
  };
}

async function readToolLogFile(logPath: string): Promise<BenchmarkToolCallLog[]> {
  if (!existsSync(logPath)) {
    return [];
  }
  const raw = await readFile(logPath, "utf8");
  const out: BenchmarkToolCallLog[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    try {
      const parsed = loggedToolCallSchema.safeParse(JSON.parse(trimmed));
      if (parsed.success) {
        out.push({
          name: parsed.data.name,
          args: parsed.data.args,
          durationMs: parsed.data.durationMs,
          isError: parsed.data.isError,
          ...(parsed.data.resultPreview !== undefined
            ? { resultPreview: parsed.data.resultPreview }
            : {}),
        });
      }
    } catch {
      // Ignore malformed trailing lines.
    }
  }
  return out;
}

async function runWithClaudeCli(input: {
  readonly provider: Extract<BenchmarkProviderConfig, { readonly kind: "claude-cli" }>;
  readonly runner: BenchmarkRunnerKind;
  readonly task: BenchmarkTask;
  readonly maxSteps: number;
  readonly appUrl?: string;
  readonly cookieHeader?: string;
  readonly mcpTarget?: BenchmarkMcpTarget;
}): Promise<ProviderExecutionResult> {
  const { provider, runner, task, maxSteps, appUrl, cookieHeader, mcpTarget } = input;
  let tempDir: string | undefined;
  let toolLogPath: string | undefined;
  let effectiveMcpTarget = mcpTarget;

  try {
    tempDir = await mkdtemp(join(tmpdir(), "talvy-bench-claude-"));

    if (runner === "browser") {
      if (appUrl === undefined || appUrl.trim().length === 0) {
        throw new Error(
          "Runner 'browser' with provider 'claude-cli' requires 'appUrl' to be configured.",
        );
      }
      const bridgePath = resolveBrowserMcpBridgePath();
      toolLogPath = join(tempDir, "browser-tool-calls.jsonl");
      effectiveMcpTarget = {
        transport: "stdio",
        command: process.execPath,
        args: [bridgePath],
        env: {
          TALVY_BENCHMARK_APP_URL: appUrl,
          TALVY_BENCHMARK_TOOL_LOG: toolLogPath,
          ...(cookieHeader !== undefined && cookieHeader.trim().length > 0
            ? { TALVY_BENCHMARK_COOKIE: cookieHeader }
            : {}),
        },
      };
    }

    let configPath: string | undefined;
    if (effectiveMcpTarget !== undefined) {
      configPath = join(tempDir, "mcp-config.json");
      await writeFile(
        configPath,
        JSON.stringify(
          buildClaudeMcpConfig(effectiveMcpTarget, CLAUDE_MCP_SERVER_NAME),
          null,
          2,
        ),
        "utf8",
      );
    }

    const args = buildClaudeCliArgs({
      prompt: task.prompt,
      runner,
      maxSteps,
      ...(provider.model !== undefined ? { model: provider.model } : {}),
      ...(configPath !== undefined ? { mcpConfigPath: configPath } : {}),
      serverName: CLAUDE_MCP_SERVER_NAME,
    });

    const claudeBin = provider.claudePath ?? process.env["CLAUDE_CLI_PATH"] ?? "claude";
    const { stdout, stderr, exitCode } = await spawnClaudeCli(
      claudeBin,
      args,
      provider.timeoutMs ?? DEFAULT_CLAUDE_CLI_TIMEOUT_MS,
    );

    if (exitCode !== 0 && stdout.trim().length === 0) {
      throw new Error(
        `Claude CLI exited with code ${String(exitCode)}: ${stderr.trim() || "no output"}`,
      );
    }

    const parsed = parseClaudeCliStreamOutput(stdout, provider, CLAUDE_MCP_SERVER_NAME);

    if (toolLogPath !== undefined) {
      const loggedBrowserCalls = await readToolLogFile(toolLogPath);
      if (loggedBrowserCalls.length > 0) {
        return {
          ...parsed,
          toolCalls: loggedBrowserCalls,
        };
      }
    }

    return parsed;
  } finally {
    if (tempDir !== undefined) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

function loadProviderPackage<TModule>(name: string, load: () => Promise<TModule>): Promise<TModule> {
  return loadOptionalPackage(name, "this provider", load);
}

export async function executeProviderTurn(
  input: ExecuteProviderTurnInput,
): Promise<ProviderExecutionResult> {
  const { provider, runner, task, toolkit, maxSteps, appUrl, cookieHeader, mcpTarget } =
    input;

  switch (provider.kind) {
    case "anthropic": {
      const { createAnthropic } = await loadProviderPackage("@ai-sdk/anthropic", () => import("@ai-sdk/anthropic"));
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
      const { createOpenAI } = await loadProviderPackage("@ai-sdk/openai", () => import("@ai-sdk/openai"));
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
      const { createOpenAICompatible } = await loadProviderPackage("@ai-sdk/openai-compatible", () => import("@ai-sdk/openai-compatible"));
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
      return runWithClaudeCli({
        provider,
        runner,
        task,
        maxSteps,
        ...(appUrl !== undefined ? { appUrl } : {}),
        ...(cookieHeader !== undefined ? { cookieHeader } : {}),
        ...(mcpTarget !== undefined ? { mcpTarget } : {}),
      });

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
