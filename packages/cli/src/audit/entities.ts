import ts from "typescript";
import type { IntrospectedColumn, IntrospectedTable } from "../types.js";
import { readScope, type ScannedScope } from "./scope.js";
import { findClosestTable, locate, type CodeIndex, type ConfigObject } from "../source.js";
import type { AuditLocation } from "./types.js";

export type ScannedExpose =
  | { readonly kind: "fields"; readonly fields: readonly string[] }
  /** Built by code, such as `Object.keys(schema.shape)`. */
  | { readonly kind: "computed" }
  /** Comes from somewhere this scan cannot follow. */
  | { readonly kind: "unreadable" };

/** One list of fields that agents can read: an entity, or a relation inside an entity. */
export interface ScannedAllowlist {
  /** `products` for an entity and `products.reviews` for a relation. */
  readonly label: string;
  readonly location: AuditLocation;
  readonly table: IntrospectedTable | null;
  readonly expose: ScannedExpose;
  readonly scope: ScannedScope;
  /** Some options come from code this scan cannot follow, so one that seems to be missing may be set there. */
  readonly hasHiddenOptions: boolean;
}

export interface ScannedRelation extends ScannedAllowlist {
  readonly cardinality: "one" | "many";
  readonly lazy: boolean;
  readonly hasItemLimit: boolean;
}

export interface ScannedEntity extends ScannedAllowlist {
  readonly factory: EntityFactory;
  readonly hasActions: boolean;
  readonly hasCompactPreview: boolean;
  /** `authorizeRead` decides who can read the entity, but not which rows. */
  readonly hasReadGuard: boolean;
  readonly computedFields: readonly string[];
  readonly computedSources: readonly string[];
  readonly relations: readonly ScannedRelation[];
}

/** The exposed fields (and any computed source columns) as columns. A field that the table does not show is judged by its name alone. */
export function listExposedColumns(allowlist: ScannedAllowlist | ScannedEntity): readonly IntrospectedColumn[] {
  const { expose, table } = allowlist;
  if (expose.kind !== "fields") {
    return [];
  }
  const sourceNames = "computedSources" in allowlist ? allowlist.computedSources : [];
  const allNames = [...expose.fields, ...sourceNames.filter((name) => !expose.fields.includes(name))];
  return allNames.map(
    (name) =>
      table?.columns.find((column) => column.name === name) ?? {
        name,
        sqlName: name,
        kind: "string",
        isPrimaryKey: false,
        nullable: true,
      },
  );
}

type EntityFactory = "drizzle" | "prisma" | "custom";

const ENTITY_FACTORIES: ReadonlyMap<string, EntityFactory> = new Map([
  ["drizzleEntity", "drizzle"],
  ["createDrizzleEntity", "drizzle"],
  ["createDrizzlePgEntity", "drizzle"],
  ["createDrizzleMysqlEntity", "drizzle"],
  ["createPrismaEntity", "prisma"],
  ["defineEntity", "custom"],
  ["createSourceEntity", "custom"],
]);
/** `talvy` re-exports the scoped packages, so both names mean the same factories. */
const isTalvyModule = (module: string | null): boolean =>
  module !== null && /^(?:@talvy\/|talvy(?:\/|$))/.test(module);

const STANDALONE_ACTION_IMPORT =
  /\bimport\s*\{[^}]*\bdefineStandaloneAction\b[^}]*\}\s*from\s*["'](?:@talvy\/|talvy["'/])/;

/** Whether the app has actions that belong to no entity. */
export function hasStandaloneActions(index: CodeIndex): boolean {
  return index.files.some((file) => STANDALONE_ACTION_IMPORT.test(file.text));
}

const FACTORY_NAME_PATTERN = new RegExp([...ENTITY_FACTORIES.keys()].join("|"));

const EMPTY_OBJECT: ConfigObject = { properties: new Map(), complete: true, replaceable: new Set() };
const UNREADABLE_OBJECT: ConfigObject = { properties: new Map(), complete: false, replaceable: new Set() };

function readOptions(index: CodeIndex, value: ts.Expression | ts.MethodDeclaration | undefined): ConfigObject {
  if (value === undefined) {
    return EMPTY_OBJECT;
  }
  return ts.isMethodDeclaration(value) ? UNREADABLE_OBJECT : (index.readObject(value) ?? UNREADABLE_OBJECT);
}

function readExpose(index: CodeIndex, config: ConfigObject): ScannedExpose {
  const value = config.properties.get("expose");
  if (value === undefined || ts.isMethodDeclaration(value)) {
    return { kind: "unreadable" };
  }

  const fields: string[] = [];
  const collect = (expr: ts.Expression): Exclude<ScannedExpose["kind"], "fields"> | null => {
    const list = index.resolve(expr);
    if (list === null || ts.isFunctionDeclaration(list)) {
      return "unreadable";
    }
    if (!ts.isArrayLiteralExpression(list)) {
      return "computed";
    }
    for (const element of list.elements) {
      if (ts.isSpreadElement(element)) {
        const problem = collect(element.expression);
        if (problem !== null) {
          return problem;
        }
        continue;
      }
      const field = index.readString(element);
      if (field === null) {
        return index.resolve(element) === null ? "unreadable" : "computed";
      }
      fields.push(field);
    }
    return null;
  };

  const problem = collect(value);
  return problem === null ? { kind: "fields", fields } : { kind: problem };
}

function toModelName(table: IntrospectedTable): string {
  return `${table.exportName.slice(0, 1).toLowerCase()}${table.exportName.slice(1)}`;
}

function findTable(
  index: CodeIndex,
  config: ConfigObject,
  factory: EntityFactory,
  tables: readonly IntrospectedTable[],
): IntrospectedTable | null {
  const reference = config.properties.get(factory === "drizzle" ? "table" : factory === "prisma" ? "model" : "name");
  if (reference === undefined || ts.isMethodDeclaration(reference)) {
    return null;
  }
  const name = factory === "drizzle" ? index.exportedName(reference)?.name : index.readString(reference);
  return findClosestTable(tables, reference.getSourceFile().fileName, (table) => {
    switch (factory) {
      case "drizzle":
        return table.orm === "drizzle" && table.exportName === name;
      case "prisma":
        return table.orm === "prisma" && toModelName(table) === name;
      case "custom":
        return [table.exportName, table.sqlName, toModelName(table)].some((item) => item === name);
      default: {
        const _exhaustive: never = factory;
        return _exhaustive;
      }
    }
  });
}

function readRelations(
  index: CodeIndex,
  relations: ConfigObject,
  entityLabel: string,
  factory: EntityFactory,
  parent: IntrospectedTable | null,
  tables: readonly IntrospectedTable[],
): readonly ScannedRelation[] {
  return [...relations.properties].map(([name, definition]) => {
    const config = readOptions(index, definition);
    const known = parent?.relations.find((relation) => relation.name === name);
    const table =
      factory !== "custom"
        ? findTable(index, config, factory, tables)
        : parent === null
          ? null
          : findClosestTable(tables, parent.sourceFile, (item) => item.exportName === known?.targetTable);
    const cardinality = index.readString(config.properties.get("cardinality")) === "many" ? "many" : "one";
    const lazyOption = config.properties.get("lazy");
    const lazy = lazyOption === undefined || ts.isMethodDeclaration(lazyOption) ? undefined : index.resolve(lazyOption);
    return {
      label: `${entityLabel}.${name}`,
      location: locate(definition),
      table,
      expose: readExpose(index, config),
      scope: factory === "custom" ? { kind: "adapter" } : readScope(index, config),
      cardinality,
      // The Drizzle and Prisma adapters load one-to-many relations on demand unless told otherwise.
      lazy:
        lazy === undefined
          ? cardinality === "many" && factory !== "custom"
          : lazy?.kind === ts.SyntaxKind.TrueKeyword,
      hasItemLimit: config.properties.has("maxItemsPerParent"),
      hasHiddenOptions: !config.complete || lazy === null,
    };
  });
}

function readComputed(
  index: CodeIndex,
  config: ConfigObject,
): { readonly computedFields: readonly string[]; readonly computedSources: readonly string[] } {
  const computedObj = readOptions(index, config.properties.get("computed"));
  const computedFields: string[] = [];
  const computedSources: string[] = [];
  for (const [name, expr] of computedObj.properties) {
    computedFields.push(name);
    const fieldConfig = readOptions(index, expr);
    const fromExpr = fieldConfig.properties.get("from");
    if (fromExpr !== undefined && !ts.isMethodDeclaration(fromExpr)) {
      const resolved = index.resolve(fromExpr);
      if (resolved !== null && ts.isArrayLiteralExpression(resolved)) {
        for (const el of resolved.elements) {
          const col = index.readString(el);
          if (col !== null && !computedSources.includes(col)) {
            computedSources.push(col);
          }
        }
      }
    }
  }
  return { computedFields, computedSources };
}

/** Finds every Talvy entity in the code and reads its configuration without running it. */
export function scanEntities(
  index: CodeIndex,
  tables: readonly IntrospectedTable[],
): readonly ScannedEntity[] {
  const entities: ScannedEntity[] = [];

  for (const file of index.files) {
    if (!FACTORY_NAME_PATTERN.test(file.text)) {
      continue;
    }
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const callee = index.exportedName(node.expression);
        const factory =
          callee !== null && isTalvyModule(callee.module) ? ENTITY_FACTORIES.get(callee.name) : undefined;
        const argument = node.arguments[0];
        if (factory !== undefined && argument !== undefined) {
          const config = readOptions(index, argument);
          const relations = readOptions(index, config.properties.get("relations"));
          const table = findTable(index, config, factory, tables);
          const label = index.readString(config.properties.get("name")) ?? table?.exportName ?? "unnamed entity";
          const { computedFields, computedSources } = readComputed(index, config);
          entities.push({
            label,
            location: locate(node),
            table,
            factory,
            expose: readExpose(index, config),
            scope: factory === "custom" ? { kind: "adapter" } : readScope(index, config),
            hasActions: config.properties.has("actions"),
            hasCompactPreview: config.properties.has("compactPreview"),
            hasReadGuard: config.properties.has("authorizeRead"),
            hasHiddenOptions: !config.complete || !relations.complete,
            computedFields,
            computedSources,
            relations: readRelations(index, relations, label, factory, table, tables),
          });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(index.parse(file));
  }

  return entities;
}
