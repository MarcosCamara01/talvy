import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type RequestListener, type Server } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createBrowserToolkit, runBenchmark, type BenchmarkConfig, type TaskRunRecord } from "../src/index.js";

/** Stands in for Claude Code: writes down how it was started, then plays one tool call and an answer. */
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
const events = [
  { type: "system", subtype: "init", model: "claude-haiku-5-5", claude_code_version: "2.1.0", mcp_servers: [{ name: "app", status: process.env.FAKE_SERVER_STATUS ?? "connected" }] },
  { type: "assistant", timestamp: "2026-01-01T00:00:00.000Z", message: { content: [{ type: "tool_use", id: "t1", name: "mcp__app__look", input: { page: 2 } }] } },
  { type: "user", timestamp: "2026-01-01T00:00:00.250Z", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "x".repeat(2000) }] }] } },
  { type: "result", subtype: process.env.FAKE_RESULT ?? "success", result: "Done.", duration_api_ms: 90, total_cost_usd: 0.01, usage: { input_tokens: 10, output_tokens: 5 } },
];
for (const event of events) console.log(JSON.stringify(event));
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

  it("records what each tool answered, the exact model and the time spent on the model", async () => {
    const { runs } = await runBenchmark(makeConfig({ runners: ["talvy"] }));

    expect(runs[0]).toMatchObject({
      modelId: "claude-haiku-5-5",
      client: "Claude Code 2.1.0",
      apiDurationMs: 90,
      costUsd: 0.01,
      toolCalls: [{ name: "look", args: { page: 2 }, durationMs: 250, isError: false, result: "x".repeat(2000) }],
    } satisfies Partial<TaskRunRecord>);
  });

  it("does not blame the model when its tools never arrived", async () => {
    vi.stubEnv("FAKE_SERVER_STATUS", "failed");
    const { runs, summaries } = await runBenchmark(makeConfig({ runners: ["talvy"] }));

    expect(runs[0]).toMatchObject({ passed: false, error: expect.stringContaining('MCP server as "failed"') });
    expect(summaries[0]).toMatchObject({ erroredRuns: 2, passedRuns: 0 });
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
