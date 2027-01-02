import type { z } from "zod";
import {
  authorizeRelationRead,
  defineEntity,
  resolveFilterConditions,
  type AnyActionDefinition,
  type CompiledEntity,
  type EntityAccess,
  type EntityAdapter,
  type EntityConfig,
  type EntityExpandResult,
  type EntitySelectResult,
  type EntityTransactionOptions,
  type ManyToManyConfig,
  type RelationExposeConfig,
  type RelationTarget,
  type OrderBySpec,
  type ParsedFilterCondition,
  type ScopeContextFor,
} from "./entity.js";
import { TalvyError } from "./errors.js";
import { hasSession } from "./http-security.js";
import {
  findUndefinedField,
  getScopeRequest,
  isPlainScopeObject,
  narrowScopeRequest,
  resolveScope,
  type ScopeQuestion,
  type ScopeRequest,
} from "./scope.js";
import type { AggregateSpec, EntityId, FilterOperator, TalvyContext } from "./types.js";

/** One condition of a request. Every condition must hold. */
export interface SourceCondition {
  /** A field of your rows, or `relation.field` for a field of an embedded relation. */
  readonly field: string;
  readonly operator: FilterOperator;
  readonly value: unknown;
}

/** The page of rows a request asks for. Computed fields arrive as the field of your rows that `mapFilter` names. */
export interface SourceQuery {
  readonly where: readonly SourceCondition[];
  readonly orderBy: OrderBySpec;
  readonly limit: number;
  readonly offset: number;
}

/** One page that your backend already filtered, sorted and cut. */
export type SourcePage = { readonly rows: readonly object[] } & (
  | { readonly totalCount: number; readonly hasMore?: boolean }
  | { readonly totalCount?: number; readonly hasMore: boolean }
);

export interface SourceReadInput<TScope, TCtx extends TalvyContext | null, TTx> {
  readonly ctx: TCtx;
  /** What `scope` returned for this caller. Your source must apply it, because Talvy cannot check that it did. */
  readonly scope: TScope;
  /** The handle of `runInTransaction`. Present only when an action reads inside a transaction. */
  readonly tx?: TTx;
}

export interface SourceByIdsInput<TScope, TCtx extends TalvyContext | null, TTx>
  extends SourceReadInput<TScope, TCtx, TTx> {
  readonly ids: readonly EntityId[];
}

export interface SourceExpandInput<TScope, TCtx extends TalvyContext | null> {
  readonly ctx: TCtx;
  readonly scope: TScope;
  readonly relation: string;
  readonly parentIds: readonly EntityId[];
  /** The most children one parent may get. Talvy drops the rest. */
  readonly limitPerParent: number;
}

type LoadByIds<TScope, TCtx extends TalvyContext | null, TTx> = (
  input: SourceByIdsInput<TScope, TCtx, TTx>,
) => Promise<readonly (object | null | undefined)[]>;

type SourceReads<TScope, TCtx extends TalvyContext | null, TTx> =
  | {
      /** Returns every row the caller may read. Talvy filters, sorts and pages them in memory. */
      readonly list: (input: SourceReadInput<TScope, TCtx, TTx>) => Promise<readonly object[]>;
      readonly query?: never;
      /** Loads rows by key. Without it, Talvy picks them from `list`. */
      readonly byIds?: LoadByIds<TScope, TCtx, TTx>;
    }
  | {
      /**
       * Receives the filters, order and page of a request.
       *
       * Return `{ rows, totalCount }` or `{ rows, hasMore }` when your backend applied all of them. Return an array
       * when it applied only some, or none. Talvy then filters, sorts and pages the array in memory, so it must hold
       * every match and not only one page.
       */
      readonly query: (
        input: SourceReadInput<TScope, TCtx, TTx> & SourceQuery,
      ) => Promise<readonly object[] | SourcePage>;
      readonly list?: never;
      /** Loads rows by key. Leave out a row, or return `null` for it, when the caller may not read it. */
      readonly byIds: LoadByIds<TScope, TCtx, TTx>;
    };

export type EntitySource<
  TScope = undefined,
  TCtx extends TalvyContext | null = TalvyContext,
  TTx = undefined,
> = SourceReads<TScope, TCtx, TTx> & {
  /**
   * Loads one lazy relation for several parents, as an object from parent id to its child or children. Return only
   * children that the caller may read.
   */
  readonly expand?: (
    input: SourceExpandInput<TScope, TCtx>,
  ) => Promise<Readonly<Record<string, unknown>>>;
  /**
   * Runs the checks and the `execute` of an action as one transaction, and passes them `tx`.
   *
   * Without it, every action has `execution: "external"`, because nothing undoes what your service did. Another write
   * can land between the checks and `execute`, so the service has to reject a write that no longer applies.
   */
  readonly runInTransaction?: <TResult>(
    run: (tx: TTx) => Promise<TResult>,
    options?: EntityTransactionOptions,
  ) => Promise<TResult>;
};

export interface SourceLink extends Readonly<Record<string, unknown>> {
  readonly sourceId: EntityId;
  readonly targetId: EntityId;
}

export interface SourceManyToManyConfig<
  TScope,
  TCtx extends TalvyContext,
  TTx,
  TRelAccess extends EntityAccess = "authenticated",
> extends ManyToManyConfig<
    RelationTarget<TCtx> & Pick<CompiledEntity<Record<string, unknown>, TCtx, TTx>, "adapter" | "getPrimaryId">
  > {
  readonly access?: TRelAccess;
  /** Return links for the requested parents. Talvy reads the target rows under their own scope. */
  readonly through: (
    input: SourceByIdsInput<TScope, ScopeContextFor<TCtx, TRelAccess>, TTx>,
  ) => Promise<readonly SourceLink[]>;
  readonly scope?: (ctx: ScopeContextFor<TCtx, TRelAccess>, link: SourceLink) => boolean;
}

export type AnySourceManyToManyConfig<TScope, TCtx extends TalvyContext, TTx> =
  | (SourceManyToManyConfig<TScope, TCtx, TTx, "authenticated"> & {
      readonly access?: "authenticated";
    })
  | (SourceManyToManyConfig<TScope, TCtx, TTx, "public"> & {
      readonly access: "public";
    });

export interface SourceEntityConfig<
  TShape extends z.ZodRawShape,
  TScope = undefined,
  TCtx extends TalvyContext = TalvyContext,
  TTx = undefined,
  TAccess extends EntityAccess = "authenticated",
> extends Omit<EntityConfig<TShape, Record<string, unknown>, TCtx, TTx, TAccess>, "adapter" | "relations"> {
  readonly access?: TAccess;
  readonly relations?: Readonly<
    Record<string, RelationExposeConfig | AnySourceManyToManyConfig<TScope, TCtx, TTx>>
  >;
  /**
   * Row-level scope, sync or async, in any form your source understands. Each read of the source receives it.
   *
   * It must return a scope for every caller. `undefined`, `null`, a boolean, an object with a field set to `undefined`,
   * a thrown error or a rejected promise denies the read with `FORBIDDEN` before the source runs. Declare it before
   * `source`, so TypeScript knows the type of `scope` there.
   *
   * One query, tool call, action or approval asks it once, however many reads that takes. `request.once(lookup)` shares
   * a remote lookup with the other scopes of the same call.
   */

  readonly scope?: ScopeQuestion<TScope | undefined, ScopeContextFor<TCtx, TAccess>>;
  readonly source: EntitySource<TScope, ScopeContextFor<TCtx, TAccess>, TTx>;
}

type SourceRow = Readonly<Record<string, unknown>>;

type SourceActions<TCtx extends TalvyContext, TTx> = Readonly<
  Record<string, AnyActionDefinition<Record<string, unknown>, z.ZodRawShape, TCtx, TTx>>
>;

interface LoadedRow {
  /** The exposed fields, checked against the schema. */
  readonly row: SourceRow;
  /** The same row in the terms of a `SourceQuery`: its fields plus the source fields of computed ones. */
  readonly comparable: SourceRow;
}

type Comparable = string | number | bigint | boolean;

const ISO_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

function parseIsoTimestamp(value: string): number | null {
  if (!ISO_TIMESTAMP_PATTERN.test(value)) {
    return null;
  }
  const ts = Date.parse(value);
  return Number.isFinite(ts) ? ts : null;
}

function toComparable(value: unknown): Comparable | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? time : null;
  }
  switch (typeof value) {
    case "string":
    case "number":
    case "bigint":
    case "boolean":
      return value;
    default:
      return String(value);
  }
}

function alignComparablePair(
  rawLeft: unknown,
  rawRight: unknown,
  foldCase = false,
): readonly [Comparable, Comparable] | null {
  if (rawLeft === undefined || rawLeft === null || rawRight === undefined || rawRight === null) {
    return null;
  }
  if (rawLeft instanceof Date && rawRight instanceof Date) {
    const a = rawLeft.getTime();
    const b = rawRight.getTime();
    return Number.isFinite(a) && Number.isFinite(b) ? [a, b] : null;
  }
  if (rawLeft instanceof Date && typeof rawRight === "string") {
    const a = rawLeft.getTime();
    const b = parseIsoTimestamp(rawRight);
    return Number.isFinite(a) && b !== null ? [a, b] : null;
  }
  if (typeof rawLeft === "string" && rawRight instanceof Date) {
    const a = parseIsoTimestamp(rawLeft);
    const b = rawRight.getTime();
    return a !== null && Number.isFinite(b) ? [a, b] : null;
  }
  const normalize = (raw: unknown): Comparable | null => {
    const comparable = toComparable(raw);
    return foldCase && typeof comparable === "string" ? comparable.toLowerCase() : comparable;
  };
  const a = normalize(rawLeft);
  const b = normalize(rawRight);
  if (a === null || b === null) {
    return null;
  }
  return [a, b];
}

function readPath(row: SourceRow, path: string): unknown {
  if (Object.prototype.hasOwnProperty.call(row, path)) {
    return row[path];
  }
  const dot = path.indexOf(".");
  const relation = dot > 0 ? row[path.slice(0, dot)] : undefined;
  return typeof relation === "object" && relation !== null
    ? Reflect.get(relation, path.slice(dot + 1))
    : undefined;
}

function satisfies(row: SourceRow, { field, operator, value }: SourceCondition, foldCase = false): boolean {
  const actualRaw = readPath(row, field);
  if (operator === "isNull") {
    return (actualRaw === undefined || actualRaw === null) === (value === true);
  }
  if (actualRaw === undefined || actualRaw === null) {
    return false;
  }
  if (operator === "in") {
    return (
      Array.isArray(value) &&
      value.some((item) => {
        const pair = alignComparablePair(actualRaw, item, foldCase);
        return pair !== null && pair[0] === pair[1];
      })
    );
  }
  if (operator === "contains") {
    const actualText =
      actualRaw instanceof Date
        ? (Number.isFinite(actualRaw.getTime()) ? actualRaw.toISOString() : null)
        : toComparable(actualRaw);
    const expectedText =
      value instanceof Date
        ? (Number.isFinite(value.getTime()) ? value.toISOString() : null)
        : toComparable(value);
    if (actualText === null || expectedText === null) {
      return false;
    }
    return String(actualText).toLowerCase().includes(String(expectedText).toLowerCase());
  }
  const pair = alignComparablePair(actualRaw, value, foldCase);
  if (pair === null) {
    return false;
  }
  const [actual, expected] = pair;
  switch (operator) {
    case "eq":
      return actual === expected;
    case "gt":
      return actual > expected;
    case "gte":
      return actual >= expected;
    case "lt":
      return actual < expected;
    case "lte":
      return actual <= expected;
    default: {
      const _exhaustive: never = operator;
      return _exhaustive;
    }
  }
}

/** Rows without a value go last in both directions. */
function compareBy(field: string, direction: OrderBySpec["direction"]) {
  return (left: LoadedRow, right: LoadedRow): number => {
    const rawA = readPath(left.comparable, field);
    const rawB = readPath(right.comparable, field);
    const aNull = rawA === undefined || rawA === null;
    const bNull = rawB === undefined || rawB === null;
    if (aNull || bNull) {
      return Number(aNull) - Number(bNull);
    }
    const pair = alignComparablePair(rawA, rawB);
    if (pair === null) {
      return 0;
    }
    const [a, b] = pair;
    const ascending = Number(a > b) - Number(a < b);
    return direction === "desc" ? -ascending : ascending;
  };
}

function aggregateRows(rows: readonly SourceRow[], aggregate: AggregateSpec): number | null {
  if (aggregate.kind === "count") {
    return rows.length;
  }
  const values = rows
    .map((row) => readPath(row, aggregate.field))
    .filter((value): value is number => typeof value === "number");
  if (values.length === 0) {
    return null;
  }
  const sum = values.reduce((total, value) => total + value, 0);
  switch (aggregate.kind) {
    case "sum":
      return sum;
    case "avg":
      return Math.round((sum / values.length) * 100) / 100;
    case "min":
      return values.reduce((least, value) => Math.min(least, value));
    case "max":
      return values.reduce((most, value) => Math.max(most, value));
    default: {
      const _exhaustive: never = aggregate;
      return _exhaustive;
    }
  }
}

function toLoadByIds<TScope, TCtx extends TalvyContext | null, TTx>(
  source: SourceReads<TScope, TCtx, TTx>,
): LoadByIds<TScope, TCtx, TTx> {
  return source.query !== undefined ? source.byIds : (source.byIds ?? source.list);
}

/** Without a transaction an error undoes nothing, so an action must not report one as if nothing had happened. */
function toExternalActions<TCtx extends TalvyContext, TTx>(
  entityName: string,
  actions: SourceActions<TCtx, TTx>,
): SourceActions<TCtx, TTx> {
  return Object.fromEntries(
    Object.entries(actions).map(([actionName, action]): [
      string,
      AnyActionDefinition<Record<string, unknown>, z.ZodRawShape, TCtx, TTx>,
    ] => {
      if (action.execution === "external") {
        return [actionName, action];
      }
      if (action.execution === "transaction") {
        throw new TalvyError(
          "INVALID_ENTITY",
          `Action "${actionName}" of entity "${entityName}" needs a transaction, and its source has no "runInTransaction"`,
        );
      }
      if (action.access === "public") {
        const { execution: _exec, execute, ...rules } = action;
        return [
          actionName,
          {
            ...rules,
            access: "public",
            execution: "external",
            // Without runInTransaction TTx is undefined, and actions receive exactly that.
            execute: (input) => execute({ ...input, tx: undefined as TTx }),
          },
        ];
      }
      const { execution: _exec, execute, ...rules } = action;
      return [
        actionName,
        {
          ...rules,
          execution: "external",
          // Without runInTransaction TTx is undefined, and actions receive exactly that.
          execute: (input) => execute({ ...input, tx: undefined as TTx }),
        },
      ];
    }),
  );
}

function isSourcePage(answer: readonly object[] | SourcePage): answer is SourcePage {
  return typeof answer === "object" && answer !== null && "rows" in answer;
}

function toSourceCondition(condition: ParsedFilterCondition): SourceCondition {
  const { path, operator, value, sourceColumn, sourceValue } = condition;
  return sourceColumn === undefined
    ? { field: path, operator, value }
    : { field: sourceColumn, operator, value: sourceValue };
}

/**
 * Defines an entity over a REST, tRPC or GraphQL client or a domain service, without a database adapter.
 *
 * The source reads rows and Talvy does the rest. Only the fields in `expose`, `computed` and `relations` leave a row.
 */
export function createSourceEntity<
  TShape extends z.ZodRawShape,
  TScope = undefined,
  TCtx extends TalvyContext = TalvyContext,
  TTx = undefined,
>(
  config: SourceEntityConfig<TShape, TScope, TCtx, TTx, "public"> & { readonly access: "public" },
): CompiledEntity<Record<string, unknown>, TCtx, TTx>;
export function createSourceEntity<
  TShape extends z.ZodRawShape,
  TScope = undefined,
  TCtx extends TalvyContext = TalvyContext,
  TTx = undefined,
>(
  config: SourceEntityConfig<TShape, TScope, TCtx, TTx, "authenticated"> & {
    readonly access?: "authenticated";
  },
): CompiledEntity<Record<string, unknown>, TCtx, TTx>;
export function createSourceEntity<
  TShape extends z.ZodRawShape,
  TScope = undefined,
  TCtx extends TalvyContext = TalvyContext,
  TTx = undefined,
>(
  config:
    | (SourceEntityConfig<TShape, TScope, TCtx, TTx, "public"> & { readonly access: "public" })
    | (SourceEntityConfig<TShape, TScope, TCtx, TTx, "authenticated"> & {
        readonly access?: "authenticated";
      }),
): CompiledEntity<Record<string, unknown>, TCtx, TTx> {
  const { name } = config;
  const isPublic = config.access === "public";
  const evaluateScope: ScopeQuestion<TScope | undefined, TCtx | null> | undefined =
    config.scope === undefined
      ? undefined
      : isPublic
        ? config.scope
        : (ctx, request) => {
            if (!hasSession(ctx)) {
              throw new TalvyError("UNAUTHORIZED", "Authentication required");
            }
            return config.scope!(ctx, narrowScopeRequest(request, ctx));
          };

  const rawSource = config.source;
  // The types already rule these out. JavaScript callers get the reason at startup instead of at the first read.
  if ((rawSource.list === undefined) === (rawSource.query === undefined)) {
    throw new TalvyError("INVALID_ENTITY", `The source of entity "${name}" needs either "list" or "query"`);
  }
  if (rawSource.query !== undefined && rawSource.byIds === undefined) {
    throw new TalvyError("INVALID_ENTITY", `The source of entity "${name}" has "query", so it also needs "byIds"`);
  }

  const requireSourceCtx = (ctx: TCtx | null): TCtx => {
    if (!hasSession(ctx)) {
      throw new TalvyError("UNAUTHORIZED", "Authentication required");
    }
    return ctx;
  };

  const source: EntitySource<TScope, TCtx | null, TTx> = isPublic
    ? config.source
    : (() => {
        const authSource = config.source;
        const shared = {
          ...(authSource.expand !== undefined
            ? {
                expand: (input: SourceExpandInput<TScope, TCtx | null>) =>
                  authSource.expand!({ ...input, ctx: requireSourceCtx(input.ctx) }),
              }
            : {}),
          ...(authSource.runInTransaction !== undefined
            ? { runInTransaction: authSource.runInTransaction }
            : {}),
        };
        if (authSource.query !== undefined) {
          return {
            ...shared,
            query: (input: SourceReadInput<TScope, TCtx | null, TTx> & SourceQuery) =>
              authSource.query({ ...input, ctx: requireSourceCtx(input.ctx) }),
            byIds: (input: SourceByIdsInput<TScope, TCtx | null, TTx>) =>
              authSource.byIds({ ...input, ctx: requireSourceCtx(input.ctx) }),
          };
        }
        return {
          ...shared,
          list: (input: SourceReadInput<TScope, TCtx | null, TTx>) =>
            authSource.list({ ...input, ctx: requireSourceCtx(input.ctx) }),
          ...(authSource.byIds !== undefined
            ? {
                byIds: (input: SourceByIdsInput<TScope, TCtx | null, TTx>) =>
                  authSource.byIds!({ ...input, ctx: requireSourceCtx(input.ctx) }),
              }
            : {}),
        };
      })();

  const invalidRows = (problem: string): TalvyError =>
    new TalvyError("INVALID_ENTITY", `The source of entity "${name}" returned ${problem}`, {
      hint: "Return an array with every match, and Talvy filters, sorts and pages it. Return { rows, totalCount } or { rows, hasMore } only when your backend applied where, orderBy, limit and offset.",
    });

  const resolveSourceScope = async (request: ScopeRequest<TCtx | null>): Promise<TScope> => {
    if (evaluateScope === undefined) {
      // Without a scope option TScope is undefined, and the source receives exactly that.
      return undefined as TScope;
    }
    return resolveScope<TScope>({
      owner: `entity "${name}"`,
      allowAll: "{}, or another value that your source reads as every row",
      evaluate: () => request.once(evaluateScope),
      check: (value) => {
        if (typeof value === "boolean") {
          return { ok: false, reason: "a boolean, which does not say which rows to read" };
        }
        const undefinedField = isPlainScopeObject(value) ? findUndefinedField(value) : undefined;
        return undefinedField === undefined
          ? { ok: true, scope: value as TScope }
          : { ok: false, reason: `undefined for "${undefinedField}"` };
      },
    });
  };

  const toReadInput = async (
    request: ScopeRequest<TCtx | null>,
    tx: TTx | undefined,
  ): Promise<SourceReadInput<TScope, TCtx | null, TTx>> => ({
    ctx: request.ctx,
    scope: await resolveSourceScope(request),
    ...(tx !== undefined ? { tx } : {}),
  });

  const loadByIds = toLoadByIds(source);
  const computed = Object.entries(config.computed ?? {});
  const collections = new Map<string, AnySourceManyToManyConfig<TScope, TCtx, TTx>>();
  for (const [relation, definition] of Object.entries(config.relations ?? {})) {
    if (definition.kind === "manyToMany") collections.set(relation, definition);
  }
  const embeddedRelations = Object.entries(config.relations ?? {})
    .filter(([, relation]) => relation.kind !== "manyToMany" && relation.lazy !== true)
    .map(([relation]) => relation);
  const exposedNames: readonly string[] = [...config.expose, ...embeddedRelations];
  const sourceNames = computed.flatMap(([, { from, mapFilter }]) =>
    mapFilter === undefined ? from : [...from, mapFilter.column],
  );

  const loadCollection = async (
    relation: AnySourceManyToManyConfig<TScope, TCtx, TTx>,
    ids: readonly EntityId[],
    request: ScopeRequest<TCtx | null>,
    tx?: TTx,
  ) => {
    const { target } = relation;
    if (relation.access !== "public" && !hasSession(request.ctx)) {
      throw new TalvyError("UNAUTHORIZED", "Authentication required");
    }
    await authorizeRelationRead(target, request);
    const byParent = new Map<EntityId, SourceRow[]>();
    if (!ids.length) return byParent;
    const parents = new Set(ids);
    const readInput = await toReadInput(request, tx);
    const links =
      relation.access === "public"
        ? await relation.through({ ...readInput, ids })
        : await relation.through({ ...readInput, ctx: requireSourceCtx(readInput.ctx), ids });
    const children = new Map<EntityId, Set<EntityId>>();
    const targetIds = new Set<EntityId>();
    for (const link of links) {
      if (!parents.has(link.sourceId)) continue;
      if (relation.scope !== undefined) {
        const linkAllowed =
          relation.access === "public"
            ? relation.scope(request.ctx, link) === true
            : hasSession(request.ctx) && relation.scope(request.ctx, link) === true;
        if (!linkAllowed) continue;
      }
      const linked = children.get(link.sourceId) ?? new Set<EntityId>();
      linked.add(link.targetId);
      children.set(link.sourceId, linked);
      targetIds.add(link.targetId);
    }
    if (!targetIds.size) return byParent;
    const rows = await target.adapter.loadByIds({
      ctx: request.ctx, request, ids: [...targetIds], ...(tx !== undefined ? { tx } : {}),
    });
    const byId = new Map(rows.map((row) => [target.getPrimaryId(row), row]));
    for (const [parent, linked] of children) {
      const visible: SourceRow[] = [];
      for (const id of linked) {
        const row = byId.get(id);
        if (row) visible.push(row);
      }
      byParent.set(parent, visible);
    }
    return byParent;
  };

  const loadRow = (raw: object): LoadedRow => {
    const fields: Record<string, unknown> = {};
    for (const field of [...exposedNames, ...sourceNames]) {
      const value: unknown = Reflect.get(raw, field);
      if (value !== undefined) {
        fields[field] = value;
      }
    }
    const computedValues = computed.map(([field, { compute }]) => [field, compute(fields)] as const);
    const row = entity.parseRow({ ...fields, ...Object.fromEntries(computedValues) });
    // A schema may convert a field, as z.coerce does, and filter values have the converted type.
    const converted = exposedNames.map((field) => [field, row[field]] as const);
    return { row, comparable: { ...fields, ...Object.fromEntries(converted) } };
  };

  const loadRows = (raw: unknown): readonly LoadedRow[] => {
    if (!Array.isArray(raw)) {
      throw invalidRows("something that is not an array of rows");
    }
    return raw.map((row: unknown) => {
      if (typeof row !== "object" || row === null) {
        throw invalidRows("a row that is not an object");
      }
      return loadRow(row);
    });
  };

  const isOnDemand = (field: string): boolean =>
    entity.lazyRelationNames.some((relation) => field.startsWith(`${relation}.`));

  const applyQuery = (rows: readonly LoadedRow[], { where, orderBy, limit, offset }: SourceQuery) => {
    const missing = [orderBy.field, ...where.map(({ field }) => field)].find(isOnDemand);
    if (missing !== undefined) {
      throw new TalvyError(
        "INVALID_INPUT",
        `Entity "${name}" cannot filter or sort by "${missing}", because it loads that relation on demand`,
      );
    }
    const matching = rows
      .filter((row) => where.every((condition) => satisfies(row.comparable, condition)))
      // The key breaks ties, so a row cannot appear on two pages when the source returns its rows in another order.
      .sort((a, b) => compareBy(orderBy.field, orderBy.direction)(a, b) || compareBy(entity.key, "asc")(a, b));
    const rowsOfPage = matching.slice(offset, offset + limit);
    return {
      rows: rowsOfPage,
      totalCount: matching.length,
      hasMore: offset + rowsOfPage.length < matching.length,
    };
  };

  /** A backend that ignores a filter it does not know would make an action write to a row nobody asked for. */
  const checkPage = (page: SourcePage, { where, limit }: SourceQuery) => {
    if (page.totalCount === undefined && page.hasMore === undefined) {
      throw invalidRows('a page without "totalCount" or "hasMore"');
    }
    if (
      page.totalCount !== undefined &&
      (typeof page.totalCount !== "number" ||
        !Number.isSafeInteger(page.totalCount) ||
        page.totalCount < 0)
    ) {
      throw invalidRows('a page with an invalid "totalCount"');
    }
    if (page.hasMore !== undefined && typeof page.hasMore !== "boolean") {
      throw invalidRows('a page with an invalid "hasMore"');
    }
    const rows = loadRows(page.rows);
    if (rows.length > limit) {
      throw invalidRows(`${rows.length} rows for a page of ${limit}`);
    }
    for (const condition of where) {
      // Backends disagree on what text contains, and many compare text without case.
      const canCheck = condition.operator !== "contains" && !isOnDemand(condition.field);
      if (canCheck && !rows.every((row) => satisfies(row.comparable, condition, true))) {
        throw invalidRows(`a row that does not match the filter on "${condition.field}"`);
      }
    }
    return {
      rows,
      ...(page.totalCount !== undefined ? { totalCount: page.totalCount } : {}),
      ...(page.hasMore !== undefined ? { hasMore: page.hasMore } : {}),
    };
  };

  const toSourceOrder = ({ field, direction }: OrderBySpec): OrderBySpec => {
    const mapFilter = config.computed?.[field]?.mapFilter;
    if (mapFilter === undefined) {
      return { field, direction };
    }
    const flipped = direction === "asc" ? "desc" : "asc";
    return { field: mapFilter.column, direction: mapFilter.ascending === false ? flipped : direction };
  };

  const assertSourceRelationPublic = (relName: string, request: ScopeRequest<TCtx | null>): void => {
    if (hasSession(request.ctx)) {
      return;
    }
    const meta = Object.prototype.hasOwnProperty.call(entity.relationMeta, relName)
      ? entity.relationMeta[relName]
      : undefined;
    if (meta === undefined) {
      return;
    }
    if (
      meta.access !== "public" ||
      (meta.manyToMany === true &&
        (meta.targetAccess !== "public" || meta.targetAuthorizeRead !== undefined))
    ) {
      throw new TalvyError("UNAUTHORIZED", "Authentication required");
    }
  };

  const assertSourcePathPublic = (path: string, request: ScopeRequest<TCtx | null>): void => {
    const dot = path.indexOf(".");
    if (dot > 0) {
      assertSourceRelationPublic(path.slice(0, dot), request);
    }
  };

  const adapter: EntityAdapter<Record<string, unknown>, TTx, TCtx | null> = {
      async select(input): Promise<EntitySelectResult<Record<string, unknown>>> {
        const { filters, conditions, limit, offset = 0, aggregate, tx } = input;
        const request = getScopeRequest(input);
        const resolvedConditions = resolveFilterConditions(entity, filters, conditions);
        if (!hasSession(request.ctx)) {
          for (const condition of resolvedConditions) {
            if (condition.relationName !== null) {
              assertSourceRelationPublic(condition.relationName, request);
            } else {
              assertSourcePathPublic(condition.path, request);
            }
          }
          assertSourcePathPublic(input.orderBy.field, request);
          if (input.groupBy !== undefined) {
            for (const path of input.groupBy) {
              assertSourcePathPublic(path, request);
            }
          }
          if (aggregate.kind !== "count") {
            assertSourcePathPublic(aggregate.field, request);
          }
          if (input.fields !== undefined) {
            for (const path of input.fields) {
              assertSourcePathPublic(path, request);
            }
          }
        }
        const collectionFilters = new Map<AnySourceManyToManyConfig<TScope, TCtx, TTx>, SourceCondition[]>();
        const where: SourceCondition[] = [];
        for (const condition of resolvedConditions) {
          const relation = condition.relationName && collections.get(condition.relationName);
          if (!relation) {
            where.push(toSourceCondition(condition));
            continue;
          }
          const predicates = collectionFilters.get(relation) ?? [];
          predicates.push({ field: condition.column, operator: condition.operator, value: condition.value });
          collectionFilters.set(relation, predicates);
        }
        for (const relation of collectionFilters.keys()) {
          if (relation.access !== "public" && !hasSession(request.ctx)) {
            throw new TalvyError("UNAUTHORIZED", "Authentication required");
          }
          await authorizeRelationRead(relation.target, request);
        }
        const query: SourceQuery = {
          where,
          orderBy: toSourceOrder(input.groupBy ? entity.defaultOrderBy : input.orderBy),
          limit,
          offset,
        };
        const sourceQuery: SourceQuery = input.groupBy
          ? {
              where,
              orderBy: toSourceOrder(entity.defaultOrderBy),
              limit: Number.MAX_SAFE_INTEGER,
              offset: 0,
            }
          : query;
        const readInput = await toReadInput(request, tx);
        const answer =
          source.query !== undefined
            ? await source.query({ ...readInput, ...sourceQuery })
            : await source.list(readInput);
        if (isSourcePage(answer) && collectionFilters.size) {
          throw new TalvyError("INVALID_INPUT", "Many-to-many filtering requires a complete source array");
        }
        let candidates = isSourcePage(answer) ? [] : loadRows(answer);
        for (const [relation, predicates] of collectionFilters) {
          const ids = candidates.map(({ row }) => entity.getPrimaryId(row));
          const visible = await loadCollection(relation, ids, request, tx);
          candidates = candidates.filter(({ row }) => visible.get(entity.getPrimaryId(row))
            ?.some((target) => predicates.every((condition) => satisfies(target, condition))));
        }
        if (input.groupBy) {
          const { groupBy, orderBy } = input;
          if (isSourcePage(answer) || groupBy.some(isOnDemand) ||
              (aggregate.kind !== "count" && isOnDemand(aggregate.field))) {
            throw new TalvyError("INVALID_INPUT", "Grouping requires a complete source array and loaded fields");
          }
          const matches = applyQuery(candidates, { ...sourceQuery, offset: 0, limit: candidates.length });
          const groups = new Map<string, { keys: SourceRow; members: SourceRow[] }>();
          for (const { row } of matches.rows) {
            const keys = Object.fromEntries(groupBy.map((path) => [path, readPath(row, path) ?? null]));
            const key = JSON.stringify(keys);
            const group = groups.get(key) ?? { keys, members: [] };
            group.members.push(row);
            groups.set(key, group);
          }
          const grouped = Array.from(groups.values(), ({ keys, members }) => {
            const row = {
              ...keys, count: members.length,
              ...(aggregate.kind === "count" ? {} : {
                [aggregate.kind + "_" + aggregate.field]: aggregateRows(members, aggregate),
              }),
            };
            return { row, comparable: row };
          });
          const sorts = [compareBy(orderBy.field, orderBy.direction), ...groupBy.map((path) => compareBy(path, "asc"))];
          grouped.sort((a, b) => sorts.reduce((result, compare) => result || compare(a, b), 0));
          return {
            grouped: true, rows: grouped.slice(offset, offset + limit).map(({ row }) => row),
            ids: [], total: null, offset, totalCount: groups.size, sqlQueries: 0,
          };
        }
        const page = isSourcePage(answer) ? checkPage(answer, query) : applyQuery(candidates, query);

        const rows = page.rows.map(({ row }) => ({ ...row }));
        return {
          ...page,
          rows,
          ids: rows.map((row) => entity.getPrimaryId(row)),
          total: aggregateRows(rows, aggregate),
          sqlQueries: 0,
          offset,
        };
      },

      async loadByIds({ ids, tx, ...call }) {
        const found: unknown = await loadByIds({ ...(await toReadInput(getScopeRequest(call), tx)), ids });
        const wanted = new Set(ids);
        return loadRows(Array.isArray(found) ? found.filter((row) => row !== null && row !== undefined) : found)
          .map(({ row }) => ({ ...row }))
          .filter((row) => wanted.has(entity.getPrimaryId(row)));
      },

      async transaction(run, options) {
        return source.runInTransaction !== undefined
          ? source.runInTransaction(run, options)
          : // Without runInTransaction TTx is undefined, and actions receive exactly that.
            run(undefined as TTx);
      },

      async expand({ parentIds, relations, limitPerParent, ...call }): Promise<EntityExpandResult> {
        const loadRelation = source.expand;
        const request = getScopeRequest(call);
        if (!hasSession(request.ctx)) {
          for (const relation of relations) {
            assertSourceRelationPublic(relation, request);
          }
        }
        for (const relation of relations) {
          const collection = collections.get(relation);
          if (collection !== undefined) {
            await authorizeRelationRead(collection.target, request);
          }
        }
        const scope = await resolveSourceScope(request);
        const loaded = await Promise.all(
          relations.map(async (relation) => {
            const most = entity.relationMeta[relation]?.maxItemsPerParent ?? 1;
            const limit = Math.min(limitPerParent ?? most, most);
            const collection = collections.get(relation);
            if (collection) {
              const visible = await loadCollection(collection, parentIds, request);
              const expose = collection.expose ?? collection.target.expose;
              const byParent = Object.fromEntries(parentIds.map((id) => [
                id, (visible.get(id) ?? []).slice(0, limit).map((row) =>
                  Object.fromEntries(expose.map((key) => [key, row[key]]))),
              ]));
              return { relation, byParent };
            }
            if (!loadRelation) {
              throw new TalvyError("INVALID_ENTITY", `The source of entity "${name}" has no "expand"`);
            }
            const byParent = await loadRelation({
              ctx: call.ctx,
              scope,
              relation,
              parentIds,
              limitPerParent: limit,
            });
            return { relation, byParent };
          }),
        );
        const expandedByParentId: Record<string, Record<string, unknown>> = {};
        for (const parentId of parentIds.map(String)) {
          const children: Record<string, unknown> = {};
          for (const { relation, byParent } of loaded) {
            if (Object.prototype.hasOwnProperty.call(byParent, parentId)) {
              children[relation] = byParent[parentId];
            }
          }
          expandedByParentId[parentId] = children;
        }
        return { expandedByParentId, sqlQueries: 0 };
      },
  };

  const actionsOption =
    config.actions !== undefined && source.runInTransaction === undefined
      ? { actions: toExternalActions(name, config.actions) }
      : {};

  let entity: CompiledEntity<Record<string, unknown>, TCtx, TTx>;
  if (config.access === "public") {
    const { scope: _scope, source: _source, ...publicConfig } = config;
    entity = defineEntity<TShape, Record<string, unknown>, TCtx, TTx>({
      ...publicConfig,
      access: "public",
      ...actionsOption,
      adapter,
    });
  } else {
    const { scope: _scope, source: _source, ...authConfig } = config;
    entity = defineEntity<TShape, Record<string, unknown>, TCtx, TTx>({
      ...authConfig,
      ...actionsOption,
      adapter,
    });
  }

  if (entity.lazyRelationNames.some((name) => !collections.has(name)) && source.expand === undefined) {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Entity "${name}" has lazy relations (${entity.lazyRelationNames.join(", ")}), so its source needs "expand"`,
    );
  }
  return entity;
}
