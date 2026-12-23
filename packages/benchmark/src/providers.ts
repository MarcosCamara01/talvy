import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
  ModelRequestUsage,
  ProviderExecutionResult,
  TokenUsage,
} from "./types.js";

/** Every runner gets this one, so the tools are the only thing that differs between them. */
export const BENCHMARK_SYSTEM_PROMPT =
  "You help a signed-in user of a web app. Use your tools to do what the user asks, and nothing else. Then answer briefly.";

const DEFAULT_CLAUDE_CLI_TIMEOUT_MS = 120_000;
/** The model reads this name in front of every tool, so it says nothing about a test. */
const CLAUDE_MCP_SERVER_NAME = "app";

const TIMEOUT_KILL_GRACE_MS = 1_500;

/** These decide how Claude Code signs in. */
const SIGN_IN_VARIABLE = /^CLAUDE_(?:CONFIG_DIR$|CODE_(?:OAUTH_TOKEN$|USE_|SKIP_))/;

/** A benchmark started from Claude Code would pass on that session, and with it the memory of the project. */
function withoutParentSession(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(
      ([name]) => !/^(?:CLAUDE|AI_AGENT$)/.test(name) || SIGN_IN_VARIABLE.test(name),
    ),
  );
}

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
  readonly cwd?: string;
  readonly signalTarget?: NodeJS.EventEmitter;
  readonly killGraceMs?: number;
}

export interface ClaudeCliOutput {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
}

/** Stops the process at the time limit, and still returns what it had printed by then. */
export function spawnClaudeCli(
  bin: string,
  args: readonly string[],
  timeoutMs: number,
  options: SpawnManagedProcessOptions = {},
): Promise<ClaudeCliOutput> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(bin, [...args], {
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      env: withoutParentSession(process.env),
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const signalTarget = options.signalTarget ?? process;
    const killGraceMs = options.killGraceMs ?? TIMEOUT_KILL_GRACE_MS;
    let settled = false;
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (exitCode: number | null): void => {
      detachSignalHandlers();
      if (killTimer !== undefined) clearTimeout(killTimer);
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolveRun({
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
          exitCode,
          timedOut,
        });
      }
    };

    const scheduleForceKill = (): void => {
      if (killTimer !== undefined) {
        return;
      }
      killTimer = setTimeout(() => {
        terminateProcessTree(child, "SIGKILL");
        // A process that left the group can hold on to the output, and then the child never closes.
        killTimer = setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
          finish(null);
        }, killGraceMs);
        killTimer.unref();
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
      timedOut = true;
      terminateProcessTree(child, "SIGTERM");
      scheduleForceKill();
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
    child.on("close", finish);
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
  input_tokens: z.number().nullish(),
  cache_read_input_tokens: z.number().nullish(),
  cache_creation_input_tokens: z.number().nullish(),
  output_tokens: z.number().nullish(),
});

const claudeCliResultSchema = z.object({
  type: z.literal("result").optional(),
  subtype: z.string().optional(),
  result: z.string().optional(),
  is_error: z.boolean().optional(),
  total_cost_usd: z.number().optional(),
  duration_api_ms: z.number().optional(),
  usage: claudeUsageSchema.optional(),
});

const claudeInitEventSchema = z.object({
  type: z.literal("system"),
  subtype: z.literal("init"),
  model: z.string().optional(),
  claude_code_version: z.string().optional(),
  mcp_servers: z.array(z.object({ name: z.string(), status: z.string() })).optional(),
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
  content: z.union([z.string(), z.array(z.unknown())]).optional(),
});

const claudeTextBlockSchema = z.object({ type: z.literal("text"), text: z.string() });

const claudeStreamMessageEventSchema = z.object({
  type: z.enum(["assistant", "user"]),
  timestamp: z.string().optional(),
  message: z
    .object({
      content: z.array(z.unknown()).optional(),
    })
    .optional(),
});

/** The first event of a request has its exact input, and one of the last its exact output. */
const claudeRequestEventSchema = z.object({
  type: z.literal("stream_event"),
  event: z.discriminatedUnion("type", [
    z.object({ type: z.literal("message_start"), message: z.object({ usage: claudeUsageSchema }) }),
    z.object({ type: z.literal("message_delta"), usage: claudeUsageSchema }),
  ]),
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
  readonly provider: Exclude<BenchmarkProviderConfig, { readonly kind: "claude-cli" }>;
  readonly task: BenchmarkTask;
  readonly toolkit: BenchmarkToolkit;
  readonly maxSteps: number;
}): Promise<ProviderExecutionResult> {
  const result = await generateText({
    model: input.model,
    system: BENCHMARK_SYSTEM_PROMPT,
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
    // Without these, the output of a single request is unknown.
    "--include-partial-messages",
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
    BENCHMARK_SYSTEM_PROMPT,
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

function readResultText(content: string | readonly unknown[] | undefined): string {
  if (content === undefined || typeof content === "string") {
    return content ?? "";
  }
  return content
    .map((part) => {
      const block = claudeTextBlockSchema.safeParse(part);
      return block.success ? block.data.text : JSON.stringify(part);
    })
    .join("\n");
}

function elapsedMs(from: string | undefined, to: string | undefined): number {
  const elapsed = Date.parse(to ?? "") - Date.parse(from ?? "");
  return Number.isFinite(elapsed) ? elapsed : 0;
}

function readUsage(usage: z.infer<typeof claudeUsageSchema>): ModelRequestUsage {
  const cacheWriteTokens = usage.cache_creation_input_tokens ?? 0;
  return {
    uncachedInputTokens: (usage.input_tokens ?? 0) + cacheWriteTokens,
    cacheWriteTokens,
    cachedInputTokens: usage.cache_read_input_tokens ?? 0,
    outputTokens: usage.output_tokens ?? 0,
  };
}

/** Reads what Claude Code printed. When it was stopped halfway, the tool calls and tokens until then remain. */
export function parseClaudeCliStreamOutput(
  stdout: string,
  serverName = CLAUDE_MCP_SERVER_NAME,
): ProviderExecutionResult {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  let init: z.infer<typeof claudeInitEventSchema> | undefined;
  let finalResult: z.infer<typeof claudeCliResultSchema> | undefined;
  const toolCalls: BenchmarkToolCallLog[] = [];
  const callsById = new Map<string, { readonly index: number; readonly startedAt: string | undefined }>();
  const requests: ModelRequestUsage[] = [];

  for (const line of lines) {
    let decoded: unknown;
    try {
      decoded = JSON.parse(line);
    } catch {
      continue;
    }

    const initEvent = claudeInitEventSchema.safeParse(decoded);
    if (initEvent.success) {
      init = initEvent.data;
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

    const requestEvent = claudeRequestEventSchema.safeParse(decoded);
    if (requestEvent.success) {
      const { event } = requestEvent.data;
      const current = requests.at(-1);
      if (event.type === "message_start") {
        requests.push(readUsage(event.message.usage));
      } else if (current !== undefined) {
        requests[requests.length - 1] = { ...current, outputTokens: event.usage.output_tokens ?? 0 };
      }
      continue;
    }

    const msgEvent = claudeStreamMessageEventSchema.safeParse(decoded);
    if (!msgEvent.success || msgEvent.data.message?.content === undefined) {
      continue;
    }

    for (const block of msgEvent.data.message.content) {
      const toolUse = claudeStreamToolUseBlockSchema.safeParse(block);
      if (toolUse.success) {
        if (toolUse.data.id !== undefined) {
          callsById.set(toolUse.data.id, { index: toolCalls.length, startedAt: msgEvent.data.timestamp });
        }
        toolCalls.push({
          name: stripMcpToolPrefix(toolUse.data.name, serverName),
          args: toolUse.data.input ?? {},
          durationMs: 0,
          isError: false,
          result: "",
        });
        continue;
      }

      const toolResult = claudeStreamToolResultBlockSchema.safeParse(block);
      const call = toolResult.success ? callsById.get(toolResult.data.tool_use_id ?? "") : undefined;
      const started = call === undefined ? undefined : toolCalls[call.index];
      if (toolResult.success && call !== undefined && started !== undefined) {
        toolCalls[call.index] = {
          ...started,
          durationMs: elapsedMs(call.startedAt, msgEvent.data.timestamp),
          isError: toolResult.data.is_error === true,
          result: readResultText(toolResult.data.content),
        };
      }
    }
  }

  const sum = (key: keyof TokenUsage): number => requests.reduce((total, request) => total + request[key], 0);
  const usage = finalResult?.usage;
  const tokens: TokenUsage =
    typeof usage?.input_tokens === "number" && typeof usage.output_tokens === "number"
      ? readUsage(usage)
      : {
          uncachedInputTokens: sum("uncachedInputTokens"),
          cachedInputTokens: sum("cachedInputTokens"),
          outputTokens: sum("outputTokens"),
        };
  const costUsd = finalResult?.total_cost_usd;

  return {
    answer: finalResult?.result ?? "",
    uncachedInputTokens: tokens.uncachedInputTokens,
    cachedInputTokens: tokens.cachedInputTokens,
    outputTokens: tokens.outputTokens,
    costUsd: costUsd ?? 0,
    ...(costUsd === undefined ? { costUnknown: true } : {}),
    ...describeCliError(init, finalResult, serverName),
    toolCalls,
    ...(requests.length > 0 ? { requests } : {}),
    ...(init?.model !== undefined ? { modelId: init.model } : {}),
    ...(init?.claude_code_version !== undefined ? { client: `Claude Code ${init.claude_code_version}` } : {}),
    ...(finalResult?.duration_api_ms !== undefined ? { apiDurationMs: finalResult.duration_api_ms } : {}),
  };
}

function describeCliError(
  init: z.infer<typeof claudeInitEventSchema> | undefined,
  finalResult: z.infer<typeof claudeCliResultSchema> | undefined,
  serverName: string,
): { readonly error?: string } {
  // Claude Code goes on without the tools of a server it cannot reach, and still reports success.
  const status = init?.mcp_servers?.find((server) => server.name === serverName)?.status ?? "missing";
  if (init !== undefined && status !== "connected") {
    return { error: `The model had no tools. Claude Code reports the MCP server as "${status}".` };
  }
  if (finalResult === undefined) {
    return { error: "Claude Code ended without a result." };
  }
  if (finalResult.is_error !== true && finalResult.subtype?.startsWith("error") !== true) {
    return {};
  }
  const message = finalResult.result?.trim() ?? "";
  return { error: message.length > 0 ? message : `Claude CLI returned ${finalResult.subtype ?? "error"} result` };
}

function browserBridgeTarget(
  appUrl: string | undefined,
  cookieHeader: string | undefined,
): BenchmarkMcpTarget {
  if (appUrl === undefined || appUrl.trim().length === 0) {
    throw new Error("Runner 'browser' with provider 'claude-cli' requires 'appUrl' to be configured.");
  }
  return {
    transport: "stdio",
    command: process.execPath,
    args: [resolveBrowserMcpBridgePath()],
    env: {
      TALVY_BENCHMARK_APP_URL: appUrl,
      ...(cookieHeader !== undefined && cookieHeader.trim().length > 0
        ? { TALVY_BENCHMARK_COOKIE: cookieHeader }
        : {}),
    },
  };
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
  const target = runner === "browser" ? browserBridgeTarget(appUrl, cookieHeader) : mcpTarget;

  // Claude Code tells the model where it runs, so it gets an empty folder with a name that gives nothing away.
  const workDir = await mkdtemp(join(tmpdir(), "session-"));
  try {
    const configPath = join(workDir, "mcp.json");
    if (target !== undefined) {
      await writeFile(configPath, JSON.stringify(buildClaudeMcpConfig(target), null, 2), "utf8");
    }

    const timeoutMs = provider.timeoutMs ?? DEFAULT_CLAUDE_CLI_TIMEOUT_MS;
    const { stdout, stderr, exitCode, timedOut } = await spawnClaudeCli(
      provider.claudePath ?? process.env["CLAUDE_CLI_PATH"] ?? "claude",
      buildClaudeCliArgs({
        prompt: task.prompt,
        maxSteps,
        ...(provider.model !== undefined ? { model: provider.model } : {}),
        ...(target !== undefined ? { mcpConfigPath: configPath } : {}),
      }),
      timeoutMs,
      { cwd: workDir },
    );

    if (timedOut) {
      return {
        ...parseClaudeCliStreamOutput(stdout),
        error: `Claude CLI timed out after ${timeoutMs}ms`,
        timedOut,
      };
    }
    if (exitCode !== 0 && stdout.trim().length === 0) {
      throw new Error(
        `Claude CLI exited with code ${String(exitCode)}: ${stderr.trim() || "no output"}`,
      );
    }
    const result = parseClaudeCliStreamOutput(stdout);
    return exitCode === 0 || result.error !== undefined
      ? result
      : { ...result, error: `Claude CLI exited with code ${String(exitCode)}` };
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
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
