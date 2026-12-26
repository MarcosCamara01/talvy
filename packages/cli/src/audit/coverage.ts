import ts from "typescript";
import type { UnreadTable } from "../introspect-drizzle.js";
import type { CodeIndex, ProjectFile } from "../source.js";
import type { IntrospectedTable } from "../types.js";
import { packageNameOf, type AuditSources } from "./sources.js";
import type { AuditGap } from "./types.js";

/** Libraries that define tables in a way this scan does not read, and what one definition looks like. */
const UNREAD_ORMS: ReadonlyArray<{ readonly name: string; readonly module: RegExp; readonly definition: RegExp }> = [
  { name: "TypeORM", module: /^typeorm$/, definition: /^\s*@Entity\s*\(/gm },
  { name: "Sequelize", module: /^sequelize(?:-typescript)?$/, definition: /^\s*@Table\b|\bsequelize\.define\s*\(|\.init\s*\(\s*\{/gm },
  { name: "MikroORM", module: /^@mikro-orm\//, definition: /^\s*@Entity\s*\(|\bdefineEntity\s*\(/gm },
  { name: "Mongoose", module: /^mongoose$|^@nestjs\/mongoose$|^@typegoose\//, definition: /\bnew\s+(?:mongoose\.)?Schema\b|^\s*@Schema\s*\(/gm },
  { name: "Objection", module: /^objection$/, definition: /\bstatic\s+(?:get\s+)?tableName\b/g },
  { name: "Convex", module: /^convex\/server$/, definition: /\bdefineTable\s*\(/g },
  { name: "ElectroDB", module: /^electrodb$/, definition: /\bnew\s+Entity\s*\(/g },
  { name: "Payload", module: /^payload$/, definition: /\bCollectionConfig\b/g },
];

/** Libraries that send queries and leave the tables to migrations. They often stand next to Prisma or Drizzle. */
const QUERY_LIBRARIES: ReadonlyArray<readonly [name: string, module: RegExp]> = [
  ["Kysely", /^kysely$/],
  ["Knex", /^knex$/],
  ["Supabase", /^@supabase\/(?:supabase-js|ssr)$/],
  ["MongoDB", /^mongodb$/],
  ["Firestore", /^firebase(?:-admin)?(?:\/firestore)?$|^@google-cloud\/firestore$/],
  ["DynamoDB", /^@aws-sdk\/(?:client|lib)-dynamodb$/],
  ["a PostgreSQL driver", /^(?:pg|postgres|@neondatabase\/serverless|@vercel\/postgres)$/],
  ["a MySQL driver", /^mysql2?(?:\/promise)?$/],
  ["a SQLite driver", /^(?:better-sqlite3|node:sqlite|bun:sqlite|@libsql\/client)$/],
];

/** Stores with data of their own, next to the tables of Prisma or Drizzle. */
const OTHER_STORES: ReadonlyArray<readonly [name: string, module: RegExp]> = [
  ["ClickHouse", /^@clickhouse\/client(?:-web)?$/],
  ["MongoDB", /^mongodb$/],
  ["Firestore", /^firebase(?:-admin)?\/firestore$|^@google-cloud\/firestore$/],
  ["DynamoDB", /^@aws-sdk\/(?:client|lib)-dynamodb$/],
];

const IMPORT_PATTERN = /(?:\bfrom|\bimport|\brequire)\s*\(?\s*["']([^"'\n]+)["']/g;
const TABLE_METHODS = new Set(["from", "innerJoin", "leftJoin", "rightJoin", "fullJoin", "insert", "update", "delete"]);

const count = (amount: number, noun: string): string => `${amount} ${noun}${amount === 1 ? "" : "s"}`;

export function listNames(names: readonly string[], limit = 4): string {
  const shown = names.slice(0, limit).join(", ");
  return names.length > limit ? `${shown} and ${names.length - limit} more` : shown;
}

function findUnreadOrms(files: readonly ProjectFile[], hasTables: boolean): readonly AuditGap[] {
  const imports = files.map((file) => ({
    file,
    modules: [...file.text.matchAll(IMPORT_PATTERN)].flatMap((match) => match[1] ?? []),
  }));
  const gaps = UNREAD_ORMS.flatMap(({ name, module, definition }): readonly AuditGap[] => {
    const users = imports.filter(({ modules }) => modules.some((item) => module.test(item)));
    const definitions = users.map(({ file }) => ({ file, amount: [...file.text.matchAll(definition)].length }));
    const amount = definitions.reduce((total, item) => total + item.amount, 0);
    const first = definitions.find((item) => item.amount > 0);
    return first === undefined
      ? []
      : [
          {
            area: "tables",
            blocksTotal: true,
            message: `The app defines about ${count(amount, "table")} with ${name}, which this audit can't read.`,
            location: { file: first.file.path },
          },
        ];
  });
  if (hasTables) {
    const stores = OTHER_STORES.flatMap(([name, module]): readonly AuditGap[] => {
      const user = imports.find(({ modules }) => modules.some((item) => module.test(item)));
      return user === undefined
        ? []
        : [
            {
              area: "tables",
              blocksTotal: false,
              message: `The app also keeps data in ${name}. Nothing in this report covers that data.`,
              location: { file: user.file.path },
            },
          ];
    });
    return [...gaps, ...stores];
  }
  if (gaps.length > 0) {
    return gaps;
  }
  return QUERY_LIBRARIES.flatMap(([name, module]): readonly AuditGap[] => {
    const user = imports.find(({ modules }) => modules.some((item) => module.test(item)));
    return user === undefined
      ? []
      : [
          {
            area: "tables",
            blocksTotal: true,
            message: `The app queries its database with ${name}, and no schema that this audit can read describes the tables.`,
            location: { file: user.file.path },
          },
        ];
  }).slice(0, 1);
}

/** Tables that queries name and that no schema here defines, by the module they come from. */
function findForeignTables(index: CodeIndex, tables: readonly IntrospectedTable[]): readonly AuditGap[] {
  const known = new Set(tables.flatMap((table) => [table.exportName, table.sqlName]));
  const missing = new Map<string, { readonly names: Set<string>; readonly file: string }>();
  for (const file of index.files) {
    if (!/drizzle|\bdb\b|\.select/.test(file.text) || !/\.(?:from|insert|update)\s*\(/.test(file.text)) {
      continue;
    }
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        TABLE_METHODS.has(node.expression.name.text) &&
        node.arguments[0] !== undefined &&
        isQuery(node)
      ) {
        const reference = index.exportedName(node.arguments[0]);
        // Only a package can hide a table. A name of this project that is no table is a view, an alias or a subquery.
        if (
          reference?.module !== null &&
          reference !== null &&
          reference.file === null &&
          !known.has(reference.name) &&
          !reference.module.startsWith(".")
        ) {
          const name = packageNameOf(reference.module) ?? reference.module;
          const entry = missing.get(name) ?? { names: new Set<string>(), file: file.path };
          entry.names.add(reference.name);
          missing.set(name, entry);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(index.parse(file));
  }
  return [...missing].map(([module, { names, file }]) => ({
    area: "tables",
    blocksTotal: true,
    message: `Queries use ${count(names.size, "table")} from ${module} (${listNames([...names])}), whose code this audit couldn't read.`,
    location: { file },
  }));
}

/** `db.select().from(x)` and `db.insert(x).values()`, but not `Array.from(x)` or `map.delete(x)`. */
function isQuery(call: ts.CallExpression): boolean {
  if (!ts.isPropertyAccessExpression(call.expression)) {
    return false;
  }
  const method = call.expression.name.text;
  if (method === "insert" || method === "update" || method === "delete") {
    const next = ts.isPropertyAccessExpression(call.parent) ? call.parent.name.text : "";
    return ["values", "set", "where", "returning", "select"].includes(next);
  }
  for (let current: ts.Expression = call.expression.expression; ; ) {
    if (ts.isCallExpression(current)) {
      current = current.expression;
    } else if (ts.isPropertyAccessExpression(current)) {
      if (/^select/.test(current.name.text)) {
        return true;
      }
      current = current.expression;
    } else {
      return false;
    }
  }
}

const usesPrismaClient = (file: ProjectFile): boolean =>
  /["']@prisma\/client["']|\bPrismaClient\b/.test(file.text);

/** What the audit knows that it could not read, apart from single entities and routes. */
export function findTableGaps(
  sources: AuditSources,
  index: CodeIndex,
  tables: readonly IntrospectedTable[],
  unread: readonly UnreadTable[],
): readonly AuditGap[] {
  const gaps: AuditGap[] = [...findUnreadOrms(sources.code, tables.length > 0), ...findForeignTables(index, tables)];
  const prismaUser = sources.code.find(usesPrismaClient);
  if (prismaUser !== undefined && !tables.some((table) => table.orm === "prisma")) {
    gaps.push({
      area: "tables",
      blocksTotal: true,
      message: "The app uses Prisma, and its schema is neither in this folder nor in a package that it imports.",
      location: { file: prismaUser.path },
    });
  }
  const [firstUnread] = unread;
  if (firstUnread !== undefined) {
    gaps.push({
      area: "tables",
      blocksTotal: true,
      message: `${count(unread.length, "place")} in the code ${unread.length === 1 ? "makes a table" : "make tables"} in a way that only running it can show.`,
      location: firstUnread,
    });
  }
  const schemaNames = sources.missingPackages.filter((name) => /(?:^|[/_-])(?:db|database|schemas?|prisma|drizzle|models?|entities)(?:$|[/_-])/i.test(name));
  if (schemaNames.length > 0) {
    gaps.push({
      area: "tables",
      blocksTotal: true,
      message: `${listNames(schemaNames)} can hold tables and ${schemaNames.length === 1 ? "is" : "are"} not installed. Install the dependencies and run the audit again.`,
    });
  }
  const others = sources.missingPackages.filter((name) => !schemaNames.includes(name));
  if (others.length > 0) {
    gaps.push({
      area: "code",
      blocksTotal: false,
      message: `${count(others.length, "package")} of your own ${others.length === 1 ? "is" : "are"} not installed, so ${others.length === 1 ? "its" : "their"} code was not read: ${listNames(others)}.`,
    });
  }
  const skippedPrisma = sources.skipped.filter((path) => path.endsWith(".prisma") || /(?:^|\/)prisma(?:\/|$)/.test(path));
  const skippedOther = sources.skipped.filter((path) => !skippedPrisma.includes(path));
  if (skippedPrisma.length > 0) {
    gaps.push({
      area: "tables",
      blocksTotal: true,
      message: `Not read, because they are too large or closed to this user: ${listNames(skippedPrisma)}.`,
    });
  }
  if (skippedOther.length > 0) {
    gaps.push({
      area: "code",
      blocksTotal: false,
      message: `Not read, because they are too large or closed to this user: ${listNames(skippedOther)}.`,
    });
  }
  return gaps;
}
