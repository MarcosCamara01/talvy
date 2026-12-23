import { readFileSync } from "node:fs";
import { introspectDrizzleFiles } from "./introspect-drizzle.js";
import { introspectPrismaSource } from "./introspect-prisma.js";
import type { ProjectFile } from "./source.js";
import type { IntrospectedTable } from "./types.js";

/** `prisma/schema/user.prisma` and `prisma/schema/order.prisma` describe one schema in two files. */
function groupPrismaFiles(filePaths: readonly string[]): ReadonlyArray<readonly string[]> {
  const groups = new Map<string, string[]>();
  for (const filePath of filePaths) {
    const folder = filePath.replaceAll("\\", "/").split("/").slice(0, -1);
    const prismaFolder = folder.lastIndexOf("prisma");
    const key = (prismaFolder === -1 ? folder : folder.slice(0, prismaFolder + 1)).join("/");
    groups.set(key, [...(groups.get(key) ?? []), filePath]);
  }
  return [...groups.values()];
}

function introspectPrismaFiles(filePaths: readonly string[]): readonly IntrospectedTable[] {
  const files = filePaths.map((path) => ({ path, text: readFileSync(path, "utf8") }));
  const [first] = files;
  if (first === undefined) {
    return [];
  }
  return introspectPrismaSource(first.path, files.map((file) => file.text).join("\n")).map((table) => ({
    ...table,
    sourceFile:
      files.find((file) => new RegExp(`\\bmodel\\s+${table.exportName}\\s*\\{`).test(file.text))?.path ??
      first.path,
  }));
}

const SESSION_TABLES: ReadonlySet<string> = new Set([
  "talvy_sessions",
  "talvy_refs",
  "talvy_ledger_entries",
  "talvy_ui_events",
  "talvy_confirmations",
  "talvy_ui_state",
]);

/** `createPrismaSessionStore` finds its tables by these names, so their `@@map` can say anything. */
const SESSION_MODELS: ReadonlySet<string> = new Set([
  "TalvySession",
  "TalvyRef",
  "TalvyLedgerEntry",
  "TalvyUiEvent",
  "TalvyConfirmation",
  "TalvyUiState",
]);

function isSessionTable({ orm, sqlName, exportName }: IntrospectedTable): boolean {
  return SESSION_TABLES.has(sqlName) || (orm === "prisma" && SESSION_MODELS.has(exportName));
}

/**
 * Reads the tables of an app from its Drizzle and Prisma schema files. Talvy's own session tables live in the same
 * files, but agents never read them as entities. The other files of the app are only read for shared columns.
 */
export function introspectSchemaFiles(
  filePaths: readonly string[],
  otherFiles: readonly ProjectFile[] = [],
): readonly IntrospectedTable[] {
  const prismaFiles = filePaths.filter((path) => path.endsWith(".prisma"));
  const drizzleFiles = filePaths.filter((path) => !path.endsWith(".prisma"));
  return [
    ...introspectDrizzleFiles(drizzleFiles, otherFiles),
    ...groupPrismaFiles(prismaFiles).flatMap((group) => introspectPrismaFiles(group)),
  ].filter((table) => !isSessionTable(table));
}
