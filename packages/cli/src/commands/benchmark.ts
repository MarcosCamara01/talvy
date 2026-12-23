import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  formatTerminalTable,
  runBenchmark,
  type BenchmarkArtifactPaths,
  type BenchmarkConfig,
  type BenchmarkProviderConfig,
  type BenchmarkReport,
  type BenchmarkRunnerKind,
  type RunBenchmarkOptions,
} from "@talvy/benchmark";

export interface BenchmarkCommandOptions {
  readonly configPath: string;
  readonly repetitions?: number;
  readonly outDir?: string;
  readonly failOnRegression?: boolean;
  readonly onRun?: RunBenchmarkOptions["onRun"];
}

export interface BenchmarkCommandResult {
  readonly report: BenchmarkReport;
  readonly table: string;
  readonly artifacts?: BenchmarkArtifactPaths;
}

const VALID_PROVIDER_KINDS = new Set<BenchmarkProviderConfig["kind"]>([
  "anthropic",
  "openai",
  "openai-compatible",
  "claude-cli",
  "mock",
]);

const VALID_RUNNERS = new Set<BenchmarkRunnerKind>([
  "browser",
  "talvy",
  "baseline-mcp",
]);

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidProvider(value: unknown): value is BenchmarkProviderConfig {
  if (!isRecord(value)) {
    return false;
  }
  const kind = value["kind"];
  if (typeof kind !== "string") {
    return false;
  }
  for (const validKind of VALID_PROVIDER_KINDS) {
    if (kind === validKind) {
      return true;
    }
  }
  return false;
}

function isValidTask(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }
  return (
    typeof value["id"] === "string" &&
    typeof value["prompt"] === "string" &&
    typeof value["verify"] === "function"
  );
}

function isBenchmarkConfig(value: unknown): value is BenchmarkConfig {
  if (!isRecord(value)) {
    return false;
  }
  if (!isValidProvider(value["provider"])) {
    return false;
  }
  const tasks = value["tasks"];
  if (!Array.isArray(tasks) || tasks.length === 0 || !tasks.every(isValidTask)) {
    return false;
  }
  if (value["name"] !== undefined && typeof value["name"] !== "string") {
    return false;
  }
  if (value["repetitions"] !== undefined && typeof value["repetitions"] !== "number") {
    return false;
  }
  if (value["maxSteps"] !== undefined && typeof value["maxSteps"] !== "number") {
    return false;
  }
  if (value["runners"] !== undefined) {
    if (!Array.isArray(value["runners"])) {
      return false;
    }
    for (const runner of value["runners"]) {
      if (typeof runner !== "string") {
        return false;
      }
      let matched = false;
      for (const validRunner of VALID_RUNNERS) {
        if (runner === validRunner) {
          matched = true;
          break;
        }
      }
      if (!matched) {
        return false;
      }
    }
  }
  return true;
}

function extractBenchmarkConfig(
  loadedModule: unknown,
  configPath: string,
): BenchmarkConfig {
  if (!isRecord(loadedModule)) {
    throw new Error(`Benchmark config module "${configPath}" did not export an object.`);
  }

  const candidates = [
    loadedModule["default"],
    loadedModule["benchmark"],
    loadedModule["config"],
  ];

  for (const candidate of candidates) {
    if (isBenchmarkConfig(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    `Benchmark config "${configPath}" must export a valid BenchmarkConfig as default, "benchmark", or "config".`,
  );
}

export async function runBenchmarkCommand(
  options: BenchmarkCommandOptions,
): Promise<BenchmarkCommandResult> {
  const absConfigPath = resolve(options.configPath);
  if (!existsSync(absConfigPath)) {
    throw new Error(`Benchmark config file not found: ${absConfigPath}`);
  }

  const moduleUrl = pathToFileURL(absConfigPath).href;
  const loadedModule: unknown = await import(moduleUrl);
  const baseConfig = extractBenchmarkConfig(loadedModule, absConfigPath);

  if (
    options.repetitions !== undefined &&
    (!Number.isInteger(options.repetitions) || options.repetitions < 1)
  ) {
    throw new Error(
      `Option --repetitions must be a positive integer, received: ${String(options.repetitions)}`,
    );
  }

  const effectiveConfig: BenchmarkConfig =
    options.repetitions !== undefined
      ? { ...baseConfig, repetitions: options.repetitions }
      : baseConfig;

  const report = await runBenchmark(effectiveConfig, {
    ...(options.outDir !== undefined ? { outDir: options.outDir } : {}),
    ...(options.failOnRegression !== undefined
      ? { failOnRegression: options.failOnRegression }
      : {}),
    ...(options.onRun !== undefined ? { onRun: options.onRun } : {}),
  });

  const table = formatTerminalTable(report);
  const artifacts: BenchmarkArtifactPaths | undefined =
    options.outDir !== undefined
      ? {
          jsonPath: join(options.outDir, "talvy-benchmark.json"),
          htmlPath: join(options.outDir, "talvy-benchmark.html"),
        }
      : undefined;

  return {
    report,
    table,
    ...(artifacts !== undefined ? { artifacts } : {}),
  };
}
