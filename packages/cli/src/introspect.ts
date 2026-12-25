import { posix } from "node:path";
import { introspectDrizzle, scanDrizzleTables, type UnreadTable } from "./introspect-drizzle.js";
import { introspectPrismaSource } from "./introspect-prisma.js";
import type { CodeIndex, ProjectFile } from "./source.js";
import type { IntrospectedTable } from "./types.js";

/** Prisma puts a copy of the schema next to the client that it generates. */
function dropGeneratedSchemas(files: readonly ProjectFile[]): readonly ProjectFile[] {
  const isInside = (file: ProjectFile, folder: string): boolean => file.path.startsWith(`${folder}/`);
  const outputs = files.flatMap((file) =>
    [...file.text.matchAll(/^\s*output\s*=\s*"([^"]+)"/gm)]
      .map((match) => posix.join(posix.dirname(file.path), match[1] ?? ""))
      .filter((folder) => !isInside(file, folder)),
  );
  return files.filter((file) => !outputs.some((folder) => isInside(file, folder)));
}

/** `prisma/schema/user.prisma` and `prisma/schema/order.prisma` describe one schema in two files. */
function groupPrismaFiles(files: readonly ProjectFile[]): ReadonlyArray<readonly ProjectFile[]> {
  const groups = new Map<string, ProjectFile[]>();
  for (const file of files) {
    const folder = file.path.split("/").slice(0, -1);
    const prismaFolder = folder.lastIndexOf("prisma");
    const key = (prismaFolder === -1 ? folder : folder.slice(0, prismaFolder + 1)).join("/");
    groups.set(key, [...(groups.get(key) ?? []), file]);
  }
  return [...groups.values()];
}

function introspectPrismaSchema(files: readonly ProjectFile[]): readonly IntrospectedTable[] {
  return introspectPrismaSource("", files.map((file) => file.text).join("\n")).map((table) => ({
    ...table,
    sourceFile:
      files.find((file) => new RegExp(`\\bmodel\\s+${table.exportName}\\s*\\{`).test(file.text))?.path ?? "",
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

function introspectPrisma(files: readonly ProjectFile[]): readonly IntrospectedTable[] {
  return groupPrismaFiles(dropGeneratedSchemas(files)).flatMap((group) => introspectPrismaSchema(group));
}

/** Reads the tables of an app from its code and its Prisma schemas. Agents never read Talvy's own session tables. */
export function introspectProject(
  index: CodeIndex,
  prismaFiles: readonly ProjectFile[],
): readonly IntrospectedTable[] {
  return [...introspectDrizzle(index), ...introspectPrisma(prismaFiles)].filter((table) => !isSessionTable(table));
}

/** Like `introspectProject`, for an audit. It takes tables that no file exports too, and says which it can't read. */
export function scanProjectTables(
  index: CodeIndex,
  prismaFiles: readonly ProjectFile[],
): { readonly tables: readonly IntrospectedTable[]; readonly unread: readonly UnreadTable[] } {
  const { tables, unread } = scanDrizzleTables(index);
  return {
    tables: [...tables, ...introspectPrisma(prismaFiles)].filter((table) => !isSessionTable(table)),
    unread,
  };
}
