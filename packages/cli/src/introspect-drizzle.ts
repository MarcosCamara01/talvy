import { readFileSync } from "node:fs";
import ts from "typescript";
import type {
  IntrospectedColumn,
  IntrospectedColumnKind,
  IntrospectedColumnReference,
  IntrospectedRelation,
  IntrospectedTable,
} from "./types.js";

type DrizzleDialect = "sqlite" | "postgresql" | "mysql";

const TABLE_FACTORY_DIALECT: Readonly<Record<string, DrizzleDialect>> = {
  sqliteTable: "sqlite",
  pgTable: "postgresql",
  mysqlTable: "mysql",
};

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
}

function getPropertyNameText(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return null;
}

function getStringLiteralValue(expr: ts.Expression | undefined): string | null {
  if (expr === undefined) {
    return null;
  }
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return expr.text;
  }
  return null;
}

function unwrapParens(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (ts.isParenthesizedExpression(current)) {
    current = current.expression;
  }
  return current;
}

function extractColumnsObject(expr: ts.Expression): ts.ObjectLiteralExpression | null {
  const unwrapped = unwrapParens(expr);
  if (ts.isObjectLiteralExpression(unwrapped)) {
    return unwrapped;
  }
  if (ts.isArrowFunction(unwrapped)) {
    if (ts.isBlock(unwrapped.body)) {
      for (const stmt of unwrapped.body.statements) {
        if (ts.isReturnStatement(stmt) && stmt.expression !== undefined) {
          const ret = unwrapParens(stmt.expression);
          if (ts.isObjectLiteralExpression(ret)) {
            return ret;
          }
        }
      }
      return null;
    }
    const bodyExpr = unwrapParens(unwrapped.body);
    if (ts.isObjectLiteralExpression(bodyExpr)) {
      return bodyExpr;
    }
  }
  return null;
}

function unwrapCallChain(
  expr: ts.Expression,
): { readonly baseHelper: string; readonly baseArgs: readonly ts.Expression[]; readonly steps: readonly ParsedCallStep[] } | null {
  const reversedSteps: ParsedCallStep[] = [];
  let current = unwrapParens(expr);

  while (ts.isCallExpression(current)) {
    const callee = unwrapParens(current.expression);
    if (ts.isIdentifier(callee)) {
      return {
        baseHelper: callee.text,
        baseArgs: current.arguments,
        steps: reversedSteps.reverse(),
      };
    }
    if (ts.isPropertyAccessExpression(callee)) {
      const target = unwrapParens(callee.expression);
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
  const unwrapped = unwrapParens(expr);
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
  const unwrapped = unwrapParens(expr);
  let targetExpr: ts.Expression | undefined;

  if (ts.isArrowFunction(unwrapped)) {
    if (ts.isBlock(unwrapped.body)) {
      for (const stmt of unwrapped.body.statements) {
        if (ts.isReturnStatement(stmt) && stmt.expression !== undefined) {
          targetExpr = unwrapParens(stmt.expression);
          break;
        }
      }
    } else {
      targetExpr = unwrapParens(unwrapped.body);
    }
  } else if (ts.isFunctionExpression(unwrapped)) {
    for (const stmt of unwrapped.body.statements) {
      if (ts.isReturnStatement(stmt) && stmt.expression !== undefined) {
        targetExpr = unwrapParens(stmt.expression);
        break;
      }
    }
  }

  if (targetExpr === undefined) {
    return undefined;
  }

  if (ts.isPropertyAccessExpression(targetExpr)) {
    const tableExpr = unwrapParens(targetExpr.expression);
    if (ts.isIdentifier(tableExpr)) {
      return {
        table: tableExpr.text,
        column: targetExpr.name.text,
      };
    }
  }

  if (ts.isElementAccessExpression(targetExpr)) {
    const tableExpr = unwrapParens(targetExpr.expression);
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

function parseColumnDefinition(
  columnName: string,
  initializer: ts.Expression,
): IntrospectedColumn | null {
  const chain = unwrapCallChain(initializer);
  if (chain === null) {
    return null;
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

function parseDrizzleTablesFromSource(
  sourceFilePath: string,
  sourceText: string,
): readonly RawParsedTable[] {
  const sourceFile = ts.createSourceFile(
    sourceFilePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );

  const tables: RawParsedTable[] = [];

  for (const stmt of sourceFile.statements) {
    if (!ts.isVariableStatement(stmt) || !hasExportModifier(stmt)) {
      continue;
    }

    for (const decl of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || decl.initializer === undefined) {
        continue;
      }
      const init = unwrapParens(decl.initializer);
      if (!ts.isCallExpression(init)) {
        continue;
      }

      const callee = unwrapParens(init.expression);
      const factoryName = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : null;

      if (factoryName === null) {
        continue;
      }

      const dialect = Object.prototype.hasOwnProperty.call(
        TABLE_FACTORY_DIALECT,
        factoryName,
      )
        ? TABLE_FACTORY_DIALECT[factoryName]
        : undefined;
      if (dialect === undefined) {
        continue;
      }

      const sqlName = getStringLiteralValue(init.arguments[0]);
      const columnsArg = init.arguments[1];
      if (sqlName === null || columnsArg === undefined) {
        continue;
      }

      const columnsObj = extractColumnsObject(columnsArg);
      if (columnsObj === null) {
        continue;
      }

      const columns: IntrospectedColumn[] = [];
      for (const prop of columnsObj.properties) {
        if (!ts.isPropertyAssignment(prop)) {
          continue;
        }
        const colName = getPropertyNameText(prop.name);
        if (colName === null) {
          continue;
        }
        const parsed = parseColumnDefinition(colName, prop.initializer);
        if (parsed !== null) {
          columns.push(parsed);
        }
      }

      if (columns.length > 0) {
        tables.push({
          exportName: decl.name.text,
          sqlName,
          sourceFile: sourceFilePath,
          dialect,
          columns,
        });
      }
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
    relations: relationsByTable.get(table.exportName) ?? [],
  }));
}

export function introspectDrizzleSource(
  sourceFilePath: string,
  sourceText: string,
): readonly IntrospectedTable[] {
  const rawTables = parseDrizzleTablesFromSource(sourceFilePath, sourceText);
  return attachDrizzleRelations(rawTables);
}

export function introspectDrizzleFiles(
  filePaths: readonly string[],
): readonly IntrospectedTable[] {
  const allRawTables: RawParsedTable[] = [];
  for (const filePath of filePaths) {
    const sourceText = readFileSync(filePath, "utf8");
    const parsed = parseDrizzleTablesFromSource(filePath, sourceText);
    allRawTables.push(...parsed);
  }
  return attachDrizzleRelations(allRawTables);
}
