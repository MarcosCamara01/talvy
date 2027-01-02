import { runCallCommand } from "./commands/call.js";
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { BenchmarkRegressionError, formatTerminalTable } from "@talvy/benchmark";
import type { TalvyMcpStdioHandle } from "@talvy/mcp";
import { runAuditCommand } from "./commands/audit.js";
import { runBenchmarkCommand } from "./commands/benchmark.js";
import {
  runBuildStaticCommand,
  type BuildStaticOptions,
  type StaticHeadersTarget,
} from "./commands/build-static.js";
import type { StaticEdgeTarget } from "./static/edge-middleware.js";
import { runInitCommand, type InitCommandOptions } from "./commands/init.js";
import { runMcpStaticCommand } from "./commands/mcp-static.js";
import {
  listSkillFiles,
  runSkillInstallCommand,
  runSkillPrintCommand,
} from "./commands/skill.js";

const CLI_VERSION = "0.9.0";

const AUDIT_FLAGS = ["--format", "--dir", "--url", "--json", "--html", "--fail-under"] as const;

const DEFAULT_BENCHMARK_CONFIG_CANDIDATES = [
  "talvy.benchmark.ts",
  "talvy.benchmark.mjs",
  "talvy.benchmark.js",
] as const;

export type ParsedCliCommand =
  | { readonly kind: "help" }
  | { readonly kind: "version" }
  | { readonly kind: "call"; readonly tool: string; readonly input: string; readonly url: string }
  | (InitCommandOptions & {
      readonly kind: "init";
      readonly dryRun: boolean;
      readonly yes: boolean;
      readonly memory?: boolean;
      readonly source?: true;
      readonly client?: true;
      readonly skill?: false;
    })
  | (BuildStaticOptions & {
      readonly kind: "init_static";
    })
  | (BuildStaticOptions & {
      readonly kind: "build_static";
    })
  | {
      readonly kind: "mcp_static";
      readonly dir: string;
    }
  | {
      readonly kind: "audit";
      readonly format?: "markdown";
      readonly dir?: string;
      readonly url?: string;
      readonly jsonPath?: string;
      readonly htmlPath?: string;
      readonly failUnder?: number;
    }
  | {
      readonly kind: "benchmark";
      readonly configPath?: string;
      readonly repetitions?: number;
      readonly outDir?: string;
      readonly failOnRegression: boolean;
    }
  | {
      readonly kind: "skill_print";
      readonly file?: string;
    }
  | {
      readonly kind: "skill_install";
      readonly target?: string;
      readonly dir: string;
      readonly dryRun: boolean;
      readonly yes: boolean;
    };

export function formatHelpText(): string {
  return [
    `talvy v${CLI_VERSION} - Typed entity & MCP runtime toolkit`,
    "",
    "Usage:",
    "  npx @talvy/cli init [--dir <path>] [--framework next|hono|express] [--memory | --database] [--source | --client] [--no-skill] [--dry-run] [--yes]",
    "  npx @talvy/cli init --static [--dir <path>] [--out <outDir>] [--origin <url>] [--base-path <path>] [--name <name>] [--description <desc>] [--headers cloudflare|vercel|netlify|both|all] [--edge cloudflare|vercel|netlify|both|all] [--dry-run]",
    "  npx @talvy/cli build --static <dir> [--out <outDir>] [--origin <url>] [--base-path <path>] [--name <name>] [--description <desc>] [--headers cloudflare|vercel|netlify|both|all] [--edge cloudflare|vercel|netlify|both|all] [--dry-run]",
    "  npx @talvy/cli mcp --static <dir>",
    "  npx @talvy/cli call <tool> '<JSON object>' --url <MCP endpoint>",
    "  npx @talvy/cli audit [--format markdown] [--dir <path>] [--url <http(s)://...>] [--json <path>] [--html <path>] [--fail-under <score>]",
    "  npx @talvy/cli benchmark [--config <path>] [--repetitions <n>] [--out <dir>] [--fail-on-regression]",
    "  npx @talvy/cli skill print [<file>]",
    "  npx @talvy/cli skill install [--target claude|codex|cursor|agents|<path>] [--dir <path>] [--dry-run] [--yes]",
    "  npx @talvy/cli --help",
    "  npx @talvy/cli --version",
    "",
    "Commands:",
    "  init       Detect framework & ORM, introspect schemas, run security classification, and scaffold Talvy files.",
    "             --memory (default) needs no migrations. Use --database for shared, durable approvals.",
    "             --source starts from an entity that reads from your own API or service, for apps without tables.",
    "             --client scaffolds browser-only client actions with @talvy/client and Zod, with no backend or database.",
    "             --static indexes a static HTML site into Markdown, llms.txt, /.well-known/talvy.json, and /talvy/browser.js.",
    "             --no-skill skips the project skill in .agents/skills/talvy.",
    "  build      Build static site agent artifacts (--static <dir>) with clean Markdown, discovery files, and browser bundle.",
    "  mcp        Start a local stdio MCP server for a built static site (--static <dir>).",
    "  call       Invoke one MCP tool. Set TALVY_TOKEN for bearer authentication.",
    "  audit      Score how ready an app is for agents, from its schema and routes (--dir) or from a live page (--url, needs Playwright).",
    "  benchmark  Run a Talvy benchmark configuration, print summary metrics, and optionally emit JSON/HTML artifacts.",
    "  skill      Print or install the official Talvy coding-agent skill (SKILL.md and references).",
  ].join("\n");
}

function readFlagValue(
  args: readonly string[],
  index: number,
  flagName: string,
): string {
  const nextValue = args[index + 1];
  if (nextValue === undefined || nextValue.startsWith("--") || nextValue === "") {
    throw new Error(`Missing value for flag ${flagName}.`);
  }
  return nextValue;
}

function readInlineFlagValue(token: string, flagName: string): string {
  const value = token.slice(flagName.length + 1);
  if (value === "") {
    throw new Error(`Missing value for flag ${flagName}.`);
  }
  return value;
}

function parseStaticTargetFlag(
  flagName: "--headers" | "--edge",
  value: string,
): StaticHeadersTarget & StaticEdgeTarget {
  if (
    value !== "cloudflare" &&
    value !== "vercel" &&
    value !== "netlify" &&
    value !== "both" &&
    value !== "all"
  ) {
    throw new Error(`${flagName} must be "cloudflare", "vercel", "netlify", "both", or "all".`);
  }
  return value;
}

interface StaticSharedFlags {
  outDir?: string;
  origin?: string;
  basePath?: string;
  name?: string;
  description?: string;
  headers?: StaticHeadersTarget;
  edge?: StaticEdgeTarget;
}

const STATIC_STRING_FLAGS = new Map<
  string,
  "outDir" | "origin" | "basePath" | "name" | "description"
>([
  ["--out", "outDir"],
  ["--origin", "origin"],
  ["--base-path", "basePath"],
  ["--name", "name"],
  ["--description", "description"],
]);

function consumeOptionValue(
  args: readonly string[],
  index: number,
  token: string,
  flagName: string,
): { readonly value: string; readonly consumed: number } | null {
  if (token === flagName) {
    return { value: readFlagValue(args, index, flagName), consumed: 1 };
  }
  if (token.startsWith(`${flagName}=`)) {
    return { value: readInlineFlagValue(token, flagName), consumed: 0 };
  }
  return null;
}

function consumeStaticFlag(
  args: readonly string[],
  index: number,
  token: string,
  target: StaticSharedFlags,
): number | null {
  const eqIndex = token.indexOf("=");
  const flag = eqIndex === -1 ? token : token.slice(0, eqIndex);
  const stringKey = STATIC_STRING_FLAGS.get(flag);
  if (stringKey !== undefined) {
    target[stringKey] =
      eqIndex === -1 ? readFlagValue(args, index, flag) : readInlineFlagValue(token, flag);
    return eqIndex === -1 ? 1 : 0;
  }
  if (flag === "--headers" || flag === "--edge") {
    const raw =
      eqIndex === -1 ? readFlagValue(args, index, flag) : readInlineFlagValue(token, flag);
    const parsed = parseStaticTargetFlag(flag, raw);
    if (flag === "--headers") target.headers = parsed;
    else target.edge = parsed;
    return eqIndex === -1 ? 1 : 0;
  }
  return null;
}

export function parseCliArgs(
  argv: readonly string[],
  cwd = process.cwd(),
): ParsedCliCommand {
  const first = argv[0];
  if (first === undefined || first === "--help" || first === "-h") {
    return { kind: "help" };
  }
  if (first === "--version" || first === "-v") {
    return { kind: "version" };
  }

  const rest = argv.slice(1);

  if (first === "build") {
    let dir: string | undefined;
    let dryRun = false;
    const staticOpts: StaticSharedFlags = {};

    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i];
      if (token === undefined) {
        continue;
      }
      if (token === "--help" || token === "-h") {
        return { kind: "help" };
      }
      if (token === "--dry-run") {
        dryRun = true;
        continue;
      }
      const staticDir = consumeOptionValue(rest, i, token, "--static");
      if (staticDir !== null) {
        dir = staticDir.value;
        i += staticDir.consumed;
        continue;
      }
      const consumed = consumeStaticFlag(rest, i, token, staticOpts);
      if (consumed !== null) {
        i += consumed;
        continue;
      }
      throw new Error(`Unknown option for "talvy build": ${token}`);
    }

    if (dir === undefined || dir === "") {
      throw new Error(
        "Usage: talvy build --static <dir> [--out <outDir>] [--origin <url>] [--base-path <path>] [--name <name>] [--description <desc>] [--headers cloudflare|vercel|netlify|both|all] [--edge cloudflare|vercel|netlify|both|all] [--dry-run]",
      );
    }

    return {
      kind: "build_static",
      dir,
      ...staticOpts,
      ...(dryRun ? { dryRun } : {}),
    };
  }

  if (first === "mcp") {
    let dir: string | undefined;
    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i];
      if (token === undefined) {
        continue;
      }
      if (token === "--help" || token === "-h") {
        return { kind: "help" };
      }
      const staticDir = consumeOptionValue(rest, i, token, "--static");
      if (staticDir !== null) {
        dir = staticDir.value;
        i += staticDir.consumed;
      } else {
        throw new Error(`Unknown option for "talvy mcp": ${token}`);
      }
    }
    if (dir === undefined || dir === "") {
      throw new Error("Usage: talvy mcp --static <dir>");
    }
    return { kind: "mcp_static", dir };
  }

  if (first === "call") {
    if (rest.includes("--help") || rest.includes("-h")) return { kind: "help" };
    let url: string | undefined;
    const positional: string[] = [];
    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i];
      if (token === undefined) continue;
      const urlOption = consumeOptionValue(rest, i, token, "--url");
      if (urlOption !== null) {
        url = urlOption.value;
        i += urlOption.consumed;
      } else if (token.startsWith("-")) {
        throw new Error("Usage: talvy call <tool> '<JSON object>' --url <MCP endpoint>");
      } else {
        positional.push(token);
      }
    }
    const [tool, input] = positional;
    if (!tool || !input || !url || positional.length !== 2) {
      throw new Error("Usage: talvy call <tool> '<JSON object>' --url <MCP endpoint>");
    }
    return { kind: "call", tool, input, url };
  }

  if (first === "init") {
    let framework: InitCommandOptions["framework"];
    let skill = true;
    let dir = cwd;
    let dryRun = false;
    let yes = false;
    let memory: boolean | undefined;
    let source = false;
    let client = false;
    let staticMode = false;
    const staticOpts: StaticSharedFlags = {};

    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i];
      if (token === undefined) {
        continue;
      }
      if (token === "--help" || token === "-h") {
        return { kind: "help" };
      }
      if (token === "--dry-run") {
        dryRun = true;
        continue;
      }
      if (token === "--static") {
        staticMode = true;
        continue;
      }
      const staticConsumed = consumeStaticFlag(rest, i, token, staticOpts);
      if (staticConsumed !== null) {
        i += staticConsumed;
        continue;
      }
      if (token === "--no-skill") {
        skill = false;
      } else if (token === "--memory" || token === "--database") {
        if (memory !== undefined && memory !== (token === "--memory")) throw new Error("Choose --memory or --database.");
        memory = token === "--memory";
      } else if (token === "--source") {
        source = true;
      } else if (token === "--client") {
        client = true;
      } else if (token === "--yes" || token === "-y") {
        yes = true;
      } else {
        const fwOption = consumeOptionValue(rest, i, token, "--framework");
        if (fwOption !== null) {
          i += fwOption.consumed;
          if (fwOption.value !== "next" && fwOption.value !== "hono" && fwOption.value !== "express") {
            throw new Error("--framework must be next, hono or express.");
          }
          framework = fwOption.value === "next" ? "nextjs" : fwOption.value;
          continue;
        }
        const dirOption = consumeOptionValue(rest, i, token, "--dir");
        if (dirOption !== null) {
          dir = dirOption.value;
          i += dirOption.consumed;
          continue;
        }
        throw new Error(`Unknown option for "talvy init": ${token}`);
      }
    }

    if (staticMode) {
      if (framework !== undefined || memory !== undefined || source || client) {
        throw new Error(
          "--static cannot be combined with --framework, --memory, --database, --source, or --client.",
        );
      }
      return {
        kind: "init_static",
        dir,
        ...staticOpts,
        ...(dryRun ? { dryRun } : {}),
      };
    }

    if (Object.keys(staticOpts).length > 0) {
      throw new Error("--out, --origin, --base-path, --name, --description, --headers, and --edge require --static.");
    }

    if (client && (framework !== undefined || source || memory !== undefined)) {
      throw new Error(
        "--client cannot be combined with --framework, --static, --memory, --database, or --source.",
      );
    }

    if (source && memory === false) throw new Error("--source needs a custom shared store. Omit --database.");
    return {
      kind: "init",
      ...(framework === undefined ? {} : { framework }),
      dir,
      dryRun,
      yes,
      ...(!skill ? { skill } : {}),
      ...(memory === undefined ? {} : { memory }),
      ...(source ? { source } : {}),
      ...(client ? { client } : {}),
    };
  }

  if (first === "audit") {
    const values = new Map<(typeof AUDIT_FLAGS)[number], string>();
    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i];
      if (token === undefined) {
        continue;
      }
      if (token === "--help" || token === "-h") {
        return { kind: "help" };
      }
      const flag = AUDIT_FLAGS.find((name) => token === name || token.startsWith(`${name}=`));
      if (flag === undefined) {
        throw new Error(`Unknown option for "talvy audit": ${token}`);
      }
      const inline = token.slice(flag.length + 1);
      if (token !== flag && inline === "") {
        throw new Error(`Missing value for flag ${flag}.`);
      }
      values.set(flag, token === flag ? readFlagValue(rest, i, flag) : inline);
      i += token === flag ? 1 : 0;
    }

    const format = values.get("--format");
    if (format && format !== "markdown" && format !== "text") throw new Error("Use --format text or markdown.");
    const dir = values.get("--dir");
    const url = values.get("--url");
    const jsonPath = values.get("--json");
    const htmlPath = values.get("--html");
    const threshold = values.get("--fail-under");
    let failUnder: number | undefined;
    if (threshold !== undefined) {
      const parsed = threshold.trim() === "" ? Number.NaN : Number(threshold);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
        throw new Error(
          `Invalid --fail-under value "${threshold}": expected a number from 0 to 100.`,
        );
      }
      failUnder = parsed;
    }
    return {
      kind: "audit",
      ...(format === "markdown" ? { format } : {}),
      ...(dir !== undefined ? { dir } : {}),
      ...(url !== undefined ? { url } : {}),
      ...(jsonPath !== undefined ? { jsonPath } : {}),
      ...(htmlPath !== undefined ? { htmlPath } : {}),
      ...(failUnder !== undefined ? { failUnder } : {}),
    };
  }

  if (first === "benchmark") {
    let configPath: string | undefined;
    let repetitions: number | undefined;
    let outDir: string | undefined;
    let failOnRegression = false;

    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i];
      if (token === undefined) {
        continue;
      }
      if (token === "--help" || token === "-h") {
        return { kind: "help" };
      }
      if (token === "--fail-on-regression") {
        failOnRegression = true;
        continue;
      }
      const configOption = consumeOptionValue(rest, i, token, "--config");
      if (configOption !== null) {
        configPath = configOption.value;
        i += configOption.consumed;
        continue;
      }
      const outOption = consumeOptionValue(rest, i, token, "--out");
      if (outOption !== null) {
        outDir = outOption.value;
        i += outOption.consumed;
        continue;
      }
      const repsOption = consumeOptionValue(rest, i, token, "--repetitions");
      if (repsOption !== null) {
        const parsed = Number(repsOption.value);
        if (!Number.isInteger(parsed) || parsed < 1) {
          throw new Error(
            `Invalid --repetitions value "${repsOption.value}": expected a positive integer.`,
          );
        }
        repetitions = parsed;
        i += repsOption.consumed;
        continue;
      }
      throw new Error(`Unknown option for "talvy benchmark": ${token}`);
    }

    return {
      kind: "benchmark",
      ...(configPath !== undefined ? { configPath } : {}),
      ...(repetitions !== undefined ? { repetitions } : {}),
      ...(outDir !== undefined ? { outDir } : {}),
      failOnRegression,
    };
  }

  if (first === "skill") {
    const subcommand = rest[0];
    if (subcommand === undefined || subcommand === "--help" || subcommand === "-h") {
      return { kind: "help" };
    }
    const subRest = rest.slice(1);
    if (subcommand === "print") {
      let file: string | undefined;
      for (const token of subRest) {
        if (token === "--help" || token === "-h") {
          return { kind: "help" };
        }
        if (token.startsWith("-") || file !== undefined) {
          throw new Error(`Unknown option for "talvy skill print": ${token}`);
        }
        file = token;
      }
      return { kind: "skill_print", ...(file !== undefined ? { file } : {}) };
    }
    if (subcommand === "install") {
      let target: string | undefined;
      let dir = cwd;
      let dryRun = false;
      let yes = false;

      for (let i = 0; i < subRest.length; i += 1) {
        const token = subRest[i];
        if (token === undefined) {
          continue;
        }
        if (token === "--help" || token === "-h") {
          return { kind: "help" };
        }
        if (token === "--dry-run") {
          dryRun = true;
        } else if (token === "--yes" || token === "-y") {
          yes = true;
        } else {
          const targetOption = consumeOptionValue(subRest, i, token, "--target");
          if (targetOption !== null) {
            target = targetOption.value;
            i += targetOption.consumed;
            continue;
          }
          const dirOption = consumeOptionValue(subRest, i, token, "--dir");
          if (dirOption !== null) {
            dir = dirOption.value;
            i += dirOption.consumed;
            continue;
          }
          throw new Error(`Unknown option for "talvy skill install": ${token}`);
        }
      }

      return {
        kind: "skill_install",
        ...(target !== undefined ? { target } : {}),
        dir,
        dryRun,
        yes,
      };
    }

    throw new Error(
      `Unknown skill subcommand "${subcommand}". Expected "print" or "install".`,
    );
  }

  throw new Error(`Unknown command "${first}". Run "talvy --help" for usage.`);
}

function resolveDefaultBenchmarkConfig(cwd: string): string {
  for (const candidate of DEFAULT_BENCHMARK_CONFIG_CANDIDATES) {
    const abs = resolve(cwd, candidate);
    if (existsSync(abs)) {
      return abs;
    }
  }
  return resolve(cwd, DEFAULT_BENCHMARK_CONFIG_CANDIDATES[0]);
}

function canonicalizePath(targetPath: string): string {
  const resolved = resolve(targetPath);
  try {
    return realpathSync(resolved);
  } catch {
    const parent = dirname(resolved);
    if (parent === resolved) {
      return resolved;
    }
    return join(canonicalizePath(parent), basename(resolved));
  }
}

function formatNetlifyEdgeFunctionsPath(cwd: string, outDir: string): string {
  const canonicalCwd = canonicalizePath(cwd);
  const canonicalOut = canonicalizePath(outDir);
  if (canonicalOut === canonicalCwd) {
    return "netlify/edge-functions";
  }
  const rel = relative(canonicalCwd, join(canonicalOut, "netlify", "edge-functions"))
    .split(sep)
    .join("/");
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)
    ? rel
    : "netlify/edge-functions";
}

async function waitForMcpStaticShutdown(handle: TalvyMcpStdioHandle): Promise<void> {
  await new Promise<void>((resolveShutdown, rejectShutdown) => {
    let settled = false;
    const protocolServer = handle.server?.server;
    const previousOnClose = protocolServer?.onclose;

    const cleanup = (): void => {
      process.off("SIGINT", onShutdown);
      process.off("SIGTERM", onShutdown);
      process.stdin.off("end", onShutdown);
      process.stdin.off("close", onShutdown);
      if (protocolServer !== undefined && protocolServer.onclose === onProtocolClose) {
        if (previousOnClose === undefined) {
          delete protocolServer.onclose;
        } else {
          protocolServer.onclose = previousOnClose;
        }
      }
    };

    const onProtocolClose = (): void => {
      previousOnClose?.();
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolveShutdown();
    };

    const onShutdown = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      void handle.close().then(
        () => resolveShutdown(),
        (error: unknown) => rejectShutdown(error),
      );
    };

    if (protocolServer !== undefined) {
      protocolServer.onclose = onProtocolClose;
    }
    process.once("SIGINT", onShutdown);
    process.once("SIGTERM", onShutdown);
    process.stdin.once("end", onShutdown);
    process.stdin.once("close", onShutdown);
  });
}

export async function runCli(
  argv: readonly string[],
  io: {
    readonly stdout?: (line: string) => void;
    readonly stderr?: (line: string) => void;
    readonly cwd?: string;
  } = {},
): Promise<number> {
  const rawStdout = io.stdout ?? ((line: string) => console.log(line));
  const rawStderr = io.stderr ?? ((line: string) => console.error(line));
  const sanitizeTerminal = (line: string): string => line.replace(/[^\P{Cc}\n]|\p{Cf}/gu, " ");
  const stdout = (line: string): void => rawStdout(sanitizeTerminal(line));
  const stderr = (line: string): void => rawStderr(sanitizeTerminal(line));
  const cwd = io.cwd ?? process.cwd();

  let command: ParsedCliCommand;
  try {
    command = parseCliArgs(argv, cwd);
  } catch (error) {
    stderr(error instanceof Error ? error.message : String(error));
    return 1;
  }

  switch (command.kind) {
    case "help":
      stdout(formatHelpText());
      return 0;

    case "version":
      stdout(CLI_VERSION);
      return 0;

    case "call": {
      try {
        const { value, failed } = await runCallCommand(command);
        const output = JSON.stringify(value);
        if (failed) stderr(output);
        else stdout(output);
        return failed ? 1 : 0;
      } catch (error) {
        stderr(error instanceof Error ? error.message : String(error));
        return 1;
      }
    }

    case "init_static":
    case "build_static": {
      try {
        const { kind: _kind, dir, outDir, ...restOptions } = command;
        const result = await runBuildStaticCommand({
          dir: resolve(cwd, dir),
          ...(outDir !== undefined ? { outDir: resolve(cwd, outDir) } : {}),
          ...restOptions,
        });

        stdout(
          `Indexed ${result.pagesCount} page(s) (${result.articlesCount} article(s)) for "${result.index.name}"`,
        );
        if (result.written) {
          stdout(`Wrote ${result.files.length} file(s) to ${result.outDir}:`);
        } else {
          stdout(`Dry run (${result.files.length} file(s) planned for ${result.outDir}, nothing written):`);
        }
        for (const filePath of result.files) {
          stdout(`  - ${filePath}`);
        }
        if (result.warnings !== undefined && result.warnings.length > 0) {
          stdout("");
          stdout("Warnings:");
          for (const warning of result.warnings) {
            stdout(`  - ${warning}`);
          }
        }
        stdout("");
        stdout("Next steps");
        stdout("==========");
        stdout(`1. Deploy ${result.outDir} to your static host (Cloudflare Pages, Vercel, Netlify, GitHub Pages, or S3).`);
        stdout("2. Verify /llms.txt, /.well-known/talvy.json, /talvy/index.json, and /talvy/browser.js.");
        stdout(`3. Query locally over MCP stdio: npx @talvy/cli mcp --static ${result.outDir}`);
        if (command.edge === "netlify" || command.edge === "all") {
          const edgeFunctionsPath = formatNetlifyEdgeFunctionsPath(cwd, result.outDir);
          stdout(
            `4. For Netlify, ensure your root netlify.toml includes:\n   [build]\n     edge_functions = "${edgeFunctionsPath}"`,
          );
        }
        return 0;
      } catch (error) {
        stderr(error instanceof Error ? error.message : String(error));
        return 1;
      }
    }

    case "mcp_static": {
      try {
        const handle = await runMcpStaticCommand({ dir: resolve(cwd, command.dir) });
        await waitForMcpStaticShutdown(handle);
        return 0;
      } catch (error) {
        stderr(error instanceof Error ? error.message : String(error));
        return 1;
      }
    }

    case "init": {
      try {
        const { kind: _kind, ...options } = command;
        const result = await runInitCommand(options);

        if (options.client === true) {
          stdout("Scaffolding browser client actions with @talvy/client (no backend or database required).");
        } else if (result.stack.orm === null) {
          stdout("Starting from sample rows, for an app that reads from an API or a service.");
        } else {
          stdout(`Found ${result.tables.length} table(s) in ${result.stack.schemaFiles.join(", ")}`);
          stdout("");
          stdout(result.securityReport);
        }
        stdout("");
        if (result.written) {
          stdout(`Wrote ${result.writtenFiles.length} file(s):`);
          for (const path of result.writtenFiles) {
            stdout(`  - ${path}`);
          }
          if (result.skippedExisting.length > 0) {
            stdout(
              `Skipped ${result.skippedExisting.length} existing file(s) (pass --yes to overwrite):`,
            );
            for (const path of result.skippedExisting) {
              stdout(`  - ${path}`);
            }
          }
        } else {
          stdout(`Dry run (${result.files.length + result.skillFiles.length} file(s) planned, nothing written):`);
          for (const file of result.files) {
            stdout(`  - ${file.relativePath}`);
          }
          for (const path of result.skillFiles) stdout(`  - ${path}`);
        }
        stdout("");
        stdout("Next steps");
        stdout("==========");
        for (const [position, step] of result.nextSteps.entries()) {
          stdout(`${position + 1}. ${step.replaceAll("\n", "\n   ")}`);
        }
        return 0;
      } catch (error) {
        stderr(error instanceof Error ? error.message : String(error));
        return 1;
      }
    }

    case "audit": {
      const { kind: _kind, failUnder, ...options } = command;
      try {
        const { report, text } = await runAuditCommand({ ...options, cwd });
        stdout(text);
        if (options.jsonPath !== undefined || options.htmlPath !== undefined) {
          stdout("");
        }
        if (options.jsonPath !== undefined) {
          stdout(`JSON report: ${options.jsonPath}`);
        }
        if (options.htmlPath !== undefined) {
          stdout(`HTML report: ${options.htmlPath}`);
        }
        if (failUnder !== undefined && report.score === null) {
          stderr(`--fail-under ${failUnder} can't pass, because this audit gave no score. ${report.notJudged.join(" ")}`);
          return 1;
        }
        if (failUnder !== undefined && report.score !== null && report.score < failUnder) {
          stderr(`The score ${report.score} is below --fail-under ${failUnder}.`);
          return 1;
        }
        return 0;
      } catch (error) {
        stderr(error instanceof Error ? error.message : String(error));
        return 1;
      }
    }

    case "benchmark": {
      try {
        const configPath =
          command.configPath !== undefined
            ? resolve(cwd, command.configPath)
            : resolveDefaultBenchmarkConfig(cwd);

        const result = await runBenchmarkCommand({
          configPath,
          ...(command.repetitions !== undefined
            ? { repetitions: command.repetitions }
            : {}),
          ...(command.outDir !== undefined
            ? { outDir: resolve(cwd, command.outDir) }
            : {}),
          failOnRegression: command.failOnRegression,
          onRun: (run, { done, total }) => {
            stderr(
              `[${done}/${total}] ${run.passed ? "PASS" : "FAIL"} ${run.runner} ${run.taskId} ${(run.durationMs / 1000).toFixed(1)}s`
            );
          },
        });

        stdout(result.table);
        if (result.artifacts !== undefined) {
          stdout("");
          stdout(`JSON report: ${result.artifacts.jsonPath}`);
          stdout(`HTML report: ${result.artifacts.htmlPath}`);
        }
        return 0;
      } catch (error) {
        if (error instanceof BenchmarkRegressionError) {
          stdout(formatTerminalTable(error.report));
          stderr(error.message);
          return 1;
        }
        stderr(error instanceof Error ? error.message : String(error));
        return 1;
      }
    }

    case "skill_print": {
      try {
        // stdout() ends the line itself, so "skill print > SKILL.md" writes an exact copy.
        rawStdout((await runSkillPrintCommand(command.file)).replace(/\n$/, ""));
        if (command.file === undefined) {
          // On stderr, to keep that copy clean.
          const references = (await listSkillFiles()).slice(1);
          stderr(`To read a reference, run "npx @talvy/cli skill print <file>" with one of: ${references.join(", ")}`);
        }
        return 0;
      } catch (error) {
        stderr(error instanceof Error ? error.message : String(error));
        return 1;
      }
    }

    case "skill_install": {
      try {
        const result = await runSkillInstallCommand({
          ...(command.target !== undefined ? { target: command.target } : {}),
          dir: command.dir,
          dryRun: command.dryRun,
          yes: command.yes,
        });

        if (!result.written) {
          stdout(
            `Dry run: would install Talvy skill to ${result.targetLabel} (${result.plannedFiles.length} file(s)):`,
          );
          for (const filePath of result.plannedFiles) {
            stdout(`  - ${filePath}`);
          }
          return 0;
        }

        stdout(
          `Installed Talvy skill to ${result.targetLabel} (${result.writtenFiles.length} file(s) written):`,
        );
        for (const filePath of result.writtenFiles) {
          stdout(`  - ${filePath}`);
        }
        if (result.skippedExisting.length > 0) {
          stdout(
            `Skipped ${result.skippedExisting.length} existing file(s) (pass --yes to overwrite):`,
          );
          for (const filePath of result.skippedExisting) {
            stdout(`  - ${filePath}`);
          }
        }
        if (result.leftoverFiles.length > 0) {
          stdout(
            `Found ${result.leftoverFiles.length} file(s) that this version doesn't have. Delete them unless you added them:`,
          );
          for (const filePath of result.leftoverFiles) {
            stdout(`  - ${filePath}`);
          }
        }
        return 0;
      } catch (error) {
        stderr(error instanceof Error ? error.message : String(error));
        return 1;
      }
    }

    default: {
      const _exhaustive: never = command;
      return _exhaustive;
    }
  }
}

function isDirectExecution(): boolean {
  const entryPath = process.argv[1];
  if (entryPath === undefined) {
    return false;
  }
  try {
    return import.meta.url === pathToFileURL(realpathSync(entryPath)).href;
  } catch {
    return import.meta.url === pathToFileURL(resolve(entryPath)).href;
  }
}

if (isDirectExecution()) {
  void runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
