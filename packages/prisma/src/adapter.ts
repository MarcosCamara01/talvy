import { z } from "zod";
import {
  TalvyError,
  defineAction,
  authorizeRelationRead,
  defineEntity,
  resolveFilterConditions,
  resolvePage,
  findUndefinedField,
  getScopeRequest,
  isPlainScopeObject,
  narrowScopeRequest,
  resolveScope,
  type ActionDefinition,
  type AnyActionDefinition,
  type CompiledEntity,
  type ComputedFieldConfig,
  type EntityAccess,
  type EntityAdapter,
  type EntityExpandResult,
  type EntityId,
  type EntityTransactionOptions,
  type FilterOperator,
  type OptimizationConfig,
  type OrderBySpec,
  type PageInfo,
  type ManyToManyConfig,
  type RelationTarget,
  type RelationCardinality,
  type RelationExposeConfig,
  type ScopeQuestion,
  type ScopeRequest,
  type TalvyContext,
} from "@talvy/core";
import { hasSession } from "@talvy/core/http";
import { callDelegateMethod, invokeAggregate, invokeCount, invokeFindMany, isPlainRecord } from "./invoke.js";
import type {
  PrismaClientLike,
  PrismaModelDelegate,
  PrismaOrderByInput,
  PrismaTransactionClientLike,
  PrismaTransactionOptions,
  PrismaWhereInput,
} from "./types.js";

const DEFAULT_MAX_ITEMS_PER_PARENT = 10;
const MAX_ITEMS_PER_PARENT_CAP = 100;
/** Some reads are filtered or sorted here and not in SQL. Without a limit, one search for "_" loads the whole table. */
const MAX_ROWS_IN_MEMORY = 10_000;

export type PrismaContainsMode = "insensitive" | "default";

const prismaTarget = Symbol("Prisma relation target");

export interface PrismaRelationTarget<TCtx extends TalvyContext> extends RelationTarget<TCtx> {
  readonly [prismaTarget]: {
    readonly client: object;
    readonly model: string | PrismaModelDelegate;
    readonly containsMode: PrismaContainsMode;
    readonly resolveScope: (request: ScopeRequest<TalvyContext | null>) => Promise<readonly PrismaWhereInput[]>;
  };
}

export type PrismaManyToManyConfig<TCtx extends TalvyContext = TalvyContext> =
  | (ManyToManyConfig<PrismaRelationTarget<TCtx>> & {
      readonly access?: "authenticated";
      /** Omit for an implicit list. For a join model, name the parent list and its to-one target field. */
      readonly through?: {
        readonly relation: string;
        readonly target: string;
        readonly scope?: ScopeQuestion<PrismaWhereInput | undefined, TCtx>;
      };
    })
  | (ManyToManyConfig<PrismaRelationTarget<TCtx>> & {
      readonly access: "public";
      /** Omit for an implicit list. For a join model, name the parent list and its to-one target field. */
      readonly through?: {
        readonly relation: string;
        readonly target: string;
        readonly scope?: ScopeQuestion<PrismaWhereInput | undefined, TCtx | null>;
      };
    });

export type PrismaRelationConfig<TCtx extends TalvyContext = TalvyContext> =
  | PrismaDirectRelationConfig
  | PrismaManyToManyConfig<TCtx>;

interface PrismaDirectRelationBase {
  readonly kind?: never;
  readonly model: string | PrismaModelDelegate;
  readonly localKey: string;
  readonly targetKey?: string;
  readonly cardinality?: RelationCardinality;
  readonly lazy?: boolean;
  readonly maxItemsPerParent?: number;
  readonly orderByField?: string;
  readonly expose: readonly string[];
}

type PrismaDirectRelationConfig =
  | (PrismaDirectRelationBase & {
      readonly access?: "authenticated";
      /**
       * Row-level filter, sync or async. It must return a `where` object for every caller. `undefined`, `null`, a field set
       * to `undefined` (Prisma ignores those), a thrown error or a rejected promise denies the read with `FORBIDDEN`.
       * Return `{}` to allow every row on purpose.
       *
       * One query, tool call, action or approval asks it once, however many reads that takes. `request.once(lookup)` shares
       * a remote lookup with the other scopes of the same call.
       */
      readonly scope?: ScopeQuestion<PrismaWhereInput | undefined>;
    })
  | (PrismaDirectRelationBase & {
      readonly access: "public";
      readonly scope?: ScopeQuestion<PrismaWhereInput | undefined, TalvyContext | null>;
    });

interface PrismaEntityBaseConfig<
  TShape extends z.ZodRawShape,
  TCtx extends TalvyContext,
  TTx extends PrismaTransactionClientLike,
> {
  readonly name: string;
  readonly prisma: PrismaClientLike<TTx>;
  readonly model: string | PrismaModelDelegate;
  readonly schema: z.ZodObject<TShape>;
  readonly expose: readonly (keyof TShape & string)[];
  readonly key?: keyof TShape & string;
  readonly computed?: Readonly<Record<string, ComputedFieldConfig>>;
  readonly containsMode?: PrismaContainsMode;
  readonly privateColumns?: readonly string[];
  readonly relations?: Readonly<Record<string, PrismaRelationConfig<TCtx>>>;
  readonly maxRows?: number;
  readonly defaultLimit?: number;
  readonly defaultOrderBy?: OrderBySpec;
  readonly filters?: Readonly<Record<string, readonly FilterOperator[]>>;
  readonly description?: string;
  readonly optimization?: OptimizationConfig;
  readonly compactPreview?: (
    row: Readonly<Record<string, unknown>>,
  ) => Readonly<Record<string, unknown>>;
  readonly actions?: Readonly<
    Record<string, AnyActionDefinition<Record<string, unknown>, z.ZodRawShape, TCtx, TTx>>
  >;
}

export type PrismaEntityConfig<
  TShape extends z.ZodRawShape,
  TCtx extends TalvyContext = TalvyContext,
  TTx extends PrismaTransactionClientLike = PrismaTransactionClientLike,
> =
  | (PrismaEntityBaseConfig<TShape, TCtx, TTx> & {
      readonly access?: "authenticated";
      /**
       * Row-level filter, sync or async. It must return a `where` object for every caller. `undefined`, `null`, a field set
       * to `undefined` (Prisma ignores those), a thrown error or a rejected promise denies the read with `FORBIDDEN`.
       * Return `{}` to allow every row on purpose.
       *
       * One query, tool call, action or approval asks it once, however many reads that takes. `request.once(lookup)` shares
       * a remote lookup with the other scopes of the same call.
       */
      readonly scope?: ScopeQuestion<PrismaWhereInput | undefined>;
      readonly authorizeRead?: (ctx: TCtx) => boolean | Promise<boolean>;
    })
  | (PrismaEntityBaseConfig<TShape, TCtx, TTx> & {
      readonly access: "public";
      readonly scope?: ScopeQuestion<PrismaWhereInput | undefined, TalvyContext | null>;
      readonly authorizeRead?: never;
    });

interface CompiledPrismaRelation {
  readonly name: string;
  readonly model: string | PrismaModelDelegate;
  readonly localKey: string;
  readonly targetKey: string;
  readonly cardinality: RelationCardinality;
  readonly lazy: boolean;
  readonly maxItemsPerParent: number;
  readonly orderByField: string | undefined;
  readonly expose: readonly string[];
  /** Returns the checked scope, or `undefined` when the relation has no scope. */
  readonly resolveScope: (request: ScopeRequest<TalvyContext | null>) => Promise<PrismaWhereInput | undefined>;
}

interface ScopedPrismaRelation {
  readonly rel: CompiledPrismaRelation;
  readonly scope: PrismaWhereInput;
}

interface LiteralContainsCheck {
  readonly field: string;
  readonly relationName: string | null;
  readonly needle: string;
}

function isPrismaModelDelegate(candidate: unknown): candidate is PrismaModelDelegate {
  return (
    typeof candidate === "object" &&
    candidate !== null &&
    typeof Reflect.get(candidate, "findMany") === "function" &&
    typeof Reflect.get(candidate, "count") === "function"
  );
}

/**
 * The weakest isolation in which a write fails when another transaction changed the row after this one read it. Without
 * it, two calls at the same time both pass `guard`. Prisma can't lock a row, and names its database only here.
 *
 * MySQL and SQL Server need `Serializable` for it, and lock only the rows they read. PostgreSQL doesn't, and there it
 * would also refuse calls on different rows of a small table. SQLite and CockroachDB do it by default.
 */
function readRowIsolation(client: object): PrismaTransactionOptions["isolationLevel"] {
  switch (Reflect.get(client, "_activeProvider")) {
    case "postgresql":
    case "postgres":
      return "RepeatableRead";
    case "mysql":
    case "sqlserver":
      return "Serializable";
    default:
      return undefined;
  }
}

/** P2034 is a conflict that Prisma saw. A raw statement in `execute` fails with P2010, with the code of the database inside. */
function isWriteConflict(error: unknown): boolean {
  if (!isPlainRecord(error)) return false;
  if (error["code"] === "P2034") return true;
  const meta = error["meta"];
  return error["code"] === "P2010" && isPlainRecord(meta) && ["40001", "40P01", "1213"].includes(String(meta["code"]));
}

function resolvePrismaScope(owner: string, evaluate: () => unknown): Promise<PrismaWhereInput> {
  return resolveScope<PrismaWhereInput>({
    owner,
    allowAll: "{}",
    evaluate,
    check: (value) => {
      if (!isPlainScopeObject(value)) {
        return { ok: false, reason: "a value that is not a Prisma where object" };
      }
      // Prisma drops undefined fields, so { tenantId: undefined } would match every tenant.
      const undefinedField = findUndefinedField(value);
      return undefinedField === undefined
        ? { ok: true, scope: value }
        : { ok: false, reason: `undefined for "${undefinedField}"` };
    },
  });
}

/** Separates relations Prisma may load inline from those that need their own scoped query, and checks each scope. */
async function splitByScope(
  relations: readonly CompiledPrismaRelation[],
  request: ScopeRequest<TalvyContext | null>,
): Promise<{
  readonly inline: readonly CompiledPrismaRelation[];
  readonly scoped: readonly ScopedPrismaRelation[];
}> {
  const inline: CompiledPrismaRelation[] = [];
  const scoped: ScopedPrismaRelation[] = [];
  const resolved = await Promise.all(
    relations.map(async (rel) => ({ rel, scope: await rel.resolveScope(request) })),
  );
  for (const { rel, scope } of resolved) {
    if (scope === undefined) {
      inline.push(rel);
    } else {
      scoped.push({ rel, scope });
    }
  }
  return { inline, scoped };
}

/** The delegate of `model` on this client. One passed as an object belongs to the client outside of a transaction. */
function resolveModelDelegate(
  client: object,
  model: string | PrismaModelDelegate,
  label: string,
  inTransaction = false,
): PrismaModelDelegate {
  if (typeof model !== "string") {
    if (!inTransaction) {
      return model;
    }
    const name: unknown = Reflect.get(model, "name");
    const inside: unknown =
      typeof name === "string" ? Reflect.get(client, name.charAt(0).toLowerCase() + name.slice(1)) : undefined;
    if (!isPrismaModelDelegate(inside)) {
      throw new TalvyError("INVALID_ENTITY", `The Prisma model of ${label} can't be read inside a transaction`, {
        hint: 'Pass the name of the model, such as model: "orderItem", and not prisma.orderItem.',
      });
    }
    return inside;
  }
  const candidate: unknown = Reflect.get(client, model);
  if (!isPrismaModelDelegate(candidate)) {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Prisma model delegate "${model}" for ${label} was not found on Prisma client`,
      { hint: "Use the client property, such as \"orderItem\" for prisma.orderItem. It needs findMany() and count()." },
    );
  }
  return candidate;
}

function mergeWhereConditions(
  conditions: readonly PrismaWhereInput[],
): PrismaWhereInput | undefined {
  if (conditions.length === 0) {
    return undefined;
  }
  if (conditions.length === 1 && conditions[0] !== undefined) {
    return conditions[0];
  }
  return { AND: [...conditions] };
}

function buildFieldCondition(
  field: string,
  operator: FilterOperator,
  value: unknown,
  containsMode: PrismaContainsMode,
): PrismaWhereInput {
  switch (operator) {
    case "eq":
      return { [field]: value };
    case "isNull":
      return value === true ? { [field]: null } : { [field]: { not: null } };
    case "gt":
      return { [field]: { gt: value } };
    case "gte":
      return { [field]: { gte: value } };
    case "lt":
      return { [field]: { lt: value } };
    case "lte":
      return { [field]: { lte: value } };
    case "contains":
      if (typeof value !== "string") {
        throw new TalvyError(
          "INVALID_INPUT",
          `Contains filter for "${field}" expects a string value`,
        );
      }
      return containsMode === "insensitive"
        ? { [field]: { contains: value, mode: "insensitive" } }
        : { [field]: { contains: value } };
    case "in":
      if (!Array.isArray(value)) {
        throw new TalvyError(
          "INVALID_INPUT",
          `"in" filter for "${field}" expects an array of values`,
        );
      }
      return { [field]: { in: value } };
    default: {
      const _exhaustive: never = operator;
      return _exhaustive;
    }
  }
}

function buildBaseSelect(
  expose: readonly string[],
  activeInlineRelations: readonly CompiledPrismaRelation[],
  options?: {
    readonly extraBaseColumns?: readonly string[];
    readonly relationColumns?: ReadonlyMap<string, readonly string[]>;
  },
): Record<string, unknown> {
  const select: Record<string, unknown> = {};
  for (const field of expose) {
    select[field] = true;
  }
  if (options?.extraBaseColumns !== undefined) {
    for (const col of options.extraBaseColumns) {
      select[col] = true;
    }
  }
  for (const rel of activeInlineRelations) {
    const cols =
      options?.relationColumns !== undefined
        ? (options.relationColumns.get(rel.name) ?? [])
        : rel.expose;
    if (cols.length === 0) {
      continue;
    }
    const relSelect: Record<string, true> = {};
    for (const relField of cols) {
      relSelect[relField] = true;
    }
    select[rel.name] = { select: relSelect };
  }
  return select;
}

function roundAverage(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Prisma answers aggregates with a number, a bigint or a Decimal object. All three print as a plain number. */
function parseNumericValue(value: unknown): number | null {
  const text = String(value).trim();
  const parsed = text === "" ? Number.NaN : Number(text);
  return Number.isFinite(parsed) ? parsed : null;
}

function compareSortValues(a: unknown, b: unknown, direction: "asc" | "desc"): number {
  const aNull = a === null || a === undefined;
  const bNull = b === null || b === undefined;
  if (aNull && bNull) {
    return 0;
  }
  if (aNull) {
    return 1;
  }
  if (bNull) {
    return -1;
  }
  let cmp: number;
  if (typeof a === "number" && typeof b === "number") {
    cmp = a - b;
  } else if (typeof a === "boolean" && typeof b === "boolean") {
    cmp = Number(a) - Number(b);
  } else {
    cmp = String(a).localeCompare(String(b));
  }
  return direction === "desc" ? -cmp : cmp;
}

function compileRelation(
  entityName: string,
  relName: string,
  relConfig: PrismaDirectRelationConfig,
): CompiledPrismaRelation {
  const cardinality: RelationCardinality = relConfig.cardinality ?? "one";
  if (cardinality !== "one" && cardinality !== "many") {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Entity "${entityName}" relation "${relName}" cardinality must be "one" or "many"`,
    );
  }

  if (cardinality === "many" && relConfig.lazy === false) {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Entity "${entityName}" relation "${relName}" with cardinality "many" cannot set lazy: false`,
    );
  }

  const lazy: boolean = relConfig.lazy ?? cardinality === "many";
  const maxItemsPerParent =
    relConfig.maxItemsPerParent ?? DEFAULT_MAX_ITEMS_PER_PARENT;
  if (
    !Number.isInteger(maxItemsPerParent) ||
    maxItemsPerParent < 1 ||
    maxItemsPerParent > MAX_ITEMS_PER_PARENT_CAP
  ) {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Entity "${entityName}" relation "${relName}" maxItemsPerParent must be an integer between 1 and ${MAX_ITEMS_PER_PARENT_CAP}`,
    );
  }

  if (!Array.isArray(relConfig.expose) || relConfig.expose.length === 0) {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Entity "${entityName}" relation "${relName}" must expose at least one field`,
    );
  }

  if (
    cardinality === "many" &&
    (relConfig.targetKey === undefined || relConfig.targetKey.length === 0)
  ) {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Entity "${entityName}" relation "${relName}" with cardinality "many" must specify an explicit "targetKey"`,
    );
  }

  const orderByField =
    relConfig.orderByField ??
    (cardinality === "many" && relConfig.expose.includes("id") ? "id" : undefined);

  const relAccess: EntityAccess = relConfig.access ?? "authenticated";
  const resolveScopeFn: (request: ScopeRequest<TalvyContext | null>) => Promise<PrismaWhereInput | undefined> = (() => {
    if (relConfig.scope === undefined) {
      if (relAccess === "public") {
        return async () => undefined;
      }
      return async (request) => {
        if (!hasSession(request.ctx)) {
          throw new TalvyError("UNAUTHORIZED", "Authentication required");
        }
        return undefined;
      };
    }
    if (relConfig.access === "public") {
      const publicScope = relConfig.scope;
      return (request) =>
        resolvePrismaScope(`relation "${relName}" of entity "${entityName}"`, () => request.once(publicScope));
    }
    const authScope = relConfig.scope;
    return (request) => {
      if (!hasSession(request.ctx)) {
        return Promise.reject(new TalvyError("UNAUTHORIZED", "Authentication required"));
      }
      const narrowed = narrowScopeRequest(request, request.ctx);
      return resolvePrismaScope(`relation "${relName}" of entity "${entityName}"`, () => narrowed.once(authScope));
    };
  })();

  return {
    name: relName,
    model: relConfig.model,
    localKey: relConfig.localKey,
    targetKey: relConfig.targetKey ?? "id",
    cardinality,
    lazy,
    maxItemsPerParent,
    orderByField,
    expose: [...relConfig.expose],
    resolveScope: resolveScopeFn,
  };
}

function extractExposedFields(
  rawRow: Readonly<Record<string, unknown>>,
  fields: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    out[field] = rawRow[field];
  }
  return out;
}

function matchesLiteralContains(
  row: Readonly<Record<string, unknown>>,
  checks: readonly LiteralContainsCheck[],
): boolean {
  for (const check of checks) {
    let rawVal: unknown;
    if (check.relationName !== null) {
      const relObj = row[check.relationName];
      rawVal = isPlainRecord(relObj) ? relObj[check.field] : undefined;
    } else {
      rawVal = row[check.field];
    }
    if (typeof rawVal !== "string") {
      return false;
    }
    if (!rawVal.toLowerCase().includes(check.needle.toLowerCase())) {
      return false;
    }
  }
  return true;
}

/**
 * `defineAction` whose `tx` has the type of your client's transaction, so `tx.product.updateMany(...)` is checked.
 * TypeScript can't carry that type from `createPrismaEntity` into a `defineAction` inside the same object.
 */
export function definePrismaAction<
  TTx extends PrismaTransactionClientLike,
  TParams extends z.ZodRawShape,
  TCtx extends TalvyContext = TalvyContext,
>(
  _prisma: PrismaClientLike<TTx>,
  def: ActionDefinition<Record<string, unknown>, TParams, TCtx, TTx, "public"> & {
    readonly access: "public";
    readonly params: TParams;
  },
): ActionDefinition<Record<string, unknown>, z.ZodRawShape, TCtx, TTx, "public"> & {
  readonly access: "public";
};
export function definePrismaAction<
  TTx extends PrismaTransactionClientLike,
  TParams extends z.ZodRawShape,
  TCtx extends TalvyContext = TalvyContext,
>(
  _prisma: PrismaClientLike<TTx>,
  def: ActionDefinition<Record<string, unknown>, TParams, TCtx, TTx, "authenticated"> & {
    readonly access?: "authenticated";
    readonly params: TParams;
  },
): ActionDefinition<Record<string, unknown>, z.ZodRawShape, TCtx, TTx, "authenticated"> & {
  readonly access?: "authenticated";
};
export function definePrismaAction<
  TTx extends PrismaTransactionClientLike,
  TParams extends z.ZodRawShape,
  TCtx extends TalvyContext = TalvyContext,
>(
  _prisma: PrismaClientLike<TTx>,
  def:
    | (ActionDefinition<Record<string, unknown>, TParams, TCtx, TTx, "public"> & {
        readonly access: "public";
        readonly params: TParams;
      })
    | (ActionDefinition<Record<string, unknown>, TParams, TCtx, TTx, "authenticated"> & {
        readonly access?: "authenticated";
        readonly params: TParams;
      }),
): AnyActionDefinition<Record<string, unknown>, z.ZodRawShape, TCtx, TTx> {
  if (def.access === "public") {
    return defineAction<TParams, Record<string, unknown>, TCtx, TTx>(def);
  }
  return defineAction<TParams, Record<string, unknown>, TCtx, TTx>(def);
}

export function createPrismaEntity<
  TShape extends z.ZodRawShape,
  TCtx extends TalvyContext = TalvyContext,
  TTx extends PrismaTransactionClientLike = PrismaTransactionClientLike,
>(
  config: PrismaEntityConfig<TShape, TCtx, TTx>,
): CompiledEntity<Record<string, unknown>, TCtx, TTx> & PrismaRelationTarget<TCtx> {
  if (!Array.isArray(config.expose) || config.expose.length === 0) {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Entity "${config.name}" must specify a non-empty "expose" field list`,
    );
  }

  const keyName: string = config.key ?? "id";
  // Default to "default" so SQLite and MySQL work out of the box; Postgres users can opt into "insensitive".
  const containsMode: PrismaContainsMode = config.containsMode ?? "default";

  resolveModelDelegate(config.prisma, config.model, `entity "${config.name}"`);

  const compiledRelations: CompiledPrismaRelation[] = [];
  const relationByName = new Map<string, CompiledPrismaRelation>();
  const collections = new Map<string, PrismaManyToManyConfig<TCtx>>();
  const entityRelations: Record<string, RelationExposeConfig | PrismaManyToManyConfig<TCtx>> = {};

  if (config.relations !== undefined) {
    for (const [relName, relConfig] of Object.entries(config.relations)) {
      if (relConfig.kind === "manyToMany") {
        if (relConfig.target[prismaTarget]?.client !== config.prisma) {
          throw new TalvyError("INVALID_ENTITY", `Relation "${relName}" needs a target on the same Prisma client`);
        }
        const { through } = relConfig;
        if (through !== undefined && (!through?.relation || !through.target)) {
          throw new TalvyError("INVALID_ENTITY", `Relation "${relName}" needs both join model fields`);
        }
        collections.set(relName, relConfig);
        entityRelations[relName] = relConfig;
        continue;
      }
      resolveModelDelegate(
        config.prisma,
        relConfig.model,
        `entity "${config.name}" relation "${relName}"`,
      );
      const compiledRel = compileRelation(config.name, relName, relConfig);
      compiledRelations.push(compiledRel);
      relationByName.set(relName, compiledRel);
      entityRelations[relName] = {
        ...(relConfig.access !== undefined ? { access: relConfig.access } : {}),
        ...(compiledRel.targetKey === "id" && !relConfig.scope && config.expose.includes(compiledRel.localKey)
          ? { localIdField: compiledRel.localKey } : {}),
        expose: [...compiledRel.expose],
        lazy: compiledRel.lazy,
        cardinality: compiledRel.cardinality,
        maxItemsPerParent: compiledRel.maxItemsPerParent,
      };
    }
  }

  const eagerRelations = compiledRelations.filter(
    (rel) => rel.cardinality === "one" && !rel.lazy,
  );
  const computedConfigs = config.computed ?? {};
  const allComputedNames = Object.keys(computedConfigs);
  const allComputedSourceCols: string[] = [];
  const computedSourceSet = new Set<string>();
  for (const compCfg of Object.values(computedConfigs)) {
    for (const srcCol of compCfg.from) {
      if (!computedSourceSet.has(srcCol)) {
        computedSourceSet.add(srcCol);
        allComputedSourceCols.push(srcCol);
      }
    }
  }

  let compiled: CompiledEntity<Record<string, unknown>, TCtx, TTx> | undefined;

  const requireCompiled = (): CompiledEntity<Record<string, unknown>, TCtx, TTx> => {
    if (compiled === undefined) {
      throw new TalvyError(
        "INTERNAL_ERROR",
        `Prisma adapter for entity "${config.name}" invoked before initialization`,
      );
    }
    return compiled;
  };

  const resolveRootScope: (request: ScopeRequest<TalvyContext | null>) => Promise<readonly PrismaWhereInput[]> = (() => {
    if (config.access === "public") {
      if (config.scope === undefined) {
        return async () => [];
      }
      const publicScope = config.scope;
      return async (request) => [
        await resolvePrismaScope(`entity "${config.name}"`, () => request.once(publicScope)),
      ];
    }
    if (config.scope === undefined) {
      return async (request) => {
        if (!hasSession(request.ctx)) {
          throw new TalvyError("UNAUTHORIZED", "Authentication required");
        }
        return [];
      };
    }
    const authScope = config.scope;
    return async (request) => {
      if (!hasSession(request.ctx)) {
        throw new TalvyError("UNAUTHORIZED", "Authentication required");
      }
      const narrowed = narrowScopeRequest(request, request.ctx);
      return [await resolvePrismaScope(`entity "${config.name}"`, () => narrowed.once(authScope))];
    };
  })();

  const computeIntoDraft = (
    rawRow: Readonly<Record<string, unknown>>,
    computedNames: readonly string[],
    draft: Record<string, unknown>,
  ): void => {
    for (const computedName of computedNames) {
      const compCfg = Object.prototype.hasOwnProperty.call(computedConfigs, computedName)
        ? computedConfigs[computedName]
        : undefined;
      if (compCfg === undefined) {
        continue;
      }
      const source: Record<string, unknown> = {};
      for (const srcCol of compCfg.from) {
        source[srcCol] = rawRow[srcCol];
      }
      draft[computedName] = compCfg.compute(source);
    }
  };

  const buildUnparsedRow = (
    rawRow: Readonly<Record<string, unknown>>,
    baseFields: readonly string[],
    computedNames: readonly string[],
    inlineRelations: readonly CompiledPrismaRelation[],
    relationColumns?: ReadonlyMap<string, readonly string[]>,
  ): Record<string, unknown> => {
    const hydrated = extractExposedFields(rawRow, baseFields);
    computeIntoDraft(rawRow, computedNames, hydrated);
    for (const rel of inlineRelations) {
      const relFields =
        relationColumns !== undefined ? (relationColumns.get(rel.name) ?? []) : rel.expose;
      if (relFields.length === 0) {
        continue;
      }
      const relRaw = rawRow[rel.name];
      hydrated[rel.name] = isPlainRecord(relRaw)
        ? extractExposedFields(relRaw, relFields)
        : null;
    }
    return hydrated;
  };

  const hydrateScopedRelations = async (args: {
    readonly client: object;
    readonly entity: CompiledEntity<Record<string, unknown>, TCtx, TTx>;
    readonly rawRows: readonly Readonly<Record<string, unknown>>[];
    readonly baseFields: readonly string[];
    readonly computedNames: readonly string[];
    readonly inlineRelations: readonly CompiledPrismaRelation[];
    readonly scopedRelations: readonly ScopedPrismaRelation[];
    readonly relationColumns?: ReadonlyMap<string, readonly string[]>;
  }): Promise<{ readonly drafts: Record<string, unknown>[]; readonly extraQueries: number }> => {
    const {
      client,
      entity,
      rawRows,
      baseFields,
      computedNames,
      inlineRelations,
      scopedRelations,
      relationColumns,
    } = args;
    const drafts = rawRows.map((rawRow) =>
      buildUnparsedRow(rawRow, baseFields, computedNames, inlineRelations, relationColumns),
    );
    let extraQueries = 0;

    if (scopedRelations.length > 0 && rawRows.length > 0) {
      for (const { rel, scope } of scopedRelations) {
        const relFields =
          relationColumns !== undefined ? (relationColumns.get(rel.name) ?? []) : rel.expose;
        if (relFields.length === 0) {
          continue;
        }
        const lookupKeySet = new Set<EntityId>();
        for (const rawRow of rawRows) {
          const lk = rawRow[rel.localKey];
          if (typeof lk === "string" || typeof lk === "number") {
            lookupKeySet.add(lk);
          }
        }
        const lookupKeys = [...lookupKeySet];
        const relRowByKey = new Map<string, Record<string, unknown>>();
        if (lookupKeys.length > 0) {
          const relDelegate = resolveModelDelegate(
            client,
            rel.model,
            `entity "${entity.name}" relation "${rel.name}"`,
            client !== config.prisma,
          );
          const relSelect: Record<string, true> = {};
          for (const f of relFields) {
            relSelect[f] = true;
          }
          relSelect[rel.targetKey] = true;

          const relRows = await invokeFindMany(relDelegate, {
            where: { AND: [{ [rel.targetKey]: { in: lookupKeys } }, scope] },
            select: relSelect,
          });
          extraQueries += 1;
          for (const relRow of relRows) {
            const tk = relRow[rel.targetKey];
            if (typeof tk === "string" || typeof tk === "number") {
              const tkStr = String(tk);
              if (!relRowByKey.has(tkStr)) {
                relRowByKey.set(tkStr, extractExposedFields(relRow, relFields));
              }
            }
          }
        }

        for (let i = 0; i < rawRows.length; i += 1) {
          const rawRow = rawRows[i];
          const draft = drafts[i];
          if (rawRow === undefined || draft === undefined) {
            continue;
          }
          const lk = rawRow[rel.localKey];
          draft[rel.name] =
            typeof lk === "string" || typeof lk === "number"
              ? (relRowByKey.get(String(lk)) ?? null)
              : null;
        }
      }
    }

    return { drafts, extraQueries };
  };

  const readRawId = (rawRow: Readonly<Record<string, unknown>>): EntityId => {
    const rawId = rawRow[keyName];
    if (typeof rawId === "string" || typeof rawId === "number") {
      return rawId;
    }
    throw new TalvyError(
      "INTERNAL_ERROR",
      `Row for entity "${config.name}" is missing primary key "${keyName}"`,
    );
  };

  const collectionWhere = async (
    collection: PrismaManyToManyConfig<TCtx>,
    request: ScopeRequest<TCtx | null>,
    predicates: readonly PrismaWhereInput[],
  ): Promise<PrismaWhereInput> => {
    if (collection.access !== "public" && !hasSession(request.ctx)) {
      throw new TalvyError("UNAUTHORIZED", "Authentication required");
    }
    await authorizeRelationRead(collection.target, request);
    const targetScope = await collection.target[prismaTarget].resolveScope(request);
    const where = mergeWhereConditions([...targetScope, ...predicates]) ?? {};
    if (collection.access === "public") {
      const through = collection.through;
      if (!through) return where;
      const match = { [through.target]: { is: where } };
      if (!through.scope) return match;
      const publicScope = through.scope;
      const linkScope = await resolvePrismaScope(`join model "${through.relation}"`, () =>
        request.once(publicScope),
      );
      return { AND: [linkScope, match] };
    }
    const through = collection.through;
    if (!through) return where;
    const match = { [through.target]: { is: where } };
    if (!through.scope) return match;
    if (!hasSession(request.ctx)) {
      throw new TalvyError("UNAUTHORIZED", "Authentication required");
    }
    const authScope = through.scope;
    const narrowed = narrowScopeRequest(request, request.ctx);
    const linkScope = await resolvePrismaScope(`join model "${through.relation}"`, () =>
      narrowed.once(authScope),
    );
    return { AND: [linkScope, match] };
  };

  const adapter: EntityAdapter<Record<string, unknown>, TTx, TCtx | null> = {
    async select(input) {
      const { filters, conditions: inputConditions, fields, orderBy, limit, offset = 0, aggregate, tx } = input;
      const request = getScopeRequest(input);
      const entity = requireCompiled();
      const activeClient: object = tx ?? config.prisma;
      const delegate = resolveModelDelegate(
        activeClient,
        config.model,
        `entity "${entity.name}"`,
        activeClient !== config.prisma,
      );
      const rootScope = await resolveRootScope(request);
      const conditions: PrismaWhereInput[] = [...rootScope];
      const collectionFilters = new Map<string, {
        collection: PrismaManyToManyConfig<TCtx>;
        predicates: PrismaWhereInput[];
        literals: LiteralContainsCheck[];
      }>();
      const relationConditions: { readonly relationName: string; readonly relCond: PrismaWhereInput }[] = [];
      const referencedRelations = new Set<string>();
      const literalContainsChecks: LiteralContainsCheck[] = [];
      const resolvedConditions = resolveFilterConditions(entity, filters, inputConditions);

      for (const cond of resolvedConditions) {
        const targetField = cond.sourceColumn ?? cond.path;
        const targetValue = cond.sourceColumn !== undefined ? cond.sourceValue : cond.value;

        const needsLiteralCheck = cond.operator === "contains" && typeof targetValue === "string" &&
          (targetValue.includes("%") || targetValue.includes("_"));
        const name = cond.relationName;
        const collection = name === null ? undefined : collections.get(name);
        if (name !== null && collection) {
          const group = collectionFilters.get(name) ?? { collection, predicates: [], literals: [] };
          if (needsLiteralCheck) {
            group.literals.push({ field: cond.column, relationName: null, needle: targetValue });
          }
          const mode = collection.target[prismaTarget].containsMode;
          group.predicates.push(buildFieldCondition(cond.column, cond.operator, targetValue, mode));
          collectionFilters.set(name, group);
          continue;
        }
        if (needsLiteralCheck) {
          literalContainsChecks.push({
            field:
              cond.relationName !== null
                ? cond.path.slice(cond.relationName.length + 1)
                : targetField,
            relationName: cond.relationName,
            needle: targetValue,
          });
        }

        if (cond.relationName !== null) {
          referencedRelations.add(cond.relationName);
          const relFieldName = cond.path.slice(cond.relationName.length + 1);
          const relCond = buildFieldCondition(
            relFieldName,
            cond.operator,
            targetValue,
            containsMode,
          );
          relationConditions.push({ relationName: cond.relationName, relCond });
        } else {
          conditions.push(
            buildFieldCondition(targetField, cond.operator, targetValue, containsMode),
          );
        }
      }

      let targetQueries = 0;
      for (const [name, { collection, predicates, literals }] of collectionFilters) {
        if (collection.access !== "public" && !hasSession(request.ctx)) {
          throw new TalvyError("UNAUTHORIZED", "Authentication required");
        }
        const { target } = collection;
        if (literals.length) {
          // Prisma translates % and _ to LIKE wildcards. Verify literal matches before paging parents.
          await authorizeRelationRead(target, request);
          const info = target[prismaTarget];
          const targetDelegate = resolveModelDelegate(activeClient, info.model, target.name, activeClient !== config.prisma);
          const candidates = await invokeFindMany(targetDelegate, {
            where: { AND: [...await info.resolveScope(request), ...predicates] },
            select: { [target.key]: true, ...Object.fromEntries(literals.map(({ field }) => [field, true])) },
            take: MAX_ROWS_IN_MEMORY + 1,
          });
          targetQueries += 1;
          if (candidates.length > MAX_ROWS_IN_MEMORY) {
            throw new TalvyError("INVALID_INPUT", `Too many "${name}" rows to check a literal search`);
          }
          const ids = candidates.filter((row) => matchesLiteralContains(row, literals)).map((row) => row[target.key]);
          predicates.push({ [target.key]: { in: ids } });
        }
        const where = await collectionWhere(collection, request, predicates);
        conditions.push({ [collection.through?.relation ?? name]: { some: where } });
      }

      const orderField = Object.prototype.hasOwnProperty.call(entity.fields, orderBy.field)
        ? entity.fields[orderBy.field]
        : undefined;
      if (orderField !== undefined && orderField.relationName !== null) {
        referencedRelations.add(orderField.relationName);
      }

      if (aggregate.kind !== "count") {
        const aggField = Object.prototype.hasOwnProperty.call(
          entity.fields,
          aggregate.field,
        )
          ? entity.fields[aggregate.field]
          : undefined;
        if (aggField !== undefined && aggField.relationName !== null) {
          referencedRelations.add(aggField.relationName);
        }
      }

      const isProjected = fields !== undefined;
      const requestedBaseCols: string[] = [];
      const requestedComputedNames: string[] = [];
      const extraBaseCols = new Set<string>([keyName]);
      const requestedRelColumns = new Map<string, string[]>();

      const addRelColumn = (relName: string, colName: string): void => {
        let cols = requestedRelColumns.get(relName);
        if (cols === undefined) {
          cols = [];
          requestedRelColumns.set(relName, cols);
        }
        if (!cols.includes(colName)) {
          cols.push(colName);
        }
      };

      if (fields !== undefined) {
        for (const path of fields) {
          const fieldMeta = Object.prototype.hasOwnProperty.call(entity.fields, path)
            ? entity.fields[path]
            : undefined;
          if (fieldMeta === undefined) {
            throw new TalvyError(
              "INVALID_INPUT",
              `Unknown field "${path}" in projection for entity "${entity.name}"`,
            );
          }
          if (fieldMeta.computed === true) {
            requestedComputedNames.push(fieldMeta.column);
            const compCfg = computedConfigs[fieldMeta.column];
            if (compCfg !== undefined) {
              for (const srcCol of compCfg.from) {
                extraBaseCols.add(srcCol);
              }
            }
          } else if (fieldMeta.relationName === null) {
            requestedBaseCols.push(fieldMeta.column);
          } else {
            referencedRelations.add(fieldMeta.relationName);
            addRelColumn(fieldMeta.relationName, fieldMeta.column);
          }
        }
      } else {
        for (const srcCol of allComputedSourceCols) {
          extraBaseCols.add(srcCol);
        }
      }

      const activeRelations = compiledRelations.filter((rel) => {
        if (rel.cardinality !== "one") {
          return false;
        }
        if (isProjected) {
          return referencedRelations.has(rel.name);
        }
        return !rel.lazy || referencedRelations.has(rel.name);
      });

      // Hydrate scoped to-one relations via batched scoped queries so cross-tenant rows never leak.
      const { inline: inlineRelations, scoped: scopedRelations } = await splitByScope(activeRelations, request);
      for (const { relationName, relCond } of relationConditions) {
        const relScope = scopedRelations.find(({ rel }) => rel.name === relationName)?.scope;
        conditions.push({
          [relationName]: { is: relScope === undefined ? relCond : { AND: [relScope, relCond] } },
        });
      }

      const sortingOnScopedRelation =
        orderField !== undefined &&
        orderField.relationName !== null &&
        scopedRelations.some(({ rel }) => rel.name === orderField.relationName);

      const literalBaseFields = literalContainsChecks
        .filter((check) => check.relationName === null)
        .map((check) => check.field);
      for (const field of literalBaseFields) {
        extraBaseCols.add(field);
      }

      if (isProjected) {
        for (const check of literalContainsChecks) {
          if (check.relationName !== null) {
            addRelColumn(check.relationName, check.field);
          }
        }
        if (sortingOnScopedRelation && orderField !== undefined && orderField.relationName !== null) {
          addRelColumn(
            orderField.relationName,
            orderBy.field.slice(orderField.relationName.length + 1),
          );
        }
        if (aggregate.kind !== "count") {
          const aggField = Object.prototype.hasOwnProperty.call(entity.fields, aggregate.field)
            ? entity.fields[aggregate.field]
            : undefined;
          if (aggField !== undefined && aggField.relationName !== null) {
            addRelColumn(
              aggField.relationName,
              aggregate.field.slice(aggField.relationName.length + 1),
            );
          }
        }
      }

      const selectBaseFields = isProjected ? requestedBaseCols : config.expose;
      const selectClause = buildBaseSelect(selectBaseFields, inlineRelations, {
        extraBaseColumns: [...extraBaseCols],
        ...(isProjected ? { relationColumns: requestedRelColumns } : {}),
      });
      for (const { rel } of scopedRelations) {
        selectClause[rel.localKey] = true;
      }

      const needsPostProcessing =
        sortingOnScopedRelation || literalContainsChecks.length > 0;

      let orderByClause: PrismaOrderByInput;
      if (sortingOnScopedRelation) {
        orderByClause = [{ [keyName]: "asc" }];
      } else {
        const orderComputed = Object.prototype.hasOwnProperty.call(computedConfigs, orderBy.field)
          ? computedConfigs[orderBy.field]
          : undefined;
        const effectiveOrderDir =
          orderComputed?.mapFilter?.ascending === false
            ? orderBy.direction === "asc"
              ? "desc"
              : "asc"
            : orderBy.direction;
        const orderTargetCol = orderComputed?.mapFilter?.column ?? orderBy.field;
        const primaryOrder: Readonly<Record<string, unknown>> =
          orderField !== undefined && orderField.relationName !== null
            ? {
                [orderField.relationName]: {
                  [orderBy.field.slice(orderField.relationName.length + 1)]:
                    effectiveOrderDir,
                },
              }
            : { [orderTargetCol]: effectiveOrderDir };
        orderByClause =
          orderTargetCol === keyName
            ? [primaryOrder]
            : [primaryOrder, { [keyName]: "asc" }];
      }

      const whereClause = mergeWhereConditions(conditions);
      if (input.groupBy) {
        const by = input.groupBy;
        if (literalContainsChecks.length || by.some((path) => path.includes(".")) ||
            (aggregate.kind !== "count" && aggregate.field.includes("."))) {
          throw new TalvyError("INVALID_INPUT", "Prisma grouping requires base columns and SQL filters");
        }
        const aggComputed =
          aggregate.kind === "count"
            ? undefined
            : Object.prototype.hasOwnProperty.call(computedConfigs, aggregate.field)
              ? computedConfigs[aggregate.field]
              : undefined;
        if (
          aggregate.kind !== "count" &&
          aggComputed !== undefined &&
          aggComputed.mapFilter?.fromAggregate === undefined
        ) {
          throw new TalvyError(
            "INVALID_INPUT",
            `Aggregate "${aggregate.kind}" on computed field "${aggregate.field}" requires an explicit fromAggregate conversion`,
          );
        }
        const mapping = aggComputed?.mapFilter;
        const descending = mapping?.ascending === false;
        const kind = descending && aggregate.kind === "min" ? "max"
          : descending && aggregate.kind === "max" ? "min" : aggregate.kind;
        const metric = "_" + kind;
        const target = aggregate.kind === "count" ? keyName : mapping?.column ?? aggregate.field;
        const direction = orderBy.direction;
        const primary = by.includes(orderBy.field) ? { [orderBy.field]: direction }
          : orderBy.field === "count" ? { _count: { [keyName]: direction } }
          : { [metric]: { [target]: descending ? (direction === "asc" ? "desc" : "asc") : direction } };
        const raw = await callDelegateMethod(delegate, "groupBy", {
          by, where: whereClause, _count: { _all: true },
          ...(kind === "count" ? {} : { [metric]: { [target]: true } }),
          orderBy: [primary, ...by.filter((key) => key !== orderBy.field).map((key) => ({ [key]: "asc" }))],
          skip: offset, take: limit + 1,
        });
        const result = z.array(z.record(z.string(), z.unknown())).parse(raw);
        const rows = result.slice(0, limit).map((group) => {
          const row = Object.fromEntries(by.map((key) => [key, group[key]]));
          row["count"] = z.object({ _all: z.number() }).parse(group["_count"])._all;
          if (aggregate.kind !== "count") {
            const values = group[metric];
            if (!isPlainRecord(values)) throw new TalvyError("INTERNAL_ERROR", "Missing group aggregate");
            const value = parseNumericValue(values[target]);
            row[aggregate.kind + "_" + aggregate.field] =
              value === null
                ? null
                : mapping?.fromAggregate !== undefined
                  ? mapping.fromAggregate(value, aggregate.kind)
                  : aggregate.kind === "avg"
                    ? roundAverage(value)
                    : value;
          }
          return row;
        });
        return { grouped: true, rows, ids: [], total: null, sqlQueries: 1 + targetQueries, offset, hasMore: result.length > limit };
      }
      const rawRows = await invokeFindMany(delegate, {
        ...(whereClause !== undefined ? { where: whereClause } : {}),
        select: selectClause,
        orderBy: orderByClause,
        ...(!needsPostProcessing
          ? { ...(offset > 0 ? { skip: offset } : {}), take: limit }
          : { take: MAX_ROWS_IN_MEMORY + 1 }),
      });
      if (needsPostProcessing && rawRows.length > MAX_ROWS_IN_MEMORY) {
        throw new TalvyError(
          "INVALID_INPUT",
          `This query of "${config.name}" has to compare more than ${MAX_ROWS_IN_MEMORY} rows one by one`,
          { hint: 'Add a filter, sort by a field of the entity itself, or search without "%" and "_".' },
        );
      }

      const hydratedResult = await hydrateScopedRelations({
        client: activeClient,
        entity,
        rawRows,
        baseFields: isProjected
          ? [...new Set([...requestedBaseCols, ...extraBaseCols])]
          : literalBaseFields.length > 0
            ? [...new Set([...config.expose, ...literalBaseFields])]
            : config.expose,
        computedNames: isProjected ? requestedComputedNames : allComputedNames,
        inlineRelations,
        scopedRelations,
        ...(isProjected ? { relationColumns: requestedRelColumns } : {}),
      });

      let sqlQueries = 1 + targetQueries + hydratedResult.extraQueries;
      let paired = rawRows.map((rawRow, index) => ({
        rawRow,
        draft: hydratedResult.drafts[index] ?? {},
      }));

      if (literalContainsChecks.length > 0) {
        paired = paired.filter(({ draft }) =>
          matchesLiteralContains(draft, literalContainsChecks),
        );
      }

      if (sortingOnScopedRelation && orderField !== undefined && orderField.relationName !== null) {
        const relName = orderField.relationName;
        const relField = orderBy.field.slice(relName.length + 1);
        paired = [...paired].sort((a, b) => {
          const aRel = a.draft[relName];
          const bRel = b.draft[relName];
          const aVal = isPlainRecord(aRel) ? aRel[relField] : null;
          const bVal = isPlainRecord(bRel) ? bRel[relField] : null;
          const cmp = compareSortValues(aVal, bVal, orderBy.direction);
          if (cmp !== 0) {
            return cmp;
          }
          return compareSortValues(a.rawRow[keyName], b.rawRow[keyName], "asc");
        });
      }

      let page: PageInfo;
      if (needsPostProcessing) {
        // Every matching row was read to filter or sort it here, so no count query is needed.
        const totalCount = paired.length;
        paired = paired.slice(offset, offset + limit);
        page = { offset, totalCount, hasMore: offset + paired.length < totalCount };
      } else {
        const resolved = await resolvePage({
          offset,
          limit,
          rowCount: paired.length,
          countMatching: () =>
            invokeCount(delegate, whereClause !== undefined ? { where: whereClause } : {}),
        });
        page = resolved.page;
        sqlQueries += resolved.countQueries;
      }

      const ids: EntityId[] = paired.map(({ rawRow }) => readRawId(rawRow));
      const finalDrafts = paired.map(({ draft }) => draft);
      const finalRows = isProjected
        ? finalDrafts.map((draft) => entity.parseProjectedRow(draft, fields))
        : finalDrafts.map((draft) => entity.parseRow(draft));
      const toResult = (total: number | null) => ({
        rows: finalRows,
        ids,
        total,
        sqlQueries,
        ...page,
      });

      if (aggregate.kind === "count") {
        return toResult(finalRows.length);
      }

      if (ids.length === 0) {
        return toResult(null);
      }

      const aggFieldMeta = Object.prototype.hasOwnProperty.call(
        entity.fields,
        aggregate.field,
      )
        ? entity.fields[aggregate.field]
        : undefined;
      const aggComputed = Object.prototype.hasOwnProperty.call(computedConfigs, aggregate.field)
        ? computedConfigs[aggregate.field]
        : undefined;

      if (
        aggFieldMeta !== undefined &&
        aggFieldMeta.relationName === null &&
        typeof Reflect.get(delegate, "aggregate") === "function"
      ) {
        const aggWhere = mergeWhereConditions([{ [keyName]: { in: [...ids] } }, ...rootScope]);
        const effectiveAggKind =
          aggComputed?.mapFilter?.ascending === false
            ? aggregate.kind === "min"
              ? "max"
              : aggregate.kind === "max"
                ? "min"
                : aggregate.kind
            : aggregate.kind;
        const aggTargetCol = aggComputed?.mapFilter?.column ?? aggregate.field;
        const aggOpKey = `_${effectiveAggKind}` as const;
        if (aggComputed !== undefined && aggComputed.mapFilter?.fromAggregate === undefined) {
          throw new TalvyError(
            "INVALID_INPUT",
            `Aggregate "${aggregate.kind}" on computed field "${aggregate.field}" requires an explicit fromAggregate conversion`,
          );
        }

        const aggResult = await invokeAggregate(delegate, {
          ...(aggWhere !== undefined ? { where: aggWhere } : {}),
          [aggOpKey]: { [aggTargetCol]: true },
        });
        sqlQueries += 1;

        const bucket = aggResult[aggOpKey];
        const rawAgg = isPlainRecord(bucket) ? bucket[aggTargetCol] : null;
        const parsed = parseNumericValue(rawAgg);
        if (parsed === null) {
          return toResult(null);
        }
        const mapped =
          aggComputed?.mapFilter?.fromAggregate !== undefined
            ? aggComputed.mapFilter.fromAggregate(parsed, aggregate.kind)
            : aggregate.kind === "avg"
              ? roundAverage(parsed)
              : parsed;
        return toResult(mapped);
      }

      const values: number[] = [];
      for (const draft of finalDrafts) {
        let candidate: unknown;
        if (aggFieldMeta !== undefined && aggFieldMeta.relationName !== null) {
          const relObj = draft[aggFieldMeta.relationName];
          const relField = aggregate.field.slice(aggFieldMeta.relationName.length + 1);
          candidate = isPlainRecord(relObj) ? relObj[relField] : undefined;
        } else {
          candidate = draft[aggregate.field];
        }
        const numeric = parseNumericValue(candidate);
        if (numeric !== null) {
          values.push(numeric);
        }
      }

      if (values.length === 0) {
        return toResult(null);
      }

      let total: number;
      switch (aggregate.kind) {
        case "sum":
          total = values.reduce((acc, v) => acc + v, 0);
          break;
        case "avg":
          total = roundAverage(values.reduce((acc, v) => acc + v, 0) / values.length);
          break;
        case "min":
          total = Math.min(...values);
          break;
        case "max":
          total = Math.max(...values);
          break;
        default: {
          const _exhaustive: never = aggregate;
          return _exhaustive;
        }
      }

      return toResult(total);
    },

    async loadByIds({ ids, tx, ...call }) {
      if (ids.length === 0) {
        return [];
      }

      const request = getScopeRequest(call);
      const entity = requireCompiled();
      const client: object = tx ?? config.prisma;
      const delegate = resolveModelDelegate(
        client,
        config.model,
        `entity "${entity.name}"`,
        client !== config.prisma,
      );

      const conditions = [{ [keyName]: { in: [...ids] } }, ...(await resolveRootScope(request))];
      const { inline: inlineEager, scoped: scopedEager } = await splitByScope(eagerRelations, request);
      const selectClause = buildBaseSelect(config.expose, inlineEager, {
        extraBaseColumns: allComputedSourceCols,
      });
      for (const { rel } of scopedEager) {
        if (!config.expose.includes(rel.localKey)) {
          selectClause[rel.localKey] = true;
        }
      }

      const rawRows = await invokeFindMany(delegate, {
        where: mergeWhereConditions(conditions) ?? {},
        select: selectClause,
      });

      const hydrated = await hydrateScopedRelations({
        client,
        entity,
        rawRows,
        baseFields: config.expose,
        computedNames: allComputedNames,
        inlineRelations: inlineEager,
        scopedRelations: scopedEager,
      });

      return hydrated.drafts.map((draft) => entity.parseRow(draft));
    },

    async expand({ parentIds, relations, limitPerParent, relationFields, ...call }): Promise<EntityExpandResult> {
      if (parentIds.length === 0) {
        return { expandedByParentId: {}, sqlQueries: 0 };
      }

      // Every scope is checked before the first query, including the entity's own when no base row has to be read.
      const request = getScopeRequest(call);
      const rootScope = await resolveRootScope(request);
      const requestedCollections = await Promise.all(relations.flatMap((name) => {
        const collection = collections.get(name);
        return collection ? [{ name, collection }] : [];
      }).map(async ({ name, collection }) => ({
        name, collection, where: await collectionWhere(collection, request, []),
      })));
      const requestedRelations = await Promise.all(
        relations.filter((name) => !collections.has(name)).map(async (relName) => {
          const rel = relationByName.get(relName);
          if (rel === undefined) {
            throw new TalvyError(
              "INVALID_INPUT",
              `Unknown relation "${relName}" for entity "${config.name}"`,
            );
          }
          return { rel, scope: await rel.resolveScope(request) };
        }),
      );

      const expandedByParentId: Record<string, Record<string, unknown>> = {};
      for (const parentId of parentIds) {
        expandedByParentId[String(parentId)] = {};
      }

      let sqlQueries = 0;

      for (const { name, collection, where } of requestedCollections) {
        const { through, target } = collection;
        const meta = requireCompiled().relationMeta[name];
        if (!meta) throw new TalvyError("INVALID_ENTITY", `Missing relation "${name}"`);
        const fields = relationFields?.[name] ?? meta.expose;
        if (!fields.length || fields.some((field) => !meta.expose.includes(field))) {
          throw new TalvyError("INVALID_INPUT", `Invalid projection for relation "${name}"`);
        }
        const relation = through?.relation ?? name;
        const select = Object.fromEntries(fields.map((field) => [field, true]));
        const orderBy = { [target.key]: "asc" };
        const take = Math.min(meta.maxItemsPerParent, limitPerParent ?? meta.maxItemsPerParent);
        const parents = await invokeFindMany(resolveModelDelegate(config.prisma, config.model, config.name), {
          where: mergeWhereConditions([...rootScope, { [keyName]: { in: parentIds } }]) ?? {},
          select: {
            [keyName]: true,
            [relation]: {
              where, take,
              orderBy: through ? { [through.target]: orderBy } : orderBy,
              select: through ? { [through.target]: { select } } : select,
            },
          },
        });
        sqlQueries += 1;
        for (const parent of parents) {
          const bucket = expandedByParentId[String(readRawId(parent))];
          const rows = parent[relation];
          if (!bucket || !Array.isArray(rows)) throw new TalvyError("INTERNAL_ERROR", `Invalid list "${relation}"`);
          bucket[name] = rows.slice(0, take).map((row: unknown) => {
            const item = through && isPlainRecord(row) ? row[through.target] : row;
            if (!isPlainRecord(item)) throw new TalvyError("INTERNAL_ERROR", `Invalid item in "${relation}"`);
            return extractExposedFields(item, fields);
          });
        }
      }

      const neededLocalKeys = new Set<string>();
      for (const { rel } of requestedRelations) {
        if (rel.localKey !== keyName) {
          neededLocalKeys.add(rel.localKey);
        }
      }

      const parentKeyLookup = new Map<string, Map<string, EntityId | null>>();
      if (neededLocalKeys.size > 0) {
        const fkSelect: Record<string, true> = { [keyName]: true };
        for (const localKey of neededLocalKeys) {
          fkSelect[localKey] = true;
          parentKeyLookup.set(localKey, new Map<string, EntityId | null>());
        }

        const fkConditions = [{ [keyName]: { in: [...parentIds] } }, ...rootScope];
        const baseDelegate = resolveModelDelegate(
          config.prisma,
          config.model,
          `entity "${config.name}"`,
        );
        const fkRows = await invokeFindMany(baseDelegate, {
          where: mergeWhereConditions(fkConditions) ?? {},
          select: fkSelect,
        });
        sqlQueries += 1;

        for (const row of fkRows) {
          const pkVal = row[keyName];
          if (typeof pkVal !== "string" && typeof pkVal !== "number") {
            continue;
          }
          const pkKey = String(pkVal);
          for (const localKey of neededLocalKeys) {
            const lkVal = row[localKey];
            const normalizedFk: EntityId | null =
              typeof lkVal === "string" || typeof lkVal === "number" ? lkVal : null;
            parentKeyLookup.get(localKey)?.set(pkKey, normalizedFk);
          }
        }
      }

      const getParentLookupKey = (
        rel: CompiledPrismaRelation,
        parentId: EntityId,
      ): EntityId | null => {
        if (rel.localKey === keyName) {
          return parentId;
        }
        return parentKeyLookup.get(rel.localKey)?.get(String(parentId)) ?? null;
      };

      for (const { rel, scope } of requestedRelations) {
        const lookupKeySet = new Set<EntityId>();
        for (const parentId of parentIds) {
          const lookupKey = getParentLookupKey(rel, parentId);
          if (lookupKey !== null) {
            lookupKeySet.add(lookupKey);
          }
        }

        const lookupKeys = [...lookupKeySet];
        if (lookupKeys.length === 0) {
          for (const parentId of parentIds) {
            const bucket = expandedByParentId[String(parentId)];
            if (bucket !== undefined) {
              bucket[rel.name] = rel.cardinality === "many" ? [] : null;
            }
          }
          continue;
        }

        const requestedRelExpose =
          relationFields !== undefined &&
          Object.prototype.hasOwnProperty.call(relationFields, rel.name) &&
          (relationFields[rel.name]?.length ?? 0) > 0
            ? relationFields[rel.name]
            : rel.expose;
        const effectiveExpose = requestedRelExpose ?? rel.expose;
        for (const colName of effectiveExpose) {
          if (!rel.expose.includes(colName)) {
            throw new TalvyError(
              "INVALID_INPUT",
              `Unknown field "${colName}" on relation "${rel.name}" of entity "${config.name}"`,
            );
          }
        }

        const relSelect: Record<string, true> = {};
        for (const colName of effectiveExpose) {
          relSelect[colName] = true;
        }
        relSelect[rel.targetKey] = true;

        const relConditions: PrismaWhereInput[] = [
          { [rel.targetKey]: { in: lookupKeys } },
          ...(scope !== undefined ? [scope] : []),
        ];

        const relDelegate = resolveModelDelegate(
          config.prisma,
          rel.model,
          `entity "${config.name}" relation "${rel.name}"`,
        );

        const effectiveLimit =
          rel.cardinality === "many"
            ? Math.min(limitPerParent ?? rel.maxItemsPerParent, rel.maxItemsPerParent)
            : 1;

        const batchTake =
          lookupKeys.length === 1
            ? effectiveLimit
            : Math.min(MAX_ROWS_IN_MEMORY, lookupKeys.length * effectiveLimit) + 1;

        const rawRows = await invokeFindMany(relDelegate, {
          where: mergeWhereConditions(relConditions) ?? {},
          select: relSelect,
          ...(rel.cardinality === "many" && rel.orderByField !== undefined
            ? { orderBy: { [rel.orderByField]: "asc" } }
            : {}),
          take: batchTake,
        });
        sqlQueries += 1;
        const batchTruncated = lookupKeys.length > 1 && rawRows.length >= batchTake;

        switch (rel.cardinality) {
          case "one": {
            const rowByTargetKey = new Map<string, Record<string, unknown>>();
            for (const rawRow of rawRows) {
              const fkVal = rawRow[rel.targetKey];
              if (typeof fkVal !== "string" && typeof fkVal !== "number") {
                continue;
              }
              const fkKey = String(fkVal);
              if (!rowByTargetKey.has(fkKey)) {
                rowByTargetKey.set(fkKey, extractExposedFields(rawRow, effectiveExpose));
              }
            }
            if (batchTruncated) {
              for (const lookupKey of lookupKeys) {
                const fkKey = String(lookupKey);
                if (rowByTargetKey.has(fkKey)) {
                  continue;
                }
                const perKeyConditions: PrismaWhereInput[] = [
                  { [rel.targetKey]: lookupKey },
                  ...(scope !== undefined ? [scope] : []),
                ];
                const singleRows = await invokeFindMany(relDelegate, {
                  where: mergeWhereConditions(perKeyConditions) ?? {},
                  select: relSelect,
                  take: 1,
                });
                sqlQueries += 1;
                const firstRow = singleRows[0];
                if (firstRow !== undefined) {
                  rowByTargetKey.set(fkKey, extractExposedFields(firstRow, effectiveExpose));
                }
              }
            }
            for (const parentId of parentIds) {
              const lookupKey = getParentLookupKey(rel, parentId);
              const bucket = expandedByParentId[String(parentId)];
              if (bucket !== undefined) {
                bucket[rel.name] =
                  lookupKey !== null
                    ? (rowByTargetKey.get(String(lookupKey)) ?? null)
                    : null;
              }
            }
            break;
          }
          case "many": {
            const rowsByTargetKey = new Map<string, Record<string, unknown>[]>();
            for (const rawRow of rawRows) {
              const fkVal = rawRow[rel.targetKey];
              if (typeof fkVal !== "string" && typeof fkVal !== "number") {
                continue;
              }
              const fkKey = String(fkVal);
              let list = rowsByTargetKey.get(fkKey);
              if (list === undefined) {
                list = [];
                rowsByTargetKey.set(fkKey, list);
              }
              if (list.length >= effectiveLimit) {
                continue;
              }
              list.push(extractExposedFields(rawRow, effectiveExpose));
            }
            if (batchTruncated) {
              for (const lookupKey of lookupKeys) {
                const fkKey = String(lookupKey);
                if ((rowsByTargetKey.get(fkKey)?.length ?? 0) >= effectiveLimit) {
                  continue;
                }
                const perKeyConditions: PrismaWhereInput[] = [
                  { [rel.targetKey]: lookupKey },
                  ...(scope !== undefined ? [scope] : []),
                ];
                const perKeyRows = await invokeFindMany(relDelegate, {
                  where: mergeWhereConditions(perKeyConditions) ?? {},
                  select: relSelect,
                  ...(rel.orderByField !== undefined
                    ? { orderBy: { [rel.orderByField]: "asc" } }
                    : {}),
                  take: effectiveLimit,
                });
                sqlQueries += 1;
                rowsByTargetKey.set(
                  fkKey,
                  perKeyRows.slice(0, effectiveLimit).map((row) => extractExposedFields(row, effectiveExpose)),
                );
              }
            }
            for (const parentId of parentIds) {
              const lookupKey = getParentLookupKey(rel, parentId);
              const bucket = expandedByParentId[String(parentId)];
              if (bucket !== undefined) {
                bucket[rel.name] =
                  lookupKey !== null
                    ? (rowsByTargetKey.get(String(lookupKey)) ?? [])
                    : [];
              }
            }
            break;
          }
          default: {
            const _exhaustive: never = rel.cardinality;
            return _exhaustive;
          }
        }
      }

      return {
        expandedByParentId,
        sqlQueries,
      };
    },

    async transaction<TResult>(
      fn: (tx: TTx) => Promise<TResult>,
      options?: EntityTransactionOptions,
    ) {
      const isolationLevel =
        options?.isolation === "serializable" ? "Serializable" : readRowIsolation(config.prisma);
      try {
        return await config.prisma.$transaction(
          async (tx) => fn(tx),
          isolationLevel !== undefined ? { isolationLevel } : undefined,
        );
      } catch (error) {
        if (isWriteConflict(error)) {
          throw new TalvyError("CONFLICT", "Another change got in the way, and nothing happened. Retry the operation.");
        }
        throw error;
      }
    },
  };

  const baseEntityDefinition = {
    name: config.name,
    schema: config.schema,
    expose: config.expose,
    ...(config.privateColumns ? { privateColumns: config.privateColumns } : {}),
    ...(config.key !== undefined ? { key: config.key } : {}),
    ...(config.computed !== undefined ? { computed: config.computed } : {}),
    ...(Object.keys(entityRelations).length > 0 ? { relations: entityRelations } : {}),
    adapter,
    ...(config.actions !== undefined ? { actions: config.actions } : {}),
    ...(config.maxRows !== undefined ? { maxRows: config.maxRows } : {}),
    ...(config.defaultLimit !== undefined ? { defaultLimit: config.defaultLimit } : {}),
    ...(config.defaultOrderBy !== undefined
      ? { defaultOrderBy: config.defaultOrderBy }
      : {}),
    ...(config.filters !== undefined ? { filters: config.filters } : {}),
    ...(config.description !== undefined ? { description: config.description } : {}),
    ...(config.optimization !== undefined ? { optimization: config.optimization } : {}),
    ...(config.compactPreview !== undefined
      ? { compactPreview: config.compactPreview }
      : {}),
  };

  if (config.access === "public") {
    const publicAuthorizeRead: never | undefined = config.authorizeRead;
    compiled = defineEntity<TShape, Record<string, unknown>, TCtx, TTx>({
      ...baseEntityDefinition,
      access: "public",
      ...(publicAuthorizeRead !== undefined ? { authorizeRead: publicAuthorizeRead } : {}),
    });
  } else {
    compiled = defineEntity<TShape, Record<string, unknown>, TCtx, TTx>({
      ...baseEntityDefinition,
      ...(config.access !== undefined ? { access: config.access } : {}),
      ...(config.authorizeRead !== undefined ? { authorizeRead: config.authorizeRead } : {}),
    });
  }

  return Object.assign(compiled, {
    [prismaTarget]: { client: config.prisma, model: config.model, containsMode, resolveScope: resolveRootScope },
  });
}
