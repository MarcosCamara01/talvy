import ts from "typescript";
import type { IntrospectedColumn, IntrospectedTable } from "../types.js";
import { readScope, type ScannedScope } from "./scope.js";
import {
  findClosestTable,
  isFunctionNode,
  locate,
  type CodeIndex,
  type ConfigObject,
  type FunctionNode,
} from "../source.js";
import { getPropertyNameText, unwrapExpression } from "../ast.js";
import type { AuditGap, AuditLocation } from "./types.js";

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
  if (value === undefined || ts.isMethodDeclaration(value) || config.replaceable.has("expose")) {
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
  const drizzleTable = factory === "drizzle" ? index.exportedName(reference) : null;
  const name = factory === "drizzle" ? drizzleTable?.name : index.readString(reference);
  const declared = tables.find((table) => table.sourceFile === drizzleTable?.file && table.exportName === name);
  return declared ?? findClosestTable(tables, reference.getSourceFile().fileName, (table) => {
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
    if (index.readString(config.properties.get("kind")) === "manyToMany") {
      const target = config.properties.get("target");
      const call = target && !ts.isMethodDeclaration(target) ? index.resolve(target) : null;
      const callee = call && ts.isCallExpression(call) ? index.exportedName(call.expression) : null;
      const options = call && ts.isCallExpression(call) && callee && isTalvyModule(callee.module)
        && ENTITY_FACTORIES.get(callee.name) === factory
        ? readOptions(index, call.arguments[0])
        : UNREADABLE_OBJECT;
      return {
        label: `${entityLabel}.${name}`,
        location: locate(definition),
        table: findTable(index, options, factory, tables),
        expose: readExpose(index, config.properties.has("expose") ? config : options),
        scope: factory === "custom" ? { kind: "adapter" } : readScope(index, options),
        cardinality: "many",
        lazy: true,
        hasItemLimit: true,
        hasHiddenOptions: !config.complete || !options.complete,
      };
    }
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

interface EntityCall {
  readonly call: ts.CallExpression;
  /** Where the app writes this entity: the call of the factory, or that of the helper around it. */
  readonly writtenAt: ts.Node;
}

interface CallSite {
  readonly node: ts.Node;
  readonly args: readonly ts.Expression[];
}

/** The options that make one entity different from another. A helper that only passes the database makes one entity. */
const DEFINING_OPTIONS = new Set(["name", "table", "model", "expose", "scope", "relations"]);
const LIST_METHODS = new Set(["map", "flatMap", "forEach"]);
const MAX_HELPER_DEPTH = 5;

function listDefiningCode(call: ts.CallExpression): readonly ts.Node[] {
  const argument = call.arguments[0];
  const config = argument === undefined ? null : unwrapExpression(argument);
  if (config === null || !ts.isObjectLiteralExpression(config)) {
    return config === null ? [] : [config];
  }
  return config.properties.flatMap((property): readonly ts.Node[] => {
    if (ts.isSpreadAssignment(property)) {
      return [property.expression];
    }
    if (!DEFINING_OPTIONS.has(getPropertyNameText(property.name) ?? "")) {
      return [];
    }
    return ts.isPropertyAssignment(property) ? [property.initializer] : [property.name];
  });
}

/** Finds the entities behind helpers, such as `tenantEntity({ name, table })`, by putting in what each call passes. */
class EntityFinder {
  readonly #sites = new Map<FunctionNode, readonly CallSite[]>();

  constructor(readonly index: CodeIndex) {}

  /** Null when nobody can tell without running the code which entities a call makes. */
  expand(call: ts.CallExpression, from: ts.Node = call, depth = 0): readonly EntityCall[] | null {
    const helper = this.#findHelper(call, from);
    if (helper === null) {
      return [{ call, writtenAt: from }];
    }
    const sites = depth >= MAX_HELPER_DEPTH ? [] : this.#listSites(helper);
    if (sites.length === 0) {
      return null;
    }
    const entities = sites.map(({ node, args }) => {
      const bound = this.index.bindArguments(call, helper, args);
      return ts.isCallExpression(bound) ? this.expand(bound, node, depth + 1) : null;
    });
    return entities.every((item) => item !== null) ? entities.flat() : null;
  }

  /** The closest function around a place whose parameters decide what the entity is. */
  #findHelper(call: ts.CallExpression, from: ts.Node): FunctionNode | null {
    const code = listDefiningCode(call);
    for (let node: ts.Node | undefined = from.parent; node !== undefined; node = node.parent) {
      if (isFunctionNode(node)) {
        const fn = node;
        if (code.some((part) => this.index.usesParametersOf(part, fn))) {
          return fn;
        }
      }
    }
    return null;
  }

  #listSites(fn: FunctionNode): readonly CallSite[] {
    let sites = this.#sites.get(fn);
    if (sites === undefined) {
      sites = this.#findSites(fn);
      this.#sites.set(fn, sites);
    }
    return sites;
  }

  #findSites(fn: FunctionNode): readonly CallSite[] {
    const { parent } = fn;
    if (ts.isCallExpression(parent) && ts.isPropertyAccessExpression(parent.expression)) {
      const list = LIST_METHODS.has(parent.expression.name.text)
        ? this.index.resolve(parent.expression.expression)
        : null;
      return list === null || !ts.isArrayLiteralExpression(list) || list.elements.some(ts.isSpreadElement)
        ? []
        : list.elements.map((element) => ({ node: element, args: [element] }));
    }
    const name = ts.isFunctionDeclaration(fn)
      ? fn.name?.text
      : ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)
        ? parent.name.text
        : undefined;
    if (name === undefined) {
      return [];
    }
    const sites: CallSite[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && this.index.resolve(node.expression) === fn) {
        sites.push({ node, args: node.arguments });
      }
      ts.forEachChild(node, visit);
    };
    for (const file of this.index.files) {
      if (file.text.includes(name)) {
        visit(this.index.parse(file));
      }
    }
    return sites;
  }
}

export interface EntityScan {
  readonly entities: readonly ScannedEntity[];
  readonly gaps: readonly AuditGap[];
}

const RUNTIME_PATTERN = /\bcreateTalvyRuntime\b/;

/** Some apps keep a copy of Talvy's code. Its factories can differ from the ones that this audit knows. */
const isCopyOfTalvy = (name: string, module: string): boolean => name === "createTalvyRuntime" && !isTalvyModule(module);

/** The entities that a runtime gets, or null when only running the code can tell. */
function readRuntimeEntities(index: CodeIndex, runtime: ts.CallExpression): readonly ts.Expression[] | null {
  const [argument] = runtime.arguments;
  const config = argument === undefined ? null : index.readObject(argument);
  const option = config?.properties.get("entities");
  if (config === null || option === undefined || ts.isMethodDeclaration(option)) {
    return config?.complete === true && option === undefined ? [] : null;
  }
  return readElements(index, option);
}

/** The items of a list, also behind `Object.values(entities)` or a function of the app that returns the list. */
function readElements(index: CodeIndex, expr: ts.Expression, depth = 0, visited = new Set<ts.Node>()): readonly ts.Expression[] | null {
  const value = index.resolve(expr);
  if (value === null || depth > MAX_HELPER_DEPTH) {
    return null;
  }
  if (ts.isArrayLiteralExpression(value)) {
    if (visited.has(value)) return null;
    visited.add(value);
    const elements: ts.Expression[] = [];
    for (const item of value.elements) {
      if (!ts.isSpreadElement(item)) {
        elements.push(item);
        continue;
      }
      const spread = readElements(index, item.expression, depth + 1, visited);
      if (spread === null) return null;
      elements.push(...spread);
    }
    visited.delete(value);
    return elements;
  }
  if (!ts.isCallExpression(value)) {
    return null;
  }
  const [argument] = value.arguments;
  if (value.expression.getText() !== "Object.values" || argument === undefined) {
    const returned = index.expandCall(value);
    return returned === null ? null : readElements(index, returned, depth + 1, visited);
  }
  const values = index.readObject(argument);
  const entries = [...(values?.properties.values() ?? [])].flatMap((item) => (ts.isMethodDeclaration(item) ? [] : [item]));
  return values?.complete === true && entries.length === values.properties.size ? entries : null;
}

/** Entities that a runtime lists and that the scan did not find. */
function findUnreadEntities(index: CodeIndex, written: ReadonlySet<ts.Node>): readonly AuditGap[] {
  const gaps: AuditGap[] = [];
  for (const file of index.files.filter((item) => RUNTIME_PATTERN.test(item.text))) {
    const visit = (node: ts.Node): void => {
      const callee = ts.isCallExpression(node) ? index.exportedName(node.expression) : null;
      if (written.size === 0 && callee !== null && callee.module !== null && isCopyOfTalvy(callee.name, callee.module)) {
        gaps.push({
          area: "entities",
          blocksTotal: true,
          message: `The app takes ${callee.name} from ${callee.module} and not from a Talvy package, so its entities were not judged.`,
          location: locate(node),
        });
      }
      if (ts.isCallExpression(node) && callee?.name === "createTalvyRuntime" && isTalvyModule(callee.module)) {
        const elements = readRuntimeEntities(index, node);
        if (elements === null) {
          gaps.push({
            area: "entities",
            blocksTotal: true,
            message:
              written.size === 0
                ? "The app creates a Talvy runtime, and none of its entities is written where this audit can read it."
                : "This runtime takes its entities from code this audit can't follow, so there can be more of them than it found. Write the list where the runtime is created.",
            location: locate(node),
          });
        }
        for (const element of elements ?? []) {
          const entity = index.resolve(element);
          if (entity === null || !written.has(ts.getOriginalNode(entity))) {
            gaps.push({
              area: "entities",
              blocksTotal: true,
              message: `The runtime lists ${element.getText().slice(0, 60)}, and this audit can't read what it exposes.`,
              location: locate(element),
            });
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(index.parse(file));
  }
  return gaps;
}

/** Finds every Talvy entity in the code and reads its configuration without running it. */
export function scanEntities(index: CodeIndex, tables: readonly IntrospectedTable[]): EntityScan {
  const entities: ScannedEntity[] = [];
  const gaps: AuditGap[] = [];
  const written = new Set<ts.Node>();
  const finder = new EntityFinder(index);

  const add = ({ call, writtenAt }: EntityCall, factory: EntityFactory): void => {
    const [argument] = call.arguments;
    const config = readOptions(index, argument);
    const relations = readOptions(index, config.properties.get("relations"));
    const table = findTable(index, config, factory, tables);
    const label = index.readString(config.properties.get("name")) ?? table?.exportName ?? "unnamed entity";
    const { computedFields, computedSources } = readComputed(index, config);
    entities.push({
      label,
      location: locate(writtenAt),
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
  };

  for (const file of index.files) {
    if (!FACTORY_NAME_PATTERN.test(file.text)) {
      continue;
    }
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const callee = index.exportedName(node.expression);
        const factory =
          callee !== null && isTalvyModule(callee.module) ? ENTITY_FACTORIES.get(callee.name) : undefined;
        if (factory !== undefined && node.arguments[0] !== undefined) {
          const calls = finder.expand(node);
          written.add(node);
          for (const call of calls ?? [{ call: node, writtenAt: node }]) {
            written.add(call.writtenAt);
            add(call, factory);
          }
          if (calls === null) {
            gaps.push({
              area: "entities",
              blocksTotal: true,
              message: "This code makes entities out of values that only exist while the app runs, so nobody can count them here.",
              location: locate(node),
            });
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(index.parse(file));
  }

  return { entities, gaps: [...gaps, ...findUnreadEntities(index, written)] };
}
