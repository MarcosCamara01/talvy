import { formatAuditMarkdown } from "../audit/report-markdown.js";
import { existsSync, statSync } from "node:fs";
import { lstat, mkdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { inspectPage, parsePageUrl } from "@talvy/benchmark";
import {
  checkPage,
  checkProject,
  isStaticAuditActive,
  type AuditedPageInspection,
  type ProjectScan,
} from "../audit/checks.js";
import { scanClientActions } from "../audit/client-actions.js";
import { findTableGaps } from "../audit/coverage.js";
import { hasStandaloneActions, scanEntities } from "../audit/entities.js";
import { formatAuditHtml } from "../audit/report-html.js";
import { formatAuditText } from "../audit/report-text.js";
import { EXPRESS_IMPORT_PATTERN, HONO_IMPORT_PATTERN, scanRoutes } from "../audit/routes.js";
import { scoreAudit } from "../audit/score.js";
import { readAuditSources } from "../audit/sources.js";
import { MEASURED_ANSWER_TOKENS, estimateTokens, listRowColumns, toTokens } from "../audit/tokens.js";
import type { AuditCoverage, AuditedPage, AuditedProject, AuditReport } from "../audit/types.js";
import { detectFramework, readAppPackage } from "../detect.js";
import { scanProjectTables } from "../introspect.js";
import { classifyTables } from "../security.js";
import { CodeIndex } from "../source.js";
import type { DetectedFramework } from "../types.js";

export interface AuditCommandOptions {
  readonly format?: "text" | "markdown";
  /** Folder of the app to audit. Without a folder and a page it is the current one. */
  readonly dir?: string;
  /** Live page to audit. Both can go into one report. */
  readonly url?: string;
  readonly jsonPath?: string;
  readonly htmlPath?: string;
  /** Folder that relative paths start from. */
  readonly cwd?: string;
  /** Replaces the headless browser. */
  readonly inspect?: (options: { readonly url: string }) => Promise<AuditedPageInspection>;
  readonly now?: () => Date;
}

export interface AuditCommandResult {
  readonly report: AuditReport;
  readonly text: string;
}

const FRAMEWORK_NAMES: Readonly<Record<DetectedFramework, string>> = {
  nextjs: "Next.js",
  hono: "Hono",
  express: "Express",
  astro: "Astro",
  angular: "Angular",
  vue: "Vue",
  react: "React",
  vanilla: "JavaScript",
};

/** Libraries that sign people in. An app with one of them has rows that belong to someone. */
const SIGN_IN_PATTERN =
  /^(?:next-auth|better-auth|lucia|passport|iron-session|express-session|firebase-admin|jsonwebtoken|@(?:auth|clerk|auth0|workos-inc|workos|kinde-oss|supabase|stytch|descope|logto)\/.+)$/;

function describeCoverage(scan: ProjectScan, gaps: AuditCoverage["gaps"], packages: readonly string[]): AuditCoverage {
  const lists = scan.entities.flatMap((entity) => [entity, ...entity.relations]);
  const scopes = lists.map(({ scope }) => scope).filter((scope) => scope.kind !== "missing");
  // A query on a table that nobody knows looks like any other call.
  const knowsTables = !gaps.some((gap) => gap.area === "tables" && gap.blocksTotal);
  const countJudged = <T>(items: readonly T[], isJudged: (item: T) => boolean) => ({
    found: items.length,
    judged: items.filter(isJudged).length,
  });
  const staticActive = isStaticAuditActive(scan);
  const staticPagesCount = staticActive ? scan.staticSite.pages.length : 0;
  const clientActionsCount = scan.clientActions.hasClientActions ? scan.clientActions.actions.length : 0;
  const judgedClientActions = scan.clientActions.actions.filter(
    (action) => action.inputSchemaKind !== "unreadable",
  ).length;
  return {
    tables: countJudged(scan.tables, (table) => table.hasHiddenColumns !== true),
    entities: countJudged(scan.entities, (entity) => entity.table !== null && entity.expose.kind !== "unreadable"),
    routes: countJudged(scan.routes, (route) => knowsTables && route.judged),
    handlers: { found: scan.handlers.found, judged: knowsTables ? scan.handlers.judged : 0 },
    scopes: countJudged(
      scopes,
      (scope) => scope.kind !== "adapter" && scope.kind !== "unreadable" && !(scope.kind === "filters" && scope.delegates),
    ),
    ...(staticPagesCount > 0 ? { staticPages: { found: staticPagesCount, judged: staticPagesCount } } : {}),
    ...(clientActionsCount > 0 ? { clientActions: { found: clientActionsCount, judged: judgedClientActions } } : {}),
    packages,
    gaps,
  };
}

/** Part of an app looks better than the whole, because its routes, its sign-in or its MCP endpoint can be outside. */
function findWholeApp(rootDir: string, isSelfContainedStaticOrClient: boolean): AuditCoverage["gaps"] {
  if (isSelfContainedStaticOrClient) {
    return [];
  }
  for (let folder = rootDir; ; folder = dirname(folder)) {
    if (existsSync(join(folder, "package.json"))) {
      const app = relative(rootDir, folder).split(sep).join("/");
      return app === ""
        ? []
        : [
            {
              area: "code",
              blocksTotal: true,
              message: `This folder has no package.json, so it is only a part of an app. The app starts in "${app}". Point --dir there.`,
            },
          ];
    }
    if (existsSync(join(folder, ".git")) || folder === dirname(folder)) {
      return [];
    }
  }
}

interface ProjectAudit {
  readonly scan: ProjectScan;
  readonly project: AuditedProject;
  readonly coverage: AuditCoverage;
  readonly hasSignIn: boolean;
}

/** Reads an app and says what it holds. It never runs the app's code. */
export function scanProject(dir: string, cwd = process.cwd()): ProjectAudit {
  const rootDir = resolve(cwd, dir);
  if (!existsSync(rootDir) || !statSync(rootDir).isDirectory()) {
    throw new Error(`There is no folder at ${dir}.`);
  }

  const files = readAuditSources(rootDir);
  const index = new CodeIndex(files.code, files.resolveModule);
  const { tables, unread } = scanProjectTables(index, files.prisma);
  const { entities, gaps: entityGaps } = scanEntities(index, tables);
  const tableGaps = findTableGaps(files, index, tables, unread);
  const clientActions = scanClientActions(index);
  const staticSite = files.staticSite;
  const hasDatabaseSurface =
    tables.length > 0 || entities.length > 0 || [...tableGaps, ...entityGaps].some((gap) => gap.blocksTotal);
  const hasStaticSurface = staticSite.hasStaticArtifacts || staticSite.pages.length > 0;
  const hasClientActionSurface = clientActions.hasClientActions;

  if (!hasDatabaseSurface && !hasStaticSurface && !hasClientActionSurface) {
    throw new Error(
      `No Drizzle tables, Prisma models or Talvy entities were found in ${dir === "." ? "this folder" : dir}. Point --dir at the app, for example --dir apps/web.`,
    );
  }

  const app = readAppPackage(rootDir);
  const detected = detectFramework(app.dependencies);
  const framework = detected !== "vanilla" ? detected
    : files.appFiles.some((file) => EXPRESS_IMPORT_PATTERN.test(file.text)) ? "express"
    : files.appFiles.some((file) => HONO_IMPORT_PATTERN.test(file.text)) ? "hono"
    : detected;
  const targetDirHint = dir === "" ? "." : dir;
  const routeScan = hasDatabaseSurface
    ? scanRoutes(index, tables, files.staticManifest, files.appFiles, framework === "express" || framework === "hono")
    : {
        routes: [],
        handlers: { found: 0, judged: 0 },
        reads: [],
        unreadRoutes: [],
        unreadStyles: [],
        manifestFile: files.staticManifest,
        mcpFile: null,
      };
  const scan: ProjectScan = {
    tables,
    entities,
    hasStandaloneActions: hasStandaloneActions(index),
    hasDatabaseSurface,
    staticSite,
    clientActions,
    targetDirHint,
    ...routeScan,
  };
  const tokens =
    entities.length === 0
      ? classifyTables(tables).flatMap(({ exposed }, position) => {
          const table = tables[position];
          // What `talvy init` would expose.
          const columns = table?.columns.filter((column) => exposed.includes(column.name)) ?? [];
          return table === undefined || table.columns.length === 0
            ? []
            : [estimateTokens(table.exportName, table, columns, tables)];
        })
      : entities.flatMap((entity) =>
          entity.table === null || entity.expose.kind !== "fields"
            ? []
            : [estimateTokens(entity.label, entity.table, listRowColumns(entity), tables)],
        );

  const isSelfContainedStaticOrClient =
    !hasDatabaseSurface &&
    (hasStaticSurface || hasClientActionSurface) &&
    files.packages.length === 0 &&
    !files.code.some((file) => file.path.startsWith(".."));
  const staticActive = isStaticAuditActive(scan);
  const staticPagesCount = staticActive ? staticSite.pages.length : 0;
  const clientActionsCount = clientActions.hasClientActions ? clientActions.actions.length : 0;

  return {
    scan,
    coverage: describeCoverage(scan, [
      ...findWholeApp(rootDir, isSelfContainedStaticOrClient),
      ...tableGaps,
      ...entityGaps,
      ...scan.unreadStyles.map(({ name, amount, location }) => ({
        area: "routes" as const,
        blocksTotal: false,
        message: `The app also answers requests with ${name} (about ${amount}). This audit doesn't look at what they return.`,
        location,
      })),
    ], files.packages),
    hasSignIn: hasDatabaseSurface && [...app.dependencies].some((name) => SIGN_IN_PATTERN.test(name)),
    project: {
      name: app.name,
      framework: FRAMEWORK_NAMES[framework],
      tables: tables.length,
      entities: entities.length,
      routes: scan.routes.length,
      ...(staticPagesCount > 0 ? { staticPages: staticPagesCount } : {}),
      ...(clientActionsCount > 0 ? { clientActions: clientActionsCount } : {}),
      tokens: [...tokens].sort((a, b) => b.rawTokens - a.rawTokens),
    },
  };
}

/** A page chooses its title, its tool names and its manifest, so they enter the reports short and printable. */
function cleanText(text: string): string {
  const printable = text.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim();
  return printable.length > 80 ? `${printable.slice(0, 79)}…` : printable;
}

function cleanInspection(page: AuditedPageInspection): AuditedPageInspection {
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
            ...(page.manifest.transport !== undefined ? { transport: page.manifest.transport } : {}),
            ...(page.manifest.endpoints !== undefined
              ? {
                  endpoints: {
                    ...(page.manifest.endpoints.mcp !== undefined
                      ? { mcp: cleanText(page.manifest.endpoints.mcp) }
                      : {}),
                    ...(page.manifest.endpoints.index !== undefined
                      ? { index: cleanText(page.manifest.endpoints.index) }
                      : {}),
                    ...(page.manifest.endpoints.llms !== undefined
                      ? { llms: cleanText(page.manifest.endpoints.llms) }
                      : {}),
                  },
                }
              : {}),
            entities: page.manifest.entities.map((entity) => ({
              name: cleanText(entity.name),
              exposedFields: entity.exposedFields.map(cleanText),
            })),
            ...(page.manifest.actions !== undefined
              ? {
                  actions: page.manifest.actions.map((action) => ({
                    name: cleanText(action.name),
                    ...(action.description !== undefined
                      ? { description: cleanText(action.description) }
                      : {}),
                  })),
                }
              : {}),
          },
  };
}

function describePage(page: AuditedPageInspection, project: AuditedProject | null): AuditedPage {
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

const NO_CODE: AuditCoverage = {
  tables: { found: 0, judged: 0 },
  entities: { found: 0, judged: 0 },
  routes: { found: 0, judged: 0 },
  handlers: { found: 0, judged: 0 },
  scopes: { found: 0, judged: 0 },
  packages: [],
  gaps: [
    {
      area: "page",
      blocksTotal: true,
      message: "Only a page was read, and no code. A page doesn't show whose rows an agent can read. Add --dir for that.",
    },
  ],
};

async function writeReport(rootDir: string, path: string, content: string): Promise<void> {
  const rel = relative(rootDir, path);
  if (rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
    let current = rootDir;
    for (const segment of rel.split(/[\\/]+/).filter((part) => part.length > 0 && part !== ".")) {
      current = join(current, segment);
      try {
        const stat = await lstat(current);
        if (stat.isSymbolicLink()) {
          throw new Error(`Refusing to write report through symlink "${current}".`);
        }
      } catch (error) {
        if (typeof error === "object" && error !== null && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT") {
          break;
        }
        throw error;
      }
    }
  } else {
    try {
      const stat = await lstat(path);
      if (stat.isSymbolicLink()) {
        throw new Error(`Refusing to write report through symlink "${path}".`);
      }
    } catch (error) {
      if (!(typeof error === "object" && error !== null && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT")) {
        throw error;
      }
    }
  }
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
  const audited = dir === undefined ? null : scanProject(dir, cwd);
  const page =
    options.url === undefined
      ? null
      : cleanInspection(await (options.inspect ?? inspectPage)({ url: options.url }));

  const coverage = audited?.coverage ?? NO_CODE;
  const report: AuditReport = {
    schemaVersion: 2,
    generatedAt: (options.now?.() ?? new Date()).toISOString(),
    coverage,
    ...scoreAudit(
      [
        ...(audited === null ? [] : checkProject(audited.scan)),
        ...(page === null ? [] : checkPage(page)),
      ],
      { coverage, project: audited },
    ),
    project: audited?.project ?? null,
    page: page === null ? null : describePage(page, audited?.project ?? null),
  };

  if (options.jsonPath !== undefined) {
    await writeReport(resolve(cwd), resolve(cwd, options.jsonPath), `${JSON.stringify(report, null, 2)}\n`);
  }
  if (options.htmlPath !== undefined) {
    await writeReport(resolve(cwd), resolve(cwd, options.htmlPath), formatAuditHtml(report));
  }
  return { report, text: options.format === "markdown" ? formatAuditMarkdown(report) : formatAuditText(report) };
}
