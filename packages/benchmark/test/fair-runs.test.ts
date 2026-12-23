import { readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type RequestListener, type Server } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createBrowserToolkit,
  formatBenchmarkHtml,
  formatTerminalTable,
  runBenchmark,
  summarizeRunnerRuns,
  writeBenchmarkArtifacts,
  type BenchmarkConfig,
  type TaskRunRecord,
} from "../src/index.js";

/** Stands in for Claude Code: writes down how it was started, then plays one tool call and an answer, or hangs. */
const FAKE_CLAUDE = `#!/usr/bin/env node
import { appendFileSync, readFileSync, readdirSync } from "node:fs";
const args = process.argv.slice(2);
const option = (name) => args[args.indexOf(name) + 1];
appendFileSync(process.env.FAKE_LOG, JSON.stringify({
  cwd: process.cwd(),
  files: readdirSync("."),
  variables: Object.keys(process.env),
  prompt: option("-p"),
  systemPrompt: option("--system-prompt"),
  server: JSON.parse(readFileSync(option("--mcp-config"), "utf8")).mcpServers.app,
}) + "\\n");
const { FAKE_SERVERS, FAKE_RESULT, FAKE_COST, FAKE_HANG, FAKE_EXIT } = process.env;
process.exitCode = Number(FAKE_EXIT ?? 0);
const started = (written, read) => ({ type: "stream_event", event: { type: "message_start", message: { usage: { input_tokens: 2, cache_creation_input_tokens: written, cache_read_input_tokens: read, output_tokens: 1 } } } });
const ended = (output) => ({ type: "stream_event", event: { type: "message_delta", usage: { output_tokens: output } } });
const events = [
  { type: "system", subtype: "init", model: "claude-haiku-5-5", claude_code_version: "2.1.0", mcp_servers: JSON.parse(FAKE_SERVERS ?? '[{ "name": "app", "status": "connected" }]') },
  started(100, 50),
  { type: "assistant", timestamp: "2026-01-01T00:00:00.000Z", message: { content: [{ type: "tool_use", id: "t1", name: "mcp__app__look", input: { page: 2 } }] } },
  ended(20),
  { type: "user", timestamp: "2026-01-01T00:00:00.250Z", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "x".repeat(2000) }] }] } },
  started(30, 150),
  ended(5),
  { type: "result", subtype: FAKE_RESULT ?? "success", result: "Done.", duration_api_ms: 90, ...(FAKE_COST === "" ? {} : { total_cost_usd: 0.01 }), usage: { input_tokens: 4, cache_creation_input_tokens: 130, cache_read_input_tokens: 200, output_tokens: 25 } },
];
for (const event of FAKE_HANG ? events.slice(0, 5) : events) console.log(JSON.stringify(event));
if (FAKE_HANG) setInterval(() => {}, 1000);
`;

const startSchema = z.object({
  cwd: z.string(),
  files: z.array(z.string()),
  variables: z.array(z.string()),
  prompt: z.string(),
  systemPrompt: z.string(),
  server: z.object({
    headers: z.record(z.string(), z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
  }),
});

describe("runs that treat every runner alike", () => {
  let dir: string;
  let claudePath: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "talvy-fair-"));
    claudePath = join(dir, "claude.mjs");
    await writeFile(claudePath, FAKE_CLAUDE, "utf8");
    await chmod(claudePath, 0o755);
    vi.stubEnv("FAKE_LOG", join(dir, "starts.jsonl"));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });

  async function readStarts(): Promise<readonly z.infer<typeof startSchema>[]> {
    const text = await readFile(join(dir, "starts.jsonl"), "utf8");
    return text
      .trim()
      .split("\n")
      .map((line) => startSchema.parse(JSON.parse(line)));
  }

  function makeConfig(overrides: Partial<BenchmarkConfig> = {}): BenchmarkConfig {
    const headers = { cookie: "" };
    let users = 0;
    return {
      appUrl: "http://127.0.0.1:9/",
      mcpUrl: "http://127.0.0.1:9/mcp",
      mcpHeaders: headers,
      baselineMcp: { transport: "http", url: "http://127.0.0.1:9/baseline", headers },
      runners: ["browser", "baseline-mcp", "talvy"],
      repetitions: 1,
      provider: { kind: "claude-cli", model: "haiku", claudePath },
      reset: () => {
        users += 1;
        headers.cookie = `session=user-${users}`;
      },
      tasks: [
        { id: "first", prompt: "Find the lamp.", verify: () => true },
        { id: "second", prompt: "Find the chair.", verify: () => true },
      ],
      ...overrides,
    };
  }

  it("starts Claude Code in an empty folder, without the session of whoever started the benchmark", async () => {
    vi.stubEnv("CLAUDECODE", "1");
    vi.stubEnv("CLAUDE_CODE_ENTRYPOINT", "cli");
    vi.stubEnv("CLAUDE_CODE_SESSION_ID", "outer");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "sign-in");
    vi.stubEnv("ANTHROPIC_API_KEY", "sign-in");

    await runBenchmark(makeConfig());

    const starts = await readStarts();
    expect(starts).toHaveLength(6);
    for (const start of starts) {
      expect(start.files).toEqual(["mcp.json"]);
      expect(basename(start.cwd)).toMatch(/^session-\w+$/);
      expect(start.variables).toEqual(expect.arrayContaining(["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "PATH"]));
      expect(start.variables).not.toEqual(expect.arrayContaining(["CLAUDECODE"]));
      expect(start.variables).not.toEqual(expect.arrayContaining(["CLAUDE_CODE_ENTRYPOINT"]));
      expect(start.variables).not.toEqual(expect.arrayContaining(["CLAUDE_CODE_SESSION_ID"]));
    }
  });

  it("gives every runner the same prompts and a user of its own", async () => {
    const report = await runBenchmark(makeConfig());

    const starts = await readStarts();
    expect(new Set(starts.map((start) => start.systemPrompt))).toEqual(new Set([report.setup.systemPrompt]));
    expect(report.setup.systemPrompt).not.toMatch(/benchmark|test|browser|mcp|talvy/i);
    expect(starts.map((start) => start.prompt)).toEqual([
      ...Array<string>(3).fill("Find the lamp."),
      ...Array<string>(3).fill("Find the chair."),
    ]);
    const cookies = starts.map(({ server }) => server.headers?.["cookie"] ?? server.env?.["TALVY_BENCHMARK_COOKIE"]);
    expect(cookies).toEqual([1, 2, 3, 4, 5, 6].map((user) => `session=user-${user}`));
  });

  it("lets the runners take turns and reports every run as it ends", async () => {
    const seen: string[] = [];
    const report = await runBenchmark(makeConfig(), {
      onRun: (run, { done, total }) => seen.push(`${done}/${total} ${run.taskId} ${run.runner}`),
    });

    expect(seen).toEqual([
      "1/6 first browser",
      "2/6 first baseline-mcp",
      "3/6 first talvy",
      "4/6 second baseline-mcp",
      "5/6 second talvy",
      "6/6 second browser",
    ]);
    expect(report.runs.map((run) => run.runner)).toEqual(seen.map((line) => line.split(" ")[2]));
  });

  it("records what each tool answered, the exact model, and the time and tokens spent on it", async () => {
    const { runs, summaries } = await runBenchmark(makeConfig({ runners: ["talvy"] }));

    expect(runs[0]).toMatchObject({
      modelId: "claude-haiku-5-5",
      client: "Claude Code 2.1.0",
      apiDurationMs: 90,
      costUsd: 0.01,
      uncachedInputTokens: 134,
      cachedInputTokens: 200,
      outputTokens: 25,
      requests: [
        { uncachedInputTokens: 102, cacheWriteTokens: 100, cachedInputTokens: 50, outputTokens: 20 },
        { uncachedInputTokens: 32, cacheWriteTokens: 30, cachedInputTokens: 150, outputTokens: 5 },
      ],
      toolCalls: [{ name: "look", args: { page: 2 }, durationMs: 250, isError: false, result: "x".repeat(2000) }],
    } satisfies Partial<TaskRunRecord>);
    expect(runs[0]).not.toHaveProperty("costUnknown");
    expect(summaries[0]).toMatchObject({ totalCostUsd: 0.02, unknownCostRuns: 0 });
  });

  it.each([
    ["failed", '[{ "name": "app", "status": "failed" }]'],
    ["missing", '[{ "name": "other", "status": "connected" }]'],
    ["missing", "[]"],
  ])("does not blame the model when its tools never arrived (%s in %s)", async (status, servers) => {
    vi.stubEnv("FAKE_SERVERS", servers);
    const { runs, summaries } = await runBenchmark(makeConfig({ runners: ["talvy"] }));

    expect(runs[0]).toMatchObject({ passed: false, error: expect.stringContaining(`MCP server as "${status}"`) });
    expect(summaries[0]).toMatchObject({ erroredRuns: 2, passedRuns: 0 });
  });

  it("keeps the calls, tokens and time of a run that hits the time limit", async () => {
    vi.stubEnv("FAKE_HANG", "1");
    const timeoutMs = 2_000;
    const report = await runBenchmark(
      makeConfig({
        runners: ["talvy"],
        provider: { kind: "claude-cli", claudePath, timeoutMs },
        tasks: [{ id: "slow", prompt: "Take your time.", verify: () => true }],
      }),
    );

    expect(report.runs[0]).toMatchObject({
      passed: false,
      timedOut: true,
      error: "Claude CLI timed out after 2000ms",
      uncachedInputTokens: 102,
      cachedInputTokens: 50,
      outputTokens: 20,
      costUnknown: true,
      toolCalls: [{ name: "look", result: "x".repeat(2000) }],
    });
    expect(report.summaries[0]).toMatchObject({ erroredRuns: 1, medianTotalTokens: 172, unknownCostRuns: 1 });
    expect(report.summaries[0]?.medianLatencyMs).toBeGreaterThanOrEqual(timeoutMs);
    expect(formatTerminalTable(report)).toContain("$0.0000 + 1 unknown");
    expect(formatBenchmarkHtml(report)).toContain("$0.0000 + 1 unknown");
  });

  it("never makes up a cost that Claude Code did not report", async () => {
    vi.stubEnv("FAKE_COST", "");
    const { runs, summaries } = await runBenchmark(makeConfig({ runners: ["talvy"] }));

    expect(runs[0]).toMatchObject({ passed: true, costUsd: 0, costUnknown: true });
    expect(summaries[0]).toMatchObject({ passedRuns: 2, totalCostUsd: 0, medianCostUsd: 0, unknownCostRuns: 2 });
  });

  it("does not trust a success that ended with an error code, but keeps what was measured", async () => {
    vi.stubEnv("FAKE_EXIT", "42");
    const { runs } = await runBenchmark(makeConfig({ runners: ["talvy"] }));

    expect(runs[0]).toMatchObject({
      passed: false,
      error: "Claude CLI exited with code 42",
      totalTokens: 359,
      costUsd: 0.01,
    });
  });

  it("goes on after a run that could not start, and does not judge it by what the last user left behind", async () => {
    let resets = 0;
    const config = makeConfig({
      reset: () => {
        resets += 1;
        if (resets === 2) {
          throw new Error("The shop is closed");
        }
      },
      tasks: [{ id: "read-only", prompt: "Only look.", verify: () => ({ passed: false, wrongWrite: true }) }],
    });
    const { runs, summaries } = await runBenchmark(config);

    expect(runs.map((run) => run.runner)).toEqual(["browser", "baseline-mcp", "talvy"]);
    expect(runs.map((run) => run.wrongWrite)).toEqual([true, false, true]);
    expect(runs[1]).toMatchObject({ passed: false, error: "The run could not start: The shop is closed" });
    expect(summaries[1]).toMatchObject({ totalRuns: 1, erroredRuns: 1, successRate: 0 });
  });

  it("compares no costs when one side has a run without a cost", async () => {
    const report = await runBenchmark(makeConfig());
    const costDeltas = (runs: readonly TaskRunRecord[]) =>
      formatTerminalTable({ ...report, runs, summaries: report.runners.map((runner) => summarizeRunnerRuns(runner, runs)) })
        .match(/Estimated USD cost: .*/g)
        ?.map((line) => line.split(/\s+/).at(-1));

    expect(costDeltas(report.runs)).toEqual(["0.0%", "0.0%"]);
    expect(costDeltas(report.runs.map((run) => (run.runner === "talvy" ? { ...run, costUsd: 0 } : run)))).toEqual(["n/a", "n/a"]);
  });

  it("stops at once when not even the first run can start", async () => {
    const reset = vi.fn(() => Promise.reject(new Error("The shop is closed")));
    await expect(runBenchmark(makeConfig({ reset }))).rejects.toThrow("The shop is closed");
    expect(reset).toHaveBeenCalledOnce();
  });

  it("saves the results after every run, so stopping halfway loses nothing", async () => {
    const outDir = join(dir, "out");
    const saved: string[] = [];
    const savedSchema = z.object({ plannedRuns: z.number(), runs: z.array(z.unknown()) });
    await runBenchmark(makeConfig(), {
      outDir,
      onRun: () => {
        const { plannedRuns, runs } = savedSchema.parse(JSON.parse(readFileSync(join(outDir, "talvy-benchmark.json"), "utf8")));
        const note = /only \d+ of \d+ runs/.exec(readFileSync(join(outDir, "talvy-benchmark.html"), "utf8"));
        saved.push(`${runs.length}/${plannedRuns} ${note?.[0] ?? "complete"}`);
      },
    });

    expect(saved).toEqual([
      ...[1, 2, 3, 4, 5].map((done) => `${done}/6 only ${done} of 6 runs`),
      "6/6 complete",
    ]);
  });

  it("keeps the saved results when new ones cannot be written", async () => {
    const outDir = join(dir, "out");
    const report = await runBenchmark(makeConfig(), { outDir });
    const file = join(outDir, "talvy-benchmark.json");
    const saved = await readFile(file, "utf8");
    await mkdir(`${file}.part`);

    await expect(writeBenchmarkArtifacts({ ...report, name: "new" }, { outDir })).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe(saved);
  });

  it("gives both reasons when a run broke off and could not be checked either", async () => {
    vi.stubEnv("FAKE_RESULT", "error_max_turns");
    const getState = () => Promise.reject(new Error("database is locked"));
    const { runs } = await runBenchmark(makeConfig({ runners: ["talvy"], getState }));

    expect(runs[0]?.error).toBe("Done. (and the result could not be checked: database is locked)");
  });

  it("counts a wrong write even when the run breaks off", async () => {
    vi.stubEnv("FAKE_RESULT", "error_max_turns");
    const { runs, summaries } = await runBenchmark(
      makeConfig({
        runners: ["talvy"],
        getState: () => ({ cart: ["a lamp nobody asked for"] }),
        tasks: [
          {
            id: "read-only",
            prompt: "Only look.",
            verify: ({ state }) => ({ passed: true, wrongWrite: JSON.stringify(state).includes("lamp") }),
          },
        ],
      }),
    );

    expect(runs[0]).toMatchObject({ passed: false, wrongWrite: true, error: "Done." });
    expect(summaries[0]).toMatchObject({ passedRuns: 0, erroredRuns: 1, wrongWrites: 1 });
  });
});

describe("the summary of runs that broke off", () => {
  const base: TaskRunRecord = {
    taskId: "t",
    runner: "talvy",
    repetition: 1,
    passed: true,
    wrongWrite: false,
    answer: "",
    durationMs: 1_000,
    toolCalls: [],
    toolCallCount: 1,
    uncachedInputTokens: 100,
    cachedInputTokens: 0,
    outputTokens: 0,
    totalTokens: 100,
    costUsd: 0.01,
  };
  const silent = { ...base, passed: false, error: "broke off", uncachedInputTokens: 0, totalTokens: 0, costUsd: 0 };

  it("counts the time of a silent timeout, but not that of a crash at the start", () => {
    const timeout: TaskRunRecord = { ...silent, durationMs: 300_000, timedOut: true, costUnknown: true };
    const crash: TaskRunRecord = { ...silent, durationMs: 5 };

    expect(summarizeRunnerRuns("talvy", [base, timeout, crash])).toMatchObject({
      medianLatencyMs: 150_500,
      medianTotalTokens: 100,
    });
  });

  it("does not let an unknown cost pull the median down", () => {
    const unpriced: TaskRunRecord = { ...base, costUsd: 0, costUnknown: true };

    expect(summarizeRunnerRuns("talvy", [base, unpriced])).toMatchObject({
      medianCostUsd: 0.01,
      totalCostUsd: 0.01,
      unknownCostRuns: 1,
    });
  });
});

describe("browser snapshots", () => {
  let server: Server | undefined;

  afterEach(async () => {
    await new Promise((resolve) => (server === undefined ? resolve(undefined) : server.close(resolve)));
    server = undefined;
  });

  async function serve(handler: RequestListener): Promise<string> {
    const started = createServer(handler);
    server = started;
    await new Promise<void>((resolve) => started.listen(0, "127.0.0.1", resolve));
    const address = started.address();
    if (address === null || typeof address === "string") {
      throw new Error("Expected a port");
    }
    return `http://127.0.0.1:${address.port}/`;
  }

  it("need a first page that works", async () => {
    const appUrl = await serve((_req, res) => {
      res.statusCode = 500;
      res.end("Something went wrong");
    });
    await expect(createBrowserToolkit({ appUrl: `${appUrl}store?key=secret` })).rejects.toThrow(
      `${appUrl}store answered with HTTP 500.`,
    );
  });

  it("show what an action led to, also when the data takes a while", async () => {
    const appUrl = await serve((req, res) => {
      if (req.url?.startsWith("/data") === true) {
        setTimeout(() => res.end(`Loaded ${req.url}`), 400);
        return;
      }
      res.setHeader("content-type", "text/html");
      res.end(`<title>Shop</title><p id="out">Nothing yet</p>
        <select aria-label="Category"><option>all</option><option>audio</option></select>
        <input aria-label="Search" /><input type="checkbox" aria-label="In stock" /><button>Next</button>
        <script>
          const load = async (name) => {
            out.textContent = "Loading";
            out.textContent = await (await fetch("/data-" + name)).text();
          };
          document.querySelector("select").onchange = () => load("select");
          document.querySelector("input").oninput = () => load("fill");
          document.querySelector("[type=checkbox]").onchange = () => load("check");
          document.querySelector("button").onclick = () => load("click");
        </script>`);
    });
    const toolkit = await createBrowserToolkit({ appUrl });
    const snapshotSchema = z.object({ text: z.string(), controls: z.array(z.object({ ref: z.string() })) });
    try {
      let page = snapshotSchema.parse(await toolkit.callTool("browser_snapshot", {}));
      const act = async (tool: string, control: number, args: Record<string, unknown> = {}): Promise<string> => {
        page = snapshotSchema.parse(await toolkit.callTool(tool, { ref: page.controls[control]?.ref, ...args }));
        return page.text;
      };

      expect(await act("browser_select", 0, { value: "audio" })).toContain("Loaded /data-select");
      expect(await act("browser_fill", 1, { value: "mic" })).toContain("Loaded /data-fill");
      expect(await act("browser_check", 2)).toContain("Loaded /data-check");
      expect(await act("browser_click", 3)).toContain("Loaded /data-click");
    } finally {
      await toolkit.close();
    }
  });

  it("let a control keep its ref while it is the same control, and never pass a ref on", async () => {
    const appUrl = await serve((_req, res) => {
      res.setHeader("content-type", "text/html");
      res.end(`<input aria-label="Search" /><button>Lamp</button><button>Desk</button><p id="out"></p>
        <script>
          const [lamp, desk] = document.querySelectorAll("button");
          desk.onclick = () => (out.textContent = "Added the desk");
          document.querySelector("input").oninput = () => {
            lamp.textContent = "Chair";
            document.body.append(desk.cloneNode(true));
          };
        </script>`);
    });
    const toolkit = await createBrowserToolkit({ appUrl });
    const pageSchema = z.object({ controls: z.array(z.object({ ref: z.string(), text: z.string().default("") })) });
    const show = (page: unknown): readonly string[] =>
      pageSchema.parse(page).controls.map(({ ref, text }) => `${ref} ${text}`.trim());
    try {
      expect(show(await toolkit.callTool("browser_snapshot", {}))).toEqual(["e1", "e2 Lamp", "e3 Desk"]);
      expect(show(await toolkit.callTool("browser_fill", { ref: "e1", value: "a" }))).toEqual([
        "e1",
        "e4 Chair",
        "e3 Desk",
        "e5 Desk",
      ]);
      expect(await toolkit.callTool("browser_click", { ref: "e2" })).toMatchObject({
        error: expect.stringContaining('Ref "e2" is stale'),
      });
      expect(await toolkit.callTool("browser_click", { ref: "e3" })).toMatchObject({
        text: expect.stringContaining("Added the desk"),
      });
    } finally {
      await toolkit.close();
    }
  });

  it("name a select by its label, without the options inside it", async () => {
    const appUrl = await serve((_req, res) => {
      res.setHeader("content-type", "text/html");
      res.end(`<label>Sort by <select><option>Price</option><option>Name</option></select></label>`);
    });
    const toolkit = await createBrowserToolkit({ appUrl });
    try {
      expect(await toolkit.callTool("browser_snapshot", {})).toMatchObject({ controls: [{ label: "Sort by", value: "Price" }] });
    } finally {
      await toolkit.close();
    }
  });
});
