import { z } from "zod";
import {
  TalvyError,
  defineAction,
  defineEntity,
  requireScope,
  resolvePage,
  type ActionDefinition,
  type CompiledEntity,
  type EntityAdapter,
  type EntityExpandResult,
  type EntityId,
  type FilterOperator,
  type OptimizationConfig,
  type OrderBySpec,
  type PageInfo,
  type RelationCardinality,
  type RelationExposeConfig,
  type TalvyContext,
} from "@talvy/core";
import { invokeAggregate, invokeCount, invokeFindMany, isPlainRecord } from "./invoke.js";
import type {
  PrismaClientLike,
  PrismaModelDelegate,
  PrismaOrderByInput,
  PrismaTransactionClientLike,
  PrismaWhereInput,
} from "./types.js";

const DEFAULT_MAX_ITEMS_PER_PARENT = 10;
const MAX_ITEMS_PER_PARENT_CAP = 100;

export type PrismaContainsMode = "insensitive" | "default";

export interface PrismaRelationConfig {
  readonly model: string | PrismaModelDelegate;
  readonly localKey: string;
  readonly targetKey?: string;
  readonly cardinality?: RelationCardinality;
  readonly lazy?: boolean;
  readonly maxItemsPerParent?: number;
  readonly orderByField?: string;
  readonly expose: readonly string[];
  /**
   * Row-level filter. It must return a `where` object for every caller. `undefined`, `null`, a field set to
   * `undefined` (Prisma ignores those) or a thrown error denies the read with `FORBIDDEN`. Return `{}` to allow
   * every row on purpose.
   */
  readonly scope?: (ctx: TalvyContext) => PrismaWhereInput | undefined;
}

export interface PrismaEntityConfig<
  TShape extends z.ZodRawShape,
  TCtx extends TalvyContext = TalvyContext,
  TTx extends PrismaTransactionClientLike = PrismaTransactionClientLike,
> {
  readonly name: string;
  readonly prisma: PrismaClientLike<TTx>;
  readonly model: string | PrismaModelDelegate;
  readonly schema: z.ZodObject<TShape>;
  readonly expose: readonly (keyof TShape & string)[];
  readonly key?: keyof TShape & string;
  readonly containsMode?: PrismaContainsMode;
  readonly relations?: Readonly<Record<string, PrismaRelationConfig>>;
  /**
   * Row-level filter. It must return a `where` object for every caller. `undefined`, `null`, a field set to
   * `undefined` (Prisma ignores those) or a thrown error denies the read with `FORBIDDEN`. Return `{}` to allow
   * every row on purpose.
   */
  readonly scope?: (ctx: TalvyContext) => PrismaWhereInput | undefined;
  readonly maxRows?: number;
  readonly defaultLimit?: number;
  readonly defaultOrderBy?: OrderBySpec;
  readonly filters?: Readonly<Record<string, readonly FilterOperator[]>>;
  readonly description?: string;
  readonly optimization?: OptimizationConfig;
  readonly compactPreview?: (
    row: Readonly<Record<string, unknown>>,
  ) => Readonly<Record<string, unknown>>;
  readonly authorizeRead?: (ctx: TCtx) => boolean | Promise<boolean>;
  readonly actions?: Readonly<
    Record<string, ActionDefinition<Record<string, unknown>, z.ZodRawShape, TCtx, TTx>>
  >;
}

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
  readonly resolveScope: (ctx: TalvyContext) => PrismaWhereInput | undefined;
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

/** Works for objects from other realms, where comparing prototypes does not. */
function isWhereObject(value: unknown): value is PrismaWhereInput {
  return Object.prototype.toString.call(value) === "[object Object]";
}

function findUndefinedField(value: unknown, path: string): string | undefined {
  if (value === undefined) {
    return path;
  }
  if (!Array.isArray(value) && !isWhereObject(value)) {
    return undefined;
  }
  for (const [key, entry] of Object.entries(value)) {
    const found = findUndefinedField(entry, path === "" ? key : `${path}.${key}`);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

function requirePrismaScope(owner: string, evaluate: () => unknown): PrismaWhereInput {
  return requireScope<PrismaWhereInput>({
    owner,
    allowAll: "{}",
    evaluate,
    check: (value) => {
      if (!isWhereObject(value)) {
        return { ok: false, reason: "a value that is not a Prisma where object" };
      }
      // Prisma drops undefined fields, so { tenantId: undefined } would match every tenant.
      const undefinedField = findUndefinedField(value, "");
      return undefinedField === undefined
        ? { ok: true, scope: value }
        : { ok: false, reason: `undefined for "${undefinedField}"` };
    },
  });
}

/** Separates relations Prisma may load inline from those that need their own scoped query, and checks each scope. */
function splitByScope(
  relations: readonly CompiledPrismaRelation[],
  ctx: TalvyContext,
): { readonly inline: readonly CompiledPrismaRelation[]; readonly scoped: readonly ScopedPrismaRelation[] } {
  const inline: CompiledPrismaRelation[] = [];
  const scoped: ScopedPrismaRelation[] = [];
  for (const rel of relations) {
    const scope = rel.resolveScope(ctx);
    if (scope === undefined) {
      inline.push(rel);
    } else {
      scoped.push({ rel, scope });
    }
  }
  return { inline, scoped };
}

function resolveModelDelegate(
  client: object,
  model: string | PrismaModelDelegate,
  label: string,
): PrismaModelDelegate {
  if (typeof model !== "string") {
    return model;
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
    case "gte":
      return { [field]: { gte: value } };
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
    default: {
      const _exhaustive: never = operator;
      return _exhaustive;
    }
  }
}

function buildBaseSelect(
  expose: readonly string[],
  activeInlineRelations: readonly CompiledPrismaRelation[],
): Record<string, unknown> {
  const select: Record<string, unknown> = {};
  for (const field of expose) {
    select[field] = true;
  }
  for (const rel of activeInlineRelations) {
    const relSelect: Record<string, true> = {};
    for (const relField of rel.expose) {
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
  relConfig: PrismaRelationConfig,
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
  const scopeFn = relConfig.scope;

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
    resolveScope: (ctx) =>
      scopeFn === undefined
        ? undefined
        : requirePrismaScope(`relation "${relName}" of entity "${entityName}"`, () => scopeFn(ctx)),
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
  def: Omit<ActionDefinition<Record<string, unknown>, TParams, TCtx, TTx>, "params"> & {
    readonly params: TParams;
  },
): ActionDefinition<Record<string, unknown>, z.ZodRawShape, TCtx, TTx> {
  return defineAction<TParams, Record<string, unknown>, TCtx, TTx>(def);
}

export function createPrismaEntity<
  TShape extends z.ZodRawShape,
  TCtx extends TalvyContext = TalvyContext,
  TTx extends PrismaTransactionClientLike = PrismaTransactionClientLike,
>(
  config: PrismaEntityConfig<TShape, TCtx, TTx>,
): CompiledEntity<Record<string, unknown>, TCtx, TTx> {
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
  const entityRelations: Record<string, RelationExposeConfig> = {};

  if (config.relations !== undefined) {
    for (const [relName, relConfig] of Object.entries(config.relations)) {
      resolveModelDelegate(
        config.prisma,
        relConfig.model,
        `entity "${config.name}" relation "${relName}"`,
      );
      const compiledRel = compileRelation(config.name, relName, relConfig);
      compiledRelations.push(compiledRel);
      relationByName.set(relName, compiledRel);
      entityRelations[relName] = {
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

  const scopeFn = config.scope;
  const resolveRootScope = (ctx: TalvyContext): readonly PrismaWhereInput[] =>
    scopeFn === undefined
      ? []
      : [requirePrismaScope(`entity "${config.name}"`, () => scopeFn(ctx))];

  const buildUnparsedRow = (
    rawRow: Readonly<Record<string, unknown>>,
    inlineRelations: readonly CompiledPrismaRelation[],
  ): Record<string, unknown> => {
    const hydrated = extractExposedFields(rawRow, config.expose);
    for (const rel of inlineRelations) {
      const relRaw = rawRow[rel.name];
      hydrated[rel.name] = isPlainRecord(relRaw)
        ? extractExposedFields(relRaw, rel.expose)
        : null;
    }
    return hydrated;
  };

  const hydrateScopedRelationsAndParse = async (args: {
    readonly client: object;
    readonly entity: CompiledEntity<Record<string, unknown>, TCtx, TTx>;
    readonly rawRows: readonly Readonly<Record<string, unknown>>[];
    readonly inlineRelations: readonly CompiledPrismaRelation[];
    readonly scopedRelations: readonly ScopedPrismaRelation[];
  }): Promise<{ readonly rows: Record<string, unknown>[]; readonly extraQueries: number }> => {
    const { client, entity, rawRows, inlineRelations, scopedRelations } = args;
    const drafts = rawRows.map((rawRow) => buildUnparsedRow(rawRow, inlineRelations));
    let extraQueries = 0;

    if (scopedRelations.length > 0 && rawRows.length > 0) {
      for (const { rel, scope } of scopedRelations) {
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
          );
          const relSelect: Record<string, true> = {};
          for (const f of rel.expose) {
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
                relRowByKey.set(tkStr, extractExposedFields(relRow, rel.expose));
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

    const parsedRows = drafts.map((draft) => entity.parseRow(draft));
    return { rows: parsedRows, extraQueries };
  };

  const adapter: EntityAdapter<Record<string, unknown>, TTx> = {
    async select({ ctx, filters, orderBy, limit, offset = 0, aggregate }) {
      const entity = requireCompiled();
      const delegate = resolveModelDelegate(
        config.prisma,
        config.model,
        `entity "${entity.name}"`,
      );
      const rootScope = resolveRootScope(ctx);
      const conditions: PrismaWhereInput[] = [...rootScope];
      const referencedRelations = new Set<string>();
      const literalContainsChecks: LiteralContainsCheck[] = [];

      for (const [paramName, rawValue] of Object.entries(filters)) {
        if (rawValue === undefined) {
          continue;
        }
        const rule = Object.prototype.hasOwnProperty.call(entity.filterRules, paramName)
          ? entity.filterRules[paramName]
          : undefined;
        if (rule === undefined) {
          throw new TalvyError(
            "INVALID_INPUT",
            `Unknown filter "${paramName}" for entity "${entity.name}"`,
          );
        }

        if (
          rule.operator === "contains" &&
          typeof rawValue === "string" &&
          (rawValue.includes("%") || rawValue.includes("_"))
        ) {
          literalContainsChecks.push({
            field:
              rule.relationName !== null
                ? rule.path.slice(rule.relationName.length + 1)
                : rule.path,
            relationName: rule.relationName,
            needle: rawValue,
          });
        }

        if (rule.relationName !== null) {
          referencedRelations.add(rule.relationName);
          const relFieldName = rule.path.slice(rule.relationName.length + 1);
          const relCond = buildFieldCondition(
            relFieldName,
            rule.operator,
            rawValue,
            containsMode,
          );
          const relScope = relationByName.get(rule.relationName)?.resolveScope(ctx);
          conditions.push({
            [rule.relationName]: {
              is: relScope === undefined ? relCond : { AND: [relScope, relCond] },
            },
          });
        } else {
          conditions.push(
            buildFieldCondition(rule.path, rule.operator, rawValue, containsMode),
          );
        }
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

      const activeRelations = compiledRelations.filter(
        (rel) =>
          rel.cardinality === "one" && (!rel.lazy || referencedRelations.has(rel.name)),
      );

      // Hydrate scoped to-one relations via batched scoped queries so cross-tenant rows never leak.
      const { inline: inlineRelations, scoped: scopedRelations } = splitByScope(activeRelations, ctx);

      const selectClause = buildBaseSelect(config.expose, inlineRelations);
      for (const { rel } of scopedRelations) {
        if (!config.expose.includes(rel.localKey)) {
          selectClause[rel.localKey] = true;
        }
      }

      const sortingOnScopedRelation =
        orderField !== undefined &&
        orderField.relationName !== null &&
        scopedRelations.some(({ rel }) => rel.name === orderField.relationName);

      const needsPostProcessing =
        sortingOnScopedRelation || literalContainsChecks.length > 0;

      let orderByClause: PrismaOrderByInput;
      if (sortingOnScopedRelation) {
        orderByClause = [{ [keyName]: "asc" }];
      } else {
        const primaryOrder: Readonly<Record<string, unknown>> =
          orderField !== undefined && orderField.relationName !== null
            ? {
                [orderField.relationName]: {
                  [orderBy.field.slice(orderField.relationName.length + 1)]:
                    orderBy.direction,
                },
              }
            : { [orderBy.field]: orderBy.direction };
        orderByClause =
          orderBy.field === keyName
            ? [primaryOrder]
            : [primaryOrder, { [keyName]: "asc" }];
      }

      const whereClause = mergeWhereConditions(conditions);
      const rawRows = await invokeFindMany(delegate, {
        ...(whereClause !== undefined ? { where: whereClause } : {}),
        select: selectClause,
        orderBy: orderByClause,
        ...(!needsPostProcessing
          ? { ...(offset > 0 ? { skip: offset } : {}), take: limit }
          : {}),
      });

      const hydratedResult = await hydrateScopedRelationsAndParse({
        client: config.prisma,
        entity,
        rawRows,
        inlineRelations,
        scopedRelations,
      });

      let sqlQueries = 1 + hydratedResult.extraQueries;
      let finalRows = hydratedResult.rows;

      if (literalContainsChecks.length > 0) {
        finalRows = finalRows.filter((row) =>
          matchesLiteralContains(row, literalContainsChecks),
        );
      }

      if (sortingOnScopedRelation && orderField !== undefined && orderField.relationName !== null) {
        const relName = orderField.relationName;
        const relField = orderBy.field.slice(relName.length + 1);
        finalRows = [...finalRows].sort((a, b) => {
          const aRel = a[relName];
          const bRel = b[relName];
          const aVal = isPlainRecord(aRel) ? aRel[relField] : null;
          const bVal = isPlainRecord(bRel) ? bRel[relField] : null;
          const cmp = compareSortValues(aVal, bVal, orderBy.direction);
          if (cmp !== 0) {
            return cmp;
          }
          return compareSortValues(a[keyName], b[keyName], "asc");
        });
      }

      let page: PageInfo;
      if (needsPostProcessing) {
        // Every matching row was read to filter or sort it here, so no count query is needed.
        const totalCount = finalRows.length;
        finalRows = finalRows.slice(offset, offset + limit);
        page = { offset, totalCount, hasMore: offset + finalRows.length < totalCount };
      } else {
        const resolved = await resolvePage({
          offset,
          limit,
          rowCount: finalRows.length,
          countMatching: () =>
            invokeCount(delegate, whereClause !== undefined ? { where: whereClause } : {}),
        });
        page = resolved.page;
        sqlQueries += resolved.countQueries;
      }

      const ids: EntityId[] = finalRows.map((row) => entity.getPrimaryId(row));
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

      if (
        aggFieldMeta !== undefined &&
        aggFieldMeta.relationName === null &&
        typeof Reflect.get(delegate, "aggregate") === "function"
      ) {
        const aggWhere = mergeWhereConditions([{ [keyName]: { in: [...ids] } }, ...rootScope]);
        const aggOpKey = `_${aggregate.kind}` as const;
        const aggResult = await invokeAggregate(delegate, {
          ...(aggWhere !== undefined ? { where: aggWhere } : {}),
          [aggOpKey]: { [aggregate.field]: true },
        });
        sqlQueries += 1;

        const bucket = aggResult[aggOpKey];
        const rawAgg = isPlainRecord(bucket) ? bucket[aggregate.field] : null;
        const parsed = parseNumericValue(rawAgg);
        return toResult(
          parsed !== null && aggregate.kind === "avg" ? roundAverage(parsed) : parsed,
        );
      }

      const values: number[] = [];
      for (const row of finalRows) {
        let candidate: unknown;
        if (aggFieldMeta !== undefined && aggFieldMeta.relationName !== null) {
          const relObj = row[aggFieldMeta.relationName];
          const relField = aggregate.field.slice(aggFieldMeta.relationName.length + 1);
          candidate = isPlainRecord(relObj) ? relObj[relField] : undefined;
        } else {
          candidate = row[aggregate.field];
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

    async loadByIds({ ctx, ids, tx }) {
      if (ids.length === 0) {
        return [];
      }

      const entity = requireCompiled();
      const client: object = tx ?? config.prisma;
      const delegate = resolveModelDelegate(
        client,
        config.model,
        `entity "${entity.name}"`,
      );

      const conditions = [{ [keyName]: { in: [...ids] } }, ...resolveRootScope(ctx)];
      const { inline: inlineEager, scoped: scopedEager } = splitByScope(eagerRelations, ctx);
      const selectClause = buildBaseSelect(config.expose, inlineEager);
      for (const { rel } of scopedEager) {
        if (!config.expose.includes(rel.localKey)) {
          selectClause[rel.localKey] = true;
        }
      }

      const rawRows = await invokeFindMany(delegate, {
        where: mergeWhereConditions(conditions) ?? {},
        select: selectClause,
      });

      const hydrated = await hydrateScopedRelationsAndParse({
        client,
        entity,
        rawRows,
        inlineRelations: inlineEager,
        scopedRelations: scopedEager,
      });

      return hydrated.rows;
    },

    async expand({ ctx, parentIds, relations, limitPerParent }): Promise<EntityExpandResult> {
      if (parentIds.length === 0) {
        return { expandedByParentId: {}, sqlQueries: 0 };
      }

      // Every scope is checked before the first query, including the entity's own when no base row has to be read.
      const rootScope = resolveRootScope(ctx);
      const requestedRelations = relations.map((relName) => {
        const rel = relationByName.get(relName);
        if (rel === undefined) {
          throw new TalvyError(
            "INVALID_INPUT",
            `Unknown relation "${relName}" for entity "${config.name}"`,
          );
        }
        return { rel, scope: rel.resolveScope(ctx) };
      });

      const expandedByParentId: Record<string, Record<string, unknown>> = {};
      for (const parentId of parentIds) {
        expandedByParentId[String(parentId)] = {};
      }

      let sqlQueries = 0;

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

        const relSelect: Record<string, true> = {};
        for (const colName of rel.expose) {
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

        const rawRows = await invokeFindMany(relDelegate, {
          where: mergeWhereConditions(relConditions) ?? {},
          select: relSelect,
          ...(rel.cardinality === "many" && rel.orderByField !== undefined
            ? { orderBy: { [rel.orderByField]: "asc" } }
            : {}),
        });
        sqlQueries += 1;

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
                rowByTargetKey.set(fkKey, extractExposedFields(rawRow, rel.expose));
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
            const effectiveLimit = Math.min(
              limitPerParent ?? rel.maxItemsPerParent,
              rel.maxItemsPerParent,
            );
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
              list.push(extractExposedFields(rawRow, rel.expose));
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

    async transaction<TResult>(fn: (tx: TTx) => Promise<TResult>) {
      return config.prisma.$transaction(async (tx) => fn(tx));
    },
  };

  compiled = defineEntity<TShape, Record<string, unknown>, TCtx, TTx>({
    name: config.name,
    schema: config.schema,
    expose: config.expose,
    ...(config.key !== undefined ? { key: config.key } : {}),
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
    ...(config.authorizeRead !== undefined ? { authorizeRead: config.authorizeRead } : {}),
  });

  return compiled;
}
