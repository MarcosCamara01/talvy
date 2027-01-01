import ts from "typescript";
import { getStringLiteralValue, unwrapExpression } from "./ast.js";
import {
  CodeIndex,
  findClosestTable,
  findOnlyReturnedValue,
  hasExportModifier,
  isFunctionNode,
  locate,
  readCommonJsExport,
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

/** What Drizzle returns for a column, by the function that makes it and its `mode`. */
function readColumnKind(maker: string, mode: string | null, dialect: DrizzleDialect): IntrospectedColumnKind {
  switch (maker) {
    case "text":
    case "varchar":
    case "char":
    case "tinytext":
    case "mediumtext":
    case "longtext":
      return mode === "json" ? "opaque" : "string";
    case "integer":
    case "int":
    case "tinyint":
    case "smallint":
    case "mediumint":
    case "serial":
    case "smallserial":
    case "year":
      return mode === "boolean" ? "boolean" : mode === null || mode === "number" ? "integer" : "timestamp";
    case "bigint":
    case "bigserial":
      return mode === "number" ? "integer" : "bigint";
    case "numeric":
    case "decimal":
      return mode === "number" ? "number" : "decimal";
    case "real":
    case "float":
    case "double":
    case "doublePrecision":
      return "number";
    case "boolean":
    case "uuid":
      return maker;
    case "timestamp":
    case "datetime":
      return mode === "string" ? "label" : "timestamp";
    case "date":
      return (mode ?? (dialect === "postgresql" ? "string" : "date")) === "string" ? "label" : "timestamp";
    case "time":
    case "interval":
    case "inet":
    case "cidr":
    case "macaddr":
    case "macaddr8":
      return "label";
    default:
      return "opaque";
  }
}

interface ForeignKey {
  readonly column: string;
  readonly target: IntrospectedColumnReference;
  /** It pairs more columns than this one. */
  readonly isComposite: boolean;
}

interface RawParsedTable {
  readonly exportName: string;
  readonly sqlName: string;
  readonly sourceFile: string;
  readonly dialect: DrizzleDialect;
  readonly columns: readonly IntrospectedColumn[];
  readonly foreignKeys: readonly ForeignKey[];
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
  return (columns === null ? null : index.readObject(columns)) ?? { properties: new Map(), complete: false, replaceable: new Set() };
}

interface ColumnCall {
  /** The call that makes the column, such as `text("name")`. */
  readonly base: ts.CallExpression;
  /** The arguments of the calls that follow it, such as `.notNull()`. */
  readonly steps: ReadonlyMap<string, readonly ts.Expression[]>;
}

/** Follows constants and helpers too, such as `const id = () => uuid("id").primaryKey()`. */
function readColumnCall(index: CodeIndex, definition: ts.Expression): ColumnCall | null {
  const steps = new Map<string, readonly ts.Expression[]>();
  const visited = new Set<ts.Node>();
  let current = index.resolve(definition);

  while (current !== null && ts.isCallExpression(current) && !visited.has(current)) {
    visited.add(current);
    const callee = unwrapExpression(current.expression);
    const target = ts.isPropertyAccessExpression(callee) ? index.resolve(callee.expression) : null;
    if (ts.isPropertyAccessExpression(callee) && target !== null && ts.isCallExpression(target)) {
      steps.set(callee.name.text, current.arguments);
      current = target;
      continue;
    }
    const returned = index.expandCall(current);
    if (returned === null) {
      return { base: current, steps };
    }
    current = index.resolve(returned);
  }
  return null;
}

const ENUM_MAKERS: ReadonlySet<string> = new Set(["pgEnum", "enum"]);

function readColumnType(
  index: CodeIndex,
  dialect: DrizzleDialect,
  { base, steps }: ColumnCall,
): Pick<IntrospectedColumn, "kind" | "values"> {
  const baseCallee = unwrapExpression(base.expression);
  const maker =
    index.exportedName(baseCallee)?.name ??
    (ts.isIdentifier(baseCallee) ? baseCallee.text : ts.isPropertyAccessExpression(baseCallee) ? baseCallee.name.text : "");
  const declared = index.resolve(base.expression);
  const enumCall =
    maker === "mysqlEnum"
      ? base
      : declared !== null &&
          ts.isCallExpression(declared) &&
          ENUM_MAKERS.has(index.exportedName(declared.expression)?.name ?? "")
        ? declared
        : null;
  if (steps.has("array")) {
    return { kind: "opaque" };
  }
  if (enumCall !== null) {
    const values = index.readStrings(enumCall.arguments.at(-1));
    return values === null || values.length === 0 ? { kind: "label" } : { kind: "string", values };
  }

  // The name of a column is optional, so its options can come first.
  const [first, second] = base.arguments;
  const options = second ?? first;
  const config = options === undefined ? null : index.readObject(options);
  const modeOption = config?.properties.get("mode");
  const mode = index.readString(modeOption);
  const isUnreadable = (second !== undefined && config === null) || (modeOption !== undefined && mode === null);
  const kind = isUnreadable ? "opaque" : readColumnKind(maker, mode, dialect);
  return { kind };
}

/** Reads `users.id`. The table is null when it is the parameter of a callback. */
function readColumnReference(
  index: CodeIndex,
  expr: ts.Expression,
): { readonly table: string | null; readonly column: string } | null {
  const reference = unwrapExpression(expr);
  if (!ts.isPropertyAccessExpression(reference) && !ts.isElementAccessExpression(reference)) {
    return null;
  }
  const column = ts.isPropertyAccessExpression(reference)
    ? reference.name.text
    : getStringLiteralValue(reference.argumentExpression);
  return column === null ? null : { table: index.exportedName(reference.expression)?.name ?? null, column };
}

/** Reads `() => users.id`. */
function readReference(
  index: CodeIndex,
  target: ts.Expression | undefined,
): IntrospectedColumnReference | undefined {
  const callback = target === undefined ? null : index.resolve(target);
  const returned = isFunctionNode(callback) ? findOnlyReturnedValue(callback) : null;
  const reference = returned === null ? null : readColumnReference(index, returned);
  return reference === null || reference.table === null
    ? undefined
    : { table: reference.table, column: reference.column };
}

interface KeyPairs extends ForeignKey {
  /** The table that has the key, or null when it is the parameter of a callback. */
  readonly table: string | null;
  readonly file: string;
}

/** Reads `{ columns: [table.userId], foreignColumns: [users.id] }`. `relations()` calls them `fields` and `references`. */
function readKeyPairs(
  index: CodeIndex,
  config: ts.Expression | undefined,
  names: { readonly own: string; readonly foreign: string },
): KeyPairs | null {
  const properties = config === undefined ? undefined : index.readObject(config)?.properties;
  const readList = (name: string) => {
    const value = properties?.get(name);
    const list = value === undefined || ts.isMethodDeclaration(value) ? null : index.resolve(value);
    return list !== null && ts.isArrayLiteralExpression(list)
      ? list.elements.map((item) => readColumnReference(index, item))
      : [];
  };
  const [own, ...others] = readList(names.own);
  const [foreign] = readList(names.foreign);
  return !own || !foreign || foreign.table === null || config === undefined
    ? null
    : {
        table: own.table,
        file: config.getSourceFile().fileName,
        column: own.column,
        target: { table: foreign.table, column: foreign.column },
        isComposite: others.length > 0,
      };
}

function listCalls(root: ts.Node, name: string): readonly ts.CallExpression[] {
  const calls: ts.CallExpression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = unwrapExpression(node.expression);
      const called = ts.isPropertyAccessExpression(callee) ? callee.name : callee;
      if (ts.isIdentifier(called) && called.text === name) {
        calls.push(node);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
  return calls;
}

/** The keys that `relations(orders, ({ one }) => …)` declares. Databases without foreign keys only have these. */
function readDeclaredRelations(index: CodeIndex): readonly KeyPairs[] {
  return index.files
    .filter((file) => /\brelations\s*\(/.test(file.text))
    .flatMap((file) => listCalls(index.parse(file), "one"))
    .map((call) => readKeyPairs(index, call.arguments[1], { own: "fields", foreign: "references" }))
    .filter((key) => key !== null);
}

function readColumn(
  index: CodeIndex,
  dialect: DrizzleDialect,
  name: string,
  definition: ts.Expression | ts.MethodDeclaration,
): IntrospectedColumn {
  const call = ts.isMethodDeclaration(definition) ? null : readColumnCall(index, definition);
  if (call === null) {
    // The name alone is enough to notice an owner or a password.
    return { name, sqlName: name, kind: "opaque", isPrimaryKey: false, nullable: true };
  }

  const { base, steps } = call;
  const isSerial = /serial$/i.test(index.exportedName(base.expression)?.name ?? "");
  const references = readReference(index, steps.get("references")?.[0]);
  return {
    name,
    sqlName: index.readString(base.arguments[0]) ?? name,
    ...readColumnType(index, dialect, call),
    isPrimaryKey: steps.has("primaryKey"),
    nullable: !isSerial && !steps.has("primaryKey") && !steps.has("notNull"),
    ...(references !== undefined ? { references } : {}),
  };
}

interface TableCall {
  readonly call: ts.CallExpression;
  readonly dialect: DrizzleDialect;
}

const MAX_TABLE_HELPERS = 4;

/** Most helpers of an app, such as its components, never end in a table. Copying their code would take minutes. */
function canMakeTable(index: CodeIndex, call: ts.CallExpression): boolean {
  let current = index.finalCall(call);
  for (let depth = 0; current !== null && depth < MAX_TABLE_HELPERS; depth += 1) {
    const callee = unwrapExpression(current.expression);
    // Without a declaration it can be a parameter, which stands for whatever the caller passes.
    if (findDialect(index, callee) !== null || (ts.isIdentifier(callee) && index.exportedName(callee) === null)) {
      return true;
    }
    current = index.finalCall(current);
  }
  return false;
}

/** The call that makes a table, through helpers of the app such as `tenantTable("orders", {...})`. */
function findTableCall(index: CodeIndex, expr: ts.Expression): TableCall | null {
  let current: ts.Expression | null = unwrapExpression(expr);
  for (let depth = 0; current !== null && depth <= MAX_TABLE_HELPERS; depth += 1) {
    if (!ts.isCallExpression(current)) {
      return null;
    }
    const dialect = current.arguments.length < 2 ? null : findDialect(index, current.expression);
    if (dialect !== null) {
      return { call: current, dialect };
    }
    const callee: ts.Expression = unwrapExpression(current.expression);
    if (ts.isPropertyAccessExpression(callee) && ts.isCallExpression(unwrapExpression(callee.expression))) {
      // `pgTable(...).enableRLS()` returns the table.
      current = unwrapExpression(callee.expression);
      continue;
    }
    const returned: ts.Expression | null = canMakeTable(index, current) ? index.expandCall(current) : null;
    current = returned === null ? null : unwrapExpression(returned);
  }
  return null;
}

interface NamedValue {
  readonly name: string;
  readonly value: ts.Expression;
}

/** The values that a file gives a name at its top level. */
function listNamedValues(index: CodeIndex, file: ProjectFile, onlyExported: boolean): readonly NamedValue[] {
  const source = index.parse(file);
  const exportedNames = new Map(
    source.statements.flatMap((statement) =>
      ts.isExportDeclaration(statement) &&
      statement.moduleSpecifier === undefined &&
      statement.exportClause !== undefined &&
      ts.isNamedExports(statement.exportClause)
        ? statement.exportClause.elements.map(({ name, propertyName }) => [(propertyName ?? name).text, name.text] as const)
        : [],
    ),
  );
  return source.statements.flatMap((statement): readonly NamedValue[] => {
    const assigned = readCommonJsExport(statement);
    if (assigned !== null) {
      return ts.isIdentifier(assigned.value) ? [] : [assigned];
    }
    if (!ts.isVariableStatement(statement)) {
      return [];
    }
    return statement.declarationList.declarations.flatMap(({ name, initializer }) => {
      if (!ts.isIdentifier(name) || initializer === undefined) {
        return [];
      }
      const exported = hasExportModifier(statement) ? name.text : exportedNames.get(name.text);
      return onlyExported && exported === undefined ? [] : [{ name: exported ?? name.text, value: initializer }];
    });
  });
}

function readTables(
  index: CodeIndex,
  file: ProjectFile,
  onlyExported: boolean,
  /** Collects the calls that became a table. */
  read: Set<ts.Node> = new Set(),
): readonly RawParsedTable[] {
  return listNamedValues(index, file, onlyExported).flatMap(({ name: exportName, value }): readonly RawParsedTable[] => {
    const found = findTableCall(index, value);
    const [nameArg, columnsArg, extrasArg] = found?.call.arguments ?? [];
    if (found === null || nameArg === undefined || columnsArg === undefined) {
      return [];
    }
    read.add(ts.getOriginalNode(found.call));
    const { dialect } = found;
    const { properties, complete } = readColumnsObject(index, columnsArg);
    const columns = [...properties].map(([name, definition]) => readColumn(index, dialect, name, definition));
    const extraKeys = extrasArg === undefined ? [] : listCalls(extrasArg, "foreignKey");
    return [
      {
        exportName,
        sqlName: index.readString(nameArg) ?? exportName,
        sourceFile: file.path,
        dialect,
        columns,
        foreignKeys: [
          ...columns.flatMap(({ name, references }) =>
            references === undefined ? [] : [{ column: name, target: references, isComposite: false }],
          ),
          ...extraKeys
            .map((call) => readKeyPairs(index, call.arguments[0], { own: "columns", foreign: "foreignColumns" }))
            .filter((key) => key !== null),
        ],
        hasHiddenColumns: !complete,
      },
    ];
  });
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
  declaredRelations: readonly KeyPairs[],
): readonly IntrospectedTable[] {
  const findTable = (name: string | null, file: string): RawParsedTable | null =>
    findClosestTable(rawTables, file, (table) => table.exportName === name) ??
    findClosestTable(rawTables, file, (table) => table.sqlName === name);

  const drafts = new Map(
    rawTables.map((table) => {
      const declared = declaredRelations.filter((key) => findTable(key.table, key.file) === table);
      const keys = [...table.foreignKeys, ...declared];
      return [
        table,
        {
          // A foreign key comes before the relation that repeats it.
          keyOf: (column: string) => keys.find((key) => key.column === column),
          usedNames: new Set(table.columns.map((column) => column.name)),
          relations: new Array<IntrospectedRelation>(),
        },
      ] as const;
    }),
  );

  for (const [table, { keyOf, usedNames, relations }] of drafts) {
    for (const column of table.columns) {
      const key = keyOf(column.name);
      const targetTable = key === undefined ? null : findTable(key.target.table, table.sourceFile);
      const target = targetTable === null ? undefined : drafts.get(targetTable);
      if (key === undefined || targetTable === null || target === undefined) {
        continue;
      }
      const support = key.isComposite ? ({ isUnsupported: true } as const) : {};

      const preferredName = deriveForwardRelationName(column.name, targetTable.exportName);
      const name = chooseUniqueName(preferredName, `${preferredName}Ref`, usedNames);
      usedNames.add(name);
      relations.push({
        name,
        targetTable: targetTable.exportName,
        localKey: column.name,
        targetKey: key.target.column,
        cardinality: "one",
        lazy: false,
        ...support,
      });

      const inverseName = chooseUniqueName(
        table.exportName,
        `${table.exportName}By${capitalize(column.name)}`,
        target.usedNames,
      );
      target.usedNames.add(inverseName);
      target.relations.push({
        name: inverseName,
        targetTable: table.exportName,
        localKey: key.target.column,
        targetKey: column.name,
        cardinality: "many",
        lazy: true,
        ...support,
      });
    }
  }

  return [...drafts].map(([table, { keyOf, relations }]) => ({
    exportName: table.exportName,
    sqlName: table.sqlName,
    sourceFile: table.sourceFile,
    orm: "drizzle",
    dialect: table.dialect,
    columns: table.columns.map((column) => {
      const references = keyOf(column.name)?.target;
      return references === undefined ? column : { ...column, references };
    }),
    ...(table.hasHiddenColumns ? { hasHiddenColumns: true } : {}),
    relations,
  }));
}

/** A file can make its tables with a function from another file. It still imports something from Drizzle. */
const TABLE_FILE_PATTERN = /drizzle-orm|\b(?:(?:sqlite|pg|mysql)Table(?:Creator)?|(?:pg|mysql)Schema)\s*\)?\s*\(/;

/** Reads every exported Drizzle table. Their columns and keys can come from other files of the project. */
export function introspectDrizzle(index: CodeIndex): readonly IntrospectedTable[] {
  return attachDrizzleRelations(
    index.files.filter((file) => TABLE_FILE_PATTERN.test(file.text)).flatMap((file) => readTables(index, file, true)),
    readDeclaredRelations(index),
  );
}

export interface UnreadTable {
  readonly file: string;
  readonly line: number;
}

/**
 * Reads the tables that code can use, exported or not, and lists the calls that make a table in a place where nobody
 * can tell which one without running the code, such as a loop.
 */
export function scanDrizzleTables(index: CodeIndex): {
  readonly tables: readonly IntrospectedTable[];
  readonly unread: readonly UnreadTable[];
} {
  const files = index.files.filter(
    (file) => TABLE_FILE_PATTERN.test(file.text) || /[tT]able\w*\s*\(/.test(file.text),
  );
  const read = new Set<ts.Node>();
  const exported = files.flatMap((file) => readTables(index, file, true, read));
  const sqlNames = new Set(exported.map((table) => table.sqlName));
  const local = files
    .flatMap((file) => readTables(index, file, false, read))
    .filter((table) => !sqlNames.has(table.sqlName));

  const unread: UnreadTable[] = [];
  for (const file of files.filter(({ text }) => TABLE_FILE_PATTERN.test(text))) {
    const source = index.parse(file);
    const visit = (node: ts.Node, parents: readonly ts.Node[]): void => {
      if (ts.isCallExpression(node) && node.arguments.length >= 2 && findDialect(index, node.expression) !== null) {
        const helper = parents.findLast(isFunctionNode);
        const isTemplate = helper !== undefined && node.arguments.some((item) => index.usesParametersOf(item, helper));
        if (!read.has(node) && !isTemplate) {
          unread.push(locate(node));
        }
        return;
      }
      ts.forEachChild(node, (child) => visit(child, [...parents, node]));
    };
    visit(source, []);
  }
  return { tables: attachDrizzleRelations([...exported, ...local], readDeclaredRelations(index)), unread };
}

export function introspectDrizzleSource(path: string, text: string): readonly IntrospectedTable[] {
  return introspectDrizzle(new CodeIndex([{ path, text }]));
}
