/**
 * Runs the held-out freight benchmark, or goes on where it stopped.
 *
 *   node packages/benchmark/heldout-freight/run.mjs <model> <repetitions> <output prefix> <frozen commit>
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { defineBenchmark, formatBenchmarkHtml, runBenchmark, summarizeRunnerRuns } from "../dist/index.js";
import { startFreightServers } from "./servers.mjs";
import { FREIGHT_TASKS } from "./tasks.mjs";

export const RUNNERS = ["browser", "baseline-mcp", "talvy"];
export const MAX_STEPS = 40;
const TIMEOUT_MS = 300_000;
const NAME = "Held-out freight desk (11 tables, 15 tasks: browser, blind hand-written MCP, Talvy v0.6)";
/** What has to be the same as in the frozen commit. */
const FROZEN_PATHS = ["packages", "pnpm-lock.yaml"];

/** The account or the API failed, and not the agent. Such a run is kept under `interruptions` and done again. */
const INTERRUPTION =
  /(?:usage|session|weekly|rate|5-hour) limit|limit reached|hit your .*limit|overloaded|API Error: (?:401|403|429|5\d\d)|credit balance|please run \/login|connection error/i;
export const isInterruption = (run) => run.error !== undefined && !run.timedOut && INTERRUPTION.test(run.error);

/** Every run in the order in which it happens. Runners take turns and swap places. */
export function planRuns(repetitions, tasks = FREIGHT_TASKS) {
  return Array.from({ length: repetitions }, (_, index) => index + 1).flatMap((repetition) =>
    tasks.flatMap((task, taskIndex) => {
      const first = (repetition - 1 + taskIndex) % RUNNERS.length;
      return [...RUNNERS.slice(first), ...RUNNERS.slice(0, first)].map((runner) => ({ repetition, task, runner }));
    }),
  );
}

export function buildFreightConfig(servers, { provider, runners = RUNNERS, tasks = FREIGHT_TASKS, repetitions = 1 }) {
  return defineBenchmark({
    name: NAME,
    appUrl: `${servers.baseUrl}/`,
    mcpUrl: `${servers.baseUrl}/talvy-mcp`,
    mcpHeaders: servers.headers,
    baselineMcp: { transport: "http", url: `${servers.baseUrl}/baseline-mcp`, headers: servers.headers },
    runners,
    repetitions,
    maxSteps: MAX_STEPS,
    provider,
    reset: servers.reset,
    getState: servers.getState,
    tasks,
  });
}

async function writeAtomic(path, content) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(`${path}.part`, content, "utf8");
  await rename(`${path}.part`, path);
}

const keyOf = ({ repetition, taskId, runner }) => `${repetition} ${taskId} ${runner}`;

/** Does the runs that the file doesn't have yet. Returns `false` when the account or the API stopped it. */
export async function runFreightBenchmark({ servers, provider, repetitions, outPrefix, meta = {}, onRun = undefined }) {
  const jsonPath = `${outPrefix}.json`;
  const saved = existsSync(jsonPath) ? JSON.parse(await readFile(jsonPath, "utf8")) : undefined;
  if (saved !== undefined && (saved.frozenCommit !== meta.frozenCommit || saved.repetitions !== repetitions)) {
    throw new Error(`${jsonPath} belongs to another commit or number of repetitions.`);
  }
  const runs = saved?.runs ?? [];
  const interruptions = saved?.interruptions ?? [];
  const toolDefinitions = {
    "baseline-mcp": await servers.describeTools("/baseline-mcp"),
    talvy: await servers.describeTools("/talvy-mcp"),
  };
  const plan = planRuns(repetitions);
  const finished = new Set(runs.map(keyOf));

  for (const { repetition, task, runner } of plan) {
    if (finished.has(keyOf({ repetition, taskId: task.id, runner }))) continue;
    const single = await runBenchmark(buildFreightConfig(servers, { provider, runners: [runner], tasks: [task] }));
    const run = { ...single.runs[0], repetition };
    const interrupted = isInterruption(run);
    if (interrupted) {
      interruptions.push({ at: single.generatedAt, taskId: task.id, runner, repetition, error: run.error, costUsd: run.costUsd });
    } else {
      runs.push(run);
    }
    const report = {
      ...single,
      ...meta,
      startedAt: saved?.startedAt ?? meta.startedAt,
      repetitions,
      plannedRuns: plan.length,
      runners: RUNNERS,
      setup: { ...single.setup, tasks: FREIGHT_TASKS.map(({ id, prompt }) => ({ id, prompt })) },
      toolDefinitions,
      summaries: RUNNERS.map((name) => summarizeRunnerRuns(name, runs.filter((item) => item.runner === name))),
      interruptions,
      runs,
    };
    await writeAtomic(jsonPath, `${JSON.stringify(report, null, 2)}\n`);
    await writeAtomic(`${outPrefix}.html`, formatBenchmarkHtml(report));
    onRun?.(run, { done: runs.length, total: plan.length, interrupted });
    if (interrupted) return false;
  }
  return true;
}

function requireFrozen(commit) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const full = git("rev-parse", "--verify", `${commit}^{commit}`);
  const changed = git("diff", "--name-only", full, "--", ...FROZEN_PATHS);
  const untracked = git("ls-files", "--others", "--exclude-standard", "--", ...FROZEN_PATHS);
  if (changed !== "" || untracked !== "") throw new Error(`These files differ from ${full}:\n${changed}\n${untracked}`);
  return full;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [, , model, rawRepetitions, rawPrefix, commit] = process.argv;
  const repetitions = Number(rawRepetitions);
  if (!model || !Number.isInteger(repetitions) || repetitions < 1 || !rawPrefix || !commit) {
    throw new Error("Usage: run.mjs <model> <repetitions> <output prefix> <frozen commit>");
  }
  const meta = { frozenCommit: requireFrozen(commit), startedAt: new Date().toISOString() };
  const servers = await startFreightServers();
  try {
    const complete = await runFreightBenchmark({
      servers,
      provider: { kind: "claude-cli", model, timeoutMs: TIMEOUT_MS },
      repetitions,
      outPrefix: resolve(rawPrefix),
      meta,
      onRun: (run, { done, total, interrupted }) => {
        const status = interrupted ? "INTERRUPTED" : run.passed ? "PASS" : run.wrongWrite ? "WRONG WRITE" : "FAIL";
        const failedCalls = run.toolCalls.filter((call) => call.isError).length;
        console.log(
          `[${done}/${total}] ${run.taskId} | ${run.runner} | ${run.repetition} | ${status} | ${run.totalTokens} tokens | ${run.toolCallCount} calls, ${failedCalls} failed | ${(run.durationMs / 1000).toFixed(1)} s | $${run.costUsd.toFixed(5)}${run.reason === undefined ? "" : ` | ${run.reason}`}`,
        );
      },
    });
    if (!complete) {
      console.log("Interrupted. Run the same command again to go on.");
      process.exitCode = 75;
    }
  } finally {
    await servers.close();
  }
}
