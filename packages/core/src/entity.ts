import { normalizeFilterValueForField, normalizeQueryInput, normalizeWhereInput } from "./normalize-input.js";
import { z } from "zod";
import { parseActionParams } from "./action-params.js";
import { describeIssues } from "./arguments.js";
import type { OptimizationConfig } from "./budget.js";
import { IDENTIFIER_PATTERN, assertValidActionAccess, compileAction } from "./compile-action.js";
import { TalvyError } from "./errors.js";
import { hasSession } from "./http-security.js";
import { MAX_QUERY_OFFSET } from "./pagination.js";
import { isNonArrayObject } from "./plain-object.js";
import { narrowScopeRequest, type ScopeRequest } from "./scope.js";
import {
  ROW_ACTIONS_KEY,
  type ActionRisk,
  type AggregateSpec,
  type EntityId,
  type FieldKind,
  type FilterOperator,
  type TalvyContext,
} from "./types.js";

const RESERVED_FILTER_KEYS = new Set(["orderBy", "limit", "offset", "aggregate", "groupBy"]);
const QUERY_OPTION_KEYS = new Set([
  "where",
  "fields",
  "include",
  "limitPerParent",
  "orderBy",
  "limit",
  "offset",
  "aggregate",
  "groupBy",
]);
const RESERVED_OPTIONS = [...RESERVED_FILTER_KEYS].join(", ");
const DEFAULT_MAX_ROWS = 100;
const DEFAULT_LIMIT_CAP = 20;
const DEFAULT_MAX_ITEMS_PER_PARENT = 10;
const MAX_ITEMS_PER_PARENT_CAP = 100;
const MAX_IN_FILTER_VALUES = 200;

export type OrderDirection = "asc" | "desc";

export type RelationCardinality = "one" | "many";

export type EntityAccess = "authenticated" | "public";

export type ScopeContextFor<
  TCtx extends TalvyContext,
  TAccess extends EntityAccess = "authenticated",
> = TAccess extends "public" ? TCtx | null : TCtx;

export interface ParseQueryOptions {
  readonly publicOnly?: boolean;
}

export interface OrderBySpec {
  readonly field: string;
  readonly direction: OrderDirection;
}

export interface ComputedFieldFilterMapping {
  /** Base table column used to push WHERE, ORDER BY, and SQL aggregates down to the database. */
  readonly column: string;
  /** Converts a filter value in derived units to the underlying column's units. */
  readonly toSourceValue: (value: unknown, operator: FilterOperator) => unknown;
  /** Optional reverse conversion for SQL aggregate outputs (sum/avg/min/max). */
  readonly fromAggregate?: (
    value: number,
    kind: Exclude<AggregateSpec["kind"], "count">,
  ) => number;
  /** True (default) if the derived field increases monotonically with the source column; false if inverted. */
  readonly ascending?: boolean;
}

export interface ComputedFieldConfig<
  TRaw extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
  TValue = unknown,
> {
  readonly schema: z.ZodType<TValue>;
  /** Base table columns required to compute this derived field. */
  readonly from: readonly string[];
  readonly compute: (source: TRaw) => TValue;
  /**
   * Optional SQL pushdown mapping onto a single base column for filtering, sorting, and aggregates.
   *
   * Callers can then search and sort by that column, so treat it as exposed. When `compute` hides part of the value,
   * such as a rounded salary or the last digits of a card, leave `mapFilter` out: a few filters would find the rest.
   */
  readonly mapFilter?: ComputedFieldFilterMapping;
}

export interface CompiledComputedField {
  readonly name: string;
  readonly from: readonly string[];
  readonly kind: FieldKind;
  readonly schema: z.ZodType;
  readonly enumValues?: readonly (string | number | boolean)[];
  readonly compute: (source: Readonly<Record<string, unknown>>) => unknown;
  readonly mapFilter?: ComputedFieldFilterMapping;
}

export interface FieldMetadata {
  readonly path: string;
  readonly column: string;
  readonly relationName: string | null;
  readonly kind: FieldKind;
  readonly allowedOps: readonly FilterOperator[];
  readonly whereOps: readonly FilterOperator[];
  readonly schema: z.ZodType;
  readonly enumValues?: readonly (string | number | boolean)[];
  readonly computed?: boolean;
  readonly nullable?: boolean;
}

export interface FilterRule {
  readonly paramName: string;
  readonly path: string;
  readonly column: string;
  readonly relationName: string | null;
  readonly operator: FilterOperator;
  readonly kind: FieldKind;
}

export interface ParsedFilterCondition {
  readonly path: string;
  readonly column: string;
  readonly relationName: string | null;
  readonly operator: FilterOperator;
  readonly kind: FieldKind;
  readonly value: unknown;
  /** Present when a computed field pushes down to an underlying base column. */
  readonly sourceColumn?: string;
  readonly sourceValue?: unknown;
}

export interface ParsedFilterQuery {
  readonly filters: Readonly<Record<string, unknown>>;
  /** The conditions of `where` that `filters` has no name for, as the caller wrote them. */
  readonly where?: Readonly<Record<string, unknown>>;
  readonly conditions?: readonly ParsedFilterCondition[];
  readonly fields?: readonly string[];
  readonly include?: readonly string[];
  readonly relationFields?: Readonly<Record<string, readonly string[]>>;
  readonly limitPerParent?: number;
  readonly orderBy: OrderBySpec;
  readonly limit: number;
  readonly offset: number;
  readonly groupBy?: readonly string[];
  readonly aggregate: AggregateSpec;
  readonly aggregateName: string;
}

export interface EntitySelectInput<TTx = unknown, TCtx extends TalvyContext | null = TalvyContext> {
  readonly ctx: TCtx;
  /** The call that this read serves. Pass it to scopes with `getScopeRequest`, so they can share what they asked. */
  readonly request?: ScopeRequest<TCtx>;
  readonly filters: Readonly<Record<string, unknown>>;
  readonly conditions?: readonly ParsedFilterCondition[];
  /** Optional subset of exposed field paths (base, computed, or one-relation dot-paths) to project in SQL. */
  readonly fields?: readonly string[];
  readonly orderBy: OrderBySpec;
  readonly limit: number;
  /** Matching rows to skip. The runtime always sends it, and a missing value means 0. */
  readonly offset?: number;
  readonly groupBy?: readonly string[];
  readonly aggregate: AggregateSpec;
  /** Optional transaction handle so compound operations can re-verify predicates atomically. */
  readonly tx?: TTx;
}

export interface EntitySelectResult<TRow> {
  readonly grouped?: true;
  readonly rows: readonly TRow[];
  readonly ids: readonly EntityId[];
  /** Aggregate over the returned rows. The number of matching rows is `totalCount`. */
  readonly total: number | null;
  readonly sqlQueries: number;
  /** The offset the adapter applied. The runtime rejects a page request that comes back without it. */
  readonly offset?: number;
  /** Rows that match the filters and scope, whatever `limit` and `offset` are. */
  readonly totalCount?: number;
  /** Whether matching rows remain after this page. */
  readonly hasMore?: boolean;
}

export interface EntityLoadByIdsInput<TTx = unknown, TCtx extends TalvyContext | null = TalvyContext> {
  readonly ctx: TCtx;
  /** The call that this read serves. Pass it to scopes with `getScopeRequest`, so they can share what they asked. */
  readonly request?: ScopeRequest<TCtx>;
  readonly ids: readonly EntityId[];
  readonly tx?: TTx;
}

export interface EntityExpandInput<TCtx extends TalvyContext | null = TalvyContext> {
  readonly ctx: TCtx;
  /** The call that this read serves. Pass it to scopes with `getScopeRequest`, so they can share what they asked. */
  readonly request?: ScopeRequest<TCtx>;
  readonly parentIds: readonly EntityId[];
  readonly relations: readonly string[];
  readonly limitPerParent?: number;
  /** Optional per-relation projected column allowlist (subset of each relation's expose list). */
  readonly relationFields?: Readonly<Record<string, readonly string[]>>;
}

export interface EntityExpandResult {
  readonly expandedByParentId: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly sqlQueries: number;
}

export interface EntityTransactionOptions {
  readonly isolation?: "serializable";
}

export interface EntityAdapter<
  TRow,
  TTx = unknown,
  TCtx extends TalvyContext | null = TalvyContext,
> {
  select(input: EntitySelectInput<TTx, TCtx>): Promise<EntitySelectResult<TRow>>;
  loadByIds(input: EntityLoadByIdsInput<TTx, TCtx>): Promise<readonly TRow[]>;
  transaction<TResult>(
    fn: (tx: TTx) => Promise<TResult>,
    options?: EntityTransactionOptions,
  ): Promise<TResult>;
  expand?(input: EntityExpandInput<TCtx>): Promise<EntityExpandResult>;
}

export type GuardResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

export interface ActionCallbackInput<
  TRow,
  TParams extends z.ZodRawShape,
  TCtx extends TalvyContext | null,
> {
  readonly ctx: TCtx;
  readonly rows: readonly TRow[];
  readonly params: z.infer<z.ZodObject<TParams>>;
}

export interface ActionAvailabilityInput<TRow, TCtx extends TalvyContext | null> {
  readonly ctx: TCtx;
  readonly row: TRow;
}

export interface ActionExecuteInput<
  TRow,
  TParams extends z.ZodRawShape,
  TCtx extends TalvyContext | null,
  TTx,
> {
  readonly ctx: TCtx;
  readonly rows: readonly TRow[];
  readonly ids: readonly EntityId[];
  readonly params: z.infer<z.ZodObject<TParams>>;
  /**
   * Names this run for a service that must not repeat it, for example in an `Idempotency-Key` header. It is the receipt
   * id of the result and of the ledger entry. One confirmation always gives the same key, and any other call a new one.
   */
  readonly idempotencyKey: string;
  readonly tx: TTx;
}

/** What an action declares, whoever executes it. */
export interface ActionRules<
  TRow,
  TParams extends z.ZodRawShape,
  TCtx extends TalvyContext,
  TAccess extends EntityAccess = "authenticated",
> {
  /** Whether anonymous callers may execute this action. Defaults to `"authenticated"`. */
  readonly access?: TAccess;
  readonly risk: TAccess extends "public" ? "reversible" : ActionRisk;
  readonly description?: string;
  readonly discoverable?: boolean;
  readonly params?: TParams;
  /**
   * Whether the action makes sense for a row, for example `row.stock > 0`. Reads report the answer in the
   * row's `_actions` list, so the UI and the model skip calls that would fail. When one action of an entity
   * declares it, `authorize` also runs once per row on reads, for every action that needs no parameters.
   *
   * This is a hint and grants nothing. `authorize` and `guard` still decide every execution, so repeat in
   * `guard` any rule that must hold. A predicate that throws hides the action for that row.
   */
  readonly available?: (
    input: ActionAvailabilityInput<TRow, ScopeContextFor<TCtx, TAccess>>,
  ) => boolean | Promise<boolean>;
  readonly authorize: (
    input: ActionCallbackInput<TRow, TParams, ScopeContextFor<TCtx, TAccess>>,
  ) => boolean | Promise<boolean>;
  readonly guard?: (
    input: ActionCallbackInput<TRow, TParams, ScopeContextFor<TCtx, TAccess>>,
  ) => GuardResult | Promise<GuardResult>;
  readonly summarize?: (
    input: ActionCallbackInput<TRow, TParams, ScopeContextFor<TCtx, TAccess>>,
  ) => string;
}

/** Runs in a transaction of the adapter, which undoes everything when `execute` throws. */
export interface TransactionActionDefinition<
  TRow,
  TParams extends z.ZodRawShape,
  TCtx extends TalvyContext,
  TTx,
  TAccess extends EntityAccess = "authenticated",
> extends ActionRules<TRow, TParams, TCtx, TAccess> {
  readonly execution?: "transaction";
  readonly execute: (
    input: ActionExecuteInput<TRow, TParams, ScopeContextFor<TCtx, TAccess>, TTx>,
  ) => Promise<unknown>;
}

/**
 * Runs in another service, such as an API that commits on its own. Talvy opens no transaction, so no database
 * connection waits for that service.
 *
 * `authorize` and `guard` run right before `execute`, but nothing holds the rows still. The service has to refuse by
 * itself what must never happen.
 */
export interface ExternalActionDefinition<
  TRow,
  TParams extends z.ZodRawShape,
  TCtx extends TalvyContext,
  TAccess extends EntityAccess = "authenticated",
> extends ActionRules<TRow, TParams, TCtx, TAccess> {
  readonly execution: "external";
  /**
   * Throw a `TalvyError` when you know that nothing happened, for example because the service answered with a 4xx.
   * After any other error, such as a timeout, nobody knows. The result is then `outcome_unknown`, and the ledger says so.
   * With several rows, a `TalvyError` gives that result too, unless you set `allOrNothing`.
   *
   * Talvy sets no time limit. Give the call one, shorter than that of your host.
   */
  readonly execute: (
    input: Omit<ActionExecuteInput<TRow, TParams, ScopeContextFor<TCtx, TAccess>, never>, "tx">,
  ) => Promise<unknown>;
  /**
   * Set it when the service changes every row of a call or none, for example because it takes all `ids` in one request.
   * A `TalvyError` then means that nothing happened to any of them. With a request per row, the service may have
   * changed some before it refused one.
   */
  readonly allOrNothing?: boolean;
}

export type ActionDefinition<
  TRow,
  TParams extends z.ZodRawShape = z.ZodRawShape,
  TCtx extends TalvyContext = TalvyContext,
  TTx = unknown,
  TAccess extends EntityAccess = "authenticated",
> =
  | TransactionActionDefinition<TRow, TParams, TCtx, TTx, TAccess>
  | ExternalActionDefinition<TRow, TParams, TCtx, TAccess>;

export type AnyActionDefinition<
  TRow,
  TParams extends z.ZodRawShape = z.ZodRawShape,
  TCtx extends TalvyContext = TalvyContext,
  TTx = unknown,
> =
  | (ActionDefinition<TRow, TParams, TCtx, TTx, "authenticated"> & {
      readonly access?: "authenticated";
    })
  | (ActionDefinition<TRow, TParams, TCtx, TTx, "public"> & {
      readonly access: "public";
    });

export function defineAction<
  TParams extends z.ZodRawShape,
  TRow = Record<string, unknown>,
  TCtx extends TalvyContext = TalvyContext,
  TTx = unknown,
>(
  def: ActionDefinition<TRow, TParams, TCtx, TTx, "public"> & {
    readonly access: "public";
    readonly params: TParams;
  },
): ActionDefinition<TRow, z.ZodRawShape, TCtx, TTx, "public"> & { readonly access: "public" };
export function defineAction<
  TParams extends z.ZodRawShape,
  TRow = Record<string, unknown>,
  TCtx extends TalvyContext = TalvyContext,
  TTx = unknown,
>(
  def: ActionDefinition<TRow, TParams, TCtx, TTx, "authenticated"> & {
    readonly access?: "authenticated";
    readonly params: TParams;
  },
): ActionDefinition<TRow, z.ZodRawShape, TCtx, TTx, "authenticated"> & {
  readonly access?: "authenticated";
};
export function defineAction<
  TParams extends z.ZodRawShape,
  TRow = Record<string, unknown>,
  TCtx extends TalvyContext = TalvyContext,
  TTx = unknown,
>(
  def:
    | (ActionDefinition<TRow, TParams, TCtx, TTx, "public"> & {
        readonly access: "public";
        readonly params: TParams;
      })
    | (ActionDefinition<TRow, TParams, TCtx, TTx, "authenticated"> & {
        readonly access?: "authenticated";
        readonly params: TParams;
      }),
): AnyActionDefinition<TRow, z.ZodRawShape, TCtx, TTx> {
  assertValidActionAccess("action", def.access, def.risk);
  const strictSchema = z.strictObject(def.params);
  const parseTyped = (rawParams: Readonly<Record<string, unknown>>): z.infer<z.ZodObject<TParams>> =>
    parseActionParams(strictSchema, rawParams);

  if (def.access === "public") {
    const guardFn = def.guard;
    const summarizeFn = def.summarize;

    const rules: ActionRules<TRow, z.ZodRawShape, TCtx, "public"> & { readonly access: "public" } = {
      access: "public",
      risk: def.risk,
      ...(def.description !== undefined ? { description: def.description } : {}),
      ...(def.discoverable !== undefined ? { discoverable: def.discoverable } : {}),
      params: def.params,
      ...(def.available !== undefined ? { available: def.available } : {}),
      authorize: (input) =>
        def.authorize({
          ctx: input.ctx,
          rows: input.rows,
          params: parseTyped(input.params),
        }),
      ...(guardFn !== undefined
        ? {
            guard: (input) =>
              guardFn({
                ctx: input.ctx,
                rows: input.rows,
                params: parseTyped(input.params),
              }),
          }
        : {}),
      ...(summarizeFn !== undefined
        ? {
            summarize: (input) =>
              summarizeFn({
                ctx: input.ctx,
                rows: input.rows,
                params: parseTyped(input.params),
              }),
          }
        : {}),
    };

    const result: ActionDefinition<TRow, z.ZodRawShape, TCtx, TTx, "public"> & {
      readonly access: "public";
    } =
      def.execution === "external"
        ? {
            ...rules,
            execution: "external",
            ...(def.allOrNothing !== undefined ? { allOrNothing: def.allOrNothing } : {}),
            execute: (input) => def.execute({ ...input, params: parseTyped(input.params) }),
          }
        : {
            ...rules,
            ...(def.execution !== undefined ? { execution: def.execution } : {}),
            execute: (input) => def.execute({ ...input, params: parseTyped(input.params) }),
          };
    return result;
  }

  const guardFn = def.guard;
  const summarizeFn = def.summarize;

  const rules: ActionRules<TRow, z.ZodRawShape, TCtx, "authenticated"> & {
    readonly access?: "authenticated";
  } = {
    ...(def.access !== undefined ? { access: def.access } : {}),
    risk: def.risk,
    ...(def.description !== undefined ? { description: def.description } : {}),
    ...(def.discoverable !== undefined ? { discoverable: def.discoverable } : {}),
    params: def.params,
    ...(def.available !== undefined ? { available: def.available } : {}),
    authorize: (input) =>
      def.authorize({
        ctx: input.ctx,
        rows: input.rows,
        params: parseTyped(input.params),
      }),
    ...(guardFn !== undefined
      ? {
          guard: (input) =>
            guardFn({
              ctx: input.ctx,
              rows: input.rows,
              params: parseTyped(input.params),
            }),
        }
      : {}),
    ...(summarizeFn !== undefined
      ? {
          summarize: (input) =>
            summarizeFn({
              ctx: input.ctx,
              rows: input.rows,
              params: parseTyped(input.params),
            }),
        }
      : {}),
  };

  return def.execution === "external"
    ? {
        ...rules,
        execution: "external",
        ...(def.allOrNothing !== undefined ? { allOrNothing: def.allOrNothing } : {}),
        execute: (input) => def.execute({ ...input, params: parseTyped(input.params) }),
      }
    : {
        ...rules,
        ...(def.execution !== undefined ? { execution: def.execution } : {}),
        execute: (input) => def.execute({ ...input, params: parseTyped(input.params) }),
      };
}

export interface CompiledActionCallbackInput<TRow, TCtx extends TalvyContext | null> {
  readonly ctx: TCtx;
  readonly rows: readonly TRow[];
  readonly params: Readonly<Record<string, unknown>>;
}

export interface CompiledActionExecuteInput<TRow, TCtx extends TalvyContext | null, TTx> {
  readonly ctx: TCtx;
  readonly rows: readonly TRow[];
  readonly ids: readonly EntityId[];
  readonly params: Readonly<Record<string, unknown>>;
  readonly idempotencyKey: string;
  readonly tx: TTx;
}

export interface CompiledActionRules<TRow, TCtx extends TalvyContext> {
  readonly name: string;
  readonly access: EntityAccess;
  readonly risk: ActionRisk;
  readonly description?: string;
  readonly discoverable: boolean;
  readonly paramSchema: z.ZodObject<z.ZodRawShape>;
  readonly available?: (
    input: ActionAvailabilityInput<TRow, TCtx | null>,
  ) => boolean | Promise<boolean>;
  readonly authorize: (
    input: CompiledActionCallbackInput<TRow, TCtx | null>,
  ) => boolean | Promise<boolean>;
  readonly guard?: (
    input: CompiledActionCallbackInput<TRow, TCtx | null>,
  ) => GuardResult | Promise<GuardResult>;
  readonly summarize?: (input: CompiledActionCallbackInput<TRow, TCtx | null>) => string;
}

export interface CompiledTransactionAction<TRow, TCtx extends TalvyContext, TTx>
  extends CompiledActionRules<TRow, TCtx> {
  readonly execution: "transaction";
  readonly execute: (input: CompiledActionExecuteInput<TRow, TCtx | null, TTx>) => Promise<unknown>;
}

export interface CompiledExternalAction<TRow, TCtx extends TalvyContext> extends CompiledActionRules<TRow, TCtx> {
  readonly execution: "external";
  readonly allOrNothing?: boolean;
  readonly execute: (input: Omit<CompiledActionExecuteInput<TRow, TCtx | null, never>, "tx">) => Promise<unknown>;
}

export type CompiledAction<
  TRow = Record<string, unknown>,
  TCtx extends TalvyContext = TalvyContext,
  TTx = unknown,
> = CompiledTransactionAction<TRow, TCtx, TTx> | CompiledExternalAction<TRow, TCtx>;

export type RelationTarget<TCtx extends TalvyContext = TalvyContext> = Pick<
  CompiledEntity<Record<string, unknown>, TCtx>,
  "name" | "access" | "key" | "expose" | "exposedSchema" | "filterOperators" | "authorizeRead"
>;

export interface ManyToManyConfig<TTarget> {
  readonly kind: "manyToMany";
  readonly access?: EntityAccess;
  readonly target: TTarget;
  /** A subset of the target's exposed columns. Defaults to all of them. */
  readonly expose?: readonly string[];
  readonly maxItemsPerParent?: number;
  readonly lazy?: true;
}

export async function authorizeRelationRead<TCtx extends TalvyContext>(
  target: RelationTarget<TCtx>,
  request: ScopeRequest<TCtx | null>,
): Promise<void> {
  if (!hasSession(request.ctx)) {
    if (target.access !== "public" || target.authorizeRead !== undefined) {
      throw new TalvyError("UNAUTHORIZED", "Authentication required");
    }
    return;
  }
  if (target.authorizeRead === undefined) {
    return;
  }
  let allowed = false;
  try {
    allowed = (await request.once(target.authorizeRead)) === true;
  } catch {
    allowed = false;
  }
  if (!allowed) {
    throw new TalvyError("FORBIDDEN", `Not authorized to read entity "${target.name}"`);
  }
}

export interface RelationExposeConfig {
  readonly kind?: never;
  readonly access?: EntityAccess;
  /** Optional exposed foreign key of an unscoped to-one relation. */
  readonly localIdField?: string;
  readonly expose: readonly string[];
  readonly lazy?: boolean;
  readonly cardinality?: RelationCardinality;
  readonly maxItemsPerParent?: number;
}

export interface CompiledRelationMetadata<TCtx extends TalvyContext = TalvyContext> {
  readonly access: EntityAccess;
  readonly manyToMany?: true;
  readonly targetEntity?: string;
  readonly targetAccess?: EntityAccess;
  readonly targetAuthorizeRead?: (ctx: TCtx | null) => boolean | Promise<boolean>;
  readonly authorizeRead?: (request: ScopeRequest<TCtx | null>) => Promise<void>;
  readonly name: string;
  readonly expose: readonly string[];
  readonly lazy: boolean;
  readonly cardinality: RelationCardinality;
  readonly maxItemsPerParent: number;
  readonly itemSchema: z.ZodObject<z.ZodRawShape>;
}

export interface EntityConfig<
  TShape extends z.ZodRawShape,
  TRow extends Readonly<Record<string, unknown>> = Record<string, unknown>,
  TCtx extends TalvyContext = TalvyContext,
  TTx = unknown,
  TAccess extends EntityAccess = "authenticated",
> {
  readonly name: string;
  /** Whether anonymous callers may access this entity. Defaults to `"authenticated"`. */
  readonly access?: TAccess;
  readonly schema: z.ZodObject<TShape>;
  readonly expose: readonly (keyof TShape & string)[];
  readonly key?: keyof TShape & string;
  readonly computed?: Readonly<Record<string, ComputedFieldConfig>>;
  readonly privateColumns?: readonly string[];
  readonly relations?: Readonly<Record<string, RelationExposeConfig | ManyToManyConfig<RelationTarget<TCtx>>>>;
  readonly adapter: EntityAdapter<TRow, TTx, ScopeContextFor<TCtx, TAccess>>;
  readonly actions?: Readonly<Record<string, AnyActionDefinition<TRow, z.ZodRawShape, TCtx, TTx>>>;
  readonly maxRows?: number;
  readonly defaultLimit?: number;
  readonly defaultOrderBy?: OrderBySpec;
  readonly filters?: Readonly<Record<string, readonly FilterOperator[]>>;
  readonly description?: string;
  readonly optimization?: OptimizationConfig;
  readonly compactPreview?: (
    row: Readonly<Record<string, unknown>>,
  ) => Readonly<Record<string, unknown>>;
  readonly authorizeRead?: TAccess extends "public" ? never : (ctx: TCtx) => boolean | Promise<boolean>;
}

export interface CompiledEntity<
  TRow extends Readonly<Record<string, unknown>> = Record<string, unknown>,
  TCtx extends TalvyContext = TalvyContext,
  TTx = unknown,
> {
  readonly name: string;
  readonly access: EntityAccess;
  readonly description?: string;
  readonly key: string;
  readonly keyKind: "string" | "number" | "integer";
  readonly expose: readonly string[];
  readonly computedFields: Readonly<Record<string, CompiledComputedField>>;
  readonly relations: Readonly<Record<string, readonly string[]>>;
  readonly relationMeta: Readonly<Record<string, CompiledRelationMetadata<TCtx>>>;
  readonly lazyRelationNames: readonly string[];
  readonly maxRows: number;
  readonly defaultLimit: number;
  readonly defaultOrderBy: OrderBySpec;
  readonly fields: Readonly<Record<string, FieldMetadata>>;
  readonly fieldList: readonly FieldMetadata[];
  readonly exposedSchema: z.ZodObject<z.ZodRawShape>;
  readonly filterRules: Readonly<Record<string, FilterRule>>;
  readonly filterablePaths: readonly string[];
  readonly filterOperators: Readonly<Record<string, readonly FilterOperator[]>>;
  readonly filterSchema: z.ZodObject<z.ZodRawShape>;
  readonly idsSchema: z.ZodArray<z.ZodType>;
  readonly aggregateSpecs: Readonly<Record<string, AggregateSpec>>;
  readonly aggregateNames: readonly string[];
  readonly actionSchemas: Readonly<Record<string, z.ZodObject<z.ZodRawShape>>>;
  readonly actions: Readonly<Record<string, CompiledAction<TRow, TCtx, TTx>>>;
  readonly actionNames: readonly string[];
  readonly adapter: EntityAdapter<TRow, TTx, TCtx | null>;
  readonly optimization?: OptimizationConfig;
  readonly compactPreview?: (
    row: Readonly<Record<string, unknown>>,
  ) => Readonly<Record<string, unknown>>;
  readonly authorizeRead?: (ctx: TCtx | null) => boolean | Promise<boolean>;
  parseRow(raw: unknown): Record<string, unknown>;
  parseProjectedRow(raw: unknown, fields: readonly string[]): Record<string, unknown>;
  parseExpandedRelation(
    relationName: string,
    raw: unknown,
    fields?: readonly string[],
  ): Record<string, unknown> | readonly Record<string, unknown>[] | null;
  parseWhere(where: unknown, options?: ParseQueryOptions): readonly ParsedFilterCondition[];
  parseFilter(input?: unknown, options?: ParseQueryOptions): ParsedFilterQuery;
  parseAggregate(name?: string, options?: ParseQueryOptions): AggregateSpec;
  parseOrderBy(raw?: string | OrderBySpec, options?: ParseQueryOptions): OrderBySpec;
  getPrimaryId(row: Readonly<Record<string, unknown>>): EntityId;
}

interface UnwrapResult {
  readonly inner: z.ZodType;
  readonly isOptional: boolean;
  readonly isNullable: boolean;
  readonly isDefault: boolean;
  readonly isReadonly: boolean;
}

function unwrapSchema(schema: z.core.$ZodType, fieldPath: string): UnwrapResult {
  let current: z.core.$ZodType = schema;
  let isOptional = false;
  let isNullable = false;
  let isDefault = false;
  let isReadonly = false;

  while (true) {
    if (current instanceof z.ZodOptional) {
      isOptional = true;
      current = current.unwrap();
    } else if (current instanceof z.ZodNullable) {
      isNullable = true;
      current = current.unwrap();
    } else if (current instanceof z.ZodDefault) {
      isDefault = true;
      current = current.unwrap();
    } else if (current instanceof z.ZodReadonly) {
      isReadonly = true;
      current = current.unwrap();
    } else if (current instanceof z.ZodCatch) {
      current = current.unwrap();
    } else {
      break;
    }
  }

  if (!(current instanceof z.ZodType)) {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Field "${fieldPath}" must be a standard Zod schema`,
    );
  }

  return {
    inner: current,
    isOptional,
    isNullable,
    isDefault,
    isReadonly,
  };
}

interface InferredFieldInfo {
  readonly kind: FieldKind;
  readonly enumValues?: readonly (string | number | boolean)[];
}

function isScalarEnumValue(value: unknown): value is string | number | boolean {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

function inferFieldInfo(unwrapped: z.ZodType, fieldPath: string): InferredFieldInfo {
  let jsonSchema: Record<string, unknown>;
  try {
    jsonSchema = z.toJSONSchema(unwrapped);
  } catch (cause) {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Field "${fieldPath}" cannot be represented as JSON Schema`,
      { cause },
    );
  }

  let enumValues: readonly (string | number | boolean)[] | undefined;
  const rawEnum = jsonSchema["enum"];
  if (Array.isArray(rawEnum)) {
    const scalars = rawEnum.filter(isScalarEnumValue);
    if (scalars.length > 0 && scalars.length === rawEnum.filter((v) => v !== null).length) {
      enumValues = scalars;
    }
  } else if ("const" in jsonSchema && isScalarEnumValue(jsonSchema["const"])) {
    enumValues = [jsonSchema["const"]];
  }

  const rawType = jsonSchema["type"];
  let resolvedType: string | undefined;

  if (typeof rawType === "string") {
    resolvedType = rawType;
  } else if (Array.isArray(rawType)) {
    const nonNullTypes = rawType.filter(
      (entry): entry is string => typeof entry === "string" && entry !== "null",
    );
    if (nonNullTypes.length === 1) {
      resolvedType = nonNullTypes[0];
    }
  } else if (enumValues !== undefined && enumValues.length > 0) {
    const first = enumValues[0];
    if (typeof first === "string" && enumValues.every((v) => typeof v === "string")) {
      resolvedType = "string";
    } else if (typeof first === "boolean" && enumValues.every((v) => typeof v === "boolean")) {
      resolvedType = "boolean";
    } else if (typeof first === "number" && enumValues.every((v) => typeof v === "number")) {
      resolvedType = enumValues.every((v) => typeof v === "number" && Number.isInteger(v))
        ? "integer"
        : "number";
    }
  }

  switch (resolvedType) {
    case "string":
      return { kind: "string", ...(enumValues !== undefined ? { enumValues } : {}) };
    case "integer":
      return { kind: "integer", ...(enumValues !== undefined ? { enumValues } : {}) };
    case "number":
      return { kind: "number", ...(enumValues !== undefined ? { enumValues } : {}) };
    case "boolean":
      return { kind: "boolean", ...(enumValues !== undefined ? { enumValues } : {}) };
    default:
      throw new TalvyError(
        "INVALID_ENTITY",
        `Exposed field "${fieldPath}" must be a scalar string, number, integer, or boolean`,
      );
  }
}

function defaultAllowedOpsForKind(kind: FieldKind): readonly FilterOperator[] {
  switch (kind) {
    case "string":
      return ["eq", "contains"];
    case "number":
    case "integer":
      return ["eq", "gte", "lte"];
    case "boolean":
      return ["eq"];
    default: {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }
}

function defaultWhereOpsForKind(kind: FieldKind, nullable = false): readonly FilterOperator[] {
  const nullOps: readonly FilterOperator[] = nullable ? ["isNull"] : [];
  switch (kind) {
    case "string":
      return ["eq", "contains", "in", "gt", "gte", "lt", "lte", ...nullOps];
    case "number":
    case "integer":
      return ["eq", "gt", "gte", "lt", "lte", "in", ...nullOps];
    case "boolean":
      return ["eq", ...nullOps];
    default: {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }
}

function filterParamNameForOp(path: string, op: FilterOperator): string {
  const safePath = path.replaceAll(".", "_");
  switch (op) {
    case "eq":
      return safePath;
    case "gt":
      return `${safePath}_gt`;
    case "gte":
      return `${safePath}_gte`;
    case "lt":
      return `${safePath}_lt`;
    case "lte":
      return `${safePath}_lte`;
    case "contains":
      return `${safePath}_contains`;
    case "in":
      return `${safePath}_in`;
    case "isNull":
      return `${safePath}_isNull`;
    default: {
      const _exhaustive: never = op;
      return _exhaustive;
    }
  }
}

function filterValueSchemaForOp(field: FieldMetadata, op: FilterOperator): z.ZodType {
  switch (op) {
    case "eq":
      return field.schema;
    case "contains":
      return z.string().min(1);
    case "gt":
    case "gte":
    case "lt":
    case "lte":
      if (field.kind === "string") {
        return z.preprocess((value, ctx) => {
          if (typeof value !== "string") ctx.addIssue({ code: "custom", message: "Expected a text bound" });
          return value;
        }, field.schema).refine((value) =>
          typeof value === "string" && (!/^\d{4}-\d{2}-\d{2}$/.test(value) || z.iso.date().safeParse(value).success));
      }
      return field.kind === "integer" ? z.number().int() : z.number();
    case "in":
      return z.array(field.schema).max(MAX_IN_FILTER_VALUES);
    case "isNull":
      return z.boolean();
    default: {
      const _exhaustive: never = op;
      return _exhaustive;
    }
  }
}

/** Translates a filter value of a computed field for its source column. A value without a translation must not vanish. */
function mapFilterValue(path: string, mapFilter: ComputedFieldFilterMapping, value: unknown, op: FilterOperator): unknown {
  if (op === "isNull") {
    return value;
  }
  if (op === "in" && Array.isArray(value)) {
    return value.map((item) => mapFilterValue(path, mapFilter, item, "eq"));
  }
  const sourceValue = mapFilter.toSourceValue(value, op);
  if (sourceValue === undefined) {
    throw new TalvyError("INVALID_INPUT", `Computed field "${path}" can't be filtered by ${JSON.stringify(value)}`);
  }
  return sourceValue;
}

function flipComparisonOp(op: FilterOperator): FilterOperator {
  switch (op) {
    case "gt":
      return "lt";
    case "gte":
      return "lte";
    case "lt":
      return "gt";
    case "lte":
      return "gte";
    case "eq":
    case "contains":
    case "in":
    case "isNull":
      return op;
    default: {
      const _exhaustive: never = op;
      return _exhaustive;
    }
  }
}

function isFilterOperatorKey(key: string): key is FilterOperator {
  return (
    key === "eq" ||
    key === "gt" ||
    key === "gte" ||
    key === "lt" ||
    key === "lte" ||
    key === "contains" ||
    key === "in" ||
    key === "isNull"
  );
}

function toNonEmptyTuple(values: readonly string[], label: string): [string, ...string[]] {
  const [first, ...rest] = values;
  if (first === undefined) {
    throw new TalvyError("INVALID_ENTITY", `Expected at least one ${label}`);
  }
  return [first, ...rest];
}

/** The cause repeats the issues, because printing an error cuts its nested details to "path: [Array]". */
function rejectedRowError(message: string, error: z.ZodError): TalvyError {
  return new TalvyError("INTERNAL_ERROR", message, { details: error.issues, cause: error });
}

function getOwnProperty<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  if (!Object.prototype.hasOwnProperty.call(record, key)) {
    return undefined;
  }
  return record[key];
}

function wrapAuthenticatedAdapter<
  TRow,
  TTx,
  TCtx extends TalvyContext,
>(adapter: EntityAdapter<TRow, TTx, TCtx>): EntityAdapter<TRow, TTx, TCtx | null> {
  const requireCtx = (ctx: TCtx | null): TCtx => {
    if (!hasSession(ctx)) {
      throw new TalvyError("UNAUTHORIZED", "Authentication required");
    }
    return ctx;
  };
  return {
    select(input) {
      const ctx = requireCtx(input.ctx);
      const { request, ...rest } = input;
      return adapter.select({
        ...rest,
        ctx,
        ...(request !== undefined ? { request: narrowScopeRequest(request, ctx) } : {}),
      });
    },
    loadByIds(input) {
      const ctx = requireCtx(input.ctx);
      const { request, ...rest } = input;
      return adapter.loadByIds({
        ...rest,
        ctx,
        ...(request !== undefined ? { request: narrowScopeRequest(request, ctx) } : {}),
      });
    },
    transaction(fn, options) {
      return adapter.transaction(fn, options);
    },
    ...(adapter.expand !== undefined
      ? {
          expand: (input) => {
            const ctx = requireCtx(input.ctx);
            const { request, ...rest } = input;
            return adapter.expand!({
              ...rest,
              ctx,
              ...(request !== undefined ? { request: narrowScopeRequest(request, ctx) } : {}),
            });
          },
        }
      : {}),
  };
}

export function defineEntity<
  TShape extends z.ZodRawShape,
  TRow extends Readonly<Record<string, unknown>> = Record<string, unknown>,
  TCtx extends TalvyContext = TalvyContext,
  TTx = unknown,
>(
  config: EntityConfig<TShape, TRow, TCtx, TTx, "public"> & { readonly access: "public" },
): CompiledEntity<TRow, TCtx, TTx>;
export function defineEntity<
  TShape extends z.ZodRawShape,
  TRow extends Readonly<Record<string, unknown>> = Record<string, unknown>,
  TCtx extends TalvyContext = TalvyContext,
  TTx = unknown,
>(
  config: EntityConfig<TShape, TRow, TCtx, TTx, "authenticated"> & {
    readonly access?: "authenticated";
  },
): CompiledEntity<TRow, TCtx, TTx>;
export function defineEntity<
  TShape extends z.ZodRawShape,
  TRow extends Readonly<Record<string, unknown>> = Record<string, unknown>,
  TCtx extends TalvyContext = TalvyContext,
  TTx = unknown,
>(
  config:
    | (EntityConfig<TShape, TRow, TCtx, TTx, "public"> & { readonly access: "public" })
    | (EntityConfig<TShape, TRow, TCtx, TTx, "authenticated"> & {
        readonly access?: "authenticated";
      }),
): CompiledEntity<TRow, TCtx, TTx> {
  if (typeof config.name !== "string" || !IDENTIFIER_PATTERN.test(config.name)) {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Entity name "${String(config.name)}" must match ${IDENTIFIER_PATTERN.source}`,
    );
  }

  const rawAccess: unknown = config.access ?? "authenticated";
  if (rawAccess !== "authenticated" && rawAccess !== "public") {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Entity "${config.name}" access must be "authenticated" or "public"`,
    );
  }
  const entityAccess: EntityAccess = rawAccess;
  if (entityAccess === "public" && config.authorizeRead !== undefined) {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Entity "${config.name}" cannot combine access: "public" with authorizeRead`,
      {
        hint: 'Use access: "authenticated" for entities gated by authorizeRead, or use scope(ctx) to filter public rows.',
      },
    );
  }

  if (!(config.schema instanceof z.ZodObject)) {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Entity "${config.name}" schema must be a ZodObject`,
    );
  }

  if (!Array.isArray(config.expose) || config.expose.length === 0) {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Entity "${config.name}" must specify a non-empty "expose" field list`,
    );
  }

  const maxRows = config.maxRows ?? DEFAULT_MAX_ROWS;
  if (!Number.isInteger(maxRows) || maxRows < 1) {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Entity "${config.name}" maxRows must be a positive integer`,
    );
  }

  const defaultLimit = config.defaultLimit ?? Math.min(DEFAULT_LIMIT_CAP, maxRows);
  if (!Number.isInteger(defaultLimit) || defaultLimit < 1 || defaultLimit > maxRows) {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Entity "${config.name}" defaultLimit must be an integer between 1 and maxRows (${maxRows})`,
    );
  }

  const keyName: string = config.key ?? "id";
  const baseShape: Readonly<Record<string, z.core.$ZodType>> = config.schema.shape;
  const exposedBaseSet = new Set<string>();
  const exposedShape: Record<string, z.core.$ZodType> = {};
  const fields: Record<string, FieldMetadata> = {};
  const fieldList: FieldMetadata[] = [];

  for (const fieldName of config.expose) {
    if (config.privateColumns?.includes(fieldName)) {
      throw new TalvyError("INVALID_ENTITY", `Entity "${config.name}" cannot expose private column "${fieldName}"`);
    }
    if (exposedBaseSet.has(fieldName)) {
      throw new TalvyError(
        "INVALID_ENTITY",
        `Entity "${config.name}" has duplicate exposed field "${fieldName}"`,
      );
    }

    if (fieldName === ROW_ACTIONS_KEY) {
      throw new TalvyError(
        "INVALID_ENTITY",
        `Entity "${config.name}" cannot expose "${ROW_ACTIONS_KEY}", the field that lists the actions of a row`,
      );
    }

    const rawFieldSchema = getOwnProperty(baseShape, fieldName);
    if (rawFieldSchema === undefined) {
      throw new TalvyError(
        "INVALID_ENTITY",
        `Entity "${config.name}" cannot expose unknown field "${fieldName}"`,
      );
    }

    const unwrapped = unwrapSchema(rawFieldSchema, fieldName);
    const info = inferFieldInfo(unwrapped.inner, fieldName);
    const metadata: FieldMetadata = {
      path: fieldName,
      column: fieldName,
      relationName: null,
      kind: info.kind,
      allowedOps: defaultAllowedOpsForKind(info.kind),
      whereOps: defaultWhereOpsForKind(info.kind, unwrapped.isNullable),
      schema: unwrapped.inner,
      ...(info.enumValues !== undefined ? { enumValues: info.enumValues } : {}),
      ...(unwrapped.isNullable ? { nullable: true } : {}),
    };

    exposedBaseSet.add(fieldName);
    exposedShape[fieldName] = rawFieldSchema;
    fields[fieldName] = metadata;
    fieldList.push(metadata);
  }

  const computedFields: Record<string, CompiledComputedField> = {};
  if (config.computed !== undefined) {
    for (const [computedName, computedConfig] of Object.entries(config.computed)) {
      if (!IDENTIFIER_PATTERN.test(computedName)) {
        throw new TalvyError(
          "INVALID_ENTITY",
          `Entity "${config.name}" computed field "${computedName}" must match ${IDENTIFIER_PATTERN.source}`,
        );
      }
      if (computedName === ROW_ACTIONS_KEY) {
        throw new TalvyError(
          "INVALID_ENTITY",
          `Entity "${config.name}" cannot declare computed field "${ROW_ACTIONS_KEY}"`,
        );
      }
      if (exposedBaseSet.has(computedName)) {
        throw new TalvyError(
          "INVALID_ENTITY",
          `Entity "${config.name}" computed field "${computedName}" collides with an exposed base field`,
        );
      }
      if (QUERY_OPTION_KEYS.has(computedName)) {
        throw new TalvyError(
          "INVALID_ENTITY",
          `Entity "${config.name}" computed field "${computedName}" collides with a reserved query key`,
        );
      }
      if (!Array.isArray(computedConfig.from) || computedConfig.from.length === 0) {
        throw new TalvyError(
          "INVALID_ENTITY",
          `Entity "${config.name}" computed field "${computedName}" must specify a non-empty "from" column list`,
        );
      }
      if (
        computedConfig.mapFilter !== undefined &&
        (typeof computedConfig.mapFilter.column !== "string" ||
          computedConfig.mapFilter.column.length === 0)
      ) {
        throw new TalvyError(
          "INVALID_ENTITY",
          `Entity "${config.name}" computed field "${computedName}" mapFilter.column must be a non-empty string`,
        );
      }
      if (
        computedConfig.mapFilter !== undefined &&
        config.privateColumns?.includes(computedConfig.mapFilter.column)
      ) {
        throw new TalvyError(
          "INVALID_ENTITY",
          `Entity "${config.name}" computed field "${computedName}" cannot map filters onto private column "${computedConfig.mapFilter.column}"`,
        );
      }

      const unwrapped = unwrapSchema(computedConfig.schema, computedName);
      const info = inferFieldInfo(unwrapped.inner, computedName);
      const isFilterable = computedConfig.mapFilter !== undefined;
      const compiledComputed: CompiledComputedField = {
        name: computedName,
        from: [...computedConfig.from],
        kind: info.kind,
        schema: unwrapped.inner,
        ...(info.enumValues !== undefined ? { enumValues: info.enumValues } : {}),
        compute: computedConfig.compute,
        ...(computedConfig.mapFilter !== undefined
          ? { mapFilter: computedConfig.mapFilter }
          : {}),
      };
      computedFields[computedName] = compiledComputed;

      const metadata: FieldMetadata = {
        path: computedName,
        column: computedName,
        relationName: null,
        kind: info.kind,
        allowedOps: isFilterable ? defaultAllowedOpsForKind(info.kind) : [],
        whereOps: isFilterable ? defaultWhereOpsForKind(info.kind, unwrapped.isNullable) : [],
        schema: unwrapped.inner,
        ...(info.enumValues !== undefined ? { enumValues: info.enumValues } : {}),
        computed: true,
        ...(unwrapped.isNullable ? { nullable: true } : {}),
      };
      exposedShape[computedName] = computedConfig.schema;
      fields[computedName] = metadata;
      fieldList.push(metadata);
    }
  }

  if (!exposedBaseSet.has(keyName)) {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Entity "${config.name}" primary key "${keyName}" must be listed in "expose"`,
    );
  }

  const rawKeySchema = getOwnProperty(baseShape, keyName);
  const keyMetadata = getOwnProperty(fields, keyName);
  if (rawKeySchema === undefined || keyMetadata === undefined) {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Entity "${config.name}" primary key "${keyName}" is missing from schema`,
    );
  }

  const unwrappedKey = unwrapSchema(rawKeySchema, keyName);
  const keyAcceptsNullish =
    rawKeySchema instanceof z.ZodType &&
    (rawKeySchema.safeParse(undefined).success || rawKeySchema.safeParse(null).success);

  if (
    unwrappedKey.isOptional ||
    unwrappedKey.isNullable ||
    unwrappedKey.isDefault ||
    keyAcceptsNullish
  ) {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Entity "${config.name}" primary key "${keyName}" must be non-optional and non-nullable`,
    );
  }

  if (keyMetadata.kind === "boolean") {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Entity "${config.name}" primary key "${keyName}" must be a string, number, or integer`,
    );
  }
  const keyKind: "string" | "number" | "integer" = keyMetadata.kind;

  if (
    config.optimization?.maxResponseTokens !== undefined &&
    (!Number.isInteger(config.optimization.maxResponseTokens) ||
      config.optimization.maxResponseTokens < 1)
  ) {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Entity "${config.name}" optimization.maxResponseTokens must be a positive integer`,
    );
  }

  // Collection predicates never become scalar projections, sort keys or aggregate operands.
  const collectionFields: Record<string, FieldMetadata> = {};
  const relationsMap: Record<string, readonly string[]> = {};
  const relationMeta: Record<string, CompiledRelationMetadata<TCtx>> = {};
  const lazyRelationNames: string[] = [];

  if (config.relations !== undefined) {
    for (const [relationName, relationConfig] of Object.entries(config.relations)) {
      if (!IDENTIFIER_PATTERN.test(relationName)) {
        throw new TalvyError(
          "INVALID_ENTITY",
          `Entity "${config.name}" relation "${relationName}" must match ${IDENTIFIER_PATTERN.source}`,
        );
      }

      if (
        exposedBaseSet.has(relationName) ||
        getOwnProperty(computedFields, relationName) !== undefined
      ) {
        throw new TalvyError(
          "INVALID_ENTITY",
          `Entity "${config.name}" relation "${relationName}" conflicts with an exposed or computed field`,
        );
      }

      const target = relationConfig.kind === "manyToMany" ? relationConfig.target : undefined;
      if (relationConfig.kind === "manyToMany" && !target) {
        throw new TalvyError("INVALID_ENTITY", `Relation "${relationName}" needs a target entity`);
      }
      const expose = relationConfig.expose ?? target?.expose;
      const rawRelationSchema = target ? z.array(target.exposedSchema) : getOwnProperty(baseShape, relationName);
      if (rawRelationSchema === undefined) {
        throw new TalvyError(
          "INVALID_ENTITY",
          `Entity "${config.name}" relation "${relationName}" does not exist in schema`,
        );
      }

      if (!Array.isArray(expose) || expose.length === 0) {
        throw new TalvyError(
          "INVALID_ENTITY",
          `Entity "${config.name}" relation "${relationName}" must expose at least one field`,
        );
      }

      const lazy = relationConfig.lazy ?? (target !== undefined);
      if (target && !lazy) {
        throw new TalvyError("INVALID_ENTITY", `Many-to-many relation "${relationName}" must be lazy`);
      }
      if (typeof lazy !== "boolean") {
        throw new TalvyError(
          "INVALID_ENTITY",
          `Entity "${config.name}" relation "${relationName}" lazy must be a boolean`,
        );
      }

      const rawRelAccess: unknown = relationConfig.access ?? "authenticated";
      if (rawRelAccess !== "authenticated" && rawRelAccess !== "public") {
        throw new TalvyError(
          "INVALID_ENTITY",
          `Entity "${config.name}" relation "${relationName}" access must be "authenticated" or "public"`,
        );
      }
      const relAccess: EntityAccess = rawRelAccess;
      if (entityAccess === "public" && !lazy && relAccess !== "public") {
        throw new TalvyError(
          "INVALID_ENTITY",
          `Eager relation "${relationName}" on public entity "${config.name}" must explicitly declare access: "public"`,
          {
            hint: 'Set access: "public" on this relation if the joined table is safe for anonymous callers, or set lazy: true so it stays gated behind authentication.',
          },
        );
      }

      const cardinality: RelationCardinality = relationConfig.kind === "manyToMany" ? "many" : relationConfig.cardinality ?? "one";
      if (cardinality !== "one" && cardinality !== "many") {
        throw new TalvyError(
          "INVALID_ENTITY",
          `Entity "${config.name}" relation "${relationName}" cardinality must be "one" or "many"`,
        );
      }

      const maxItemsPerParent =
        relationConfig.maxItemsPerParent ?? DEFAULT_MAX_ITEMS_PER_PARENT;
      if (
        !Number.isInteger(maxItemsPerParent) ||
        maxItemsPerParent < 1 ||
        maxItemsPerParent > MAX_ITEMS_PER_PARENT_CAP
      ) {
        throw new TalvyError(
          "INVALID_ENTITY",
          `Entity "${config.name}" relation "${relationName}" maxItemsPerParent must be an integer between 1 and ${MAX_ITEMS_PER_PARENT_CAP}`,
        );
      }

      const unwrappedRelation = unwrapSchema(rawRelationSchema, relationName);
      let relationShape: Readonly<Record<string, z.core.$ZodType>>;

      switch (cardinality) {
        case "one": {
          if (!(unwrappedRelation.inner instanceof z.ZodObject)) {
            throw new TalvyError(
              "INVALID_ENTITY",
              `Entity "${config.name}" relation "${relationName}" must be a nested ZodObject`,
            );
          }
          relationShape = unwrappedRelation.inner.shape;
          break;
        }
        case "many": {
          if (!(unwrappedRelation.inner instanceof z.ZodArray)) {
            throw new TalvyError(
              "INVALID_ENTITY",
              `Entity "${config.name}" relation "${relationName}" with cardinality "many" must be a ZodArray of ZodObject`,
            );
          }
          const unwrappedItem = unwrapSchema(
            unwrappedRelation.inner.element,
            `${relationName}[]`,
          );
          if (!(unwrappedItem.inner instanceof z.ZodObject)) {
            throw new TalvyError(
              "INVALID_ENTITY",
              `Entity "${config.name}" relation "${relationName}" with cardinality "many" must contain ZodObject items`,
            );
          }
          relationShape = unwrappedItem.inner.shape;
          break;
        }
        default: {
          const _exhaustive: never = cardinality;
          return _exhaustive;
        }
      }

      const exposedRelationShape: Record<string, z.core.$ZodType> = {};
      const exposedRelationFields = new Set<string>();

      for (const relField of expose) {
        if (target && !target.expose.includes(relField)) {
          throw new TalvyError("INVALID_ENTITY", `Relation "${relationName}" cannot expose "${relField}" on "${target.name}"`);
        }
        if (exposedRelationFields.has(relField)) {
          throw new TalvyError(
            "INVALID_ENTITY",
            `Entity "${config.name}" relation "${relationName}" has duplicate exposed field "${relField}"`,
          );
        }

        const rawRelFieldSchema = getOwnProperty(relationShape, relField);
        if (rawRelFieldSchema === undefined) {
          throw new TalvyError(
            "INVALID_ENTITY",
            `Entity "${config.name}" relation "${relationName}" cannot expose unknown field "${relField}"`,
          );
        }

        const path = `${relationName}.${relField}`;
        const unwrappedRelField = unwrapSchema(rawRelFieldSchema, path);
        const info = inferFieldInfo(unwrappedRelField.inner, path);

        exposedRelationFields.add(relField);
        exposedRelationShape[relField] = rawRelFieldSchema;

        if (cardinality === "one" || target) {
          const isFieldNullable = unwrappedRelField.isNullable || unwrappedRelation.isNullable;
          const metadata: FieldMetadata = {
            path,
            column: relField,
            relationName,
            kind: info.kind,
            allowedOps: target ? [] : defaultAllowedOpsForKind(info.kind),
            whereOps: target
              ? getOwnProperty(target.filterOperators, relField) ?? []
              : defaultWhereOpsForKind(info.kind, isFieldNullable),
            schema: unwrappedRelField.inner,
            ...(info.enumValues !== undefined ? { enumValues: info.enumValues } : {}),
            ...(isFieldNullable ? { nullable: true } : {}),
          };
          if (target) {
            collectionFields[path] = metadata;
          } else {
            fields[path] = metadata;
            fieldList.push(metadata);
          }
        }
      }

      const itemSchema = z.object(exposedRelationShape);
      let prunedRelationSchema: z.ZodType =
        cardinality === "many" ? z.array(itemSchema) : itemSchema;
      if (unwrappedRelation.isNullable) {
        prunedRelationSchema = prunedRelationSchema.nullable();
      }
      if (unwrappedRelation.isOptional || lazy) {
        prunedRelationSchema = prunedRelationSchema.optional();
      }
      if (unwrappedRelation.isReadonly) {
        prunedRelationSchema = prunedRelationSchema.readonly();
      }

      if (!target) exposedShape[relationName] = prunedRelationSchema;
      relationsMap[relationName] = [...expose];
      relationMeta[relationName] = {
        access: relAccess,
        ...(target ? {
          manyToMany: true,
          targetEntity: target.name,
          targetAccess: target.access,
          ...(target.authorizeRead !== undefined ? { targetAuthorizeRead: target.authorizeRead } : {}),
          authorizeRead: (request: ScopeRequest<TCtx | null>) => authorizeRelationRead(target, request),
        } : {}),
        name: relationName,
        expose: [...expose],
        lazy,
        cardinality,
        maxItemsPerParent,
        itemSchema,
      };
      if (lazy) {
        lazyRelationNames.push(relationName);
      }
    }
  }

  const exposedSchema = z.object(exposedShape);

  const isSortableOrAggregatable = (field: FieldMetadata): boolean => {
    if (field.computed !== true) {
      return true;
    }
    return getOwnProperty(computedFields, field.path)?.mapFilter !== undefined;
  };

  const defaultOrderBy: OrderBySpec = config.defaultOrderBy ?? {
    field: keyName,
    direction: "asc",
  };

  const defaultOrderField = getOwnProperty(fields, defaultOrderBy.field);
  if (defaultOrderField === undefined || !isSortableOrAggregatable(defaultOrderField)) {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Entity "${config.name}" defaultOrderBy field "${defaultOrderBy.field}" must be a sortable exposed field`,
    );
  }
  if (defaultOrderBy.direction !== "asc" && defaultOrderBy.direction !== "desc") {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Entity "${config.name}" defaultOrderBy direction must be "asc" or "desc"`,
    );
  }

  const filterRules: Record<string, FilterRule> = {};
  const filterShape: Record<string, z.ZodType> = {};
  const whereAllowedOpsByField: Record<string, readonly FilterOperator[]> = {};

  const filterField = (path: string) => getOwnProperty(fields, path) ?? getOwnProperty(collectionFields, path);
  const configuredFilters: (readonly [FieldMetadata, readonly FilterOperator[]])[] = [];
  if (config.filters !== undefined) {
    for (const [path, ops] of Object.entries(config.filters)) {
      const field = filterField(path);
      if (field === undefined) {
        throw new TalvyError(
          "INVALID_ENTITY",
          `Entity "${config.name}" filter path "${path}" is not an exposed field`,
        );
      }

      const validOps = new Set(field.whereOps);
      const seenOps = new Set<FilterOperator>();
      for (const op of ops) {
        if (!validOps.has(op)) {
          throw new TalvyError(
            "INVALID_ENTITY",
            `Entity "${config.name}" filter operator "${op}" is not allowed for field "${path}" (${field.kind})`,
          );
        }
        if (seenOps.has(op)) {
          throw new TalvyError(
            "INVALID_ENTITY",
            `Entity "${config.name}" has duplicate filter operator "${op}" for field "${path}"`,
          );
        }
        seenOps.add(op);
      }

      configuredFilters.push([field, ops]);
      whereAllowedOpsByField[path] = [...ops];
    }
  } else {
    for (const field of [...fieldList, ...Object.values(collectionFields)]) {
      if (field.allowedOps.length > 0) {
        configuredFilters.push([field, field.allowedOps]);
      }
      if (field.whereOps.length > 0) {
        whereAllowedOpsByField[field.path] = field.whereOps;
      }
    }
  }

  for (const [field, ops] of configuredFilters) {
    for (const op of ops) {
      const paramName = filterParamNameForOp(field.path, op);
      if (RESERVED_FILTER_KEYS.has(paramName)) {
        throw new TalvyError(
          "INVALID_ENTITY",
          `Entity "${config.name}" filter parameter "${paramName}" collides with a reserved query key`,
        );
      }
      if (getOwnProperty(filterRules, paramName) !== undefined) {
        throw new TalvyError(
          "INVALID_ENTITY",
          `Entity "${config.name}" has colliding filter parameter "${paramName}"`,
        );
      }

      filterRules[paramName] = {
        paramName,
        path: field.path,
        column: field.column,
        relationName: field.relationName,
        operator: op,
        kind: field.kind,
      };
      filterShape[paramName] = z.preprocess((value) => normalizeFilterValueForField(field.kind, op, value), filterValueSchemaForOp(field, op)).exactOptional();
    }
  }

  const orderByOptions: string[] = [];
  const orderByLookup = new Map<string, OrderBySpec>();
  for (const field of fieldList) {
    if (!isSortableOrAggregatable(field)) {
      continue;
    }
    const ascKey = `${field.path}:asc`;
    const descKey = `${field.path}:desc`;
    orderByOptions.push(ascKey, descKey);
    orderByLookup.set(ascKey, { field: field.path, direction: "asc" });
    orderByLookup.set(descKey, { field: field.path, direction: "desc" });
  }

  const aggregateSpecs: Record<string, AggregateSpec> = {
    count: { kind: "count" },
  };
  const aggregateNames: string[] = ["count"];

  for (const field of fieldList) {
    if (!isSortableOrAggregatable(field)) {
      continue;
    }
    const computedDef =
      config.computed !== undefined && Object.prototype.hasOwnProperty.call(config.computed, field.path)
        ? config.computed[field.path]
        : undefined;
    if (computedDef !== undefined && computedDef.mapFilter?.fromAggregate === undefined) {
      continue;
    }
    if (field.kind === "number" || field.kind === "integer") {
      const numericKinds = ["sum", "avg", "min", "max"] as const;
      for (const aggKind of numericKinds) {
        const aggName = `${aggKind}_${field.path}`;
        aggregateSpecs[aggName] = { kind: aggKind, field: field.path };
        aggregateNames.push(aggName);
      }
    }
  }

  const orderByTuple = toNonEmptyTuple(orderByOptions, "orderBy option");
  const aggregateTuple = toNonEmptyTuple(aggregateNames, "aggregate name");

  filterShape["orderBy"] = z.enum([...orderByTuple, ...aggregateNames.flatMap((name) => [name + ":asc", name + ":desc"])]).exactOptional();
  filterShape["groupBy"] = z.array(z.string().min(1)).min(1).max(5).exactOptional();
  filterShape["limit"] = z.number().int().min(1).exactOptional();
  filterShape["offset"] = z.number().int().min(0).max(MAX_QUERY_OFFSET).exactOptional();
  filterShape["aggregate"] = z.enum(aggregateTuple).exactOptional();

  const filterSchema = z.strictObject(filterShape, {
    error: (issue) =>
      issue.code === "unrecognized_keys"
        ? `Unknown: ${issue.keys.join(", ")}.`
        : undefined,
  });
  const idsSchema = z.array(keyMetadata.schema).min(1).max(maxRows);

  const compiledActions: Record<string, CompiledAction<TRow, TCtx, TTx>> = {};
  const actionSchemas: Record<string, z.ZodObject<z.ZodRawShape>> = {};
  const actionNames: string[] = [];

  if (config.actions !== undefined) {
    for (const [actionName, actionDef] of Object.entries(config.actions)) {
      const compiled = compileAction(actionName, actionDef);
      compiledActions[actionName] = compiled;
      actionSchemas[actionName] = compiled.paramSchema;
      actionNames.push(actionName);
    }
  }

  const isPublicRelationMeta = (meta: CompiledRelationMetadata<TCtx> | undefined): boolean =>
    meta !== undefined &&
    meta.access === "public" &&
    (!meta.manyToMany || (meta.targetAccess === "public" && meta.targetAuthorizeRead === undefined));

  const isPublicFieldMetadata = (field: FieldMetadata): boolean =>
    field.relationName === null || isPublicRelationMeta(getOwnProperty(relationMeta, field.relationName));

  const parseOrderBy = (raw?: string | OrderBySpec, options?: ParseQueryOptions): OrderBySpec => {
    const publicOnly = options?.publicOnly === true;
    if (raw === undefined) {
      return defaultOrderBy;
    }
    let resolved: OrderBySpec | undefined;
    if (typeof raw === "string") {
      resolved = orderByLookup.get(raw);
    } else if (
      typeof raw === "object" &&
      raw !== null &&
      (raw.direction === "asc" || raw.direction === "desc")
    ) {
      resolved = orderByLookup.get(`${raw.field}:${raw.direction}`);
    }
    if (resolved !== undefined) {
      const resolvedField = getOwnProperty(fields, resolved.field);
      if (publicOnly && resolvedField !== undefined && !isPublicFieldMetadata(resolvedField)) {
        throw new TalvyError("UNAUTHORIZED", "Authentication required");
      }
      return resolved;
    }
    if (typeof raw === "string") {
      throw new TalvyError(
        "INVALID_INPUT",
        `Invalid orderBy "${raw}" for entity "${config.name}"`,
      );
    }
    const exposedPaths = fieldList
      .filter((field) => isSortableOrAggregatable(field) && (!publicOnly || isPublicFieldMetadata(field)))
      .map((field) => field.path)
      .join(", ");
    throw new TalvyError(
      "INVALID_INPUT",
      `Invalid orderBy specification for entity "${config.name}"`,
      {
        hint: `Use "<field>:asc" or "<field>:desc" with one of the exposed fields: ${exposedPaths}.`,
      },
    );
  };

  const parseAggregate = (name?: string, options?: ParseQueryOptions): AggregateSpec => {
    const publicOnly = options?.publicOnly === true;
    if (name === undefined) {
      return { kind: "count" };
    }
    const spec = getOwnProperty(aggregateSpecs, name);
    if (spec === undefined) {
      const visibleAggNames = publicOnly
        ? aggregateNames.filter((aggName) => {
            const aggSpec = getOwnProperty(aggregateSpecs, aggName);
            if (aggSpec === undefined || aggSpec.kind === "count") {
              return true;
            }
            const field = getOwnProperty(fields, aggSpec.field);
            return field !== undefined && isPublicFieldMetadata(field);
          })
        : aggregateNames;
      throw new TalvyError(
        "INVALID_INPUT",
        `Unknown aggregate "${name}" for entity "${config.name}"`,
        {
          hint: `Use one of the valid aggregates for "${config.name}": ${visibleAggNames.join(", ")}.`,
        },
      );
    }
    if (publicOnly && spec.kind !== "count") {
      const field = getOwnProperty(fields, spec.field);
      if (field !== undefined && !isPublicFieldMetadata(field)) {
        throw new TalvyError("UNAUTHORIZED", "Authentication required");
      }
    }
    return spec;
  };

  const buildCondition = (
    field: FieldMetadata,
    op: FilterOperator,
    rawValue: unknown,
  ): ParsedFilterCondition => {
    if (op === "eq" && rawValue === null) {
      if (field.nullable !== true) {
        throw new TalvyError(
          "INVALID_INPUT",
          `Field "${field.path}" is not nullable on entity "${config.name}"`,
        );
      }
      const computed =
        field.computed === true ? getOwnProperty(computedFields, field.path) : undefined;
      if (computed !== undefined) {
        const mapFilter = computed.mapFilter;
        if (mapFilter === undefined) {
          throw new TalvyError(
            "INVALID_INPUT",
            `Computed field "${field.path}" on entity "${config.name}" is not filterable`,
          );
        }
        return {
          path: field.path,
          column: field.column,
          relationName: null,
          operator: "isNull",
          kind: field.kind,
          value: true,
          sourceColumn: mapFilter.column,
          sourceValue: true,
        };
      }
      return {
        path: field.path,
        column: field.column,
        relationName: field.relationName,
        operator: "isNull",
        kind: field.kind,
        value: true,
      };
    }

    const valueSchema = filterValueSchemaForOp(field, op);
    const parsedVal = valueSchema.safeParse(normalizeFilterValueForField(field.kind, op, rawValue));
    if (!parsedVal.success) {
      throw new TalvyError(
        "INVALID_INPUT",
        `Invalid "${op}" filter value for field "${field.path}" on entity "${config.name}"`,
        { details: parsedVal.error.issues },
      );
    }
    const value = parsedVal.data;
    const computed = field.computed === true ? getOwnProperty(computedFields, field.path) : undefined;
    if (computed !== undefined) {
      const mapFilter = computed.mapFilter;
      if (mapFilter === undefined) {
        throw new TalvyError(
          "INVALID_INPUT",
          `Computed field "${field.path}" on entity "${config.name}" is not filterable`,
        );
      }
      const effectiveOp = mapFilter.ascending === false ? flipComparisonOp(op) : op;
      const sourceValue = mapFilterValue(field.path, mapFilter, value, op);
      return {
        path: field.path,
        column: field.column,
        relationName: null,
        operator: effectiveOp,
        kind: field.kind,
        value,
        sourceColumn: mapFilter.column,
        sourceValue,
      };
    }
    return {
      path: field.path,
      column: field.column,
      relationName: field.relationName,
      operator: op,
      kind: field.kind,
      value,
    };
  };

  const filterablePaths = Object.keys(whereAllowedOpsByField).filter((path) => whereAllowedOpsByField[path]?.length);
  const relationFilters = new Map<string, string | undefined>();
  const publicRelationFilters = new Map<string, string | undefined>();
  for (const relation of Object.values(relationMeta)) {
    const isPublicRel = isPublicRelationMeta(relation);
    if (relation.manyToMany) {
      relationFilters.set(relation.name, undefined);
      if (isPublicRel) {
        publicRelationFilters.set(relation.name, undefined);
      }
      continue;
    }
    if (relation.cardinality !== "one") continue;
    const declaration = config.relations?.[relation.name];
    const localId = declaration?.kind === "manyToMany" ? undefined : declaration?.localIdField;
    const alias = !relation.expose.includes("id") && localId && getOwnProperty(whereAllowedOpsByField, localId)?.length
      ? localId : undefined;
    relationFilters.set(relation.name, alias);
    if (isPublicRel) {
      publicRelationFilters.set(relation.name, alias);
    }
  }

  const parseConditions = (
    where: Readonly<Record<string, unknown>>,
    publicOnly = false,
  ): readonly ParsedFilterCondition[] => {
    const conditions: ParsedFilterCondition[] = [];
    const visibleFilterablePaths = publicOnly
      ? filterablePaths.filter((path) => {
          const field = filterField(path);
          return field !== undefined && isPublicFieldMetadata(field);
        })
      : filterablePaths;

    for (const [fieldPath, rawSpec] of Object.entries(where)) {
      if (rawSpec === undefined) {
        throw new TalvyError("INVALID_INPUT", `Missing filter value for "${fieldPath}"`);
      }
      const field = filterField(fieldPath);
      if (publicOnly && field !== undefined && !isPublicFieldMetadata(field)) {
        throw new TalvyError("UNAUTHORIZED", "Authentication required");
      }
      const dotIdx = fieldPath.indexOf(".");
      if (publicOnly && dotIdx > 0) {
        const relName = fieldPath.slice(0, dotIdx);
        const relMeta = getOwnProperty(relationMeta, relName);
        if (relMeta !== undefined && !isPublicRelationMeta(relMeta)) {
          throw new TalvyError("UNAUTHORIZED", "Authentication required");
        }
      }
      const allowedOps = getOwnProperty(whereAllowedOpsByField, fieldPath);
      if (field === undefined || allowedOps === undefined || allowedOps.length === 0) {
        throw new TalvyError(
          "INVALID_INPUT",
          `Field "${fieldPath}" cannot be filtered on entity "${config.name}"`,
          {
            hint:
              visibleFilterablePaths.length > 0
                ? `Filterable fields for "${config.name}": ${visibleFilterablePaths.join(", ")}.`
                : `Entity "${config.name}" does not allow filtering.`,
          },
        );
      }

      const allowedSet = new Set(allowedOps);
      if (isNonArrayObject(rawSpec) && !(rawSpec instanceof Date)) {
        const entries = Object.entries(rawSpec);
        if ((Object.hasOwn(rawSpec, "gt") && Object.hasOwn(rawSpec, "gte")) ||
            (Object.hasOwn(rawSpec, "lt") && Object.hasOwn(rawSpec, "lte"))) {
          throw new TalvyError("INVALID_INPUT", `Use only one lower and one upper bound for "${fieldPath}"`);
        }
        if (entries.length === 0) {
          throw new TalvyError(
            "INVALID_INPUT",
            `Filter object for "${fieldPath}" on entity "${config.name}" must specify at least one operator`,
            { hint: `Allowed operators for "${fieldPath}": ${allowedOps.join(", ")}.` },
          );
        }
        for (const [opKey, opVal] of entries) {
          if (!isFilterOperatorKey(opKey) || !allowedSet.has(opKey)) {
            throw new TalvyError(
              "INVALID_INPUT",
              `Operator "${opKey}" is not allowed for field "${fieldPath}" on entity "${config.name}"`,
              { hint: `Allowed operators for "${fieldPath}": ${allowedOps.join(", ")}.` },
            );
          }
          conditions.push(buildCondition(field, opKey, opVal));
        }
      } else {
        if (!allowedSet.has("eq")) {
          throw new TalvyError(
            "INVALID_INPUT",
            `Equality filter is not allowed for field "${fieldPath}" on entity "${config.name}"`,
            { hint: `Allowed operators for "${fieldPath}": ${allowedOps.join(", ")}.` },
          );
        }
        conditions.push(buildCondition(field, "eq", rawSpec));
      }
    }

    return conditions;
  };

  const parseWhere = (where: unknown, options?: ParseQueryOptions) => {
    const publicOnly = options?.publicOnly === true;
    return parseConditions(
      normalizeWhereInput(where, publicOnly ? publicRelationFilters : relationFilters),
      publicOnly,
    );
  };

  const parseRequestedFields = (
    rawFields: unknown,
    publicOnly = false,
  ): {
    readonly baseFields: readonly string[];
    readonly relationFields: Readonly<Record<string, readonly string[]>>;
    readonly autoInclude: readonly string[];
  } => {
    if (!Array.isArray(rawFields) || rawFields.length === 0) {
      throw new TalvyError(
        "INVALID_INPUT",
        `"fields" for entity "${config.name}" must be a non-empty array of field names`,
      );
    }

    const baseFields: string[] = [];
    const seenBase = new Set<string>();
    const relFieldSets = new Map<string, Set<string>>();
    const relFieldLists = new Map<string, string[]>();
    const autoInclude: string[] = [];
    const seenAutoInclude = new Set<string>();
    const validFieldPaths = fieldList
      .filter((f) => !publicOnly || isPublicFieldMetadata(f))
      .map((f) => f.path);

    for (const entry of rawFields) {
      if (typeof entry !== "string" || entry.length === 0) {
        throw new TalvyError(
          "INVALID_INPUT",
          `Every entry in "fields" for entity "${config.name}" must be a non-empty string`,
        );
      }

      const dotIndex = entry.indexOf(".");
      if (dotIndex > 0) {
        const relName = entry.slice(0, dotIndex);
        const relCol = entry.slice(dotIndex + 1);
        const relMeta = getOwnProperty(relationMeta, relName);
        if (publicOnly && relMeta !== undefined && !isPublicRelationMeta(relMeta)) {
          throw new TalvyError("UNAUTHORIZED", "Authentication required");
        }
        if (relMeta !== undefined && relMeta.lazy && relMeta.expose.includes(relCol)) {
          let set = relFieldSets.get(relName);
          let list = relFieldLists.get(relName);
          if (set === undefined || list === undefined) {
            set = new Set<string>();
            list = [];
            relFieldSets.set(relName, set);
            relFieldLists.set(relName, list);
          }
          if (set.has(relCol)) {
            throw new TalvyError(
              "INVALID_INPUT",
              `Duplicate field "${entry}" in "fields" for entity "${config.name}"`,
            );
          }
          set.add(relCol);
          list.push(relCol);
          if (!seenAutoInclude.has(relName)) {
            seenAutoInclude.add(relName);
            autoInclude.push(relName);
          }
          continue;
        }
      }

      const directField = getOwnProperty(fields, entry);
      if (directField !== undefined) {
        if (publicOnly && !isPublicFieldMetadata(directField)) {
          throw new TalvyError("UNAUTHORIZED", "Authentication required");
        }
        if (seenBase.has(entry)) {
          throw new TalvyError(
            "INVALID_INPUT",
            `Duplicate field "${entry}" in "fields" for entity "${config.name}"`,
          );
        }
        seenBase.add(entry);
        baseFields.push(entry);
        continue;
      }

      const directRelation = getOwnProperty(relationMeta, entry);
      if (directRelation !== undefined) {
        if (publicOnly && !isPublicRelationMeta(directRelation)) {
          throw new TalvyError("UNAUTHORIZED", "Authentication required");
        }
        if (directRelation.lazy) {
          if (!seenAutoInclude.has(entry)) {
            seenAutoInclude.add(entry);
            autoInclude.push(entry);
          }
        } else {
          for (const relCol of directRelation.expose) {
            const dotPath = `${entry}.${relCol}`;
            if (!seenBase.has(dotPath)) {
              seenBase.add(dotPath);
              baseFields.push(dotPath);
            }
          }
        }
        continue;
      }

      throw new TalvyError(
        "INVALID_INPUT",
        `Unknown field "${entry}" in "fields" for entity "${config.name}"`,
        { hint: `Exposed fields for "${config.name}": ${validFieldPaths.join(", ")}.` },
      );
    }

    const relationFields: Record<string, readonly string[]> = {};
    for (const [relName, list] of relFieldLists.entries()) {
      relationFields[relName] = list;
    }

    return { baseFields, relationFields, autoInclude };
  };

  const parseInclude = (
    rawInclude: unknown,
    publicOnly = false,
  ): {
    readonly lazy: readonly string[];
    readonly eager: readonly string[];
  } => {
    if (!Array.isArray(rawInclude) || rawInclude.length === 0) {
      throw new TalvyError(
        "INVALID_INPUT",
        `"include" for entity "${config.name}" must be a non-empty array of relation names`,
      );
    }
    const lazy: string[] = [];
    const eager: string[] = [];
    const seen = new Set<string>();
    const allRelationNames = Object.keys(relationMeta).filter(
      (name) => !publicOnly || isPublicRelationMeta(getOwnProperty(relationMeta, name)),
    );
    const visibleLazyNames = lazyRelationNames.filter(
      (name) => !publicOnly || isPublicRelationMeta(getOwnProperty(relationMeta, name)),
    );
    for (const item of rawInclude) {
      if (typeof item !== "string" || item.length === 0) {
        throw new TalvyError(
          "INVALID_INPUT",
          `Every entry in "include" for entity "${config.name}" must be a non-empty string`,
        );
      }
      if (seen.has(item)) {
        throw new TalvyError(
          "INVALID_INPUT",
          `Duplicate relation "${item}" in "include" for entity "${config.name}"`,
        );
      }
      const meta = getOwnProperty(relationMeta, item);
      if (meta === undefined) {
        throw new TalvyError(
          "INVALID_INPUT",
          `Relation "${item}" is not a declared relation on entity "${config.name}"`,
          {
            hint:
              visibleLazyNames.length > 0
                ? `Lazy relations for "${config.name}": ${visibleLazyNames.join(", ")}.`
                : allRelationNames.length > 0
                  ? `Declared relations for "${config.name}": ${allRelationNames.join(", ")}.`
                  : `Entity "${config.name}" has no relations.`,
          },
        );
      }
      if (publicOnly && !isPublicRelationMeta(meta)) {
        throw new TalvyError("UNAUTHORIZED", "Authentication required");
      }
      seen.add(item);
      if (meta.lazy) {
        lazy.push(item);
      } else {
        eager.push(item);
      }
    }
    return { lazy, eager };
  };

  const parseFilter = (input?: unknown, options?: ParseQueryOptions): ParsedFilterQuery => {
    const publicOnly = options?.publicOnly === true;
    const candidate = normalizeQueryInput(input === undefined ? {} : input);
    if (!isNonArrayObject(candidate)) {
      throw new TalvyError(
        "INVALID_INPUT",
        `Invalid query filter for entity "${config.name}"`,
      );
    }

    const rawWhere =
      Object.prototype.hasOwnProperty.call(candidate, "where") &&
      getOwnProperty(filterRules, "where") === undefined
        ? normalizeWhereInput(
            candidate["where"],
            publicOnly ? publicRelationFilters : relationFilters,
          )
        : undefined;
    const rawFields =
      Object.prototype.hasOwnProperty.call(candidate, "fields") &&
      getOwnProperty(filterRules, "fields") === undefined
        ? candidate["fields"]
        : undefined;
    const rawInclude =
      Object.prototype.hasOwnProperty.call(candidate, "include") &&
      getOwnProperty(filterRules, "include") === undefined
        ? candidate["include"]
        : undefined;
    const rawLimitPerParent =
      Object.prototype.hasOwnProperty.call(candidate, "limitPerParent") &&
      getOwnProperty(filterRules, "limitPerParent") === undefined
        ? candidate["limitPerParent"]
        : undefined;

    const hasExtendedKeys =
      rawWhere !== undefined ||
      rawFields !== undefined ||
      rawInclude !== undefined ||
      rawLimitPerParent !== undefined;

    let flatCandidate: Readonly<Record<string, unknown>> = candidate;
    if (hasExtendedKeys) {
      const stripped: Record<string, unknown> = Object.create(null);
      for (const [key, value] of Object.entries(candidate)) {
        if (
          (key === "where" && rawWhere !== undefined) ||
          (key === "fields" && rawFields !== undefined) ||
          (key === "include" && rawInclude !== undefined) ||
          (key === "limitPerParent" && rawLimitPerParent !== undefined)
        ) {
          continue;
        }
        stripped[key] = value;
      }
      flatCandidate = stripped;
    }

    const parsed = filterSchema.safeParse(flatCandidate);
    if (!parsed.success) {
      const visibleLazyNames = publicOnly
        ? lazyRelationNames.filter((name) => isPublicRelationMeta(getOwnProperty(relationMeta, name)))
        : lazyRelationNames;
      const visibleFilterable = publicOnly
        ? filterablePaths.filter((path) => {
            const field = filterField(path);
            return field !== undefined && isPublicFieldMetadata(field);
          })
        : filterablePaths;
      const issueSummary = publicOnly ? undefined : describeIssues(parsed.error);
      const optionsSummary = `Options: where, fields${visibleLazyNames.length > 0 ? ", include" : ""}, orderBy, limit (1..${maxRows}), offset, aggregate, groupBy.`;
      const filterHint =
        visibleFilterable.length > 0
          ? `Use structured where with fields: ${visibleFilterable.join(", ")}. ${optionsSummary}`
          : optionsSummary;
      throw new TalvyError(
        "INVALID_INPUT",
        `Invalid query filter for entity "${config.name}"`,
        {
          ...(publicOnly ? {} : { details: parsed.error.issues }),
          hint: issueSummary !== undefined ? `${issueSummary} ${filterHint}` : filterHint,
        },
      );
    }

    const data: Record<string, unknown> = parsed.data;
    const filters: Record<string, unknown> = {};
    const flatConditions: ParsedFilterCondition[] = [];
    for (const [paramName, value] of Object.entries(data)) {
      if (RESERVED_FILTER_KEYS.has(paramName) || value === undefined) {
        continue;
      }
      const rule = getOwnProperty(filterRules, paramName);
      const field = rule !== undefined ? filterField(rule.path) : undefined;
      if (publicOnly && field !== undefined && !isPublicFieldMetadata(field)) {
        throw new TalvyError("UNAUTHORIZED", "Authentication required");
      }
      filters[paramName] = value;
      if (rule !== undefined && field !== undefined) {
        flatConditions.push(buildCondition(field, rule.operator, value));
      }
    }

    const whereConditions = rawWhere !== undefined ? parseConditions(rawWhere, publicOnly) : [];
    // A card repeats its query, and `patchQuery` replaces the flat names. What has no free flat name stays in `where`.
    const where: Record<string, Record<string, unknown>> = {};
    for (const [path, spec] of Object.entries(rawWhere ?? {})) {
      const field = filterField(path);
      for (const [operator, value] of Object.entries(isNonArrayObject(spec) && !(spec instanceof Date) ? spec : { eq: spec })) {
        if (value === undefined) continue;
        const flatName = isFilterOperatorKey(operator) ? filterParamNameForOp(path, operator) : operator;
        const isNullEquality = operator === "eq" && value === null;
        let normalizedVal: unknown = value;
        if (!isNullEquality && field !== undefined && isFilterOperatorKey(operator)) {
          const parsedVal = filterValueSchemaForOp(field, operator).safeParse(
            normalizeFilterValueForField(field.kind, operator, value),
          );
          if (parsedVal.success) {
            normalizedVal = parsedVal.data;
          }
        }
        const flatSchema = getOwnProperty(filterShape, flatName);
        const flatCheck =
          !isNullEquality &&
          getOwnProperty(filterRules, flatName)?.path === path &&
          !(flatName in filters) &&
          flatSchema !== undefined
            ? flatSchema.safeParse(normalizedVal)
            : undefined;
        if (flatCheck?.success === true) {
          filters[flatName] = flatCheck.data;
        } else {
          where[path] = { ...where[path], [operator]: isNullEquality ? null : normalizedVal };
        }
      }
    }
    const allConditions = [...flatConditions, ...whereConditions];

    let parsedFields: readonly string[] | undefined;
    let relationFields: Readonly<Record<string, readonly string[]>> | undefined;
    let autoInclude: readonly string[] = [];
    if (rawFields !== undefined) {
      const resolved = parseRequestedFields(rawFields, publicOnly);
      parsedFields = resolved.baseFields;
      if (Object.keys(resolved.relationFields).length > 0) {
        relationFields = resolved.relationFields;
      }
      autoInclude = resolved.autoInclude;
    }

    let include: readonly string[] | undefined;
    if (rawInclude !== undefined) {
      const explicitInclude = parseInclude(rawInclude, publicOnly);
      if (parsedFields !== undefined && explicitInclude.eager.length > 0) {
        const mergedFields = [...parsedFields];
        const fieldSet = new Set(mergedFields);
        for (const relName of explicitInclude.eager) {
          const rel = getOwnProperty(relationMeta, relName);
          if (rel === undefined) {
            continue;
          }
          for (const relCol of rel.expose) {
            const dotPath = `${relName}.${relCol}`;
            if (!fieldSet.has(dotPath)) {
              fieldSet.add(dotPath);
              mergedFields.push(dotPath);
            }
          }
        }
        parsedFields = mergedFields;
      }
      const merged = [...explicitInclude.lazy];
      for (const rel of autoInclude) {
        if (!merged.includes(rel)) {
          merged.push(rel);
        }
      }
      if (merged.length > 0) {
        include = merged;
      }
    } else if (autoInclude.length > 0) {
      include = autoInclude;
    }

    let limitPerParent: number | undefined;
    if (rawLimitPerParent !== undefined) {
      if (
        typeof rawLimitPerParent !== "number" ||
        !Number.isInteger(rawLimitPerParent) ||
        rawLimitPerParent < 1 ||
        rawLimitPerParent > MAX_ITEMS_PER_PARENT_CAP
      ) {
        throw new TalvyError(
          "INVALID_INPUT",
          `"limitPerParent" for entity "${config.name}" must be an integer between 1 and ${MAX_ITEMS_PER_PARENT_CAP}`,
        );
      }
      limitPerParent = rawLimitPerParent;
    }

    const rawOrderBy = data["orderBy"];

    const rawLimit = data["limit"];
    const limit = typeof rawLimit === "number" ? Math.min(rawLimit, maxRows) : defaultLimit;

    const rawOffset = data["offset"];
    const offset = typeof rawOffset === "number" ? rawOffset : 0;

    const rawAggregate = data["aggregate"];
    const aggregateName = typeof rawAggregate === "string" ? rawAggregate : "count";
    const aggregate = parseAggregate(aggregateName, options);

    const groupBy = z.array(z.string()).optional().parse(data["groupBy"]);
    let orderBy: OrderBySpec;
    if (groupBy === undefined) {
      orderBy = parseOrderBy(typeof rawOrderBy === "string" ? rawOrderBy : undefined, options);
    } else {
      if (parsedFields || rawInclude !== undefined || limitPerParent !== undefined || new Set(groupBy).size !== groupBy.length) {
        throw new TalvyError("INVALID_INPUT", "Use distinct groupBy fields without fields or include");
      }
      for (const path of groupBy) {
        const field = getOwnProperty(fields, path);
        if (publicOnly && field !== undefined && !isPublicFieldMetadata(field)) {
          throw new TalvyError("UNAUTHORIZED", "Authentication required");
        }
        if (!field || field.computed || path === "count" || path === aggregateName) {
          throw new TalvyError("INVALID_INPUT", `Cannot group by "${path}"`);
        }
      }
      const [field, direction] = typeof rawOrderBy === "string" ? rawOrderBy.split(":") : [groupBy[0], "asc"];
      if (!field || (!groupBy.includes(field) && field !== "count" && field !== aggregateName)) {
        throw new TalvyError("INVALID_INPUT", "Order by a group key, count or the requested aggregate");
      }
      orderBy = { field, direction: direction === "desc" ? "desc" : "asc" };
    }

    const hasComputedCondition = allConditions.some((c) => c.sourceColumn !== undefined);

    return {
      filters,
      ...(Object.keys(where).length > 0 ? { where } : {}),
      ...(rawWhere !== undefined || hasComputedCondition
        ? { conditions: allConditions }
        : {}),
      ...(parsedFields !== undefined ? { fields: parsedFields } : {}),
      ...(include !== undefined ? { include } : {}),
      ...(relationFields !== undefined ? { relationFields } : {}),
      ...(limitPerParent !== undefined ? { limitPerParent } : {}),
      orderBy,
      limit,
      offset,
      aggregate,
      aggregateName,
      ...(groupBy ? { groupBy } : {}),
    };
  };

  const parseRow = (raw: unknown): Record<string, unknown> => {
    const parsed = exposedSchema.safeParse(raw);
    if (!parsed.success) {
      throw rejectedRowError(`Row failed exposed schema validation for entity "${config.name}"`, parsed.error);
    }
    return parsed.data;
  };

  const parseProjectedRow = (
    raw: unknown,
    requestedFields: readonly string[],
  ): Record<string, unknown> => {
    if (!isNonArrayObject(raw)) {
      throw new TalvyError(
        "INTERNAL_ERROR",
        `Projected row for entity "${config.name}" must be an object`,
      );
    }

    const baseWanted = new Set<string>();
    const relWanted = new Map<string, Set<string>>();
    for (const path of requestedFields) {
      const meta = getOwnProperty(fields, path);
      if (meta === undefined) {
        throw new TalvyError(
          "INVALID_INPUT",
          `Unknown projected field "${path}" for entity "${config.name}"`,
        );
      }
      if (meta.relationName === null) {
        baseWanted.add(meta.column);
      } else {
        let cols = relWanted.get(meta.relationName);
        if (cols === undefined) {
          cols = new Set<string>();
          relWanted.set(meta.relationName, cols);
        }
        cols.add(meta.column);
      }
    }

    const projectedShape: Record<string, z.core.$ZodType> = {};
    for (const col of baseWanted) {
      const fieldSchema = getOwnProperty(exposedShape, col);
      if (fieldSchema !== undefined) {
        projectedShape[col] = fieldSchema;
      }
    }
    for (const [relName, cols] of relWanted.entries()) {
      const relMeta = getOwnProperty(relationMeta, relName);
      if (relMeta === undefined) {
        continue;
      }
      const subShape: Record<string, z.core.$ZodType> = {};
      for (const col of cols) {
        const subSchema = getOwnProperty(relMeta.itemSchema.shape, col);
        if (subSchema !== undefined) {
          subShape[col] = subSchema;
        }
      }
      const rawRelSchema = getOwnProperty(baseShape, relName);
      const unwrappedRel =
        rawRelSchema !== undefined ? unwrapSchema(rawRelSchema, relName) : undefined;
      let relSubSchema: z.ZodType = z.object(subShape);
      if (unwrappedRel?.isNullable) {
        relSubSchema = relSubSchema.nullable();
      }
      if (unwrappedRel?.isOptional || relMeta.lazy) {
        relSubSchema = relSubSchema.optional();
      }
      projectedShape[relName] = relSubSchema;
    }

    const parsed = z.object(projectedShape).safeParse(raw);
    if (!parsed.success) {
      throw rejectedRowError(
        `Projected row failed exposed schema validation for entity "${config.name}"`,
        parsed.error,
      );
    }
    return parsed.data;
  };

  const parseExpandedRelation = (
    relationName: string,
    raw: unknown,
    requestedFields?: readonly string[],
  ): Record<string, unknown> | readonly Record<string, unknown>[] | null => {
    const meta = getOwnProperty(relationMeta, relationName);
    if (meta === undefined) {
      const known = Object.keys(relationMeta);
      throw new TalvyError(
        "INVALID_INPUT",
        `Unknown relation "${relationName}" for entity "${config.name}"`,
        {
          hint:
            known.length > 0
              ? `Valid relations for "${config.name}": ${known.join(", ")}.`
              : `Entity "${config.name}" does not define any expandable relations.`,
        },
      );
    }

    let itemSchema: z.ZodObject<z.ZodRawShape> = meta.itemSchema;
    if (requestedFields !== undefined && requestedFields.length > 0) {
      const subShape: Record<string, z.core.$ZodType> = {};
      for (const field of requestedFields) {
        const subSchema = getOwnProperty(meta.itemSchema.shape, field);
        if (subSchema === undefined) {
          throw new TalvyError(
            "INVALID_INPUT",
            `Unknown field "${field}" on relation "${relationName}" of entity "${config.name}"`,
          );
        }
        subShape[field] = subSchema;
      }
      itemSchema = z.object(subShape);
    }

    switch (meta.cardinality) {
      case "one": {
        const parsed = itemSchema.nullable().safeParse(raw);
        if (!parsed.success) {
          throw rejectedRowError(
            `Expanded relation "${relationName}" failed schema validation for entity "${config.name}"`,
            parsed.error,
          );
        }
        return parsed.data;
      }
      case "many": {
        const parsed = z.array(itemSchema).safeParse(raw);
        if (!parsed.success) {
          throw rejectedRowError(
            `Expanded relation "${relationName}" failed schema validation for entity "${config.name}"`,
            parsed.error,
          );
        }
        return parsed.data;
      }
      default: {
        const _exhaustive: never = meta.cardinality;
        return _exhaustive;
      }
    }
  };

  const getPrimaryId = (row: Readonly<Record<string, unknown>>): EntityId => {
    const rawId = getOwnProperty(row, keyName);
    if (typeof rawId === "string" || typeof rawId === "number") {
      return rawId;
    }
    throw new TalvyError(
      "INTERNAL_ERROR",
      `Row for entity "${config.name}" is missing a valid "${keyName}" primary key`,
    );
  };

  const compiledAdapter: EntityAdapter<TRow, TTx, TCtx | null> =
    config.access === "public"
      ? config.adapter
      : wrapAuthenticatedAdapter(config.adapter);

  const authRead = config.authorizeRead;
  const compiledAuthorizeRead: ((ctx: TCtx | null) => boolean | Promise<boolean>) | undefined =
    authRead === undefined
      ? undefined
      : (ctx) => (hasSession(ctx) ? authRead(ctx) : false);

  return {
    name: config.name,
    access: entityAccess,
    ...(config.description !== undefined ? { description: config.description } : {}),
    key: keyName,
    keyKind,
    expose: [...config.expose],
    computedFields,
    relations: relationsMap,
    relationMeta,
    lazyRelationNames,
    maxRows,
    defaultLimit,
    defaultOrderBy,
    fields,
    fieldList,
    exposedSchema,
    filterRules,
    filterablePaths,
    filterOperators: whereAllowedOpsByField,
    filterSchema,
    idsSchema,
    aggregateSpecs,
    aggregateNames,
    actionSchemas,
    actions: compiledActions,
    actionNames,
    adapter: compiledAdapter,
    ...(config.optimization !== undefined ? { optimization: config.optimization } : {}),
    ...(config.compactPreview !== undefined ? { compactPreview: config.compactPreview } : {}),
    ...(compiledAuthorizeRead !== undefined ? { authorizeRead: compiledAuthorizeRead } : {}),
    parseRow,
    parseProjectedRow,
    parseExpandedRelation,
    parseWhere,
    parseFilter,
    parseAggregate,
    parseOrderBy,
    getPrimaryId,
  };
}

/**
 * Normalizes adapter filter inputs into one uniform list of `ParsedFilterCondition`s.
 * Prefers explicit `conditions` when supplied; otherwise translates legacy flat `filters`.
 */
export function resolveFilterConditions<
  TRow extends Readonly<Record<string, unknown>>,
  TCtx extends TalvyContext,
  TTx,
>(
  entity: CompiledEntity<TRow, TCtx, TTx>,
  filters: Readonly<Record<string, unknown>>,
  conditions?: readonly ParsedFilterCondition[],
): readonly ParsedFilterCondition[] {
  if (conditions !== undefined) {
    for (const condition of conditions) {
      const { relationName, column, path, operator, value } = condition;
      if (relationName === null || !getOwnProperty(entity.relationMeta, relationName)?.manyToMany) continue;
      const permitted = getOwnProperty(entity.filterOperators, path) ?? [];
      // The parser translates equality with null into an isNull predicate.
      const nullEquality = operator === "isNull" && value === true && permitted.includes("eq");
      if (path !== `${relationName}.${column}` || condition.sourceColumn !== undefined ||
          !(permitted.includes(operator) || nullEquality)) {
        throw new TalvyError("INVALID_INPUT", `Invalid collection filter "${path}" for entity "${entity.name}"`);
      }
    }
    return conditions;
  }
  const out: ParsedFilterCondition[] = [];
  for (const [paramName, rawValue] of Object.entries(filters)) {
    if (rawValue === undefined) {
      continue;
    }
    const rule = getOwnProperty(entity.filterRules, paramName);
    if (rule === undefined) {
      throw new TalvyError(
        "INVALID_INPUT",
        `Unknown filter "${paramName}" for entity "${entity.name}"`,
      );
    }
    const computed = getOwnProperty(entity.computedFields, rule.path);
    if (computed?.mapFilter !== undefined) {
      const mapFilter = computed.mapFilter;
      const effectiveOp = mapFilter.ascending === false ? flipComparisonOp(rule.operator) : rule.operator;
      const sourceValue = mapFilterValue(rule.path, mapFilter, rawValue, rule.operator);
      out.push({
        path: rule.path,
        column: rule.column,
        relationName: null,
        operator: effectiveOp,
        kind: rule.kind,
        value: rawValue,
        sourceColumn: mapFilter.column,
        sourceValue,
      });
    } else {
      out.push({
        path: rule.path,
        column: rule.column,
        relationName: rule.relationName,
        operator: rule.operator,
        kind: rule.kind,
        value: rawValue,
      });
    }
  }
  return out;
}
