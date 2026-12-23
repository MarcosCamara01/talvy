import { z } from "zod";
import { strictArguments } from "./arguments.js";
import type { OptimizationConfig } from "./budget.js";
import { TalvyError } from "./errors.js";
import { MAX_QUERY_OFFSET } from "./pagination.js";
import {
  ROW_ACTIONS_KEY,
  type ActionRisk,
  type AggregateSpec,
  type EntityId,
  type FieldKind,
  type FilterOperator,
  type TalvyContext,
} from "./types.js";

const IDENTIFIER_PATTERN = /^[a-zA-Z][a-zA-Z0-9_]*$/;
const RESERVED_FILTER_KEYS = new Set(["orderBy", "limit", "offset", "aggregate"]);
const RESERVED_OPTIONS = [...RESERVED_FILTER_KEYS].join(", ");
const DEFAULT_MAX_ROWS = 100;
const DEFAULT_LIMIT_CAP = 20;
const DEFAULT_MAX_ITEMS_PER_PARENT = 10;
const MAX_ITEMS_PER_PARENT_CAP = 100;

export type OrderDirection = "asc" | "desc";

export type RelationCardinality = "one" | "many";

export interface OrderBySpec {
  readonly field: string;
  readonly direction: OrderDirection;
}

export interface FieldMetadata {
  readonly path: string;
  readonly column: string;
  readonly relationName: string | null;
  readonly kind: FieldKind;
  readonly allowedOps: readonly FilterOperator[];
  readonly schema: z.ZodType;
}

export interface FilterRule {
  readonly paramName: string;
  readonly path: string;
  readonly column: string;
  readonly relationName: string | null;
  readonly operator: FilterOperator;
  readonly kind: FieldKind;
}

export interface ParsedFilterQuery {
  readonly filters: Readonly<Record<string, unknown>>;
  readonly orderBy: OrderBySpec;
  readonly limit: number;
  readonly offset: number;
  readonly aggregate: AggregateSpec;
  readonly aggregateName: string;
}

export interface EntitySelectInput {
  readonly ctx: TalvyContext;
  readonly filters: Readonly<Record<string, unknown>>;
  readonly orderBy: OrderBySpec;
  readonly limit: number;
  /** Matching rows to skip. The runtime always sends it, and a missing value means 0. */
  readonly offset?: number;
  readonly aggregate: AggregateSpec;
}

export interface EntitySelectResult<TRow> {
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

export interface EntityLoadByIdsInput<TTx = unknown> {
  readonly ctx: TalvyContext;
  readonly ids: readonly EntityId[];
  readonly tx?: TTx;
}

export interface EntityExpandInput {
  readonly ctx: TalvyContext;
  readonly parentIds: readonly EntityId[];
  readonly relations: readonly string[];
  readonly limitPerParent?: number;
}

export interface EntityExpandResult {
  readonly expandedByParentId: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly sqlQueries: number;
}

export interface EntityAdapter<TRow, TTx = unknown> {
  select(input: EntitySelectInput): Promise<EntitySelectResult<TRow>>;
  loadByIds(input: EntityLoadByIdsInput<TTx>): Promise<readonly TRow[]>;
  transaction<TResult>(fn: (tx: TTx) => Promise<TResult>): Promise<TResult>;
  expand?(input: EntityExpandInput): Promise<EntityExpandResult>;
}

export type GuardResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

export interface ActionCallbackInput<
  TRow,
  TParams extends z.ZodRawShape,
  TCtx extends TalvyContext,
> {
  readonly ctx: TCtx;
  readonly rows: readonly TRow[];
  readonly params: z.infer<z.ZodObject<TParams>>;
}

export interface ActionAvailabilityInput<TRow, TCtx extends TalvyContext> {
  readonly ctx: TCtx;
  readonly row: TRow;
}

export interface ActionExecuteInput<
  TRow,
  TParams extends z.ZodRawShape,
  TCtx extends TalvyContext,
  TTx,
> {
  readonly ctx: TCtx;
  readonly rows: readonly TRow[];
  readonly ids: readonly EntityId[];
  readonly params: z.infer<z.ZodObject<TParams>>;
  readonly tx: TTx;
}

export interface ActionDefinition<
  TRow,
  TParams extends z.ZodRawShape = z.ZodRawShape,
  TCtx extends TalvyContext = TalvyContext,
  TTx = unknown,
> {
  readonly risk: ActionRisk;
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
  readonly available?: (input: ActionAvailabilityInput<TRow, TCtx>) => boolean | Promise<boolean>;
  readonly authorize: (
    input: ActionCallbackInput<TRow, TParams, TCtx>,
  ) => boolean | Promise<boolean>;
  readonly guard?: (
    input: ActionCallbackInput<TRow, TParams, TCtx>,
  ) => GuardResult | Promise<GuardResult>;
  readonly summarize?: (input: ActionCallbackInput<TRow, TParams, TCtx>) => string;
  readonly execute: (
    input: ActionExecuteInput<TRow, TParams, TCtx, TTx>,
  ) => Promise<unknown>;
}

export function defineAction<
  TParams extends z.ZodRawShape,
  TRow = Record<string, unknown>,
  TCtx extends TalvyContext = TalvyContext,
  TTx = unknown,
>(
  def: Omit<ActionDefinition<TRow, TParams, TCtx, TTx>, "params"> & {
    readonly params: TParams;
  },
): ActionDefinition<TRow, z.ZodRawShape, TCtx, TTx> {
  const strictSchema = z.strictObject(def.params);
  const parseTyped = (
    rawParams: Readonly<Record<string, unknown>>,
  ): z.infer<z.ZodObject<TParams>> => {
    const parsed = strictSchema.safeParse(rawParams);
    if (!parsed.success) {
      throw new TalvyError("INVALID_INPUT", "Invalid action parameters", {
        details: parsed.error.issues,
      });
    }
    return parsed.data;
  };

  const guardFn = def.guard;
  const summarizeFn = def.summarize;

  return {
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
    execute: (input) =>
      def.execute({
        ctx: input.ctx,
        rows: input.rows,
        ids: input.ids,
        params: parseTyped(input.params),
        tx: input.tx,
      }),
  };
}

export interface CompiledActionCallbackInput<TRow, TCtx extends TalvyContext> {
  readonly ctx: TCtx;
  readonly rows: readonly TRow[];
  readonly params: Readonly<Record<string, unknown>>;
}

export interface CompiledActionExecuteInput<TRow, TCtx extends TalvyContext, TTx> {
  readonly ctx: TCtx;
  readonly rows: readonly TRow[];
  readonly ids: readonly EntityId[];
  readonly params: Readonly<Record<string, unknown>>;
  readonly tx: TTx;
}

export interface CompiledAction<
  TRow = Record<string, unknown>,
  TCtx extends TalvyContext = TalvyContext,
  TTx = unknown,
> {
  readonly name: string;
  readonly risk: ActionRisk;
  readonly description?: string;
  readonly discoverable: boolean;
  readonly paramSchema: z.ZodObject<z.ZodRawShape>;
  readonly available?: (input: ActionAvailabilityInput<TRow, TCtx>) => boolean | Promise<boolean>;
  readonly authorize: (
    input: CompiledActionCallbackInput<TRow, TCtx>,
  ) => boolean | Promise<boolean>;
  readonly guard?: (
    input: CompiledActionCallbackInput<TRow, TCtx>,
  ) => GuardResult | Promise<GuardResult>;
  readonly summarize?: (input: CompiledActionCallbackInput<TRow, TCtx>) => string;
  readonly execute: (
    input: CompiledActionExecuteInput<TRow, TCtx, TTx>,
  ) => Promise<unknown>;
}

export interface RelationExposeConfig {
  readonly expose: readonly string[];
  readonly lazy?: boolean;
  readonly cardinality?: RelationCardinality;
  readonly maxItemsPerParent?: number;
}

export interface CompiledRelationMetadata {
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
> {
  readonly name: string;
  readonly schema: z.ZodObject<TShape>;
  readonly expose: readonly (keyof TShape & string)[];
  readonly key?: keyof TShape & string;
  readonly relations?: Readonly<Record<string, RelationExposeConfig>>;
  readonly adapter: EntityAdapter<TRow, TTx>;
  readonly actions?: Readonly<Record<string, ActionDefinition<TRow, z.ZodRawShape, TCtx, TTx>>>;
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
}

export interface CompiledEntity<
  TRow extends Readonly<Record<string, unknown>> = Record<string, unknown>,
  TCtx extends TalvyContext = TalvyContext,
  TTx = unknown,
> {
  readonly name: string;
  readonly description?: string;
  readonly key: string;
  readonly keyKind: "string" | "number" | "integer";
  readonly expose: readonly string[];
  readonly relations: Readonly<Record<string, readonly string[]>>;
  readonly relationMeta: Readonly<Record<string, CompiledRelationMetadata>>;
  readonly lazyRelationNames: readonly string[];
  readonly maxRows: number;
  readonly defaultLimit: number;
  readonly defaultOrderBy: OrderBySpec;
  readonly fields: Readonly<Record<string, FieldMetadata>>;
  readonly fieldList: readonly FieldMetadata[];
  readonly exposedSchema: z.ZodObject<z.ZodRawShape>;
  readonly filterRules: Readonly<Record<string, FilterRule>>;
  readonly filterSchema: z.ZodObject<z.ZodRawShape>;
  readonly idsSchema: z.ZodArray<z.ZodType>;
  readonly aggregateSpecs: Readonly<Record<string, AggregateSpec>>;
  readonly aggregateNames: readonly string[];
  readonly actionSchemas: Readonly<Record<string, z.ZodObject<z.ZodRawShape>>>;
  readonly actions: Readonly<Record<string, CompiledAction<TRow, TCtx, TTx>>>;
  readonly actionNames: readonly string[];
  readonly adapter: EntityAdapter<TRow, TTx>;
  readonly optimization?: OptimizationConfig;
  readonly compactPreview?: (
    row: Readonly<Record<string, unknown>>,
  ) => Readonly<Record<string, unknown>>;
  readonly authorizeRead?: (ctx: TCtx) => boolean | Promise<boolean>;
  parseRow(raw: unknown): Record<string, unknown>;
  parseExpandedRelation(
    relationName: string,
    raw: unknown,
  ): Record<string, unknown> | readonly Record<string, unknown>[] | null;
  parseFilter(input?: unknown): ParsedFilterQuery;
  parseAggregate(name?: string): AggregateSpec;
  parseOrderBy(raw?: string | OrderBySpec): OrderBySpec;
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

function inferFieldKind(unwrapped: z.ZodType, fieldPath: string): FieldKind {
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
  }

  switch (resolvedType) {
    case "string":
      return "string";
    case "integer":
      return "integer";
    case "number":
      return "number";
    case "boolean":
      return "boolean";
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

function filterParamNameForOp(path: string, op: FilterOperator): string {
  const safePath = path.replaceAll(".", "_");
  switch (op) {
    case "eq":
      return safePath;
    case "gte":
      return `${safePath}_gte`;
    case "lte":
      return `${safePath}_lte`;
    case "contains":
      return `${safePath}_contains`;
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
    case "gte":
    case "lte":
      return field.kind === "integer" ? z.number().int() : z.number();
    default: {
      const _exhaustive: never = op;
      return _exhaustive;
    }
  }
}

function toNonEmptyTuple(values: readonly string[], label: string): [string, ...string[]] {
  const [first, ...rest] = values;
  if (first === undefined) {
    throw new TalvyError("INVALID_ENTITY", `Expected at least one ${label}`);
  }
  return [first, ...rest];
}

function compileAction<TRow, TCtx extends TalvyContext, TTx>(
  actionName: string,
  action: ActionDefinition<TRow, z.ZodRawShape, TCtx, TTx>,
): CompiledAction<TRow, TCtx, TTx> {
  if (!IDENTIFIER_PATTERN.test(actionName)) {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Action name "${actionName}" must match ${IDENTIFIER_PATTERN.source}`,
    );
  }

  const paramSchema = strictArguments(action.params ?? {});
  const parseParams = (
    rawParams: Readonly<Record<string, unknown>>,
  ): Record<string, unknown> => {
    const parsed = paramSchema.safeParse(rawParams);
    if (!parsed.success) {
      throw new TalvyError(
        "INVALID_INPUT",
        `Invalid parameters for action "${actionName}"`,
        { details: parsed.error.issues },
      );
    }
    return parsed.data;
  };

  const guardFn = action.guard;
  const summarizeFn = action.summarize;

  return {
    name: actionName,
    risk: action.risk,
    ...(action.description !== undefined ? { description: action.description } : {}),
    discoverable: action.discoverable ?? true,
    paramSchema,
    ...(action.available !== undefined ? { available: action.available } : {}),
    authorize: (input) =>
      action.authorize({
        ctx: input.ctx,
        rows: input.rows,
        params: parseParams(input.params),
      }),
    ...(guardFn !== undefined
      ? {
          guard: (input) =>
            guardFn({
              ctx: input.ctx,
              rows: input.rows,
              params: parseParams(input.params),
            }),
        }
      : {}),
    ...(summarizeFn !== undefined
      ? {
          summarize: (input) =>
            summarizeFn({
              ctx: input.ctx,
              rows: input.rows,
              params: parseParams(input.params),
            }),
        }
      : {}),
    execute: (input) =>
      action.execute({
        ctx: input.ctx,
        rows: input.rows,
        ids: input.ids,
        params: parseParams(input.params),
        tx: input.tx,
      }),
  };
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

export function defineEntity<
  TShape extends z.ZodRawShape,
  TRow extends Readonly<Record<string, unknown>> = Record<string, unknown>,
  TCtx extends TalvyContext = TalvyContext,
  TTx = unknown,
>(config: EntityConfig<TShape, TRow, TCtx, TTx>): CompiledEntity<TRow, TCtx, TTx> {
  if (typeof config.name !== "string" || !IDENTIFIER_PATTERN.test(config.name)) {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Entity name "${String(config.name)}" must match ${IDENTIFIER_PATTERN.source}`,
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
    const kind = inferFieldKind(unwrapped.inner, fieldName);
    const metadata: FieldMetadata = {
      path: fieldName,
      column: fieldName,
      relationName: null,
      kind,
      allowedOps: defaultAllowedOpsForKind(kind),
      schema: unwrapped.inner,
    };

    exposedBaseSet.add(fieldName);
    exposedShape[fieldName] = rawFieldSchema;
    fields[fieldName] = metadata;
    fieldList.push(metadata);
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

  const relationsMap: Record<string, readonly string[]> = {};
  const relationMeta: Record<string, CompiledRelationMetadata> = {};
  const lazyRelationNames: string[] = [];

  if (config.relations !== undefined) {
    for (const [relationName, relationConfig] of Object.entries(config.relations)) {
      if (!IDENTIFIER_PATTERN.test(relationName)) {
        throw new TalvyError(
          "INVALID_ENTITY",
          `Entity "${config.name}" relation "${relationName}" must match ${IDENTIFIER_PATTERN.source}`,
        );
      }

      if (exposedBaseSet.has(relationName)) {
        throw new TalvyError(
          "INVALID_ENTITY",
          `Entity "${config.name}" relation "${relationName}" conflicts with an exposed base field`,
        );
      }

      const rawRelationSchema = getOwnProperty(baseShape, relationName);
      if (rawRelationSchema === undefined) {
        throw new TalvyError(
          "INVALID_ENTITY",
          `Entity "${config.name}" relation "${relationName}" does not exist in schema`,
        );
      }

      if (!Array.isArray(relationConfig.expose) || relationConfig.expose.length === 0) {
        throw new TalvyError(
          "INVALID_ENTITY",
          `Entity "${config.name}" relation "${relationName}" must expose at least one field`,
        );
      }

      const lazy = relationConfig.lazy ?? false;
      if (typeof lazy !== "boolean") {
        throw new TalvyError(
          "INVALID_ENTITY",
          `Entity "${config.name}" relation "${relationName}" lazy must be a boolean`,
        );
      }

      const cardinality: RelationCardinality = relationConfig.cardinality ?? "one";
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

      for (const relField of relationConfig.expose) {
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
        const kind = inferFieldKind(unwrappedRelField.inner, path);

        exposedRelationFields.add(relField);
        exposedRelationShape[relField] = rawRelFieldSchema;

        // Only "one" relations participate in flat base filters, orderBy, and aggregates to prevent SQL row multiplication.
        if (cardinality === "one") {
          const metadata: FieldMetadata = {
            path,
            column: relField,
            relationName,
            kind,
            allowedOps: defaultAllowedOpsForKind(kind),
            schema: unwrappedRelField.inner,
          };
          fields[path] = metadata;
          fieldList.push(metadata);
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

      exposedShape[relationName] = prunedRelationSchema;
      relationsMap[relationName] = [...relationConfig.expose];
      relationMeta[relationName] = {
        name: relationName,
        expose: [...relationConfig.expose],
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

  const defaultOrderBy: OrderBySpec = config.defaultOrderBy ?? {
    field: keyName,
    direction: "asc",
  };

  if (getOwnProperty(fields, defaultOrderBy.field) === undefined) {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Entity "${config.name}" defaultOrderBy field "${defaultOrderBy.field}" must be an exposed field`,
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

  const configuredFilters: (readonly [FieldMetadata, readonly FilterOperator[]])[] = [];
  if (config.filters !== undefined) {
    for (const [path, ops] of Object.entries(config.filters)) {
      const field = getOwnProperty(fields, path);
      if (field === undefined) {
        throw new TalvyError(
          "INVALID_ENTITY",
          `Entity "${config.name}" filter path "${path}" is not an exposed field`,
        );
      }

      const validOps = new Set(field.allowedOps);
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
    }
  } else {
    for (const field of fieldList) {
      configuredFilters.push([field, field.allowedOps]);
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
      filterShape[paramName] = filterValueSchemaForOp(field, op).exactOptional();
    }
  }

  const orderByOptions: string[] = [];
  const orderByLookup = new Map<string, OrderBySpec>();
  for (const field of fieldList) {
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

  filterShape["orderBy"] = z.enum(orderByTuple).exactOptional();
  filterShape["limit"] = z.number().int().min(1).max(maxRows).exactOptional();
  filterShape["offset"] = z.number().int().min(0).max(MAX_QUERY_OFFSET).exactOptional();
  filterShape["aggregate"] = z.enum(aggregateTuple).exactOptional();

  const filterSchema = strictArguments(filterShape);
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

  const parseOrderBy = (raw?: string | OrderBySpec): OrderBySpec => {
    if (raw === undefined) {
      return defaultOrderBy;
    }
    if (typeof raw === "string") {
      const resolved = orderByLookup.get(raw);
      if (resolved === undefined) {
        throw new TalvyError(
          "INVALID_INPUT",
          `Invalid orderBy "${raw}" for entity "${config.name}"`,
        );
      }
      return resolved;
    }
    if (
      typeof raw === "object" &&
      raw !== null &&
      (raw.direction === "asc" || raw.direction === "desc")
    ) {
      const lookupKey = `${raw.field}:${raw.direction}`;
      const resolved = orderByLookup.get(lookupKey);
      if (resolved !== undefined) {
        return resolved;
      }
    }
    const exposedPaths = fieldList.map((field) => field.path).join(", ");
    throw new TalvyError(
      "INVALID_INPUT",
      `Invalid orderBy specification for entity "${config.name}"`,
      {
        hint: `Use "<field>:asc" or "<field>:desc" with one of the exposed fields: ${exposedPaths}.`,
      },
    );
  };

  const parseAggregate = (name?: string): AggregateSpec => {
    if (name === undefined) {
      return { kind: "count" };
    }
    const spec = getOwnProperty(aggregateSpecs, name);
    if (spec === undefined) {
      throw new TalvyError(
        "INVALID_INPUT",
        `Unknown aggregate "${name}" for entity "${config.name}"`,
        {
          hint: `Use one of the valid aggregates for "${config.name}": ${aggregateNames.join(", ")}.`,
        },
      );
    }
    return spec;
  };

  const parseFilter = (input?: unknown): ParsedFilterQuery => {
    const candidate = input === undefined ? {} : input;
    const parsed = filterSchema.safeParse(candidate);
    if (!parsed.success) {
      const validFilters = Object.keys(filterRules);
      const filterHint =
        validFilters.length > 0
          ? `Valid filters: ${validFilters.join(", ")}. Reserved options: ${RESERVED_OPTIONS}.`
          : `Only reserved options (${RESERVED_OPTIONS}) are accepted for this entity.`;
      throw new TalvyError(
        "INVALID_INPUT",
        `Invalid query filter for entity "${config.name}"`,
        {
          details: parsed.error.issues,
          hint: filterHint,
        },
      );
    }

    const data: Record<string, unknown> = parsed.data;
    const filters: Record<string, unknown> = {};
    for (const [paramName, value] of Object.entries(data)) {
      if (RESERVED_FILTER_KEYS.has(paramName) || value === undefined) {
        continue;
      }
      filters[paramName] = value;
    }

    const rawOrderBy = data["orderBy"];
    const orderBy = parseOrderBy(typeof rawOrderBy === "string" ? rawOrderBy : undefined);

    const rawLimit = data["limit"];
    const limit = typeof rawLimit === "number" ? rawLimit : defaultLimit;

    const rawOffset = data["offset"];
    const offset = typeof rawOffset === "number" ? rawOffset : 0;

    const rawAggregate = data["aggregate"];
    const aggregateName = typeof rawAggregate === "string" ? rawAggregate : "count";
    const aggregate = parseAggregate(aggregateName);

    return {
      filters,
      orderBy,
      limit,
      offset,
      aggregate,
      aggregateName,
    };
  };

  const parseRow = (raw: unknown): Record<string, unknown> => {
    const parsed = exposedSchema.safeParse(raw);
    if (!parsed.success) {
      throw rejectedRowError(`Row failed exposed schema validation for entity "${config.name}"`, parsed.error);
    }
    return parsed.data;
  };

  const parseExpandedRelation = (
    relationName: string,
    raw: unknown,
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

    switch (meta.cardinality) {
      case "one": {
        const parsed = meta.itemSchema.nullable().safeParse(raw);
        if (!parsed.success) {
          throw rejectedRowError(
            `Expanded relation "${relationName}" failed schema validation for entity "${config.name}"`,
            parsed.error,
          );
        }
        return parsed.data;
      }
      case "many": {
        const parsed = z.array(meta.itemSchema).safeParse(raw);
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

  return {
    name: config.name,
    ...(config.description !== undefined ? { description: config.description } : {}),
    key: keyName,
    keyKind,
    expose: [...config.expose],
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
    filterSchema,
    idsSchema,
    aggregateSpecs,
    aggregateNames,
    actionSchemas,
    actions: compiledActions,
    actionNames,
    adapter: config.adapter,
    ...(config.optimization !== undefined ? { optimization: config.optimization } : {}),
    ...(config.compactPreview !== undefined ? { compactPreview: config.compactPreview } : {}),
    ...(config.authorizeRead !== undefined ? { authorizeRead: config.authorizeRead } : {}),
    parseRow,
    parseExpandedRelation,
    parseFilter,
    parseAggregate,
    parseOrderBy,
    getPrimaryId,
  };
}
