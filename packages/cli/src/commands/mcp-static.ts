import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import {
  STATIC_PUBLIC_CONTEXT,
  TalvyError,
  assertSafeStaticSitePath,
  createStaticSiteRuntime,
  staticSiteIndexSchema,
  type StaticPageRecord,
  type StaticSiteIndex,
  type TalvyContext,
  type TalvyRuntime,
} from "@talvy/core";
import type { TalvyMcpStdioHandle } from "@talvy/mcp";
import { normalizeBasePath, resolveContainedPath } from "../static/path-safety.js";

export interface LoadedStaticSite {
  readonly index: StaticSiteIndex;
  readonly runtime: TalvyRuntime<TalvyContext>;
  readonly rootDir: string;
}

export interface RunMcpStaticOptions {
  readonly dir: string;
}

/**
 * Loads a built static site from disk (`<dir>/talvy/index.json` and per-page `*.md` files)
 * into a `@talvy/core` runtime with strict path-traversal and symlink containment checks.
 */
export function loadStaticSiteFromDir(dir: string): LoadedStaticSite {
  const resolved = resolve(dir);
  if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
    throw new TalvyError(
      "INVALID_INPUT",
      `Static site directory does not exist: "${dir}"`,
    );
  }
  const rootReal = realpathSync(resolved);

  const indexPath = resolveContainedPath(rootReal, "talvy/index.json", true);
  if (!existsSync(indexPath) || !statSync(indexPath).isFile()) {
    throw new TalvyError(
      "INVALID_INPUT",
      `Expected a file at "${dir}/talvy/index.json". Run "talvy build --static ${dir}" first.`,
    );
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(readFileSync(indexPath, "utf8"));
  } catch {
    throw new TalvyError(
      "INVALID_INPUT",
      `Invalid JSON in "${dir}/talvy/index.json".`,
    );
  }

  const index = staticSiteIndexSchema.parse(rawJson);
  const normalizedBasePath = normalizeBasePath(index.basePath);

  const loadMarkdown = (page: StaticPageRecord): string => {
    const safeUrl = assertSafeStaticSitePath("markdownUrl", page.markdownUrl);
    const withoutBasePath =
      normalizedBasePath !== "" && safeUrl.startsWith(`${normalizedBasePath}/`)
        ? safeUrl.slice(normalizedBasePath.length)
        : safeUrl;
    const rawRelativeMdPath = withoutBasePath.replace(/^\/+/, "");
    let relativeMdPath: string;
    try {
      relativeMdPath = rawRelativeMdPath
        .split("/")
        .map((segment) => decodeURIComponent(segment))
        .join("/");
    } catch {
      throw new TalvyError(
        "INVALID_INPUT",
        `Unsafe static page markdownUrl: "${page.markdownUrl}"`,
      );
    }

    if (!relativeMdPath.toLowerCase().endsWith(".md")) {
      throw new TalvyError(
        "INVALID_INPUT",
        `Static page markdownUrl must end with ".md": "${page.markdownUrl}"`,
      );
    }

    const fullPath = resolveContainedPath(rootReal, relativeMdPath, false);
    if (!statSync(fullPath).isFile()) {
      throw new TalvyError(
        "INVALID_INPUT",
        `Static page Markdown file not found: "${relativeMdPath}"`,
      );
    }
    return readFileSync(fullPath, "utf8");
  };

  const runtime = createStaticSiteRuntime({
    index,
    loadMarkdown,
  });

  return {
    index,
    runtime,
    rootDir: rootReal,
  };
}

const MISSING_MCP_SDK_PATTERN =
  /Cannot find (?:package|module) ['"](?:[^'"]*\/)?@modelcontextprotocol\/sdk(?:\/[^'"]*)?['"]/i;

function isMissingMcpSdkError(error: unknown): boolean {
  if (error === null || typeof error !== "object" || !("code" in error)) {
    return false;
  }
  const code = typeof error.code === "string" ? error.code : "";
  if (code !== "ERR_MODULE_NOT_FOUND" && code !== "MODULE_NOT_FOUND") {
    return false;
  }
  const message =
    error instanceof Error
      ? error.message
      : "message" in error && typeof error.message === "string"
        ? error.message
        : "";
  return MISSING_MCP_SDK_PATTERN.test(message);
}

/** Starts a local stdio MCP server exposing a built static site. */
export async function runMcpStaticCommand(
  options: RunMcpStaticOptions,
): Promise<TalvyMcpStdioHandle> {
  const { index, runtime } = loadStaticSiteFromDir(options.dir);
  let startTalvyMcpStdio: typeof import("@talvy/mcp").startTalvyMcpStdio;
  try {
    ({ startTalvyMcpStdio } = await import("@talvy/mcp"));
  } catch (error) {
    if (isMissingMcpSdkError(error)) {
      throw new TalvyError(
        "INTERNAL_ERROR",
        'Running "talvy mcp --static" requires "@modelcontextprotocol/sdk". Install it with: npm install @modelcontextprotocol/sdk',
      );
    }
    throw error;
  }
  return startTalvyMcpStdio({
    name: index.name,
    version: "1.0.0",
    runtime,
    resolveContext: () => STATIC_PUBLIC_CONTEXT,
  });
}
