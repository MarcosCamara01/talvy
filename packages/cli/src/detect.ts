import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { z } from "zod";
import type { DetectedFramework, DetectedOrm, DetectedStack } from "./types.js";

const packageJsonSchema = z.object({
  dependencies: z.record(z.string(), z.string()).optional(),
  devDependencies: z.record(z.string(), z.string()).optional(),
});

const DRIZZLE_CANDIDATE_PATHS = [
  "src/db/schema.ts",
  "db/schema.ts",
  "src/schema.ts",
  "drizzle/schema.ts",
] as const;

const PRISMA_CANDIDATE_PATHS = [
  "prisma/schema.prisma",
  "schema.prisma",
] as const;

export const DRIZZLE_TABLE_CALL_PATTERN =
  /\b(?:(?:sqlite|pg|mysql)Table(?:Creator)?|(?:pg|mysql)Schema)\s*\(/;

const IGNORED_SCAN_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  ".astro",
  "dist",
  "build",
  "talvy",
]);

export function toPosixRelative(rootDir: string, absolutePath: string): string {
  return relative(rootDir, absolutePath).replaceAll("\\", "/");
}

function isFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isDirectory(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function readPackageDependencies(rootDir: string): ReadonlySet<string> {
  const pkgPath = join(rootDir, "package.json");
  if (!isFile(pkgPath)) {
    return new Set();
  }

  try {
    const raw: unknown = JSON.parse(readFileSync(pkgPath, "utf8"));
    const parsed = packageJsonSchema.safeParse(raw);
    if (!parsed.success) {
      return new Set();
    }

    const deps = new Set<string>();
    if (parsed.data.dependencies !== undefined) {
      for (const name of Object.keys(parsed.data.dependencies)) {
        deps.add(name);
      }
    }
    if (parsed.data.devDependencies !== undefined) {
      for (const name of Object.keys(parsed.data.devDependencies)) {
        deps.add(name);
      }
    }
    return deps;
  } catch {
    return new Set();
  }
}

function detectFramework(deps: ReadonlySet<string>): DetectedFramework {
  if (deps.has("next")) {
    return "nextjs";
  }
  if (deps.has("astro")) {
    return "astro";
  }
  if (deps.has("@angular/core")) {
    return "angular";
  }
  if (deps.has("vue") || deps.has("nuxt")) {
    return "vue";
  }
  if (deps.has("react")) {
    return "react";
  }
  return "vanilla";
}

function scanDirectoryForDrizzleSchemas(
  rootDir: string,
  currentDir: string,
  found: Set<string>,
): void {
  let entries: string[];
  try {
    entries = readdirSync(currentDir);
  } catch {
    return;
  }

  for (const entry of entries) {
    const fullPath = join(currentDir, entry);
    if (isDirectory(fullPath)) {
      if (!IGNORED_SCAN_DIRS.has(entry)) {
        scanDirectoryForDrizzleSchemas(rootDir, fullPath, found);
      }
      continue;
    }

    if (
      !entry.endsWith(".ts") ||
      entry.endsWith(".d.ts") ||
      entry.endsWith(".test.ts") ||
      entry.endsWith(".spec.ts")
    ) {
      continue;
    }

    try {
      const content = readFileSync(fullPath, "utf8");
      if (DRIZZLE_TABLE_CALL_PATTERN.test(content)) {
        found.add(toPosixRelative(rootDir, fullPath));
      }
    } catch {
      // Ignore unreadable files during best-effort discovery.
    }
  }
}

function discoverDrizzleSchemaFiles(rootDir: string): readonly string[] {
  const found = new Set<string>();

  for (const candidate of DRIZZLE_CANDIDATE_PATHS) {
    const fullPath = join(rootDir, candidate);
    if (isFile(fullPath)) {
      found.add(candidate);
    }
  }

  const srcDir = join(rootDir, "src");
  if (isDirectory(srcDir)) {
    scanDirectoryForDrizzleSchemas(rootDir, srcDir, found);
  }

  return [...found].sort();
}

function discoverPrismaSchemaFiles(rootDir: string): readonly string[] {
  const found: string[] = [];
  for (const candidate of PRISMA_CANDIDATE_PATHS) {
    if (isFile(join(rootDir, candidate))) {
      found.push(candidate);
    }
  }
  return found;
}

function resolveOrm(
  deps: ReadonlySet<string>,
  drizzleFiles: readonly string[],
  prismaFiles: readonly string[],
): DetectedOrm {
  if (deps.has("drizzle-orm")) {
    return "drizzle";
  }
  if (deps.has("@prisma/client") || deps.has("prisma")) {
    return "prisma";
  }
  if (drizzleFiles.length > 0) {
    return "drizzle";
  }
  if (prismaFiles.length > 0) {
    return "prisma";
  }
  return "none";
}

export function detectProjectStack(rootDir: string): DetectedStack {
  const deps = readPackageDependencies(rootDir);
  const framework = detectFramework(deps);
  const hasNextAppRouter =
    framework === "nextjs" &&
    (existsSync(join(rootDir, "src", "app")) || existsSync(join(rootDir, "app")));
  const hasAiSdk = deps.has("ai");

  const drizzleFiles = discoverDrizzleSchemaFiles(rootDir);
  const prismaFiles = discoverPrismaSchemaFiles(rootDir);
  const orm = resolveOrm(deps, drizzleFiles, prismaFiles);

  let schemaFiles: readonly string[];
  switch (orm) {
    case "drizzle":
      schemaFiles = drizzleFiles;
      break;
    case "prisma":
      schemaFiles = prismaFiles;
      break;
    case "none":
      schemaFiles = [];
      break;
    default: {
      const _exhaustive: never = orm;
      schemaFiles = _exhaustive;
    }
  }

  return {
    framework,
    hasNextAppRouter,
    hasAiSdk,
    orm,
    schemaFiles,
  };
}
