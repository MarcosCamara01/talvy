import { runSkillInstallCommand } from "./skill.js";
import { existsSync, realpathSync } from "node:fs";
import { lstat, mkdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import ts from "typescript";
import { findDatabaseExport, type DatabaseExport } from "../database.js";
import {
  detectFramework,
  detectInstallCommand,
  findSourceFolder,
  needsImportExtensions,
  readAppPackage,
  type AppPackage,
} from "../detect.js";
import { joinNames } from "../format.js";
import { planClientFiles, planInitFiles, planSourceFiles, type PlanSourceFilesInput } from "../generate.js";
import { introspectProject } from "../introspect.js";
import { classifyTables, formatSecurityReport } from "../security.js";
import { CodeIndex, readProjectFiles, type ProjectFiles } from "../source.js";
import type {
  DetectedStack,
  GeneratedFile,
  IntrospectedDialect,
  IntrospectedTable,
  SecurityClassification,
} from "../types.js";

export interface InitCommandOptions {
  readonly dir: string;
  readonly framework?: "nextjs" | "hono" | "express";
  readonly dryRun?: boolean;
  readonly yes?: boolean;
  /** Defaults to memory. Set false to generate a persistent database store. */
  readonly memory?: boolean;
  /** Writes a starter entity that reads from your own code instead of tables. It keeps sessions in memory too. */
  readonly source?: boolean;
  /** Writes a zero-backend browser client-actions starter with @talvy/client and Zod. */
  readonly client?: boolean;
  readonly skill?: boolean;
}

export interface InitCommandResult {
  readonly stack: DetectedStack;
  readonly tables: readonly IntrospectedTable[];
  readonly classifications: readonly SecurityClassification[];
  readonly files: readonly GeneratedFile[];
  readonly skillFiles: readonly string[];
  readonly writtenFiles: readonly string[];
  readonly skippedExisting: readonly string[];
  readonly securityReport: string;
  /** What is left to do by hand, in order. */
  readonly nextSteps: readonly string[];
  readonly written: boolean;
}

/** The folder of a package that the app takes from its own monorepo, where package managers put a link to it. */
function findWorkspacePackage(rootDir: string, name: string): string | null {
  for (let folder = resolve(rootDir); ; folder = dirname(folder)) {
    const link = join(folder, "node_modules", name);
    if (existsSync(link)) {
      const target = realpathSync(link);
      return target.split(sep).includes("node_modules") ? null : target;
    }
    if (folder === dirname(folder)) return null;
  }
}

/** Monorepos often keep the tables in a package that the app only imports. */
function assertTablesAreHere(rootDir: string, dependencies: AppPackage["dependencies"]): void {
  for (const name of dependencies) {
    const folder = findWorkspacePackage(rootDir, name);
    if (folder === null) continue;
    const project = readProjectFiles(folder);
    if (introspectProject(new CodeIndex(project.code), project.prisma).length === 0) continue;
    throw new Error(
      `The tables of this app are in the package ${name}, and init can't write entities for another package. To see which columns agents should not read, run "npx @talvy/cli init --dry-run --dir ${relative(process.cwd(), folder) || "."}". Then write the entities in this app and import the tables from ${name}.`,
    );
  }
}

/** One app has one database, and no two tables with the same name. */
function assertOneApp(tables: readonly IntrospectedTable[]): void {
  const hint = "Point --dir at one app, for example --dir apps/web.";
  const [first] = tables;
  if (first === undefined) {
    throw new Error(
      `No Drizzle tables or Prisma models were found. ${hint} If the rows of this app come from an API or a service, add --source to start without tables.`,
    );
  }
  const other = tables.find((table) => table.dialect !== first.dialect);
  if (other !== undefined) {
    throw new Error(
      `${first.sourceFile} and ${other.sourceFile} have tables of different databases (${first.dialect} and ${other.dialect}). ${hint}`,
    );
  }
  for (const [position, table] of tables.entries()) {
    const twin = tables.slice(position + 1).find((item) => item.exportName === table.exportName);
    if (twin !== undefined) {
      throw new Error(`${table.sourceFile} and ${twin.sourceFile} both have a table called ${table.exportName}. ${hint}`);
    }
  }
}

/** Packages that a generated file needs without importing them. */
const PEERS: ReadonlyMap<string, string> = new Map([
  ["@talvy/mcp", "@modelcontextprotocol/sdk"],
  ["express", "@types/express"],
]);

function extractPackageName(specifier: string): string | null {
  if (specifier.startsWith(".") || specifier.startsWith("/")) {
    return null;
  }
  const match = /^((?:@[^/]+\/)?[^/]+)/.exec(specifier);
  return match?.[1] ?? null;
}

function listMissingPackages(files: readonly GeneratedFile[], { dependencies }: AppPackage): readonly string[] {
  const imported: string[] = [];
  for (const { relativePath, content } of files) {
    const source = ts.createSourceFile(relativePath, content, ts.ScriptTarget.Latest, false);
    for (const statement of source.statements) {
      if (
        (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) &&
        statement.moduleSpecifier !== undefined &&
        ts.isStringLiteral(statement.moduleSpecifier)
      ) {
        const pkg = extractPackageName(statement.moduleSpecifier.text);
        if (pkg !== null) {
          imported.push(pkg);
        }
      }
    }
  }
  const needed = new Set(imported.flatMap((name) => [name, PEERS.get(name) ?? name]));
  return [...needed].filter((name) => !dependencies.has(name)).sort();
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

const ENSURE_SESSION_TABLES: Readonly<Record<Exclude<IntrospectedDialect, "prisma">, string>> = {
  sqlite: 'ensureTalvySessionStoreSchema(client) from "@talvy/drizzle", with your libSQL client,',
  postgresql: 'ensureTalvyPgSessionStoreSchema(db) from "@talvy/drizzle/pg"',
  mysql: 'ensureTalvyMysqlSessionStoreSchema(db) from "@talvy/drizzle/mysql"',
};

/** Says how to create the tables where Talvy keeps its sessions. */
function explainSessionTables(
  dialect: IntrospectedDialect,
  schema: IntrospectedTable,
  prismaFiles: ProjectFiles["prisma"],
  hasDrizzleKit: boolean,
): readonly string[] {
  if (dialect === "prisma") {
    if (prismaFiles.some((file) => /\bmodel\s+TalvySession\b/.test(file.text))) {
      return [];
    }
    const models = schema.prismaProvider === "mysql" ? "TALVY_PRISMA_MYSQL_SESSION_SCHEMA" : "TALVY_PRISMA_SESSION_SCHEMA";
    return [
      [
        "Add Talvy's session models to your schema, then migrate:",
        `  node --input-type=module -e 'import { ${models} as models } from "@talvy/prisma"; console.log("\\n" + models)' >> ${shellQuote(schema.sourceFile)}`,
        "  npx prisma migrate dev --name talvy_session",
        "  npx prisma generate",
      ].join("\n"),
    ];
  }
  if (!hasDrizzleKit) {
    return [`Create Talvy's session tables. Call ${ENSURE_SESSION_TABLES[dialect]} once from a script.`];
  }
  const sessionFile = posix.join(posix.dirname(schema.sourceFile), "talvy-schema.ts");
  return [
    [
      `Add "./${sessionFile}" to schema in drizzle.config.ts, unless it already takes the whole folder. Then create the session tables:`,
      "  npx drizzle-kit generate && npx drizzle-kit migrate",
    ].join("\n"),
  ];
}

const DATABASE_STORES: Readonly<Record<IntrospectedDialect, string>> = {
  sqlite: 'createDrizzleSessionStore(db) from "@talvy/drizzle"',
  postgresql: 'createDrizzlePgSessionStore(db) from "@talvy/drizzle/pg"',
  mysql: 'createDrizzleMysqlSessionStore(db) from "@talvy/drizzle/mysql"',
  prisma: 'createPrismaSessionStore(prisma) from "@talvy/prisma"',
};

/** What to write, before the packages that the files need are known. */
interface InitPlan extends Pick<InitCommandResult, "stack" | "tables" | "classifications" | "files" | "securityReport"> {
  /** What to do before and after the person says who is signed in. */
  readonly setupSteps: readonly string[];
  readonly reviewSteps: readonly string[];
}

function planFromTables(
  rootDir: string,
  app: PlanSourceFilesInput,
  dependencies: AppPackage["dependencies"],
  isInMemory: boolean,
): InitPlan {
  const project = readProjectFiles(rootDir);
  const index = new CodeIndex(project.code);
  const tables = introspectProject(index, project.prisma);
  if (tables.length === 0) assertTablesAreHere(rootDir, dependencies);
  assertOneApp(tables);
  const [firstTable] = tables;
  if (firstTable === undefined) {
    throw new Error("Expected a table");
  }

  const { framework, sourceFolder } = app;
  const classifications = classifyTables(tables);
  const foundDatabase = findDatabaseExport(index, firstTable.orm, firstTable.sourceFile);
  const database: DatabaseExport =
    foundDatabase ??
    (firstTable.orm === "prisma"
      ? { file: `${sourceFolder}lib/prisma.ts`, name: "prisma" }
      : { file: `${sourceFolder}db/index.ts`, name: "db" });
  const files = planInitFiles({
    ...app,
    database,
    tables,
    classifications,
    sessionStore: isInMemory ? "memory" : "database",
  });
  const securityReport = formatSecurityReport(classifications);
  if (files.length === 0) {
    throw new Error(`Agents can't query any of these tables, so there is nothing to write.\n\n${securityReport}`);
  }

  const entitiesFile = `${sourceFolder}talvy/entities.ts`;
  const runtimeFile = `${sourceFolder}talvy/runtime.ts`;
  const unscopedTables = classifications
    .filter((item) => item.notQueryable === null && item.owners.length === 0)
    .map((item) => item.table);
  const missingExport = firstTable.orm === "prisma" ? "a PrismaClient" : "the result of drizzle(...)";
  const databaseStep = isInMemory
    ? `Correct the import of the database in ${entitiesFile}. No file exports ${missingExport}, so it takes it from ${database.file}, which is a guess.`
    : `Correct the import of the database in ${entitiesFile} and ${runtimeFile}. No file exports ${missingExport}, so both take it from ${database.file}, which is a guess.`;
  return {
    stack: { framework, orm: firstTable.orm, schemaFiles: [...new Set(tables.map((table) => table.sourceFile))] },
    tables,
    classifications,
    files,
    securityReport,
    setupSteps: [
      ...(foundDatabase !== null ? [] : [databaseStep]),
      ...(isInMemory
        ? []
        : explainSessionTables(firstTable.dialect, firstTable, project.prisma, dependencies.has("drizzle-kit"))),
    ],
    reviewSteps: [
      `Read ${entitiesFile} and delete the entities that agents don't need.${unscopedTables.length === 0 ? "" : ` Define a scope before reading ${joinNames(unscopedTables)}.`}`,
      ...(isInMemory
        ? [
            `Memory needs no migration. Before deploying, preview shared sessions with talvy init --database --dry-run. Replace the store in ${runtimeFile} with ${DATABASE_STORES[firstTable.dialect]}, and create its tables. Until then, a restart forgets every pending approval.`,
          ]
        : []),
    ],
  };
}

function planFromSource(app: PlanSourceFilesInput): InitPlan {
  const { framework, sourceFolder } = app;
  return {
    stack: { framework, orm: null, schemaFiles: [] },
    tables: [],
    classifications: [],
    files: planSourceFiles(app),
    securityReport: "",
    setupSteps: [],
    reviewSteps: [
      `Replace the sample rows in ${sourceFolder}talvy/entities.ts with a call to your own API or service. Expose only the fields that agents may read.`,
      `Before you deploy, replace the store in ${sourceFolder}talvy/runtime.ts with one that every server shares, from "@talvy/drizzle", "@talvy/prisma" or your own SessionStore. Until then, a restart forgets every pending approval.`,
    ],
  };
}

function planFromClient(app: PlanSourceFilesInput): InitPlan {
  const { framework, sourceFolder } = app;
  const actionsPath = `${sourceFolder}talvy/actions.ts`;
  return {
    stack: { framework, orm: null, schemaFiles: [] },
    tables: [],
    classifications: [],
    files: planClientFiles(app),
    securityReport: "",
    setupSteps: [],
    reviewSteps: [
      `Edit ${actionsPath} to define your typed client actions with Zod schemas.`,
      `Import and call startTalvyClientActions() from ${actionsPath} in your browser entry point.`,
    ],
  };
}

function serverSteps({ framework, sourceFolder }: PlanSourceFilesInput): readonly string[] {
  if (framework === "nextjs") {
    return [
      `Read the browser session in ${sourceFolder}talvy/context.ts and verify bearer tokens in ${sourceFolder}talvy/mcp-context.ts. Until configured, RPC and MCP requests get a 401. Set APP_URL.`,
      `Mount <TalvyBrowser /> from ${sourceFolder}talvy/browser.tsx in the root layout. Allow /llms.txt, /.well-known/talvy.json and /.well-known/mcp/server-card.json through the router.`,
    ];
  }
  if (framework === "hono" || framework === "express") {
    const mount = framework === "hono" ? 'app.route("/", talvyRoutes)' : "app.use(talvyRoutes) before express.json()";
    return [
      `Import talvyRoutes from ${sourceFolder}talvy/routes.ts and call ${mount}. It mounts createTalvyFetchHandler from "@talvy/core/http", MCP, the manifest and approvals.`,
      `Read the browser session in ${sourceFolder}talvy/context.ts and verify agent tokens in ${sourceFolder}talvy/mcp-context.ts. Until then, RPC and MCP requests get a 401. Set APP_URL to your public origin.`,
    ];
  }
  return [`Serve ${sourceFolder}talvy/runtime.ts from your server. Pass it to createTalvyFetchHandler from "@talvy/core/http", with a getContext that returns who is signed in, and mount the handler on /api/talvy/*.`];
}

/** Writes entities, a runtime and the routes that serve them, from the schema of an app or from a starter entity. */
export async function runInitCommand(options: InitCommandOptions): Promise<InitCommandResult> {
  const rootDir = resolve(options.dir);
  const appPackage = readAppPackage(rootDir);
  const framework = options.framework ?? detectFramework(appPackage.dependencies);
  const app: PlanSourceFilesInput = {
    framework,
    appName: appPackage.name,
    sourceFolder: findSourceFolder(rootDir, framework),
    importExtensions: needsImportExtensions(rootDir),
  };
  const { setupSteps, reviewSteps, ...plan } =
    options.client === true
      ? planFromClient(app)
      : options.source === true
        ? planFromSource(app)
        : planFromTables(rootDir, app, appPackage.dependencies, options.memory !== false);

  const umbrella = appPackage.dependencies.has("talvy");
  const files = umbrella ? plan.files.map((file) => ({
    ...file, content: file.content.replaceAll('from "@talvy/', 'from "talvy/'),
  })) : plan.files;
  const missingPackages = listMissingPackages(plan.files, appPackage)
    .filter((name) => !umbrella || !name.startsWith("@talvy/"));
  const nextSteps = [
    ...(missingPackages.length === 0
      ? []
      : [`Install the packages:\n  ${detectInstallCommand(rootDir)} ${missingPackages.join(" ")}`]),
    ...setupSteps,
    ...(options.client === true ? [] : serverSteps(app)),
    ...reviewSteps,
  ].map((step) => umbrella ? step.replaceAll('"@talvy/', '"talvy/') : step);

  const written = options.dryRun !== true;
  const writtenFiles: string[] = [];
  const skippedExisting: string[] = [];

  if (written) {
    for (const file of files) {
      const targetPath = resolve(rootDir, file.relativePath);
      const rel = relative(rootDir, targetPath);
      if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        throw new Error(`Refusing to write file outside project directory: "${file.relativePath}".`);
      }
      let current = rootDir;
      for (const segment of rel.split(/[\\/]+/).filter((part) => part.length > 0 && part !== ".")) {
        current = join(current, segment);
        try {
          const stat = await lstat(current);
          if (stat.isSymbolicLink()) {
            throw new Error(`Refusing to write through symlink "${current}".`);
          }
        } catch (error) {
          if (typeof error === "object" && error !== null && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT") {
            break;
          }
          throw error;
        }
      }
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

  const skill = options.skill === false ? undefined : await runSkillInstallCommand({
    dir: rootDir, target: "agents", dryRun: !written, yes: options.yes === true,
  });
  const fromRoot = (path: string) => relative(rootDir, path).split(sep).join("/");
  const skillFiles = skill?.plannedFiles.map(fromRoot) ?? [];
  if (skill) {
    writtenFiles.push(...skill.writtenFiles.map(fromRoot));
    skippedExisting.push(...skill.skippedExisting.map(fromRoot));
  }
  return { ...plan, files, skillFiles, writtenFiles, skippedExisting, nextSteps, written };
}
