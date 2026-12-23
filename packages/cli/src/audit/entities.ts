import ts from "typescript";
import { getStringLiteralValue } from "../ast.js";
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
  readonly relations: readonly ScannedRelation[];
}

/** The exposed fields as columns. A field that the table does not show is judged by its name alone. */
export function listExposedColumns({ expose, table }: ScannedAllowlist): readonly IntrospectedColumn[] {
  return expose.kind !== "fields"
    ? []
    : expose.fields.map(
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
]);
const FACTORY_NAME_PATTERN = new RegExp([...ENTITY_FACTORIES.keys()].join("|"));

const EMPTY_OBJECT: ConfigObject = { properties: new Map(), complete: true };
const UNREADABLE_OBJECT: ConfigObject = { properties: new Map(), complete: false };

function readOptions(index: CodeIndex, value: ts.Expression | ts.MethodDeclaration | undefined): ConfigObject {
  if (value === undefined) {
    return EMPTY_OBJECT;
  }
  return ts.isMethodDeclaration(value) ? UNREADABLE_OBJECT : (index.readObject(value) ?? UNREADABLE_OBJECT);
}

function readString(index: CodeIndex, value: ts.Expression | ts.MethodDeclaration | undefined): string | null {
  if (value === undefined || ts.isMethodDeclaration(value)) {
    return null;
  }
  const resolved = index.resolve(value);
  return resolved === null || ts.isFunctionDeclaration(resolved) ? null : getStringLiteralValue(resolved);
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
      const field = readString(index, element);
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
  const name = factory === "drizzle" ? index.exportedName(reference)?.name : readString(index, reference);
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
    const cardinality = readString(index, config.properties.get("cardinality")) === "many" ? "many" : "one";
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
        const factory = callee?.module?.startsWith("@talvy/") ? ENTITY_FACTORIES.get(callee.name) : undefined;
        const argument = node.arguments[0];
        if (factory !== undefined && argument !== undefined) {
          const config = readOptions(index, argument);
          const relations = readOptions(index, config.properties.get("relations"));
          const table = findTable(index, config, factory, tables);
          const label = readString(index, config.properties.get("name")) ?? table?.exportName ?? "unnamed entity";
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
