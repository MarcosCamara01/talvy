import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { detectProjectStack } from "../detect.js";
import { planInitFiles } from "../generate.js";
import { introspectSchemaFiles } from "../introspect.js";
import { classifyTableSecurity, formatSecurityReport } from "../security.js";
import { readProjectFiles } from "../source.js";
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
  readonly writtenFiles: readonly string[];
  readonly skippedExisting: readonly string[];
  readonly securityReport: string;
  readonly written: boolean;
}

export async function runInitCommand(
  options: InitCommandOptions,
): Promise<InitCommandResult> {
  const rootDir = resolve(options.dir);
  const stack = detectProjectStack(rootDir);
  const { code } = readProjectFiles(rootDir);
  const tables = introspectSchemaFiles(
    stack.schemaFiles.map((file) => resolve(rootDir, file)),
    code.filter((file) => !stack.schemaFiles.includes(file.path)),
  );
  const classifications = tables.map((table) => classifyTableSecurity(table));
  const securityReport = formatSecurityReport(classifications);
  const files = planInitFiles({
    rootDir,
    stack,
    tables: tables.filter((table) => table.columns.length > 0),
    classifications,
  });

  const written = options.dryRun !== true;
  const writtenFiles: string[] = [];
  const skippedExisting: string[] = [];

  if (written) {
    for (const file of files) {
      const targetPath = resolve(rootDir, file.relativePath);
      // Avoid overwriting customized user files unless --yes is passed explicitly.
      if (existsSync(targetPath) && options.yes !== true) {
        skippedExisting.push(file.relativePath);
        continue;
      }
      await mkdir(dirname(targetPath), { recursive: true });
      await writeFile(targetPath, file.content, "utf8");
      writtenFiles.push(file.relativePath);
    }
  }

  return {
    stack,
    tables,
    classifications,
    files,
    writtenFiles,
    skippedExisting,
    securityReport,
    written,
  };
}
