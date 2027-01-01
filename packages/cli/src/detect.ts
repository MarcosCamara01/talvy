import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import ts from "typescript";
import { z } from "zod";
import type { DetectedFramework } from "./types.js";

const packageJsonSchema = z.object({
  name: z.string().min(1).optional(),
  dependencies: z.record(z.string(), z.string()).default({}),
  devDependencies: z.record(z.string(), z.string()).default({}),
});

export interface AppPackage {
  readonly name: string;
  readonly dependencies: ReadonlySet<string>;
}

/** Falls back to the name of the folder. A broken package.json should not hide what the code says. */
export function readAppPackage(rootDir: string): AppPackage {
  let content: unknown = {};
  try {
    content = JSON.parse(readFileSync(join(rootDir, "package.json"), "utf8"));
  } catch {
    // There is no package.json, or it isn't valid JSON.
  }
  const { data } = packageJsonSchema.safeParse(content);
  return {
    name: data?.name ?? basename(rootDir),
    dependencies: new Set(Object.keys({ ...data?.dependencies, ...data?.devDependencies })),
  };
}

export function detectFramework(dependencies: ReadonlySet<string>): DetectedFramework {
  if (dependencies.has("next")) {
    return "nextjs";
  }
  // The Express adapter also uses Hono to serve the approval form.
  if (dependencies.has("express")) return "express";
  if (dependencies.has("hono")) return "hono";
  if (dependencies.has("astro")) {
    return "astro";
  }
  if (dependencies.has("@angular/core")) {
    return "angular";
  }
  if (dependencies.has("vue") || dependencies.has("nuxt")) {
    return "vue";
  }
  return dependencies.has("react") ? "react" : "vanilla";
}

/** The folder of the source code. Next.js ignores `src/app` when the root has `app` or `pages`. */
export function findSourceFolder(rootDir: string, framework: DetectedFramework): "" | "src/" {
  const hasFolder = (path: string): boolean => existsSync(join(rootDir, path));
  const isInRoot = framework === "nextjs" && (hasFolder("app") || hasFolder("pages"));
  return !isInRoot && hasFolder("src") ? "src/" : "";
}

/**
 * Whether relative imports have to end in `.js`. Node.js needs that in ES modules, and TypeScript asks for it with
 * `module: NodeNext`. Next.js can't resolve such an import to a TypeScript file.
 */
export function needsImportExtensions(rootDir: string): boolean {
  const { config } = ts.readConfigFile(join(rootDir, "tsconfig.json"), (path) => ts.sys.readFile(path));
  const host = { ...ts.sys, readDirectory: () => [] };
  const { module = ts.ModuleKind.None, moduleResolution } = ts.parseJsonConfigFileContent(
    config ?? {},
    host,
    rootDir,
  ).options;
  return (
    (module >= ts.ModuleKind.Node16 && module <= ts.ModuleKind.NodeNext) ||
    moduleResolution === ts.ModuleResolutionKind.Node16 ||
    moduleResolution === ts.ModuleResolutionKind.NodeNext
  );
}

const LOCKFILES: ReadonlyArray<readonly [file: string, install: string]> = [
  ["pnpm-lock.yaml", "pnpm add"],
  ["yarn.lock", "yarn add"],
  ["bun.lock", "bun add"],
  ["bun.lockb", "bun add"],
  ["package-lock.json", "npm install"],
];

/** The command that adds packages. In a monorepo, the lockfile is in one of the folders above the app. */
export function detectInstallCommand(rootDir: string): string {
  for (let folder = rootDir; ; folder = dirname(folder)) {
    const found = LOCKFILES.find(([file]) => existsSync(join(folder, file)));
    if (found !== undefined || folder === dirname(folder)) {
      return found?.[1] ?? "npm install";
    }
  }
}
