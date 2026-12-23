import ts from "typescript";
import { unwrapExpression } from "./ast.js";
import { countSharedFolders, isFunctionNode, type CodeIndex } from "./source.js";
import type { IntrospectedOrm } from "./types.js";

/** Where the app exports the database that its queries use. */
export interface DatabaseExport {
  readonly file: string;
  /** Null for a default export. */
  readonly name: string | null;
}

const CLIENT_PATTERNS: Readonly<Record<IntrospectedOrm, RegExp>> = {
  drizzle: /\bdrizzle\b/,
  prisma: /\bPrismaClient\b/,
};

/** Whether running this code opens the database. A function that would do it when called doesn't count. */
function opensDatabase(
  index: CodeIndex,
  orm: IntrospectedOrm,
  node: ts.Node,
  visited: ReadonlySet<ts.Node> = new Set(),
): boolean {
  if (isFunctionNode(node)) {
    return false;
  }
  if (ts.isNewExpression(node) && index.exportedName(node.expression)?.name === "PrismaClient") {
    return orm === "prisma";
  }
  if (ts.isCallExpression(node)) {
    const callee = index.exportedName(node.expression);
    if (callee?.name === "drizzle" && callee.module?.startsWith("drizzle-orm") === true) {
      return orm === "drizzle";
    }
    const helper = index.resolve(node.expression);
    if (
      isFunctionNode(helper) &&
      helper.body !== undefined &&
      !visited.has(helper) &&
      opensDatabase(index, orm, helper.body, new Set([...visited, helper]))
    ) {
      return true;
    }
  }
  return ts.forEachChild(node, (child) => opensDatabase(index, orm, child, visited)) === true;
}

/** Every value that a file gives to a variable, when it declares it or later on. */
function listAssignedValues(source: ts.SourceFile, name: string): readonly ts.Expression[] {
  const values: ts.Expression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) {
      values.push(...(node.initializer === undefined ? [] : [node.initializer]));
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.left) &&
      node.left.text === name
    ) {
      values.push(node.right);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return values;
}

interface ExportedValue {
  readonly name: string | null;
  readonly values: readonly ts.Expression[];
}

function listExportedValues(source: ts.SourceFile): readonly ExportedValue[] {
  return source.statements.flatMap((statement): readonly ExportedValue[] => {
    if (ts.isExportAssignment(statement)) {
      const value = unwrapExpression(statement.expression);
      return [{ name: null, values: ts.isIdentifier(value) ? listAssignedValues(source, value.text) : [value] }];
    }
    if (ts.isExportDeclaration(statement) && statement.moduleSpecifier === undefined) {
      const { exportClause } = statement;
      return exportClause === undefined || !ts.isNamedExports(exportClause)
        ? []
        : exportClause.elements.map(({ name, propertyName }) => ({
            name: name.text === "default" ? null : name.text,
            values: listAssignedValues(source, (propertyName ?? name).text),
          }));
    }
    const isExported =
      ts.isVariableStatement(statement) &&
      ts.getModifiers(statement)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) === true;
    return !isExported
      ? []
      : statement.declarationList.declarations.flatMap(({ name }) =>
          ts.isIdentifier(name) ? [{ name: name.text, values: listAssignedValues(source, name.text) }] : [],
        );
  });
}

/** Finds the exported Drizzle database or Prisma client. Out of several, it takes the one closest to the schema. */
export function findDatabaseExport(
  index: CodeIndex,
  orm: IntrospectedOrm,
  schemaFile: string,
): DatabaseExport | null {
  const found = index.files
    .filter((file) => CLIENT_PATTERNS[orm].test(file.text))
    .flatMap((file) =>
      listExportedValues(index.parse(file))
        .filter(({ values }) => values.some((value) => opensDatabase(index, orm, value)))
        .map(({ name }) => ({ file: file.path, name })),
    );
  return (
    found.sort((a, b) => countSharedFolders(b.file, schemaFile) - countSharedFolders(a.file, schemaFile))[0] ?? null
  );
}
