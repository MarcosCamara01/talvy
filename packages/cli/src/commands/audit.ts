import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { inspectPage, parsePageUrl, type PageInspection } from "@talvy/benchmark";
import { z } from "zod";
import { checkPage, checkProject, type ProjectScan } from "../audit/checks.js";
import { scanEntities } from "../audit/entities.js";
import { formatAuditHtml } from "../audit/report-html.js";
import { formatAuditText } from "../audit/report-text.js";
import { EXPRESS_IMPORT_PATTERN, scanRoutes } from "../audit/routes.js";
import { scoreAudit } from "../audit/score.js";
import { MEASURED_ANSWER_TOKENS, estimateTokens, listRowColumns, toTokens } from "../audit/tokens.js";
import type { AuditedPage, AuditedProject, AuditReport } from "../audit/types.js";
import { DRIZZLE_TABLE_CALL_PATTERN, detectProjectStack, toPosixRelative } from "../detect.js";
import { introspectSchemaFiles } from "../introspect.js";
import { classifyTableSecurity } from "../security.js";
import { CodeIndex, readProjectFiles, type ProjectFile } from "../source.js";
import type { DetectedFramework } from "../types.js";

export interface AuditCommandOptions {
  /** Folder of the app to audit. Without a folder and a page it is the current one. */
  readonly dir?: string;
  /** Live page to audit. Both can go into one report. */
  readonly url?: string;
  readonly jsonPath?: string;
  readonly htmlPath?: string;
  /** Folder that relative paths start from. */
  readonly cwd?: string;
  /** Replaces the headless browser. */
  readonly inspect?: (options: { readonly url: string }) => Promise<PageInspection>;
  readonly now?: () => Date;
}

export interface AuditCommandResult {
  readonly report: AuditReport;
  readonly text: string;
}

const FRAMEWORK_NAMES: Readonly<Record<DetectedFramework, string>> = {
  nextjs: "Next.js",
  astro: "Astro",
  angular: "Angular",
  vue: "Vue",
  react: "React",
  vanilla: "JavaScript",
};

const packageNameSchema = z.object({ name: z.string().min(1) });

function readProjectName(rootDir: string): string {
  const path = join(rootDir, "package.json");
  if (existsSync(path)) {
    try {
      const parsed = packageNameSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
      if (parsed.success) {
        return parsed.data.name;
      }
    } catch {
      // A broken package.json should not hide what the audit finds in the code.
    }
  }
  return basename(rootDir);
}

function auditProject(
  cwd: string,
  dir: string,
): { readonly scan: ProjectScan; readonly project: AuditedProject } {
  const rootDir = resolve(cwd, dir);
  if (!existsSync(rootDir) || !statSync(rootDir).isDirectory()) {
    throw new Error(`There is no folder at ${dir}.`);
  }

  const files = readProjectFiles(rootDir);
  // A file can make its tables with a function from another file. It still imports something from Drizzle.
  const hasTables = (file: ProjectFile): boolean =>
    DRIZZLE_TABLE_CALL_PATTERN.test(file.text) || file.text.includes("drizzle-orm");
  const tables = introspectSchemaFiles(
    [...files.code.filter(hasTables), ...files.prisma].map((file) => join(rootDir, file.path)),
    files.code.filter((file) => !hasTables(file)),
  ).map((table) => ({ ...table, sourceFile: toPosixRelative(rootDir, table.sourceFile) }));
  const index = new CodeIndex(files.code);
  const entities = scanEntities(index, tables);
  if (tables.length === 0 && entities.length === 0) {
    throw new Error(
      `No Drizzle tables, Prisma models or Talvy entities were found in ${dir === "." ? "this folder" : dir}. Point --dir at the app, for example --dir apps/web.`,
    );
  }

  const scan: ProjectScan = { tables, entities, ...scanRoutes(index, tables, files.staticManifest) };
  const { framework } = detectProjectStack(rootDir);
  const isExpress = files.code.some((file) => EXPRESS_IMPORT_PATTERN.test(file.text));
  const tokens =
    entities.length === 0
      ? tables
          .filter((table) => table.columns.length > 0)
          .map((table) => {
            // What `talvy init` would expose.
            const { exposed } = classifyTableSecurity(table);
            const columns = table.columns.filter((column) => exposed.includes(column.name));
            return estimateTokens(table.exportName, table, columns, tables);
          })
      : entities.flatMap((entity) =>
          entity.table === null || entity.expose.kind !== "fields"
            ? []
            : [estimateTokens(entity.label, entity.table, listRowColumns(entity), tables)],
        );

  return {
    scan,
    project: {
      name: readProjectName(rootDir),
      framework: framework === "vanilla" && isExpress ? "Express" : FRAMEWORK_NAMES[framework],
      tables: tables.length,
      entities: entities.length,
      routes: scan.routes.length,
      tokens: [...tokens].sort((a, b) => b.rawTokens - a.rawTokens),
    },
  };
}

/** A page chooses its title, its tool names and its manifest, so they enter the reports short and printable. */
function cleanText(text: string): string {
  const printable = text.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim();
  return printable.length > 80 ? `${printable.slice(0, 79)}…` : printable;
}

function cleanInspection(page: PageInspection): PageInspection {
  return {
    ...page,
    title: cleanText(page.title),
    webMcpTools: page.webMcpTools?.map(cleanText) ?? null,
    manifest:
      page.manifest === null
        ? null
        : {
            name: cleanText(page.manifest.name),
            mcpEndpoint: page.manifest.mcpEndpoint === null ? null : cleanText(page.manifest.mcpEndpoint),
            entities: page.manifest.entities.map((entity) => ({
              name: cleanText(entity.name),
              exposedFields: entity.exposedFields.map(cleanText),
            })),
          },
  };
}

function describePage(page: PageInspection, project: AuditedProject | null): AuditedPage {
  return {
    url: page.url,
    title: page.title,
    htmlBytes: page.htmlBytes,
    snapshotTokens: toTokens(page.snapshotChars),
    interactiveControls: page.interactiveControls,
    webMcpTools: page.webMcpTools,
    manifest:
      page.manifest === null
        ? null
        : {
            name: page.manifest.name,
            entities: page.manifest.entities.length,
            mcpEndpoint: page.manifest.mcpEndpoint,
          },
    talvyTokens: Math.max(...(project?.tokens.map((item) => item.talvyTokens) ?? []), MEASURED_ANSWER_TOKENS),
  };
}

async function writeReport(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, "utf8");
}

/** Scores how ready an app is for agents, from its code, from a live page or from both. */
export async function runAuditCommand(options: AuditCommandOptions): Promise<AuditCommandResult> {
  if (options.url !== undefined) {
    parsePageUrl(options.url);
  }

  const cwd = options.cwd ?? process.cwd();
  const dir = options.dir ?? (options.url === undefined ? "." : undefined);
  const audited = dir === undefined ? null : auditProject(cwd, dir);
  const page =
    options.url === undefined
      ? null
      : cleanInspection(await (options.inspect ?? inspectPage)({ url: options.url }));

  const report: AuditReport = {
    schemaVersion: 1,
    generatedAt: (options.now?.() ?? new Date()).toISOString(),
    ...scoreAudit([
      ...(audited === null ? [] : checkProject(audited.scan)),
      ...(page === null ? [] : checkPage(page)),
    ]),
    project: audited?.project ?? null,
    page: page === null ? null : describePage(page, audited?.project ?? null),
  };

  if (options.jsonPath !== undefined) {
    await writeReport(resolve(cwd, options.jsonPath), `${JSON.stringify(report, null, 2)}\n`);
  }
  if (options.htmlPath !== undefined) {
    await writeReport(resolve(cwd, options.htmlPath), formatAuditHtml(report));
  }
  return { report, text: formatAuditText(report) };
}
