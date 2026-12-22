import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { detectProjectStack } from "../detect.js";
import { planInitFiles } from "../generate.js";
import { introspectDrizzleFiles } from "../introspect-drizzle.js";
import { introspectPrismaFile } from "../introspect-prisma.js";
import { classifyTableSecurity, formatSecurityReport } from "../security.js";
import type {
  DetectedStack,
  GeneratedFile,
  IntrospectedTable,
  SecurityClassification,
} from "../types.js";

export interface InitCommandOptions {
  readonly dir: string;
  readonly dryRun?: boolean;
  readonly yes?: boolean;
}

export interface InitCommandResult {
  readonly stack: DetectedStack;
  readonly tables: readonly IntrospectedTable[];
  readonly classifications: readonly SecurityClassification[];
  readonly files: readonly GeneratedFile[];
  readonly securityReport: string;
  readonly written: boolean;
}

function introspectStackSchemas(
  rootDir: string,
  stack: DetectedStack,
): readonly IntrospectedTable[] {
  switch (stack.orm) {
    case "drizzle": {
      const absPaths = stack.schemaFiles
        .filter((file) => file.endsWith(".ts"))
        .map((file) => resolve(rootDir, file));
      if (absPaths.length === 0) {
        return [];
      }
      return introspectDrizzleFiles(absPaths);
    }
    case "prisma": {
      const tables: IntrospectedTable[] = [];
      for (const file of stack.schemaFiles) {
        if (!file.endsWith(".prisma")) {
          continue;
        }
        tables.push(...introspectPrismaFile(resolve(rootDir, file)));
      }
      return tables;
    }
    case "none":
      return [];
    default: {
      const _exhaustive: never = stack.orm;
      return _exhaustive;
    }
  }
}

export async function runInitCommand(
  options: InitCommandOptions,
): Promise<InitCommandResult> {
  const rootDir = resolve(options.dir);
  const stack = detectProjectStack(rootDir);
  const tables = introspectStackSchemas(rootDir, stack);
  const classifications = tables.map((table) => classifyTableSecurity(table));
  const securityReport = formatSecurityReport(classifications);
  const files = planInitFiles({
    rootDir,
    stack,
    tables,
    classifications,
  });

  const written = options.dryRun !== true;
  if (written) {
    for (const file of files) {
      const targetPath = resolve(rootDir, file.relativePath);
      await mkdir(dirname(targetPath), { recursive: true });
      await writeFile(targetPath, file.content, "utf8");
    }
  }

  return {
    stack,
    tables,
    classifications,
    files,
    securityReport,
    written,
  };
}
