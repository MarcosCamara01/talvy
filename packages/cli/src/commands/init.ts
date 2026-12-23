import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, posix, resolve } from "node:path";
import { findDatabaseExport, type DatabaseExport } from "../database.js";
import {
  detectFramework,
  detectInstallCommand,
  findSourceFolder,
  needsImportExtensions,
  readAppPackage,
  type AppPackage,
} from "../detect.js";
import { planInitFiles } from "../generate.js";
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
  /** What is left to do by hand, in order. */
  readonly nextSteps: readonly string[];
  readonly written: boolean;
}

function joinNames(names: readonly string[]): string {
  const last = names.at(-1) ?? "";
  return names.length < 2 ? last : `${names.slice(0, -1).join(", ")} and ${last}`;
}

/** One app has one database, and no two tables with the same name. */
function assertOneApp(tables: readonly IntrospectedTable[]): void {
  const hint = "Point --dir at one app, for example --dir apps/web.";
  const [first] = tables;
  if (first === undefined) {
    throw new Error(`No Drizzle tables or Prisma models were found. ${hint}`);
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
const PEERS: ReadonlyMap<string, string> = new Map([["@talvy/mcp", "@modelcontextprotocol/sdk"]]);

function listMissingPackages(files: readonly GeneratedFile[], { dependencies }: AppPackage): readonly string[] {
  const imported = files.flatMap(({ content }) =>
    [...content.matchAll(/ from "((?:@[^/"]+\/)?[^./"][^/"]*)/g)].flatMap((match) => match[1] ?? []),
  );
  const needed = new Set(imported.flatMap((name) => [name, PEERS.get(name) ?? name]));
  return [...needed].filter((name) => !dependencies.has(name)).sort();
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
        `  node --input-type=module -e 'import { ${models} as models } from "@talvy/prisma"; console.log("\\n" + models)' >> ${schema.sourceFile}`,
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

/** Reads the schema of an app and writes entities, a runtime and the routes that serve them. */
export async function runInitCommand(options: InitCommandOptions): Promise<InitCommandResult> {
  const rootDir = resolve(options.dir);
  const project = readProjectFiles(rootDir);
  const index = new CodeIndex(project.code);
  const tables = introspectProject(index, project.prisma);
  assertOneApp(tables);
  const [firstTable] = tables;
  if (firstTable === undefined) {
    throw new Error("Expected a table");
  }

  const app = readAppPackage(rootDir);
  const framework = detectFramework(app.dependencies);
  const sourceFolder = findSourceFolder(rootDir, framework);
  const classifications = classifyTables(tables);
  const foundDatabase = findDatabaseExport(index, firstTable.orm, firstTable.sourceFile);
  const database: DatabaseExport =
    foundDatabase ??
    (firstTable.orm === "prisma"
      ? { file: `${sourceFolder}lib/prisma.ts`, name: "prisma" }
      : { file: `${sourceFolder}db/index.ts`, name: "db" });
  const files = planInitFiles({
    framework,
    appName: app.name,
    sourceFolder,
    importExtensions: needsImportExtensions(rootDir),
    database,
    tables,
    classifications,
  });
  const securityReport = formatSecurityReport(classifications);
  if (files.length === 0) {
    throw new Error(`Agents can't query any of these tables, so there is nothing to write.\n\n${securityReport}`);
  }

  const entitiesFile = `${sourceFolder}talvy/entities.ts`;
  const publicTables = classifications
    .filter((item) => item.notQueryable === null && item.owners.length === 0)
    .map((item) => item.table);
  const missingPackages = listMissingPackages(files, app);
  const nextSteps = [
    ...(missingPackages.length === 0
      ? []
      : [`Install the packages:\n  ${detectInstallCommand(rootDir)} ${missingPackages.join(" ")}`]),
    ...(foundDatabase !== null
      ? []
      : [
          `Correct the import of the database in ${entitiesFile} and ${sourceFolder}talvy/runtime.ts. No file exports ${firstTable.orm === "prisma" ? "a PrismaClient" : "the result of drizzle(...)"}, so both take it from ${database.file}, which is a guess.`,
        ]),
    ...explainSessionTables(firstTable.dialect, firstTable, project.prisma, app.dependencies.has("drizzle-kit")),
    ...(framework === "nextjs"
      ? [`Return who is signed in from ${sourceFolder}talvy/context.ts. Until then, every request gets a 401.`]
      : []),
    `Read ${entitiesFile} and delete the entities that agents don't need.${publicTables.length === 0 ? "" : ` Every signed-in caller can read all rows of ${joinNames(publicTables)}.`}`,
  ];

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
    stack: { framework, orm: firstTable.orm, schemaFiles: [...new Set(tables.map((table) => table.sourceFile))] },
    tables,
    classifications,
    files,
    writtenFiles,
    skippedExisting,
    securityReport,
    nextSteps,
    written,
  };
}
