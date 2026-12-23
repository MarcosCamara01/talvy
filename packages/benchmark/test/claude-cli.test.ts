import { EventEmitter } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, describe, expect, it } from "vitest";
import { createBrowserToolkit } from "../src/browser-runner.js";
import {
  buildClaudeCliArgs,
  buildClaudeMcpConfig,
  parseClaudeCliStreamOutput,
  resolveBrowserMcpBridgePath,
  spawnClaudeCli,
} from "../src/providers.js";
import { summarizeRunnerRuns } from "../src/stats.js";

const openServers: Server[] = [];

afterEach(async () => {
  while (openServers.length > 0) {
    const server = openServers.pop();
    if (server !== undefined) {
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      });
    }
  }
});

describe("@talvy/benchmark claude-cli provider helpers", () => {
  it("constructs strict, isolated Claude CLI arguments with MCP config, allowedTools, and max-turns", () => {
    const talvyArgs = buildClaudeCliArgs({
      prompt: "List audio products under $200.",
      maxSteps: 6,
      model: "haiku",
      mcpConfigPath: "/tmp/mcp.json",
    });

    expect(talvyArgs).toContain("-p");
    expect(talvyArgs).toContain("--strict-mcp-config");
    expect(talvyArgs).toContain("--no-chrome");
    expect(talvyArgs).toContain("--no-session-persistence");
    expect(talvyArgs).toContain("--include-partial-messages");
    expect(talvyArgs).toContain("--setting-sources");
    expect(talvyArgs).toContain("--disable-slash-commands");
    expect(talvyArgs).toContain("--tools");
    expect(talvyArgs).toContain("--max-turns");
    expect(talvyArgs[talvyArgs.indexOf("--max-turns") + 1]).toBe("6");
    expect(talvyArgs[talvyArgs.indexOf("--mcp-config") + 1]).toBe("/tmp/mcp.json");
    expect(talvyArgs[talvyArgs.indexOf("--allowedTools") + 1]).toBe("mcp__app");
    expect(talvyArgs[talvyArgs.indexOf("--model") + 1]).toBe("haiku");

    const httpConfig = buildClaudeMcpConfig({
      transport: "http",
      url: "http://127.0.0.1:3199/api/mcp",
      headers: { cookie: "talvy_session=abc" },
    });
    expect(httpConfig).toEqual({
      mcpServers: {
        app: {
          type: "http",
          url: "http://127.0.0.1:3199/api/mcp",
          headers: { cookie: "talvy_session=abc" },
        },
      },
    });
  });

  it("parses stream-json NDJSON tool calls, token usage, cost, and single-JSON fallback", () => {
    const streamStdout = [
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              id: "tu_1",
              name: "mcp__app__products_select",
              input: { category: "audio" },
            },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        message: {
          content: [{ type: "tool_result", tool_use_id: "tu_1", is_error: false }],
        },
      }),
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              id: "tu_2",
              name: "mcp__app__products_expand",
              input: { ref: "ref_1", relations: ["reviews"] },
            },
          ],
        },
      }),
      JSON.stringify({
        type: "result",
        is_error: false,
        result: "Studio Monitor Headphones ($199) and USB Condenser Microphone ($149).",
        total_cost_usd: 0.0024,
        usage: {
          input_tokens: 150,
          cache_creation_input_tokens: 450,
          cache_read_input_tokens: 900,
          output_tokens: 80,
        },
      }),
    ].join("\n");

    const parsed = parseClaudeCliStreamOutput(streamStdout);

    expect(parsed.answer).toContain("Studio Monitor Headphones");
    expect(parsed.uncachedInputTokens).toBe(600);
    expect(parsed.cachedInputTokens).toBe(900);
    expect(parsed.outputTokens).toBe(80);
    expect(parsed.costUsd).toBe(0.0024);
    expect(parsed.toolCalls?.map((t) => t.name)).toEqual([
      "products_select",
      "products_expand",
    ]);

    const singleJson = JSON.stringify({
      is_error: false,
      result: "Done.",
      total_cost_usd: 0.001,
      usage: { input_tokens: 100, output_tokens: 20 },
    });
    const fallback = parseClaudeCliStreamOutput(singleJson);
    expect(fallback.answer).toBe("Done.");
    expect(fallback.uncachedInputTokens).toBe(100);
    expect(fallback.outputTokens).toBe(20);
  });

  it("falls back to the single requests when the result has no tokens, and insists on the MCP server", () => {
    const parse = (events: readonly unknown[]) =>
      parseClaudeCliStreamOutput(events.map((event) => JSON.stringify(event)).join("\n"));
    const input = { input_tokens: 100, cache_creation_input_tokens: 200, cache_read_input_tokens: 300 };
    const events = [
      { type: "stream_event", event: { type: "message_start", message: { usage: input } } },
      { type: "stream_event", event: { type: "message_delta", usage: { output_tokens: 30 } } },
      { type: "result", subtype: "success", result: "I have no tools.", usage: {} },
    ];
    const start = { type: "system", subtype: "init" };

    const connected = parse([{ ...start, mcp_servers: [{ name: "app", status: "connected" }] }, ...events]);
    expect(connected).toMatchObject({ uncachedInputTokens: 300, cachedInputTokens: 300, outputTokens: 30 });
    expect(connected.error).toBeUndefined();
    expect(parse([start, ...events]).error).toContain('reports the MCP server as "missing"');
  });

  it("preserves real token usage, USD cost, and tool calls on error_max_turns and is_error results", () => {
    const maxTurnsStdout = [
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              id: "tu_1",
              name: "mcp__app__browser_snapshot",
              input: {},
            },
          ],
        },
      }),
      JSON.stringify({
        type: "result",
        subtype: "error_max_turns",
        is_error: false,
        result: "",
        total_cost_usd: 0.0185,
        usage: {
          input_tokens: 1200,
          cache_creation_input_tokens: 4800,
          cache_read_input_tokens: 9000,
          output_tokens: 420,
        },
      }),
    ].join("\n");

    const parsed = parseClaudeCliStreamOutput(maxTurnsStdout);

    expect(parsed.error).toContain("error_max_turns");
    expect(parsed.uncachedInputTokens).toBe(6000);
    expect(parsed.cachedInputTokens).toBe(9000);
    expect(parsed.outputTokens).toBe(420);
    expect(parsed.costUsd).toBe(0.0185);
    expect(parsed.toolCalls).toHaveLength(1);

    const summary = summarizeRunnerRuns("browser", [
      {
        taskId: "t1",
        runner: "browser",
        repetition: 1,
        passed: true,
        wrongWrite: false,
        answer: "ok",
        durationMs: 1000,
        toolCalls: [],
        toolCallCount: 2,
        uncachedInputTokens: 2000,
        cachedInputTokens: 1000,
        outputTokens: 100,
        totalTokens: 3100,
        costUsd: 0.005,
      },
      {
        taskId: "t2",
        runner: "browser",
        repetition: 1,
        passed: false,
        wrongWrite: false,
        answer: "",
        ...(parsed.error !== undefined ? { error: parsed.error } : {}),
        durationMs: 5000,
        toolCalls: parsed.toolCalls ?? [],
        toolCallCount: 1,
        uncachedInputTokens: parsed.uncachedInputTokens,
        cachedInputTokens: parsed.cachedInputTokens,
        outputTokens: parsed.outputTokens,
        totalTokens: 15420,
        costUsd: parsed.costUsd ?? 0,
      },
    ]);

    expect(summary.failedRuns).toBe(1);
    expect(summary.erroredRuns).toBe(1);
    expect(summary.totalCostUsd).toBeCloseTo(0.0235, 6);
    expect(summary.medianTotalTokens).toBe((3100 + 15420) / 2);
  });

  it("spawns the stdio browser MCP bridge, exposes all 5 browser tools, executes snapshot, and cleans up cleanly", async () => {
    const server = createServer((_req: IncomingMessage, res: ServerResponse) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        `<!doctype html><html><head><title>Bridge Test</title></head><body><h1>Hello Bridge</h1><button>Click Me</button>
          <form onsubmit="event.preventDefault(); out.textContent = 'Searched ' + q.value"><input id="q" /></form><p id="out"></p></body></html>`,
      );
    });
    await new Promise<void>((resolveListen) => {
      server.listen(0, "127.0.0.1", () => resolveListen());
    });
    openServers.push(server);
    const addr = server.address();
    if (addr === null || typeof addr === "string") {
      throw new Error("Expected numeric server port");
    }

    const bridgePath = resolveBrowserMcpBridgePath();
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [bridgePath],
      env: {
        ...process.env,
        TALVY_BENCHMARK_APP_URL: `http://127.0.0.1:${addr.port}`,
      },
    });
    const client = new McpClient({ name: "test-client", version: "0.1.0" });

    try {
      await client.connect(transport);
      const tools = await client.listTools();
      expect(tools.tools.map((t) => t.name).sort()).toEqual([
        "browser_check",
        "browser_click",
        "browser_fill",
        "browser_select",
        "browser_snapshot",
      ]);

      const snap = await client.callTool({
        name: "browser_snapshot",
        arguments: {},
      });
      expect(JSON.stringify(snap)).toContain("Hello Bridge");
      expect(JSON.stringify(snap)).toContain("Click Me");

      const typed = await client.callTool({ name: "browser_fill", arguments: { ref: "e2", value: "lamp" } });
      expect(JSON.stringify(typed)).not.toContain("Searched");
      const submitted = await client.callTool({
        name: "browser_fill",
        arguments: { ref: "e2", value: "lamp", submit: true },
      });
      expect(JSON.stringify(submitted)).toContain("Searched lamp");

      // Stale ref must fail fast (<500ms) with a helpful error and fresh snapshot
      const staleStart = performance.now();
      const staleResult = await client.callTool({
        name: "browser_click",
        arguments: { ref: "e999" },
      });
      const staleDurationMs = performance.now() - staleStart;
      expect(staleDurationMs).toBeLessThan(500);
      expect(staleResult.isError).toBe(true);
      const staleText = JSON.stringify(staleResult);
      expect(staleText).toContain("stale or missing");
      expect(staleText).toContain("e999");
      expect(staleText).toContain("Click Me");
    } finally {
      await client.close();
    }
  });

  it("fails fast on stale refs in createBrowserToolkit without waiting for Playwright 30s timeout", async () => {
    const server = createServer((_req: IncomingMessage, res: ServerResponse) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!doctype html><html><head><title>Stale Ref Test</title></head><body><button>Submit</button></body></html>",
      );
    });
    await new Promise<void>((resolveListen) => {
      server.listen(0, "127.0.0.1", () => resolveListen());
    });
    openServers.push(server);
    const addr = server.address();
    if (addr === null || typeof addr === "string") {
      throw new Error("Expected numeric server port");
    }

    const toolkit = await createBrowserToolkit({
      appUrl: `http://127.0.0.1:${addr.port}`,
    });
    try {
      await toolkit.callTool("browser_snapshot", {});
      const startedAt = performance.now();
      const res = await toolkit.callTool("browser_click", { ref: "e999" });
      const elapsedMs = performance.now() - startedAt;

      expect(elapsedMs).toBeLessThan(500);
      expect(res).toMatchObject({
        error: 'Ref "e999" is stale or missing. Use a ref from the latest snapshot.',
        snapshot: {
          title: "Stale Ref Test",
          controls: [expect.objectContaining({ tag: "button", text: "Submit" })],
        },
      });
      const calls = toolkit.getToolCalls();
      expect(calls[calls.length - 1]?.isError).toBe(true);
    } finally {
      await toolkit.close();
    }
  });

  it("deregisters signal cleanup listeners on normal exit and terminates detached child on parent SIGTERM", async () => {
    const emitter = new EventEmitter();
    const ok = await spawnClaudeCli(
      process.execPath,
      ["-e", 'process.stdout.write("hello")'],
      5_000,
      { signalTarget: emitter },
    );
    expect(ok.stdout).toBe("hello");
    expect(ok.exitCode).toBe(0);
    expect(emitter.listenerCount("SIGINT")).toBe(0);
    expect(emitter.listenerCount("SIGTERM")).toBe(0);
    expect(emitter.listenerCount("exit")).toBe(0);

    const sigEmitter = new EventEmitter();
    const childPromise = spawnClaudeCli(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)"],
      10_000,
      { signalTarget: sigEmitter, killGraceMs: 200 },
    );

    expect(sigEmitter.listenerCount("SIGINT")).toBe(1);
    expect(sigEmitter.listenerCount("SIGTERM")).toBe(1);
    expect(sigEmitter.listenerCount("exit")).toBe(1);

    sigEmitter.emit("SIGTERM");
    await expect(childPromise).rejects.toThrow("Claude CLI aborted due to parent SIGTERM");
    expect(sigEmitter.listenerCount("SIGINT")).toBe(0);
    expect(sigEmitter.listenerCount("SIGTERM")).toBe(0);
    expect(sigEmitter.listenerCount("exit")).toBe(0);
  });
});
