import { dirname, relative, resolve } from "node:path";
import type {
  DetectedStack,
  GeneratedFile,
  IntrospectedColumn,
  IntrospectedColumnKind,
  IntrospectedOrm,
  IntrospectedRelation,
  IntrospectedTable,
  SecurityClassification,
} from "./types.js";

export interface PlanInitFilesInput {
  readonly rootDir: string;
  readonly stack: DetectedStack;
  readonly tables: readonly IntrospectedTable[];
  readonly classifications: readonly SecurityClassification[];
}

function toIdentifierBase(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9_]/g, "_");
  if (cleaned.length === 0) {
    return "entity";
  }
  const first = cleaned.slice(0, 1);
  const normalized = `${first.toLowerCase()}${cleaned.slice(1)}`;
  return /^[0-9]/.test(normalized) ? `_${normalized}` : normalized;
}

function toEntityName(table: IntrospectedTable): string {
  if (table.orm === "prisma") {
    return toIdentifierBase(table.exportName);
  }
  return table.exportName;
}

function toZodScalarExpression(kind: IntrospectedColumnKind, nullable: boolean): string {
  let expr: string;
  switch (kind) {
    case "string":
      expr = "z.string()";
      break;
    case "integer":
      expr = "z.number().int()";
      break;
    case "number":
      expr = "z.number()";
      break;
    case "boolean":
      expr = "z.boolean()";
      break;
    default: {
      const _exhaustive: never = kind;
      expr = _exhaustive;
    }
  }
  return nullable ? `${expr}.nullable()` : expr;
}

function quoteString(value: string): string {
  return JSON.stringify(value);
}

function formatStringArray(values: readonly string[]): string {
  return `[${values.map((v) => quoteString(v)).join(", ")}]`;
}

function computeRelativeImportSpecifier(
  fromFileAbs: string,
  targetFileAbs: string,
): string {
  const rel = relative(dirname(fromFileAbs), targetFileAbs).replaceAll("\\", "/");
  const withoutTsExt = rel.replace(/\.tsx?$/i, ".js");
  if (withoutTsExt.startsWith(".") || withoutTsExt.startsWith("/")) {
    return withoutTsExt;
  }
  return `./${withoutTsExt}`;
}

function buildClassificationMap(
  classifications: readonly SecurityClassification[],
): ReadonlyMap<string, SecurityClassification> {
  const map = new Map<string, SecurityClassification>();
  for (const item of classifications) {
    map.set(item.table, item);
  }
  return map;
}

function resolveValidRelations(
  table: IntrospectedTable,
  tableByExportName: ReadonlyMap<string, IntrospectedTable>,
  classificationMap: ReadonlyMap<string, SecurityClassification>,
): ReadonlyArray<{
  readonly relation: IntrospectedRelation;
  readonly targetTable: IntrospectedTable;
  readonly targetExposed: readonly string[];
}> {
  const valid: Array<{
    readonly relation: IntrospectedRelation;
    readonly targetTable: IntrospectedTable;
    readonly targetExposed: readonly string[];
  }> = [];

  for (const relation of table.relations) {
    const targetTable = tableByExportName.get(relation.targetTable);
    if (targetTable === undefined) {
      continue;
    }
    const targetClassification = classificationMap.get(targetTable.exportName);
    const targetExposed = targetClassification?.exposed ?? [];
    if (targetExposed.length === 0) {
      continue;
    }
    valid.push({ relation, targetTable, targetExposed });
  }

  return valid;
}

function buildBaseSchemaBlock(
  varPrefix: string,
  columns: readonly IntrospectedColumn[],
): string {
  const fields = columns
    .map(
      (col) =>
        `  ${col.name}: ${toZodScalarExpression(col.kind, col.nullable)},`,
    )
    .join("\n");
  return `const ${varPrefix}BaseSchema = z.object({\n${fields}\n});`;
}

function buildExtendedSchemaBlock(
  varPrefix: string,
  validRelations: ReadonlyArray<{
    readonly relation: IntrospectedRelation;
    readonly targetTable: IntrospectedTable;
  }>,
): string {
  if (validRelations.length === 0) {
    return `const ${varPrefix}Schema = ${varPrefix}BaseSchema;`;
  }

  const relationFields = validRelations
    .map(({ relation, targetTable }) => {
      const targetPrefix = toIdentifierBase(targetTable.exportName);
      const schemaRef =
        relation.cardinality === "many"
          ? `z.array(${targetPrefix}BaseSchema)`
          : `${targetPrefix}BaseSchema.nullable()`;
      return `  ${relation.name}: ${schemaRef},`;
    })
    .join("\n");

  return `const ${varPrefix}Schema = ${varPrefix}BaseSchema.extend({\n${relationFields}\n});`;
}

function buildScopeCommentLines(
  classification: SecurityClassification | undefined,
  indent: string,
  orm: IntrospectedOrm,
): readonly string[] {
  if (classification !== undefined && classification.scopeColumns.length > 0) {
    const primaryScopeCol = classification.scopeColumns[0] ?? "tenantId";
    const ctxField = primaryScopeCol.toLowerCase().includes("user")
      ? "userId"
      : "tenantId";
    const example =
      orm === "prisma"
        ? `(ctx) => ({ ${primaryScopeCol}: ctx.${ctxField} })`
        : `(ctx, table) => eq(table.${primaryScopeCol}, ctx.${ctxField})`;
    return [
      `${indent}// TODO: enforce tenant/user scope(ctx, table) for detected scope column(s): ${classification.scopeColumns.join(", ")}`,
      `${indent}// Example: scope: ${example},`,
    ];
  }
  return [
    `${indent}// TODO: enforce tenant/user scope(ctx, table) if this table stores scoped records`,
  ];
}

/** Emits a scope that denies every read when a table has an owner column this generator cannot map to the context. */
function buildUnmappedScopeLines(
  classification: SecurityClassification | undefined,
  indent: string,
  orm: IntrospectedOrm,
): readonly string[] {
  const comments = buildScopeCommentLines(classification, indent, orm);
  return classification === undefined || classification.scopeColumns.length === 0
    ? comments
    : [
        ...comments,
        `${indent}// Until it returns a condition, Talvy denies every read.`,
        `${indent}scope: () => undefined,`,
      ];
}

function buildDrizzleScopeExpression(
  classification: SecurityClassification | undefined,
  tableVar: string,
): { readonly expr: string; readonly usesAnd: boolean; readonly usesEq: boolean } {
  const cols = classification?.scopeColumns ?? [];
  const predicates: string[] = [];
  for (const col of cols) {
    const normalized = col.toLowerCase();
    if (normalized === "tenantid" || normalized === "tenant_id") {
      predicates.push(`eq(${tableVar}.${col}, ctx.tenantId)`);
    } else if (
      normalized === "userid" ||
      normalized === "user_id" ||
      normalized === "ownerid" ||
      normalized === "owner_id"
    ) {
      predicates.push(`eq(${tableVar}.${col}, ctx.userId)`);
    }
  }
  if (predicates.length === 0) {
    return { expr: "undefined", usesAnd: false, usesEq: false };
  }
  if (predicates.length === 1 && predicates[0] !== undefined) {
    return { expr: predicates[0], usesAnd: false, usesEq: true };
  }
  return { expr: `and(${predicates.join(", ")})`, usesAnd: true, usesEq: true };
}

function generateDrizzleSqliteEntitiesFile(
  rootDir: string,
  tables: readonly IntrospectedTable[],
  classificationMap: ReadonlyMap<string, SecurityClassification>,
): string {
  const entitiesFileAbs = resolve(rootDir, "src/talvy/entities.ts");
  const importsByFile = new Map<string, string[]>();

  for (const table of tables) {
    const targetAbs = resolve(rootDir, table.sourceFile);
    const specifier = computeRelativeImportSpecifier(entitiesFileAbs, targetAbs);
    const existing = importsByFile.get(specifier);
    if (existing !== undefined) {
      existing.push(table.exportName);
    } else {
      importsByFile.set(specifier, [table.exportName]);
    }
  }

  const tableByExportName = new Map<string, IntrospectedTable>();
  for (const table of tables) {
    tableByExportName.set(table.exportName, table);
  }

  let needsAnd = false;
  let needsEq = false;
  for (const table of tables) {
    const scopeInfo = buildDrizzleScopeExpression(
      classificationMap.get(table.exportName),
      "table",
    );
    if (scopeInfo.usesAnd) needsAnd = true;
    if (scopeInfo.usesEq) needsEq = true;
  }

  const lines: string[] = [];
  lines.push('import { drizzleEntity, type DrizzleSqliteDb } from "@talvy/drizzle";');
  const drizzleOrmImports: string[] = [];
  if (needsAnd) drizzleOrmImports.push("and");
  if (needsEq) drizzleOrmImports.push("eq");
  if (drizzleOrmImports.length > 0) {
    lines.push(`import { ${drizzleOrmImports.join(", ")} } from "drizzle-orm";`);
  }
  lines.push('import { z } from "zod";');

  for (const [specifier, names] of importsByFile.entries()) {
    const sortedNames = [...new Set(names)].sort();
    lines.push(`import { ${sortedNames.join(", ")} } from ${quoteString(specifier)};`);
  }

  lines.push("");

  for (const table of tables) {
    const varPrefix = toIdentifierBase(table.exportName);
    lines.push(buildBaseSchemaBlock(varPrefix, table.columns));
    lines.push("");
  }

  for (const table of tables) {
    const varPrefix = toIdentifierBase(table.exportName);
    const validRelations = resolveValidRelations(
      table,
      tableByExportName,
      classificationMap,
    );
    lines.push(buildExtendedSchemaBlock(varPrefix, validRelations));
    lines.push("");
  }

  lines.push("export function createTalvyEntities(db: DrizzleSqliteDb) {");

  const entityVars: string[] = [];
  for (const table of tables) {
    const varPrefix = toIdentifierBase(table.exportName);
    const entityVar = `${varPrefix}Entity`;
    entityVars.push(entityVar);

    const classification = classificationMap.get(table.exportName);
    const exposed = classification?.exposed ?? table.columns.map((c) => c.name);
    const pkCol = table.columns.find((c) => c.isPrimaryKey);
    const validRelations = resolveValidRelations(
      table,
      tableByExportName,
      classificationMap,
    );

    lines.push(`  const ${entityVar} = drizzleEntity({`);
    lines.push(`    name: ${quoteString(toEntityName(table))},`);
    lines.push("    db,");
    lines.push(`    table: ${table.exportName},`);
    lines.push(`    schema: ${varPrefix}Schema,`);
    if (pkCol !== undefined && pkCol.name !== "id") {
      lines.push(`    key: ${quoteString(pkCol.name)},`);
    }
    lines.push(`    expose: ${formatStringArray(exposed)},`);

    if (validRelations.length > 0) {
      lines.push("    relations: {");
      for (const { relation, targetTable, targetExposed } of validRelations) {
        const targetClass = classificationMap.get(targetTable.exportName);
        const relScope = buildDrizzleScopeExpression(targetClass, "relTable");
        const scopeSet = new Set(targetClass?.scopeColumns ?? []);
        const safeRelExposed = targetExposed.filter(
          (col) => !scopeSet.has(col) || col === relation.targetKey,
        );
        const finalRelExposed =
          safeRelExposed.length > 0 ? safeRelExposed : targetExposed;
        lines.push(`      ${relation.name}: {`);
        lines.push(`        table: ${targetTable.exportName},`);
        lines.push(`        localKey: ${quoteString(relation.localKey)},`);
        lines.push(`        targetKey: ${quoteString(relation.targetKey)},`);
        lines.push(`        cardinality: ${quoteString(relation.cardinality)},`);
        lines.push(`        lazy: ${relation.lazy ? "true" : "false"},`);
        if (relation.cardinality === "many") {
          lines.push("        maxItemsPerParent: 10,");
        }
        if (relScope.expr !== "undefined") {
          lines.push(`        scope: (ctx, relTable) => ${relScope.expr},`);
        } else if (scopeSet.size > 0) {
          lines.push(...buildUnmappedScopeLines(targetClass, "        ", "drizzle"));
        }
        lines.push(`        expose: ${formatStringArray(finalRelExposed)},`);
        lines.push("      },");
      }
      lines.push("    },");
    }

    const baseScope = buildDrizzleScopeExpression(classification, "table");
    if (baseScope.expr !== "undefined") {
      lines.push(`    scope: (ctx, table) => ${baseScope.expr},`);
    } else {
      lines.push(...buildUnmappedScopeLines(classification, "    ", "drizzle"));
    }
    lines.push("  });");
    lines.push("");
  }

  lines.push(`  return [${entityVars.join(", ")}];`);
  lines.push("}");
  lines.push("");

  return lines.join("\n");
}

function generateStubEntitiesFile(
  tables: readonly IntrospectedTable[],
  classificationMap: ReadonlyMap<string, SecurityClassification>,
): string {
  const tableByExportName = new Map<string, IntrospectedTable>();
  for (const table of tables) {
    tableByExportName.set(table.exportName, table);
  }

  const lines: string[] = [];
  if (tables.length === 0) {
    lines.push('import type { AnyCompiledEntity, TalvyContext } from "@talvy/core";');
    lines.push("");
    lines.push("// TODO: register your Talvy entities with defineEntity(...) or drizzleEntity(...)");
    lines.push("export function createTalvyEntities(): readonly AnyCompiledEntity<TalvyContext>[] {");
    lines.push("  return [];");
    lines.push("}");
    lines.push("");
    return lines.join("\n");
  }

  lines.push(
    'import { TalvyError, defineEntity, type EntityAdapter } from "@talvy/core";',
  );
  lines.push('import { z } from "zod";');
  lines.push("");
  lines.push("function createPendingAdapter<TRow>(");
  lines.push("  entityName: string,");
  lines.push("): EntityAdapter<TRow> {");
  lines.push("  const fail = (operation: string): never => {");
  lines.push("    throw new TalvyError(");
  lines.push('      "INTERNAL_ERROR",');
  lines.push(
    '      `TODO: implement ${operation} adapter for entity "${entityName}"`,',
  );
  lines.push("    );");
  lines.push("  };");
  lines.push("");
  lines.push("  return {");
  lines.push('    async select() { return fail("select"); },');
  lines.push('    async loadByIds() { return fail("loadByIds"); },');
  lines.push('    async transaction() { return fail("transaction"); },');
  lines.push('    async expand() { return fail("expand"); },');
  lines.push("  };");
  lines.push("}");
  lines.push("");

  for (const table of tables) {
    const varPrefix = toIdentifierBase(table.exportName);
    lines.push(buildBaseSchemaBlock(varPrefix, table.columns));
    lines.push("");
  }

  for (const table of tables) {
    const varPrefix = toIdentifierBase(table.exportName);
    const validRelations = resolveValidRelations(
      table,
      tableByExportName,
      classificationMap,
    );
    lines.push(buildExtendedSchemaBlock(varPrefix, validRelations));
    lines.push("");
  }

  lines.push("export function createTalvyEntities() {");

  const entityVars: string[] = [];
  for (const table of tables) {
    const varPrefix = toIdentifierBase(table.exportName);
    const entityVar = `${varPrefix}Entity`;
    entityVars.push(entityVar);

    const entityName = toEntityName(table);
    const classification = classificationMap.get(table.exportName);
    const exposed = classification?.exposed ?? table.columns.map((c) => c.name);
    const pkCol = table.columns.find((c) => c.isPrimaryKey);
    const validRelations = resolveValidRelations(
      table,
      tableByExportName,
      classificationMap,
    );

    for (const commentLine of buildScopeCommentLines(classification, "  ", table.orm)) {
      lines.push(commentLine);
    }
    lines.push(`  const ${entityVar} = defineEntity({`);
    lines.push(`    name: ${quoteString(entityName)},`);
    lines.push(`    schema: ${varPrefix}Schema,`);
    if (pkCol !== undefined && pkCol.name !== "id") {
      lines.push(`    key: ${quoteString(pkCol.name)},`);
    }
    lines.push(`    expose: ${formatStringArray(exposed)},`);

    if (validRelations.length > 0) {
      lines.push("    relations: {");
      for (const { relation, targetExposed } of validRelations) {
        lines.push(`      ${relation.name}: {`);
        lines.push(`        expose: ${formatStringArray(targetExposed)},`);
        lines.push(`        cardinality: ${quoteString(relation.cardinality)},`);
        lines.push(`        lazy: ${relation.lazy ? "true" : "false"},`);
        if (relation.cardinality === "many") {
          lines.push("        maxItemsPerParent: 10,");
        }
        lines.push("      },");
      }
      lines.push("    },");
    }

    lines.push(
      `    // TODO: wire your ${table.orm} query adapter with tenant/user scoping`,
    );
    lines.push(
      `    adapter: createPendingAdapter<Record<string, unknown>>(${quoteString(entityName)}),`,
    );
    lines.push("  });");
    lines.push("");
  }

  lines.push(`  return [${entityVars.join(", ")}];`);
  lines.push("}");
  lines.push("");

  return lines.join("\n");
}

function buildPrismaScopeExpression(
  classification: SecurityClassification | undefined,
): string {
  const cols = classification?.scopeColumns ?? [];
  const entries: string[] = [];
  for (const col of cols) {
    const normalized = col.toLowerCase();
    if (normalized === "tenantid" || normalized === "tenant_id") {
      entries.push(`${col}: ctx.tenantId`);
    } else if (
      normalized === "userid" ||
      normalized === "user_id" ||
      normalized === "ownerid" ||
      normalized === "owner_id"
    ) {
      entries.push(`${col}: ctx.userId`);
    }
  }
  if (entries.length === 0) {
    return "undefined";
  }
  return `{ ${entries.join(", ")} }`;
}

function generatePrismaEntitiesFile(
  tables: readonly IntrospectedTable[],
  classificationMap: ReadonlyMap<string, SecurityClassification>,
): string {
  const tableByExportName = new Map<string, IntrospectedTable>();
  for (const table of tables) {
    tableByExportName.set(table.exportName, table);
  }

  const lines: string[] = [];
  lines.push(
    'import { createPrismaEntity, type PrismaClientLike } from "@talvy/prisma";',
  );
  lines.push('import { z } from "zod";');
  lines.push("");

  for (const table of tables) {
    const varPrefix = toIdentifierBase(table.exportName);
    lines.push(buildBaseSchemaBlock(varPrefix, table.columns));
    lines.push("");
  }

  for (const table of tables) {
    const varPrefix = toIdentifierBase(table.exportName);
    const validRelations = resolveValidRelations(
      table,
      tableByExportName,
      classificationMap,
    );
    lines.push(buildExtendedSchemaBlock(varPrefix, validRelations));
    lines.push("");
  }

  lines.push("export function createTalvyEntities(prisma: PrismaClientLike) {");

  const entityVars: string[] = [];
  for (const table of tables) {
    const varPrefix = toIdentifierBase(table.exportName);
    const entityVar = `${varPrefix}Entity`;
    entityVars.push(entityVar);

    const entityName = toEntityName(table);
    const classification = classificationMap.get(table.exportName);
    const exposed = classification?.exposed ?? table.columns.map((c) => c.name);
    const pkCol = table.columns.find((c) => c.isPrimaryKey);
    const validRelations = resolveValidRelations(
      table,
      tableByExportName,
      classificationMap,
    );

    lines.push(`  const ${entityVar} = createPrismaEntity({`);
    lines.push(`    name: ${quoteString(entityName)},`);
    lines.push("    prisma,");
    lines.push(`    model: ${quoteString(varPrefix)},`);
    lines.push(`    schema: ${varPrefix}Schema,`);
    if (pkCol !== undefined && pkCol.name !== "id") {
      lines.push(`    key: ${quoteString(pkCol.name)},`);
    }
    if (table.prismaProvider === "postgresql") {
      lines.push('    containsMode: "insensitive",');
    }
    lines.push(`    expose: ${formatStringArray(exposed)},`);

    if (validRelations.length > 0) {
      lines.push("    relations: {");
      for (const { relation, targetTable, targetExposed } of validRelations) {
        const targetClass = classificationMap.get(targetTable.exportName);
        const relScopeExpr = buildPrismaScopeExpression(targetClass);
        const scopeSet = new Set(targetClass?.scopeColumns ?? []);
        const safeRelExposed = targetExposed.filter(
          (col) => !scopeSet.has(col) || col === relation.targetKey,
        );
        const finalRelExposed =
          safeRelExposed.length > 0 ? safeRelExposed : targetExposed;
        lines.push(`      ${relation.name}: {`);
        lines.push(`        model: ${quoteString(toIdentifierBase(targetTable.exportName))},`);
        lines.push(`        localKey: ${quoteString(relation.localKey)},`);
        lines.push(`        targetKey: ${quoteString(relation.targetKey)},`);
        lines.push(`        cardinality: ${quoteString(relation.cardinality)},`);
        lines.push(`        lazy: ${relation.lazy ? "true" : "false"},`);
        if (relation.cardinality === "many") {
          lines.push("        maxItemsPerParent: 10,");
        }
        if (relScopeExpr !== "undefined") {
          lines.push(`        scope: (ctx) => (${relScopeExpr}),`);
        } else if (scopeSet.size > 0) {
          lines.push(...buildUnmappedScopeLines(targetClass, "        ", "prisma"));
        }
        lines.push(`        expose: ${formatStringArray(finalRelExposed)},`);
        lines.push("      },");
      }
      lines.push("    },");
    }

    const baseScopeExpr = buildPrismaScopeExpression(classification);
    if (baseScopeExpr !== "undefined") {
      lines.push(`    scope: (ctx) => (${baseScopeExpr}),`);
    } else {
      lines.push(...buildUnmappedScopeLines(classification, "    ", "prisma"));
    }
    lines.push("  });");
    lines.push("");
  }

  lines.push(`  return [${entityVars.join(", ")}];`);
  lines.push("}");
  lines.push("");

  return lines.join("\n");
}

function generateRuntimeFile(mode: "drizzle-sqlite" | "prisma" | "stub"): string {
  if (mode === "drizzle-sqlite") {
    return [
      'import { createTalvyRuntime, type TalvyContext, type TalvyRuntime } from "@talvy/core";',
      'import { createDrizzleSessionStore, type DrizzleSqliteDb } from "@talvy/drizzle";',
      'import { createTalvyEntities } from "./entities.js";',
      "",
      "export function createAppTalvyRuntime(",
      "  db: DrizzleSqliteDb,",
      "): TalvyRuntime<TalvyContext> {",
      "  return createTalvyRuntime({",
      "    entities: createTalvyEntities(db),",
      "    store: createDrizzleSessionStore(db),",
      "    optimization: {",
      "      maxResponseTokens: 1200,",
      "      deduplicate: true,",
      "    },",
      "  });",
      "}",
      "",
    ].join("\n");
  }

  if (mode === "prisma") {
    return [
      'import { createTalvyRuntime, type TalvyContext, type TalvyRuntime } from "@talvy/core";',
      'import { createPrismaSessionStore, type PrismaSessionStoreClient } from "@talvy/prisma";',
      'import { createTalvyEntities } from "./entities.js";',
      "",
      "export function createAppTalvyRuntime(",
      "  prisma: PrismaSessionStoreClient,",
      "): TalvyRuntime<TalvyContext> {",
      "  return createTalvyRuntime({",
      "    entities: createTalvyEntities(prisma),",
      "    store: createPrismaSessionStore(prisma),",
      "    optimization: {",
      "      maxResponseTokens: 1200,",
      "      deduplicate: true,",
      "    },",
      "  });",
      "}",
      "",
    ].join("\n");
  }

  return [
    "import {",
    "  createTalvyRuntime,",
    "  type SessionStore,",
    "  type TalvyContext,",
    "  type TalvyRuntime,",
    '} from "@talvy/core";',
    'import { createTalvyEntities } from "./entities.js";',
    "",
    "export function createAppTalvyRuntime(",
    "  store: SessionStore,",
    "): TalvyRuntime<TalvyContext> {",
    "  return createTalvyRuntime({",
    "    entities: createTalvyEntities(),",
    "    store,",
    "    optimization: {",
    "      maxResponseTokens: 1200,",
    "      deduplicate: true,",
    "    },",
    "  });",
    "}",
    "",
  ].join("\n");
}

function generateConfigFile(
  stack: DetectedStack,
  tables: readonly IntrospectedTable[],
  classifications: readonly SecurityClassification[],
): string {
  const classificationMap = buildClassificationMap(classifications);
  const entityEntries = tables.map((table) => {
    const cls = classificationMap.get(table.exportName);
    const exposed = cls?.exposed ?? [];
    const excluded = cls?.excluded.map((item) => item.column) ?? [];
    const scopeColumns = cls?.scopeColumns ?? [];
    return [
      "    {",
      `      name: ${quoteString(toEntityName(table))},`,
      `      expose: ${formatStringArray(exposed)},`,
      `      excluded: ${formatStringArray(excluded)},`,
      `      scopeColumns: ${formatStringArray(scopeColumns)},`,
      "    },",
    ].join("\n");
  });

  const entitiesBlock =
    entityEntries.length > 0 ? `\n${entityEntries.join("\n")}\n  ` : "";

  return [
    "export interface TalvyProjectConfig {",
    '  readonly framework: "nextjs" | "astro" | "angular" | "vue" | "react" | "vanilla";',
    '  readonly orm: "drizzle" | "prisma" | "none";',
    "  readonly optimization: {",
    "    readonly maxResponseTokens: number;",
    "    readonly deduplicate: boolean;",
    "  };",
    "  readonly entities: ReadonlyArray<{",
    "    readonly name: string;",
    "    readonly expose: readonly string[];",
    "    readonly excluded: readonly string[];",
    "    readonly scopeColumns: readonly string[];",
    "  }>;",
    "}",
    "",
    "export const talvyConfig: TalvyProjectConfig = {",
    `  framework: ${quoteString(stack.framework)},`,
    `  orm: ${quoteString(stack.orm)},`,
    "  optimization: {",
    "    maxResponseTokens: 1200,",
    "    deduplicate: true,",
    "  },",
    `  entities: [${entitiesBlock}],`,
    "};",
    "",
    "export default talvyConfig;",
    "",
  ].join("\n");
}

function generateNextTalvyRouteFile(): string {
  return [
    'import type { TalvyContext } from "@talvy/core";',
    'import { createTalvyHandler, type TalvyNextRouteContext } from "@talvy/next";',
    'import type { NextRequest } from "next/server";',
    'import { createAppTalvyRuntime } from "../../../../talvy/runtime.js";',
    "",
    "// TODO: instantiate and memoize createAppTalvyRuntime(...) with your database or session store.",
    "function getRuntime(): ReturnType<typeof createAppTalvyRuntime> {",
    "  throw new Error(",
    '    "Configure createAppTalvyRuntime(...) in src/app/api/talvy/[...talvy]/route.ts.",',
    "  );",
    "}",
    "",
    "// TODO: resolve authenticated tenantId, userId, sessionId, and roles from your auth layer.",
    "async function getContext(_req: NextRequest): Promise<TalvyContext | null> {",
    "  return null;",
    "}",
    "",
    "export async function GET(req: NextRequest, routeCtx: TalvyNextRouteContext) {",
    "  const handler = createTalvyHandler({",
    "    runtime: getRuntime(),",
    "    getContext,",
    "  });",
    "  return handler.GET(req, routeCtx);",
    "}",
    "",
    "export async function POST(req: NextRequest, routeCtx: TalvyNextRouteContext) {",
    "  const handler = createTalvyHandler({",
    "    runtime: getRuntime(),",
    "    getContext,",
    "  });",
    "  return handler.POST(req, routeCtx);",
    "}",
    "",
  ].join("\n");
}

function generateNextMcpRouteFile(): string {
  return [
    'import type { TalvyContext } from "@talvy/core";',
    'import { createTalvyMcpHttpHandler } from "@talvy/mcp";',
    'import { createAppTalvyRuntime } from "../../../talvy/runtime.js";',
    "",
    "// TODO: instantiate and memoize createAppTalvyRuntime(...) with your database or session store.",
    "function getRuntime(): ReturnType<typeof createAppTalvyRuntime> {",
    "  throw new Error(",
    '    "Configure createAppTalvyRuntime(...) in src/app/api/mcp/route.ts.",',
    "  );",
    "}",
    "",
    "// TODO: resolve authenticated tenantId, userId, sessionId, and roles from request headers or session.",
    "async function getContext(_req: Request): Promise<TalvyContext | null> {",
    "  return null;",
    "}",
    "",
    "async function handleMcp(req: Request): Promise<Response> {",
    "  const handler = createTalvyMcpHttpHandler({",
    '    name: "talvy-mcp",',
    '    version: "0.1.0",',
    "    runtime: getRuntime(),",
    "    getContext,",
    "  });",
    "  return handler(req);",
    "}",
    "",
    "export const GET = handleMcp;",
    "export const POST = handleMcp;",
    "export const DELETE = handleMcp;",
    "",
  ].join("\n");
}

function generateStarterReactCardFile(primaryEntityName: string): string {
  return [
    'import { defineEntityView, type EntityViewProps } from "@talvy/react";',
    "",
    "function StarterCardView({ card, busy, error }: EntityViewProps) {",
    '  const columns = Object.keys(card.rows[0] ?? {}).filter((name) => name !== "_actions");',
    "",
    "  return (",
    '    <section aria-busy={busy} style={{ border: "1px solid #e2e8f0", borderRadius: 8, padding: 16 }}>',
    '      <header style={{ display: "flex", justifyContent: "space-between", marginBottom: 12 }}>',
    "        <strong>{card.entity}</strong>",
    "        <span>",
    "          {card.count} row{card.count === 1 ? \"\" : \"s\"}",
    "          {card.total !== null ? ` · total: ${String(card.total)}` : \"\"}",
    "        </span>",
    "      </header>",
    '      {error !== null ? <p role="alert">{error}</p> : null}',
    "      {columns.length === 0 ? (",
    "        <p>No records matched the current query.</p>",
    "      ) : (",
    '        <table style={{ width: "100%", borderCollapse: "collapse" }}>',
    "          <thead>",
    "            <tr>",
    "              {columns.map((col) => (",
    '                <th key={col} style={{ textAlign: "left", padding: "6px 8px" }}>',
    "                  {col}",
    "                </th>",
    "              ))}",
    "            </tr>",
    "          </thead>",
    "          <tbody>",
    "            {card.rows.map((row, index) => (",
    "              <tr key={String(card.ids[index] ?? index)}>",
    "                {columns.map((col) => (",
    '                  <td key={col} style={{ padding: "6px 8px" }}>',
    '                    {String(row[col] ?? "")}',
    "                  </td>",
    "                ))}",
    "              </tr>",
    "            ))}",
    "          </tbody>",
    "        </table>",
    "      )}",
    "    </section>",
    "  );",
    "}",
    "",
    `export const starterCardView = defineEntityView(${quoteString(primaryEntityName)}, StarterCardView);`,
    "",
  ].join("\n");
}

function generateWebComponentViewsFile(entityNames: readonly string[]): string {
  const targets = entityNames.length > 0 ? entityNames : ["items"];
  const registrations = targets
    .map((name) => `  registerTalvyView(${quoteString(name)}, renderStarterCard);`)
    .join("\n");

  return [
    "import {",
    "  defineTalvyCardElement,",
    "  registerTalvyView,",
    "  type TalvyCardViewProps,",
    '} from "@talvy/client";',
    "",
    "function renderStarterCard(",
    "  container: HTMLElement | ShadowRoot,",
    "  props: TalvyCardViewProps,",
    "): void {",
    '  container.textContent = "";',
    "",
    '  const wrapper = document.createElement("section");',
    '  wrapper.className = "talvy-starter-card";',
    "",
    '  const header = document.createElement("header");',
    '  const title = document.createElement("strong");',
    "  title.textContent = props.card.entity;",
    '  const summary = document.createElement("span");',
    '  summary.textContent = ` (${props.card.count} rows)`;',
    "  header.append(title, summary);",
    "  wrapper.append(header);",
    "",
    "  if (props.error !== null) {",
    '    const err = document.createElement("p");',
    "    err.textContent = props.error;",
    "    wrapper.append(err);",
    "  }",
    "",
    '  const list = document.createElement("ul");',
    "  for (const row of props.card.rows) {",
    '    const item = document.createElement("li");',
    "    item.textContent = JSON.stringify(row);",
    "    list.append(item);",
    "  }",
    "  wrapper.append(list);",
    "  container.append(wrapper);",
    "}",
    "",
    "export function registerTalvyViews(): void {",
    "  defineTalvyCardElement();",
    registrations,
    "}",
    "",
  ].join("\n");
}

export function planInitFiles(input: PlanInitFilesInput): readonly GeneratedFile[] {
  const { rootDir, stack, tables, classifications } = input;
  const classificationMap = buildClassificationMap(classifications);
  const useDrizzleSqlite =
    tables.length > 0 &&
    tables.every((table) => table.orm === "drizzle" && table.dialect === "sqlite");
  const usePrisma =
    tables.length > 0 && tables.every((table) => table.orm === "prisma");

  const runtimeMode: "drizzle-sqlite" | "prisma" | "stub" = useDrizzleSqlite
    ? "drizzle-sqlite"
    : usePrisma
      ? "prisma"
      : "stub";

  const entityNames = tables.map((table) => toEntityName(table));
  const primaryEntityName = entityNames[0] ?? "items";

  const files: GeneratedFile[] = [
    {
      relativePath: "talvy.config.ts",
      content: generateConfigFile(stack, tables, classifications),
    },
    {
      relativePath: "src/talvy/entities.ts",
      content: useDrizzleSqlite
        ? generateDrizzleSqliteEntitiesFile(rootDir, tables, classificationMap)
        : usePrisma
          ? generatePrismaEntitiesFile(tables, classificationMap)
          : generateStubEntitiesFile(tables, classificationMap),
    },
    {
      relativePath: "src/talvy/runtime.ts",
      content: generateRuntimeFile(runtimeMode),
    },
  ];

  switch (stack.framework) {
    case "nextjs":
      files.push(
        {
          relativePath: "src/app/api/talvy/[...talvy]/route.ts",
          content: generateNextTalvyRouteFile(),
        },
        {
          relativePath: "src/app/api/mcp/route.ts",
          content: generateNextMcpRouteFile(),
        },
        {
          relativePath: "src/components/talvy/StarterCard.tsx",
          content: generateStarterReactCardFile(primaryEntityName),
        },
      );
      break;
    case "react":
      files.push({
        relativePath: "src/components/talvy/StarterCard.tsx",
        content: generateStarterReactCardFile(primaryEntityName),
      });
      break;
    case "astro":
    case "angular":
    case "vue":
    case "vanilla":
      files.push({
        relativePath: "src/talvy/register-views.ts",
        content: generateWebComponentViewsFile(entityNames),
      });
      break;
    default: {
      const _exhaustive: never = stack.framework;
      return _exhaustive;
    }
  }

  return files;
}
