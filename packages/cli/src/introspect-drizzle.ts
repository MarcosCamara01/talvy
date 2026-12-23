import { readFileSync } from "node:fs";
import ts from "typescript";
import {
  getPropertyNameText,
  getStringLiteralValue,
  unwrapExpression,
} from "./ast.js";
import {
  CodeIndex,
  findOnlyReturnedValue,
  isFunctionNode,
  type ConfigObject,
  type ProjectFile,
} from "./source.js";
import type {
  IntrospectedColumn,
  IntrospectedColumnKind,
  IntrospectedColumnReference,
  IntrospectedRelation,
  IntrospectedTable,
} from "./types.js";

type DrizzleDialect = "sqlite" | "postgresql" | "mysql";

const TABLE_FUNCTIONS: ReadonlyMap<string, DrizzleDialect> = new Map([
  ["sqliteTable", "sqlite"],
  ["pgTable", "postgresql"],
  ["mysqlTable", "mysql"],
]);

/** Functions that return another `pgTable`, or a schema with a `table` method. */
const TABLE_FUNCTION_MAKERS: ReadonlyMap<string, DrizzleDialect> = new Map([
  ["sqliteTableCreator", "sqlite"],
  ["pgTableCreator", "postgresql"],
  ["pgSchema", "postgresql"],
  ["mysqlTableCreator", "mysql"],
  ["mysqlSchema", "mysql"],
]);

const INTEGER_COLUMN_HELPERS = new Set([
  "integer",
  "int",
  "serial",
  "bigserial",
  "smallserial",
  "smallint",
  "bigint",
  "tinyint",
  "mediumint",
]);

const NUMBER_COLUMN_HELPERS = new Set([
  "real",
  "doublePrecision",
  "double",
  "float",
  "numeric",
  "decimal",
]);

const BOOLEAN_COLUMN_HELPERS = new Set(["boolean"]);

interface ParsedCallStep {
  readonly methodName: string;
  readonly args: readonly ts.Expression[];
}

interface RawParsedTable {
  readonly exportName: string;
  readonly sqlName: string;
  readonly sourceFile: string;
  readonly dialect: DrizzleDialect;
  readonly columns: readonly IntrospectedColumn[];
  readonly hasHiddenColumns: boolean;
}

function findDialect(index: CodeIndex, tableFunction: ts.Expression): DrizzleDialect | null {
  const callee = unwrapExpression(tableFunction);
  const dialect = TABLE_FUNCTIONS.get(index.exportedName(callee)?.name ?? "");
  if (dialect !== undefined) {
    return dialect;
  }
  const isSchemaMethod = ts.isPropertyAccessExpression(callee) && callee.name.text === "table";
  const maker = index.resolve(isSchemaMethod ? callee.expression : callee);
  return maker !== null && ts.isCallExpression(maker)
    ? (TABLE_FUNCTION_MAKERS.get(index.exportedName(maker.expression)?.name ?? "") ?? null)
    : null;
}

/** The columns of a table are an object, or a callback that returns one. */
function readColumnsObject(index: CodeIndex, expr: ts.Expression): ConfigObject {
  const value = index.resolve(expr);
  const columns = isFunctionNode(value) ? findOnlyReturnedValue(value) : expr;
  return (columns === null ? null : index.readObject(columns)) ?? { properties: new Map(), complete: false };
}

function unwrapCallChain(
  expr: ts.Expression,
): { readonly baseHelper: string; readonly baseArgs: readonly ts.Expression[]; readonly steps: readonly ParsedCallStep[] } | null {
  const reversedSteps: ParsedCallStep[] = [];
  let current = unwrapExpression(expr);

  while (ts.isCallExpression(current)) {
    const callee = unwrapExpression(current.expression);
    if (ts.isIdentifier(callee)) {
      return {
        baseHelper: callee.text,
        baseArgs: current.arguments,
        steps: reversedSteps.reverse(),
      };
    }
    if (ts.isPropertyAccessExpression(callee)) {
      const target = unwrapExpression(callee.expression);
      if (ts.isCallExpression(target)) {
        reversedSteps.push({
          methodName: callee.name.text,
          args: current.arguments,
        });
        current = target;
        continue;
      }
      // Handles callback-style builders such as t.integer("id")
      return {
        baseHelper: callee.name.text,
        baseArgs: current.arguments,
        steps: reversedSteps.reverse(),
      };
    }
    return null;
  }

  return null;
}

function extractModeOption(expr: ts.Expression | undefined): string | null {
  if (expr === undefined) {
    return null;
  }
  const unwrapped = unwrapExpression(expr);
  if (!ts.isObjectLiteralExpression(unwrapped)) {
    return null;
  }
  for (const prop of unwrapped.properties) {
    if (!ts.isPropertyAssignment(prop)) {
      continue;
    }
    const key = getPropertyNameText(prop.name);
    if (key === "mode") {
      return getStringLiteralValue(prop.initializer);
    }
  }
  return null;
}

function mapDrizzleColumnKind(
  helperName: string,
  optionsArg: ts.Expression | undefined,
): IntrospectedColumnKind {
  const mode = extractModeOption(optionsArg);
  if (mode === "boolean") {
    return "boolean";
  }
  if (mode === "number") {
    return "number";
  }
  if (BOOLEAN_COLUMN_HELPERS.has(helperName)) {
    return "boolean";
  }
  if (INTEGER_COLUMN_HELPERS.has(helperName)) {
    return "integer";
  }
  if (NUMBER_COLUMN_HELPERS.has(helperName)) {
    return "number";
  }
  return "string";
}

function extractReferenceTarget(
  expr: ts.Expression | undefined,
): IntrospectedColumnReference | undefined {
  if (expr === undefined) {
    return undefined;
  }
  const unwrapped = unwrapExpression(expr);
  let targetExpr: ts.Expression | undefined;

  if (ts.isArrowFunction(unwrapped)) {
    if (ts.isBlock(unwrapped.body)) {
      for (const stmt of unwrapped.body.statements) {
        if (ts.isReturnStatement(stmt) && stmt.expression !== undefined) {
          targetExpr = unwrapExpression(stmt.expression);
          break;
        }
      }
    } else {
      targetExpr = unwrapExpression(unwrapped.body);
    }
  } else if (ts.isFunctionExpression(unwrapped)) {
    for (const stmt of unwrapped.body.statements) {
      if (ts.isReturnStatement(stmt) && stmt.expression !== undefined) {
        targetExpr = unwrapExpression(stmt.expression);
        break;
      }
    }
  }

  if (targetExpr === undefined) {
    return undefined;
  }

  if (ts.isPropertyAccessExpression(targetExpr)) {
    const tableExpr = unwrapExpression(targetExpr.expression);
    if (ts.isIdentifier(tableExpr)) {
      return {
        table: tableExpr.text,
        column: targetExpr.name.text,
      };
    }
  }

  if (ts.isElementAccessExpression(targetExpr)) {
    const tableExpr = unwrapExpression(targetExpr.expression);
    const colName = getStringLiteralValue(targetExpr.argumentExpression);
    if (ts.isIdentifier(tableExpr) && colName !== null) {
      return {
        table: tableExpr.text,
        column: colName,
      };
    }
  }

  return undefined;
}

function readColumn(
  index: CodeIndex,
  columnName: string,
  definition: ts.Expression | ts.MethodDeclaration,
): IntrospectedColumn {
  const value = ts.isMethodDeclaration(definition) ? null : index.resolve(definition);
  const chain = value === null || ts.isFunctionDeclaration(value) ? null : unwrapCallChain(value);
  if (chain === null) {
    // The name alone is enough to notice an owner or a password.
    return { name: columnName, sqlName: columnName, kind: "string", isPrimaryKey: false, nullable: true };
  }

  const sqlName = getStringLiteralValue(chain.baseArgs[0]) ?? columnName;
  const kind = mapDrizzleColumnKind(chain.baseHelper, chain.baseArgs[1]);
  let isPrimaryKey = false;
  let nullable = true;
  let references: IntrospectedColumnReference | undefined;

  if (chain.baseHelper === "serial" || chain.baseHelper === "bigserial" || chain.baseHelper === "smallserial") {
    nullable = false;
  }

  for (const step of chain.steps) {
    if (step.methodName === "primaryKey") {
      isPrimaryKey = true;
      nullable = false;
    } else if (step.methodName === "notNull") {
      nullable = false;
    } else if (step.methodName === "references") {
      const ref = extractReferenceTarget(step.args[0]);
      if (ref !== undefined) {
        references = ref;
      }
    }
  }

  return {
    name: columnName,
    sqlName,
    kind,
    isPrimaryKey,
    nullable,
    ...(references !== undefined ? { references } : {}),
  };
}

function hasExportModifier(node: ts.VariableStatement): boolean {
  const modifiers = ts.getModifiers(node);
  if (modifiers === undefined) {
    return false;
  }
  return modifiers.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword);
}

function readTables(index: CodeIndex, file: ProjectFile): readonly RawParsedTable[] {
  const tables: RawParsedTable[] = [];

  for (const stmt of index.parse(file).statements) {
    if (!ts.isVariableStatement(stmt) || !hasExportModifier(stmt)) {
      continue;
    }

    for (const decl of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || decl.initializer === undefined) {
        continue;
      }
      const init = unwrapExpression(decl.initializer);
      if (!ts.isCallExpression(init)) {
        continue;
      }

      const [nameArg, columnsArg] = init.arguments;
      const dialect = findDialect(index, init.expression);
      if (dialect === null || nameArg === undefined || columnsArg === undefined) {
        continue;
      }

      const sqlName = index.resolve(nameArg);
      const { properties, complete } = readColumnsObject(index, columnsArg);
      tables.push({
        exportName: decl.name.text,
        sqlName:
          (sqlName === null || ts.isFunctionDeclaration(sqlName) ? null : getStringLiteralValue(sqlName)) ??
          decl.name.text,
        sourceFile: file.path,
        dialect,
        columns: [...properties].map(([name, definition]) => readColumn(index, name, definition)),
        hasHiddenColumns: !complete,
      });
    }
  }

  return tables;
}

function capitalize(value: string): string {
  if (value.length === 0) {
    return value;
  }
  return `${value.slice(0, 1).toUpperCase()}${value.slice(1)}`;
}

function deriveForwardRelationName(
  columnName: string,
  targetExportName: string,
): string {
  if (columnName.length > 2 && columnName.endsWith("Id")) {
    return columnName.slice(0, -2);
  }
  if (columnName.length > 3 && columnName.endsWith("_id")) {
    return columnName.slice(0, -3);
  }
  return targetExportName;
}

function chooseUniqueName(
  preferred: string,
  fallback: string,
  usedNames: ReadonlySet<string>,
): string {
  if (!usedNames.has(preferred)) {
    return preferred;
  }
  if (!usedNames.has(fallback)) {
    return fallback;
  }
  let suffix = 2;
  while (usedNames.has(`${fallback}${suffix}`)) {
    suffix += 1;
  }
  return `${fallback}${suffix}`;
}

function attachDrizzleRelations(
  rawTables: readonly RawParsedTable[],
): readonly IntrospectedTable[] {
  const byExportName = new Map<string, RawParsedTable>();
  const bySqlName = new Map<string, RawParsedTable>();
  const relationsByTable = new Map<string, IntrospectedRelation[]>();
  const usedNamesByTable = new Map<string, Set<string>>();

  for (const table of rawTables) {
    byExportName.set(table.exportName, table);
    bySqlName.set(table.sqlName, table);
    relationsByTable.set(table.exportName, []);
    usedNamesByTable.set(
      table.exportName,
      new Set(table.columns.map((column) => column.name)),
    );
  }

  for (const sourceTable of rawTables) {
    const sourceRelations = relationsByTable.get(sourceTable.exportName);
    const sourceUsedNames = usedNamesByTable.get(sourceTable.exportName);
    if (sourceRelations === undefined || sourceUsedNames === undefined) {
      continue;
    }

    for (const column of sourceTable.columns) {
      if (column.references === undefined) {
        continue;
      }

      const targetTable =
        byExportName.get(column.references.table) ??
        bySqlName.get(column.references.table);
      if (targetTable === undefined) {
        continue;
      }

      const forwardPreferred = deriveForwardRelationName(
        column.name,
        targetTable.exportName,
      );
      const forwardName = chooseUniqueName(
        forwardPreferred,
        `${forwardPreferred}Ref`,
        sourceUsedNames,
      );
      sourceUsedNames.add(forwardName);
      sourceRelations.push({
        name: forwardName,
        targetTable: targetTable.exportName,
        localKey: column.name,
        targetKey: column.references.column,
        cardinality: "one",
        lazy: false,
      });

      const targetRelations = relationsByTable.get(targetTable.exportName);
      const targetUsedNames = usedNamesByTable.get(targetTable.exportName);
      if (targetRelations !== undefined && targetUsedNames !== undefined) {
        const inverseFallback = `${sourceTable.exportName}By${capitalize(column.name)}`;
        const inverseName = chooseUniqueName(
          sourceTable.exportName,
          inverseFallback,
          targetUsedNames,
        );
        targetUsedNames.add(inverseName);
        targetRelations.push({
          name: inverseName,
          targetTable: sourceTable.exportName,
          localKey: column.references.column,
          targetKey: column.name,
          cardinality: "many",
          lazy: true,
        });
      }
    }
  }

  return rawTables.map((table) => ({
    exportName: table.exportName,
    sqlName: table.sqlName,
    sourceFile: table.sourceFile,
    orm: "drizzle",
    dialect: table.dialect,
    columns: table.columns,
    ...(table.hasHiddenColumns ? { hasHiddenColumns: true } : {}),
    relations: relationsByTable.get(table.exportName) ?? [],
  }));
}

export function introspectDrizzleSource(
  sourceFilePath: string,
  sourceText: string,
): readonly IntrospectedTable[] {
  const file = { path: sourceFilePath, text: sourceText };
  return attachDrizzleRelations(readTables(new CodeIndex([file]), file));
}

/** Tables often share columns, such as `...timestamps`, that live in one of the other files. */
export function introspectDrizzleFiles(
  filePaths: readonly string[],
  otherFiles: readonly ProjectFile[] = [],
): readonly IntrospectedTable[] {
  const schemaFiles = filePaths.map((path) => ({ path, text: readFileSync(path, "utf8") }));
  const index = new CodeIndex([...schemaFiles, ...otherFiles]);
  return attachDrizzleRelations(schemaFiles.flatMap((file) => readTables(index, file)));
}
