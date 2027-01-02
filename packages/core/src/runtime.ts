import { normalizeQueryInput, parseJsonString } from "./normalize-input.js";
import { z } from "zod";
import {
  acceptStoredParams,
  extractConfirmationRawParams,
  parseActionParams,
  restoreStoredRawParams,
} from "./action-params.js";
import { describeCall, keepReadingOrder } from "./approval-text.js";
import { createReceiptId, readApproval, type ApprovalReport } from "./approval.js";
import { describeIssues, strictArguments } from "./arguments.js";
import {
  budgetBatchOutput,
  budgetExpandOutput,
  budgetSelectOutput,
  fingerprintRow,
  type OptimizationConfig,
  type TruncationInfo,
} from "./budget.js";
import { encodeColumnarRows } from "./columnar.js";
import { compileStandaloneAction } from "./compile-action.js";
import { computePayloadHash } from "./confirmation.js";
import type {
  ActionAvailabilityInput,
  CompiledActionCallbackInput,
  CompiledActionExecuteInput,
  CompiledEntity,
  EntityAccess,
  EntityAdapter,
  EntitySelectResult,
  GuardResult,
  ParsedFilterCondition,
} from "./entity.js";
import { TalvyError, TalvyPostCommitError, isTalvyError } from "./errors.js";
import { hasSession } from "./http-security.js";
import { toSerializableResult } from "./json-result.js";
import { createLedger, type LedgerConfig, type SessionLedger } from "./ledger.js";
import { MAX_QUERY_OFFSET, type PageInfo } from "./pagination.js";
import { isPlainObject } from "./plain-object.js";
import { attachRowActions, resolveRowActions } from "./row-actions.js";
import { createScopeRequest, type ScopeRequest } from "./scope.js";
import type { AnyStandaloneActionDefinition } from "./standalone-action.js";
import type {
  CreateConfirmationInput,
  LedgerMutationEntry,
  LedgerSelectionEntry,
  PendingConfirmationRecord,
  SessionStore,
} from "./store.js";
import {
  buildCompactToolDescriptors,
  buildEntityToolDescriptors,
  buildStandaloneToolDescriptors,
  DEFAULT_DESCRIBE_THRESHOLD,
  formatEntityDescribeDetail,
  MAX_BATCH_QUERIES,
  type TalvyToolDescriptor,
  type TalvyToolMode,
} from "./tools.js";
import {
  STANDALONE_ENTITY,
  requestIdsSchema,
  requestNamesSchema,
  type ActionExecutionResult,
  type ActionRisk,
  type AggregateSpec,
  type CardDescriptor,
  type ColumnarTable,
  type EntityId,
  type ExecutionActor,
  type PendingConfirmationView,
  type SessionKey,
  type TalvyContext,
} from "./types.js";

const DEFAULT_REF_TTL_MS = 15 * 60 * 1000;
const DEFAULT_CONFIRMATION_TTL_MS = 5 * 60 * 1000;
const AMBIGUOUS_CANDIDATE_LIMIT = 5;

const actArgsSchema = z.strictObject({
  entity: z.string().min(1).exactOptional(),
  action: z.string().min(1),
  ids: requestIdsSchema.exactOptional(),
  ref: z.string().min(1).exactOptional(),
  where: z.record(z.string(), z.unknown()).exactOptional(),
  expect: z.literal("unique").exactOptional(),
  params: z.record(z.string(), z.unknown()).exactOptional(),
});

const describeArgsSchema = z.strictObject({
  entities: z.array(z.string().min(1)).min(1).max(10),
});

const subQueryItemSchema = strictArguments({
  entity: z.string().min(1).exactOptional(),
  as: z.string().min(1).exactOptional(),
  ref: z.string().min(1).exactOptional(),
  where: z.record(z.string(), z.unknown()).exactOptional(),
  fields: requestNamesSchema.exactOptional(),
  include: requestNamesSchema.exactOptional(),
  limitPerParent: z.number().int().min(1).max(100).exactOptional(),
  orderBy: z.string().min(1).exactOptional(),
  limit: z.number().int().min(1).exactOptional(),
  offset: z.number().int().min(0).max(MAX_QUERY_OFFSET).exactOptional(),
  aggregate: z.string().min(1).exactOptional(),
  groupBy: requestNamesSchema.exactOptional(),
});

interface RuntimeActionRules<TCtx extends TalvyContext> {
  readonly name: string;
  readonly access: EntityAccess;
  readonly risk: ActionRisk;
  readonly description?: string;
  readonly discoverable: boolean;
  readonly paramSchema: z.ZodObject<z.ZodRawShape>;
  available?(
    input: ActionAvailabilityInput<Readonly<Record<string, unknown>>, TCtx | null>,
  ): boolean | Promise<boolean>;
  authorize(
    input: CompiledActionCallbackInput<Readonly<Record<string, unknown>>, TCtx | null>,
  ): boolean | Promise<boolean>;
  guard?(
    input: CompiledActionCallbackInput<Readonly<Record<string, unknown>>, TCtx | null>,
  ): GuardResult | Promise<GuardResult>;
  summarize?(
    input: CompiledActionCallbackInput<Readonly<Record<string, unknown>>, TCtx | null>,
  ): string;
}

/** Its `execute` needs no transaction. An action without an entity never has one. */
type ExternalRuntimeAction<TCtx extends TalvyContext> = RuntimeActionRules<TCtx> & {
  readonly execution: "external";
  readonly allOrNothing?: boolean;
  execute(
    input: Omit<CompiledActionExecuteInput<Readonly<Record<string, unknown>>, TCtx | null, never>, "tx">,
  ): Promise<unknown>;
};

export type RuntimeAction<TCtx extends TalvyContext = TalvyContext> =
  | ExternalRuntimeAction<TCtx>
  | (RuntimeActionRules<TCtx> & {
      readonly execution: "transaction";
      execute(
        input: CompiledActionExecuteInput<Readonly<Record<string, unknown>>, TCtx | null, unknown>,
      ): Promise<unknown>;
    });

export interface AnyCompiledEntity<TCtx extends TalvyContext = TalvyContext>
  extends Omit<
    CompiledEntity<Readonly<Record<string, unknown>>, TCtx, unknown>,
    "actions" | "adapter"
  > {
  readonly actions: Readonly<Record<string, RuntimeAction<TCtx>>>;
  readonly adapter: EntityAdapter<Readonly<Record<string, unknown>>, unknown, TCtx | null>;
}

export interface TalvyRuntimeConfig<TCtx extends TalvyContext = TalvyContext> {
  readonly entities: readonly AnyCompiledEntity<TCtx>[];
  /** Actions of the app itself, by name. See `defineStandaloneAction`. */
  readonly actions?: Readonly<Record<string, AnyStandaloneActionDefinition<z.ZodRawShape, TCtx>>>;
  readonly store: SessionStore;
  readonly ledger?: LedgerConfig;
  readonly optimization?: OptimizationConfig;
  readonly refTtlMs?: number;
  readonly confirmationTtlMs?: number;
  /** Optional hard cap on rows returned in tool outputs. When omitted, returns up to `limit` governed by `maxResponseTokens`. */
  readonly previewLimit?: number;
  /** Tool layout: `"compact"` emits `talvy_query` + `talvy_act` (plus `talvy_describe` over threshold); `"entity"` emits `{entity}_select` + `{entity}_act`. */
  readonly toolMode?: TalvyToolMode;
  /** Entity count above which compact mode switches to summary catalog + `talvy_describe` (default 12). */
  readonly describeThreshold?: number;
  readonly now?: () => number;
}

export interface QueryOptions {
  readonly actor?: ExecutionActor;
  readonly recordUiEvent?: boolean;
}

export interface QueryResult {
  readonly card: CardDescriptor;
  readonly sqlQueries: number;
  readonly ref?: string;
  readonly preview?: readonly Readonly<Record<string, unknown>>[];
}

export interface ExecuteActionInput {
  readonly ids?: readonly EntityId[];
  readonly ref?: string;
  readonly where?: Readonly<Record<string, unknown>>;
  readonly expect?: "unique";
  readonly params?: Readonly<Record<string, unknown>>;
}

export interface ExecuteActionOptions {
  readonly actor?: ExecutionActor;
  readonly recordUiEvent?: boolean;
}

export interface SelectToolResult {
  readonly entity: string;
  readonly cols: readonly string[];
  readonly rows: readonly (readonly unknown[])[];
  readonly count: number;
  readonly total?: number | null;
  readonly aggregate?: AggregateSpec;
  readonly offset?: number;
  readonly totalCount?: number;
  readonly hasMore?: boolean;
  readonly ids?: readonly EntityId[];
  readonly ref?: string;
  readonly seenIds?: readonly EntityId[];
  readonly truncated?: TruncationInfo;
  readonly _talvyCard: CardDescriptor;
}

export type BatchSelectItem = Omit<SelectToolResult, "_talvyCard"> & {
  readonly as?: string;
};

export interface BatchSelectToolResult {
  readonly results: readonly BatchSelectItem[];
  readonly truncated?: TruncationInfo;
  readonly _talvyCard?: CardDescriptor;
}

export interface GetToolDescriptorsOptions {
  /** Only the tools of these entities. Standalone actions need `STANDALONE_ENTITY` in the list. */
  readonly entities?: readonly string[];
  /** Restrict tool descriptors strictly to `access: "public"` entities, relations, and actions. */
  readonly publicOnly?: boolean;
}

export interface DescribeToolResult {
  readonly entities: readonly Record<string, unknown>[];
}

export interface ExpandInput {
  readonly ref?: string;
  readonly ids?: readonly EntityId[];
  readonly relations: readonly string[];
  readonly limitPerParent?: number;
  readonly relationFields?: Readonly<Record<string, readonly string[]>>;
}

export interface ExpandItem {
  readonly id: EntityId;
  readonly data: Readonly<Record<string, unknown>>;
}

export interface ExpandToolResult {
  readonly entity: string;
  readonly relations: readonly string[];
  readonly items: readonly ExpandItem[];
  readonly sqlQueries: number;
  readonly truncated?: TruncationInfo;
  readonly _talvyCard?: CardDescriptor;
}

export type ActionToolResult = ActionExecutionResult & {
  readonly _talvyCard?: CardDescriptor;
};

export type ToolCallOutput =
  | SelectToolResult
  | BatchSelectToolResult
  | ExpandToolResult
  | ActionToolResult
  | DescribeToolResult;

export interface TalvyRuntime<TCtx extends TalvyContext = TalvyContext> {
  readonly entities: ReadonlyMap<string, AnyCompiledEntity<TCtx>>;
  /** Standalone actions by name. Their callbacks receive empty `rows` and `ids`. */
  readonly actions: ReadonlyMap<string, ExternalRuntimeAction<TCtx>>;
  /** True when at least one entity or standalone action explicitly declares `access: "public"`. */
  readonly hasPublicSurface: boolean;
  readonly ledger: SessionLedger;
  readonly store: SessionStore;
  readonly toolMode: TalvyToolMode;
  getEntity(name: string): AnyCompiledEntity<TCtx> | undefined;
  getToolDescriptors(options?: GetToolDescriptorsOptions): readonly TalvyToolDescriptor[];
  query(
    ctx: TCtx | null,
    entityName: string,
    rawParams?: unknown,
    options?: QueryOptions,
  ): Promise<QueryResult>;
  expand(
    ctx: TCtx | null,
    entityName: string,
    input: ExpandInput,
  ): Promise<ExpandToolResult>;
  /** Runs a standalone action when `entityName` is `STANDALONE_ENTITY`. Its input holds only `params`. */
  executeAction(
    ctx: TCtx | null,
    entityName: string,
    actionName: string,
    input: ExecuteActionInput,
    options?: ExecuteActionOptions,
  ): Promise<ActionExecutionResult>;
  cancelConfirmation(ctx: TCtx, confirmationId: string, reason?: string): Promise<ApprovalReport>;
  confirmAction(ctx: TCtx, confirmationId: string): Promise<ActionExecutionResult>;
  /** Tells what became of an action that waits for a person. It approves nothing, so agents may call it. */
  checkApproval(ctx: TCtx, confirmationId: string): Promise<ApprovalReport>;
  callTool(ctx: TCtx | null, toolName: string, rawArgs?: unknown): Promise<ToolCallOutput>;
}

function toSessionKey(ctx: TalvyContext): SessionKey {
  return {
    tenantId: ctx.tenantId,
    userId: ctx.userId,
    sessionId: ctx.sessionId,
  };
}

function assertPositiveFinite(value: number, name: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new TalvyError("INVALID_INPUT", `Runtime config "${name}" must be a positive number`);
  }
  return value;
}

function assertPositiveInt(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new TalvyError("INVALID_INPUT", `Runtime config "${name}" must be a positive integer`);
  }
  return value;
}

function getOwnAction<TCtx extends TalvyContext>(
  entity: AnyCompiledEntity<TCtx>,
  actionName: string,
): RuntimeAction<TCtx> {
  const hint =
    entity.actionNames.length > 0
      ? `Available actions for "${entity.name}": ${entity.actionNames.join(", ")}.`
      : `Entity "${entity.name}" does not define any actions.`;
  if (!Object.prototype.hasOwnProperty.call(entity.actions, actionName)) {
    throw new TalvyError(
      "INVALID_INPUT",
      `Unknown action "${actionName}" for entity "${entity.name}"`,
      { hint },
    );
  }
  const action = entity.actions[actionName];
  if (action === undefined) {
    throw new TalvyError(
      "INVALID_INPUT",
      `Unknown action "${actionName}" for entity "${entity.name}"`,
      { hint },
    );
  }
  return action;
}

function parseValidatedIds<TCtx extends TalvyContext>(
  entity: AnyCompiledEntity<TCtx>,
  rawIds: unknown,
): readonly EntityId[] {
  const parsed = entity.idsSchema.safeParse(rawIds);
  if (!parsed.success) {
    throw new TalvyError(
      "INVALID_INPUT",
      `Invalid entity IDs for entity "${entity.name}"`,
      { details: parsed.error.issues },
    );
  }

  const ids: EntityId[] = [];
  const seen = new Set<EntityId>();
  for (const entry of parsed.data) {
    if (typeof entry !== "string" && typeof entry !== "number") {
      throw new TalvyError(
        "INVALID_INPUT",
        `Entity ID for "${entity.name}" must be a string or number`,
      );
    }
    if (seen.has(entry)) {
      throw new TalvyError(
        "INVALID_INPUT",
        `Duplicate entity ID "${String(entry)}" is not allowed`,
      );
    }
    seen.add(entry);
    ids.push(entry);
  }
  return ids;
}

async function loadAndValidateRows<TCtx extends TalvyContext>(
  entity: AnyCompiledEntity<TCtx>,
  request: ScopeRequest<TCtx | null>,
  ids: readonly EntityId[],
  tx?: unknown,
): Promise<readonly Record<string, unknown>[]> {
  const rawRows = await entity.adapter.loadByIds({
    ctx: request.ctx,
    request,
    ids,
    ...(tx !== undefined ? { tx } : {}),
  });

  const rowMap = new Map<EntityId, Record<string, unknown>>();
  for (const rawRow of rawRows) {
    const safeRow = entity.parseRow(rawRow);
    const primaryId = entity.getPrimaryId(safeRow);
    rowMap.set(primaryId, safeRow);
  }

  const orderedRows: Record<string, unknown>[] = [];
  for (const id of ids) {
    const row = rowMap.get(id);
    if (row === undefined) {
      throw new TalvyError(
        "NOT_FOUND",
        `Record "${String(id)}" was not found for entity "${entity.name}"`,
      );
    }
    orderedRows.push(row);
  }
  return orderedRows;
}

/** Reads the page fields an adapter reported. Adapters written before pagination report none, and get none. */
function readPageInfo(
  entityName: string,
  requestedOffset: number,
  result: EntitySelectResult<unknown>,
): Partial<PageInfo> {
  if ((result.offset ?? 0) !== requestedOffset) {
    throw new TalvyError(
      "INVALID_ENTITY",
      `The adapter of entity "${entityName}" ignored offset ${requestedOffset}`,
      { hint: "Query without offset, or make the adapter's select() apply the offset and return it." },
    );
  }
  const hasMore =
    result.hasMore ??
    (result.totalCount !== undefined
      ? requestedOffset + result.rows.length < result.totalCount
      : undefined);
  if (hasMore === undefined) {
    return {};
  }
  return {
    offset: requestedOffset,
    ...(result.totalCount !== undefined ? { totalCount: result.totalCount } : {}),
    hasMore,
  };
}

/** Page fields for prompt text. The first page is the usual case, so it does not spend tokens on `offset: 0`. */
function toCompactPage(card: CardDescriptor): Pick<LedgerSelectionEntry, "offset" | "totalCount"> {
  return {
    ...(card.offset !== undefined && card.offset > 0 ? { offset: card.offset } : {}),
    ...(card.totalCount !== undefined ? { totalCount: card.totalCount } : {}),
  };
}

async function checkActionAvailability<TCtx extends TalvyContext>(
  action: RuntimeAction<TCtx>,
  ctx: TCtx | null,
  rows: readonly Readonly<Record<string, unknown>>[],
): Promise<boolean> {
  if (action.available === undefined) {
    return true;
  }
  for (const row of rows) {
    try {
      const ok = await action.available({ ctx, row });
      if (!ok) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

type TxExecutionOutcome =
  | { readonly kind: "executed"; readonly data: unknown; readonly ids: readonly EntityId[] }
  | { readonly kind: "guard_rejected"; readonly reason: string }
  | { readonly kind: "no_match" }
  | {
      readonly kind: "ambiguous_match";
      readonly matchCount: number;
      readonly candidates: ColumnarTable;
    };

function buildPreviewRowFingerprints(
  preview: readonly Readonly<Record<string, unknown>>[] | undefined,
  ids: readonly EntityId[],
  keyField: string,
): Map<string, string> {
  const map = new Map<string, string>();
  if (preview === undefined) {
    return map;
  }
  for (let i = 0; i < preview.length; i += 1) {
    const row = preview[i];
    if (row === undefined) {
      continue;
    }
    const rawKey = Object.prototype.hasOwnProperty.call(row, keyField)
      ? row[keyField]
      : Object.prototype.hasOwnProperty.call(row, "id")
        ? row["id"]
        : undefined;
    const resolvedId =
      typeof rawKey === "string" || typeof rawKey === "number" ? rawKey : ids[i];
    if (resolvedId === undefined) {
      continue;
    }
    map.set(String(resolvedId), fingerprintRow(row));
  }
  return map;
}

async function loadEpochSeenRowFingerprints(
  store: SessionStore,
  key: SessionKey,
  epoch: number,
  entityName: string,
  keyField: string,
): Promise<Map<string, string>> {
  const entries = await store.listLedgerEntries(key, { epoch });
  const seen = new Map<string, string>();
  for (const entry of entries) {
    if (
      entry.kind === "mutation" &&
      (entry.payload.entity === entityName || entry.payload.entity === STANDALONE_ENTITY)
    ) {
      seen.clear();
    } else if (entry.kind === "selection" && entry.payload.entity === entityName) {
      const rowMap = buildPreviewRowFingerprints(
        entry.payload.preview,
        entry.payload.ids,
        keyField,
      );
      for (const [idKey, fp] of rowMap.entries()) {
        seen.set(idKey, fp);
      }
    }
  }
  return seen;
}

function buildCandidatesTable<TCtx extends TalvyContext>(
  entity: AnyCompiledEntity<TCtx>,
  rows: readonly Readonly<Record<string, unknown>>[],
): ColumnarTable {
  const sample = rows
    .slice(0, AMBIGUOUS_CANDIDATE_LIMIT)
    .map((row) => (entity.compactPreview !== undefined ? entity.compactPreview(row) : row));
  return encodeColumnarRows(sample, {
    defaultFields: entity.fieldList.map((f) => f.path),
  });
}

interface ExecutionRecord {
  readonly receiptId: string;
  readonly entity: string;
  readonly action: string;
  readonly ids: readonly EntityId[];
  readonly actor: ExecutionActor;
  /** Set when the agent should hear about it in the next turn. */
  readonly uiEvent?: {
    readonly eventType: "action" | "confirm";
    readonly summary?: Readonly<Record<string, unknown>>;
  };
}

const parseCallParams = <TCtx extends TalvyContext>(
  { name, paramSchema }: RuntimeAction<TCtx>,
  rawParams: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> => parseActionParams(paramSchema, rawParams, `Invalid parameters for action "${name}"`);

const CONFIRMATION_ENVELOPE_MARKER = "__talvyUniqueConfirmV1";
const CONFIRMATION_RAW_PARAMS_MARKER = "__talvyRawParamsV1";

function packConfirmationParams(
  params: Readonly<Record<string, unknown>>,
  rawParams: Readonly<Record<string, unknown>> | null,
  uniqueWhere?: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  if (rawParams !== null) {
    return {
      [CONFIRMATION_RAW_PARAMS_MARKER]: true,
      rawParams,
      ...(uniqueWhere !== undefined ? { uniqueWhere } : {}),
    };
  }
  if (uniqueWhere === undefined) {
    return params;
  }
  return {
    [CONFIRMATION_ENVELOPE_MARKER]: true,
    params,
    uniqueWhere,
  };
}

function unpackConfirmationParams(
  stored: Readonly<Record<string, unknown>>,
): {
  readonly isRaw: boolean;
  readonly params: Readonly<Record<string, unknown>>;
  readonly uniqueWhere?: Readonly<Record<string, unknown>>;
} {
  if (stored[CONFIRMATION_RAW_PARAMS_MARKER] === true) {
    const innerRaw = stored["rawParams"];
    const innerWhere = stored["uniqueWhere"];
    if (
      !isPlainObject(innerRaw) ||
      (innerWhere !== undefined && !isPlainObject(innerWhere))
    ) {
      throw new TalvyError(
        "CONFIRMATION_INVALID",
        "Stored confirmation parameter envelope is malformed",
      );
    }
    return {
      isRaw: true,
      params: innerRaw,
      ...(innerWhere !== undefined ? { uniqueWhere: innerWhere } : {}),
    };
  }
  if (stored[CONFIRMATION_ENVELOPE_MARKER] !== true) {
    return { isRaw: false, params: stored };
  }
  const innerParams = stored["params"];
  const innerWhere = stored["uniqueWhere"];
  if (!isPlainObject(innerParams) || !isPlainObject(innerWhere)) {
    throw new TalvyError(
      "CONFIRMATION_INVALID",
      "Stored unique confirmation envelope is malformed",
    );
  }
  return {
    isRaw: false,
    params: innerParams,
    uniqueWhere: innerWhere,
  };
}

function stripCardFromSelect(output: SelectToolResult): BatchSelectItem {
  const { _talvyCard: _ignored, ...rest } = output;
  return rest;
}

export function createTalvyRuntime<TCtx extends TalvyContext = TalvyContext>(
  config: TalvyRuntimeConfig<TCtx>,
): TalvyRuntime<TCtx> {
  const refTtlMs = assertPositiveFinite(config.refTtlMs ?? DEFAULT_REF_TTL_MS, "refTtlMs");
  const confirmationTtlMs = assertPositiveFinite(
    config.confirmationTtlMs ?? DEFAULT_CONFIRMATION_TTL_MS,
    "confirmationTtlMs",
  );
  const previewLimit =
    config.previewLimit !== undefined
      ? assertPositiveInt(config.previewLimit, "previewLimit")
      : undefined;
  if (config.optimization?.maxResponseTokens !== undefined) {
    assertPositiveInt(
      config.optimization.maxResponseTokens,
      "optimization.maxResponseTokens",
    );
  }
  const describeThreshold =
    config.describeThreshold !== undefined
      ? assertPositiveInt(config.describeThreshold, "describeThreshold")
      : DEFAULT_DESCRIBE_THRESHOLD;
  const runtimeOptimization = config.optimization;
  const toolMode: TalvyToolMode = config.toolMode ?? "compact";
  const now = config.now ?? Date.now;
  const store = config.store;
  const ledger = createLedger(
    store,
    config.ledger !== undefined || config.now !== undefined
      ? {
          ...config.ledger,
          ...(config.now !== undefined && config.ledger?.now === undefined
            ? { now: config.now }
            : {}),
        }
      : undefined,
  );

  const entityMap = new Map<string, AnyCompiledEntity<TCtx>>();
  const orderedEntities: AnyCompiledEntity<TCtx>[] = [];

  for (const entity of config.entities) {
    if (entityMap.has(entity.name)) {
      throw new TalvyError(
        "INVALID_ENTITY",
        `Duplicate entity registration "${entity.name}"`,
      );
    }
    entityMap.set(entity.name, entity);
    orderedEntities.push(entity);
  }

  const standaloneActions = new Map<string, ExternalRuntimeAction<TCtx>>(
    Object.entries(config.actions ?? {}).map(([name, definition]) => [name, compileStandaloneAction(name, definition)]),
  );

  const hasPublicSurface =
    orderedEntities.some((entity) => entity.access === "public" && entity.authorizeRead === undefined) ||
    [...standaloneActions.values()].some((action) => action.access === "public");

  const toolDescriptors: TalvyToolDescriptor[] = [];
  const toolRegistry = new Map<string, TalvyToolDescriptor>();

  const buildToolDescriptors = (
    entities: readonly AnyCompiledEntity<TCtx>[],
    actions: readonly RuntimeAction<TCtx>[],
    allowedEntities?: ReadonlySet<string>,
    publicOnly = false,
  ): readonly TalvyToolDescriptor[] =>
    toolMode === "compact"
      ? buildCompactToolDescriptors(entities, {
          describeThreshold,
          standaloneActions: actions,
          ...(allowedEntities !== undefined ? { allowedEntities } : {}),
          ...(publicOnly ? { publicOnly: true } : {}),
        })
      : [
          ...entities.flatMap((entity) =>
            buildEntityToolDescriptors(
              entity,
              allowedEntities !== undefined || publicOnly
                ? {
                    ...(allowedEntities !== undefined ? { allowedEntities } : {}),
                    ...(publicOnly ? { publicOnly: true } : {}),
                  }
                : undefined,
            ),
          ),
          ...buildStandaloneToolDescriptors(
            publicOnly ? actions.filter((action) => action.access === "public") : actions,
          ),
        ];

  for (const descriptor of buildToolDescriptors(orderedEntities, [...standaloneActions.values()])) {
    if (toolRegistry.has(descriptor.name)) {
      throw new TalvyError(
        "INVALID_ENTITY",
        `Duplicate tool name "${descriptor.name}"`,
      );
    }
    toolDescriptors.push(descriptor);
    toolRegistry.set(descriptor.name, descriptor);
  }

  const normalizeCtx = (ctx: TCtx | null): TCtx | null => (hasSession(ctx) ? ctx : null);

  const canReadEntity = async (
    entity: AnyCompiledEntity<TCtx>,
    ctx: TCtx | null,
  ): Promise<boolean> => {
    if (!hasSession(ctx)) {
      return entity.access === "public" && entity.authorizeRead === undefined;
    }
    if (entity.authorizeRead === undefined) {
      return true;
    }
    try {
      return (await entity.authorizeRead(ctx)) === true;
    } catch {
      return false;
    }
  };

  const assertCanReadEntity = async (
    entity: AnyCompiledEntity<TCtx>,
    ctx: TCtx | null,
  ): Promise<void> => {
    if (!hasSession(ctx)) {
      if (!(await canReadEntity(entity, null))) {
        throw new TalvyError("UNAUTHORIZED", "Authentication required");
      }
      return;
    }
    if (!(await canReadEntity(entity, ctx))) {
      throw new TalvyError("FORBIDDEN", `Not authorized to read entity "${entity.name}"`);
    }
  };

  const assertRelationAccessible = async (
    entity: AnyCompiledEntity<TCtx>,
    relName: string,
    request: ScopeRequest<TCtx | null>,
  ): Promise<void> => {
    const meta = entity.relationMeta[relName];
    if (meta === undefined) {
      return;
    }
    if (!hasSession(request.ctx)) {
      if (
        meta.access !== "public" ||
        (meta.manyToMany === true &&
          (meta.targetAccess !== "public" || meta.targetAuthorizeRead !== undefined))
      ) {
        throw new TalvyError("UNAUTHORIZED", "Authentication required");
      }
      return;
    }
    await meta.authorizeRead?.(request);
  };

  const getReadableEntityNames = async (ctx: TCtx | null): Promise<readonly string[]> => {
    const readable: string[] = [];
    for (const entity of orderedEntities) {
      if (await canReadEntity(entity, ctx)) {
        readable.push(entity.name);
      }
    }
    return readable;
  };

  const getAllowedEntitiesForDescribe = async (
    ctx: TCtx | null,
    entities: readonly AnyCompiledEntity<TCtx>[],
  ): Promise<ReadonlySet<string>> => {
    const allowed = new Set<string>(await getReadableEntityNames(ctx));
    const authenticated = hasSession(ctx);
    for (const entity of entities) {
      for (const rel of Object.values(entity.relationMeta)) {
        if (
          rel.manyToMany !== true ||
          rel.targetEntity === undefined ||
          entityMap.has(rel.targetEntity) ||
          allowed.has(rel.targetEntity)
        ) {
          continue;
        }
        if (!authenticated) {
          if (rel.access === "public" && rel.targetAccess === "public" && rel.targetAuthorizeRead === undefined) {
            allowed.add(rel.targetEntity);
          }
          continue;
        }
        if (rel.targetAuthorizeRead === undefined) {
          allowed.add(rel.targetEntity);
        } else {
          try {
            if ((await rel.targetAuthorizeRead(ctx)) === true) {
              allowed.add(rel.targetEntity);
            }
          } catch {
            // Fail closed when target authorizeRead throws.
          }
        }
      }
    }
    return allowed;
  };

  const requireEntity = async (
    entityName: string,
    ctx: TCtx | null,
  ): Promise<AnyCompiledEntity<TCtx>> => {
    const entity = entityMap.get(entityName);
    if (!hasSession(ctx)) {
      if (entity === undefined || entity.access !== "public" || entity.authorizeRead !== undefined) {
        throw new TalvyError("UNAUTHORIZED", "Authentication required");
      }
      return entity;
    }
    if (entity === undefined) {
      const available = (await getReadableEntityNames(ctx)).join(", ");
      throw new TalvyError("INVALID_ENTITY", `Unknown entity "${entityName}"`, {
        ...(available.length > 0 ? { hint: `Registered entities: ${available}.` } : {}),
      });
    }
    return entity;
  };

  const getEntity = (name: string): AnyCompiledEntity<TCtx> | undefined =>
    entityMap.get(name);

  const getToolDescriptors = (
    options?: GetToolDescriptorsOptions,
  ): readonly TalvyToolDescriptor[] => {
    const publicOnly = options?.publicOnly === true;
    if (options?.entities === undefined && !publicOnly) {
      return toolDescriptors;
    }
    const allowed =
      options?.entities !== undefined
        ? new Set(options.entities)
        : undefined;
    const selectedEntities = orderedEntities.filter(
      (entity) =>
        (!publicOnly || (entity.access === "public" && entity.authorizeRead === undefined)) &&
        (allowed === undefined || allowed.has(entity.name)),
    );
    const selectedActions =
      allowed === undefined || allowed.has(STANDALONE_ENTITY)
        ? [...standaloneActions.values()].filter((action) => !publicOnly || action.access === "public")
        : [];
    return buildToolDescriptors(selectedEntities, selectedActions, allowed, publicOnly);
  };

  const expandRelationsForIds = async (
    entity: AnyCompiledEntity<TCtx>,
    request: ScopeRequest<TCtx | null>,
    ids: readonly EntityId[],
    relations: readonly string[],
    limitPerParent?: number,
    relationFields?: Readonly<Record<string, readonly string[]>>,
  ): Promise<{
    readonly dataById: ReadonlyMap<string, Readonly<Record<string, unknown>>>;
    readonly sqlQueries: number;
  }> => {
    const expandAdapter = entity.adapter.expand;
    if (expandAdapter === undefined) {
      throw new TalvyError(
        "INVALID_ENTITY",
        `Entity "${entity.name}" adapter does not implement expand()`,
      );
    }

    if (ids.length === 0) {
      return { dataById: new Map(), sqlQueries: 0 };
    }

    const maxRelationCap = Math.max(
      1,
      ...relations.map((relName) => entity.relationMeta[relName]?.maxItemsPerParent ?? 10),
    );
    const cappedLimitPerParent =
      limitPerParent !== undefined ? Math.min(limitPerParent, maxRelationCap) : undefined;

    const expandResult = await expandAdapter({
      ctx: request.ctx,
      request,
      parentIds: ids,
      relations,
      ...(cappedLimitPerParent !== undefined ? { limitPerParent: cappedLimitPerParent } : {}),
      ...(relationFields !== undefined ? { relationFields } : {}),
    });

    const dataById = new Map<string, Readonly<Record<string, unknown>>>();
    for (const id of ids) {
      const parentKey = String(id);
      const rawParentData = Object.prototype.hasOwnProperty.call(
        expandResult.expandedByParentId,
        parentKey,
      )
        ? expandResult.expandedByParentId[parentKey]
        : undefined;

      const safeData: Record<string, unknown> = {};
      for (const relName of relations) {
        const meta = entity.relationMeta[relName];
        if (meta === undefined) {
          continue;
        }
        const hasRawValue =
          rawParentData !== undefined &&
          Object.prototype.hasOwnProperty.call(rawParentData, relName);
        const rawValue = hasRawValue
          ? rawParentData[relName]
          : meta.cardinality === "many"
            ? []
            : null;
        const requestedSubFields = relationFields?.[relName];
        const parsedValue = entity.parseExpandedRelation(relName, rawValue, requestedSubFields);

        if (meta.cardinality === "many" && Array.isArray(parsedValue)) {
          const effectiveLimit = Math.min(
            limitPerParent ?? meta.maxItemsPerParent,
            meta.maxItemsPerParent,
          );
          safeData[relName] =
            parsedValue.length > effectiveLimit
              ? parsedValue.slice(0, effectiveLimit)
              : parsedValue;
        } else {
          safeData[relName] = parsedValue;
        }
      }
      dataById.set(parentKey, safeData);
    }

    return { dataById, sqlQueries: expandResult.sqlQueries };
  };

  const runQueryInternal = async (
    request: ScopeRequest<TCtx | null>,
    entityName: string,
    rawParams?: unknown,
    options?: QueryOptions,
    collectSeenFingerprints = false,
    skipLedgerAppend = false,
  ): Promise<{
    readonly result: QueryResult;
    readonly pageInfo: Partial<PageInfo>;
    readonly seenRowFingerprints?: ReadonlyMap<string, string>;
    readonly epoch: number;
    readonly turn: number;
    readonly parsedFilters: Readonly<Record<string, unknown>>;
    readonly aggregateName: string;
    readonly requestedFields?: readonly string[];
    readonly includedRelations?: readonly string[];
    readonly relationFields?: Readonly<Record<string, readonly string[]>>;
    readonly wireObjectRows: readonly Readonly<Record<string, unknown>>[];
  }> => {
    const { ctx } = request;
    const authenticated = hasSession(ctx);
    const entity = await requireEntity(entityName, ctx);
    await assertCanReadEntity(entity, ctx);

    const parsedQuery = entity.parseFilter(rawParams, { publicOnly: !authenticated });
    // An empty page skips expansion, but must still deny a forbidden or non-public include/relation reference.
    const referencedRelations = new Set<string>(parsedQuery.include ?? []);
    for (const cond of parsedQuery.conditions ?? []) {
      if (cond.relationName !== null) {
        referencedRelations.add(cond.relationName);
      }
    }
    for (const [paramName] of Object.entries(parsedQuery.filters)) {
      const relName = entity.filterRules[paramName]?.relationName;
      if (relName !== null && relName !== undefined) {
        referencedRelations.add(relName);
      }
    }
    if (!authenticated) {
      for (const path of [
        ...(parsedQuery.fields ?? []),
        ...(parsedQuery.groupBy ?? []),
        parsedQuery.orderBy.field,
        ...(parsedQuery.aggregate.kind !== "count" ? [parsedQuery.aggregate.field] : []),
        ...(parsedQuery.conditions?.map((cond) => cond.path) ?? []),
      ]) {
        const dot = path.indexOf(".");
        if (dot > 0) {
          referencedRelations.add(path.slice(0, dot));
        }
      }
    }
    for (const name of referencedRelations) {
      await assertRelationAccessible(entity, name, request);
    }
    const selectResult = await entity.adapter.select({
      ctx,
      request,
      filters: parsedQuery.filters,
      ...(parsedQuery.groupBy ? { groupBy: parsedQuery.groupBy } : {}),
      ...(parsedQuery.conditions !== undefined ? { conditions: parsedQuery.conditions } : {}),
      ...(parsedQuery.fields !== undefined ? { fields: parsedQuery.fields } : {}),
      orderBy: parsedQuery.orderBy,
      limit: parsedQuery.limit,
      offset: parsedQuery.offset,
      aggregate: parsedQuery.aggregate,
    });
    const pageInfo = readPageInfo(entity.name, parsedQuery.offset, selectResult);

    const { groupBy, aggregateName } = parsedQuery;
    const groupColumns = groupBy && [...groupBy, "count", ...(aggregateName === "count" ? [] : [aggregateName])];
    if (groupBy && (!selectResult.grouped || selectResult.ids.length)) {
      throw new TalvyError("INVALID_ENTITY", "The adapter did not return groups");
    }
    const requestedFields = groupColumns ?? parsedQuery.fields;
    const isProjected = requestedFields !== undefined;
    const baseSafeRows = groupBy
      ? selectResult.rows.map((row) => {
          const keys = groupBy.map((path) => {
            const field = entity.fields[path];
            if (!field) throw new TalvyError("INVALID_ENTITY", "Missing group key");
            const allowNull = field.nullable === true || field.relationName !== null;
            const schema = allowNull ? field.schema.nullable() : field.schema;
            const rawVal = allowNull && row[path] === undefined ? null : row[path];
            const parsedKey = schema.safeParse(rawVal);
            if (!parsedKey.success) {
              throw new TalvyError(
                "INVALID_INPUT",
                `Invalid grouped value for "${path}" on entity "${entity.name}"`,
                { details: parsedKey.error.issues },
              );
            }
            return [path, parsedKey.data];
          });
          const parsedCount = z.number().int().positive().safeParse(row["count"]);
          if (!parsedCount.success) {
            throw new TalvyError(
              "INVALID_INPUT",
              `Invalid group count for entity "${entity.name}"`,
              { details: parsedCount.error.issues },
            );
          }
          if (aggregateName === "count") {
            return { ...Object.fromEntries(keys), count: parsedCount.data };
          }
          const parsedAgg = z.number().nullable().safeParse(row[aggregateName]);
          if (!parsedAgg.success) {
            throw new TalvyError(
              "INVALID_INPUT",
              `Invalid group aggregate "${aggregateName}" for entity "${entity.name}"`,
              { details: parsedAgg.error.issues },
            );
          }
          return {
            ...Object.fromEntries(keys),
            count: parsedCount.data,
            [aggregateName]: parsedAgg.data,
          };
        })
      : requestedFields !== undefined
        ? selectResult.rows.map((row) => entity.parseProjectedRow(row, requestedFields))
        : selectResult.rows.map((row) => entity.parseRow(row));

    const ids: readonly EntityId[] =
      groupBy ? [] : selectResult.ids.length > 0
        ? parseValidatedIds(entity, selectResult.ids)
        : baseSafeRows.map((row) => entity.getPrimaryId(row));

    let totalSqlQueries = selectResult.sqlQueries;
    let safeRows = baseSafeRows;

    if (parsedQuery.include !== undefined && parsedQuery.include.length > 0) {
      const expanded = await expandRelationsForIds(
        entity,
        request,
        ids,
        parsedQuery.include,
        parsedQuery.limitPerParent,
        parsedQuery.relationFields,
      );
      totalSqlQueries += expanded.sqlQueries;
      safeRows = baseSafeRows.map((row, idx) => {
        const rowId = ids[idx];
        const extra = rowId !== undefined ? expanded.dataById.get(String(rowId)) : undefined;
        return extra !== undefined ? { ...row, ...extra } : row;
      });
    }

    const appliedFilters = {
      ...parsedQuery.filters,
      ...(parsedQuery.where !== undefined ? { where: parsedQuery.where } : {}),
    };
    const querySummary: Record<string, unknown> = {
      ...appliedFilters,
      ...(groupBy ? { groupBy } : {}),
      orderBy: `${parsedQuery.orderBy.field}:${parsedQuery.orderBy.direction}`,
      limit: parsedQuery.limit,
      ...(parsedQuery.offset > 0 ? { offset: parsedQuery.offset } : {}),
      ...(parsedQuery.fields !== undefined ? { fields: parsedQuery.fields } : {}),
      ...(parsedQuery.include !== undefined ? { include: parsedQuery.include } : {}),
      aggregate: parsedQuery.aggregateName,
    };

    let epoch = 0;
    let turn = 0;
    let seenRowFingerprints: ReadonlyMap<string, string> | undefined;
    let refId: string | undefined;

    if (authenticated) {
      const key = toSessionKey(ctx);
      const session = await store.getOrCreateSession(key);
      epoch = session.currentEpoch;
      turn = session.currentTurn;

      seenRowFingerprints = collectSeenFingerprints
        ? await loadEpochSeenRowFingerprints(
            store,
            key,
            session.currentEpoch,
            entity.name,
            entity.key,
          )
        : undefined;

      if (
        ids.length > 0 &&
        (entity.actionNames.length > 0 || entity.lazyRelationNames.length > 0)
      ) {
        const savedRef = await store.saveRef(key, {
          entity: entity.name,
          ids,
          query: querySummary,
          createdTurn: session.currentTurn,
          ttlMs: refTtlMs,
        });
        refId = savedRef.refId;
      }
    }

    // Only run per-row availability predicates on unprojected full rows so partial rows never trigger false denials.
    const rowActions = isProjected ? [] : await resolveRowActions(entity, ctx, baseSafeRows);
    const limitedRows =
      previewLimit !== undefined ? safeRows.slice(0, previewLimit) : safeRows;
    const wireObjectRows = attachRowActions(
      limitedRows.map((row) => {
        if (!isProjected && entity.compactPreview !== undefined) {
          const compacted = entity.compactPreview(row);
          if (parsedQuery.include === undefined || parsedQuery.include.length === 0) {
            return compacted;
          }
          const withIncluded: Record<string, unknown> = { ...compacted };
          for (const relName of parsedQuery.include) {
            if (Object.prototype.hasOwnProperty.call(row, relName)) {
              withIncluded[relName] = row[relName];
            }
          }
          return withIncluded;
        }
        return row;
      }),
      rowActions,
    );

    const card: CardDescriptor = {
      kind: "talvy_card",
      entity: entity.name,
      query: querySummary,
      rows: attachRowActions(safeRows, rowActions),
      ids,
      total: selectResult.total,
      aggregate: parsedQuery.aggregate,
      count: safeRows.length,
      ...pageInfo,
      ...(refId !== undefined ? { ref: refId } : {}),
    };

    const isHumanActor = options?.actor === "human";

    if (authenticated) {
      const key = toSessionKey(ctx);
      if (!skipLedgerAppend) {
        await store.appendLedgerEntry(key, {
          epoch,
          turn,
          kind: "selection",
          payload: {
            turn,
            entity: entity.name,
            ...(refId !== undefined ? { refId } : {}),
            filters: appliedFilters,
            ids,
            count: safeRows.length,
            total: selectResult.total,
            ...toCompactPage(card),
            aggregate: parsedQuery.aggregateName,
            // Human UI clicks do not enter the LLM context, so omit preview to avoid false _seen dedup hits.
            ...(!isHumanActor && wireObjectRows.length > 0 ? { preview: wireObjectRows } : {}),
          },
        });
      }

      if (isHumanActor && options?.recordUiEvent !== false) {
        await store.appendUiEvent(key, {
          entity: entity.name,
          eventType: "query",
          summary: {
            filters: appliedFilters,
            orderBy: `${parsedQuery.orderBy.field}:${parsedQuery.orderBy.direction}`,
            limit: parsedQuery.limit,
            aggregate: parsedQuery.aggregateName,
            count: safeRows.length,
            total: selectResult.total,
            ...toCompactPage(card),
            ...(refId !== undefined ? { refId } : {}),
          },
        });
      }
    }

    return {
      result: {
        card,
        sqlQueries: totalSqlQueries,
        ...(refId !== undefined ? { ref: refId } : {}),
        ...(wireObjectRows.length > 0 ? { preview: wireObjectRows } : {}),
      },
      pageInfo,
      ...(seenRowFingerprints !== undefined ? { seenRowFingerprints } : {}),
      epoch,
      turn,
      parsedFilters: appliedFilters,
      aggregateName: parsedQuery.aggregateName,
      ...(requestedFields ? { requestedFields } : {}),
      ...(parsedQuery.include !== undefined ? { includedRelations: parsedQuery.include } : {}),
      ...(parsedQuery.relationFields !== undefined
        ? { relationFields: parsedQuery.relationFields }
        : {}),
      wireObjectRows,
    };
  };

  const runSelectToolCallDetailed = async (
    request: ScopeRequest<TCtx | null>,
    entityName: string,
    rawParams?: unknown,
    selectOptions?: { readonly deferLedger?: boolean },
  ): Promise<{
    readonly output: SelectToolResult;
    readonly writeSelectionLedger: (deliveredOutput: BatchSelectItem | SelectToolResult) => Promise<void>;
  }> => {
    const { ctx } = request;
    const authenticated = hasSession(ctx);
    const entity = await requireEntity(entityName, ctx);
    const maxResponseTokens =
      entity.optimization?.maxResponseTokens ?? runtimeOptimization?.maxResponseTokens;
    const deduplicate =
      authenticated &&
      (entity.optimization?.deduplicate ?? runtimeOptimization?.deduplicate ?? false);
    const estimateTokens =
      entity.optimization?.estimateTokens ?? runtimeOptimization?.estimateTokens;

    const {
      result,
      pageInfo,
      seenRowFingerprints,
      epoch,
      turn,
      parsedFilters,
      aggregateName,
      requestedFields,
      includedRelations,
      relationFields,
      wireObjectRows,
    } = await runQueryInternal(
      request,
      entityName,
      rawParams,
      { actor: "agent", recordUiEvent: false },
      deduplicate,
      true,
    );

    const relationColumns: Record<string, readonly string[]> = {};
    if (includedRelations !== undefined) {
      for (const relName of includedRelations) {
        const explicit = relationFields?.[relName];
        if (explicit !== undefined && explicit.length > 0) {
          relationColumns[relName] = explicit;
        } else {
          const meta = entity.relationMeta[relName];
          if (meta !== undefined) {
            relationColumns[relName] = meta.expose;
          }
        }
      }
    }

    const columnar = encodeColumnarRows(wireObjectRows, {
      ...(requestedFields !== undefined ? { fields: requestedFields } : {}),
      defaultFields: entity.fieldList.map((f) => f.path),
      ...(includedRelations !== undefined ? { include: includedRelations } : {}),
      ...(Object.keys(relationColumns).length > 0 ? { relationColumns } : {}),
    });

    const isNonCountAggregate = result.card.aggregate.kind !== "count";
    const hasOffset = pageInfo.offset !== undefined && pageInfo.offset > 0;
    const hasMore = pageInfo.hasMore === true;
    const reportTotalCount =
      pageInfo.totalCount !== undefined &&
      (hasMore || hasOffset || pageInfo.totalCount !== result.card.count);

    const selectOutput: SelectToolResult = {
      entity: result.card.entity,
      cols: columnar.cols,
      rows: columnar.rows,
      count: result.card.count,
      ...(isNonCountAggregate
        ? { total: result.card.total, aggregate: result.card.aggregate }
        : {}),
      ...(hasOffset ? { offset: pageInfo.offset } : {}),
      ...(reportTotalCount ? { totalCount: pageInfo.totalCount } : {}),
      ...(hasMore ? { hasMore: true } : {}),
      ...(result.ref !== undefined ? { ref: result.ref } : {}),
      _talvyCard: result.card,
    };

    let finalOutput: SelectToolResult = selectOutput;
    if (deduplicate || maxResponseTokens !== undefined) {
      const rowFingerprints = deduplicate
        ? buildPreviewRowFingerprints(wireObjectRows, result.card.ids, entity.key)
        : undefined;
      finalOutput = budgetSelectOutput({
        output: selectOutput,
        rowIds: result.card.ids,
        ...(pageInfo.offset !== undefined ? { paginationOffset: pageInfo.offset } : {}),
        ...(maxResponseTokens !== undefined ? { maxResponseTokens } : {}),
        ...(estimateTokens !== undefined ? { estimateTokens } : {}),
        ...(deduplicate && seenRowFingerprints !== undefined && rowFingerprints !== undefined
          ? { seenRowFingerprints, rowFingerprints }
          : {}),
      });
    }

    // Persist only the rows actually delivered to the model so budgeted-out rows are never falsely marked seen.
    const writeSelectionLedger = async (deliveredOutput: BatchSelectItem | SelectToolResult) => {
      if (!authenticated) {
        return;
      }
      const seenSet = new Set((deliveredOutput.seenIds ?? []).map(String));
      const unseenOriginals = wireObjectRows.filter((_, idx) => {
        const id = result.card.ids[idx];
        return id === undefined || !seenSet.has(String(id));
      });
      const deliveredOriginalPreview = unseenOriginals.slice(0, deliveredOutput.rows.length);

      await store.appendLedgerEntry(toSessionKey(ctx), {
        epoch,
        turn,
        kind: "selection",
        payload: {
          turn,
          entity: entity.name,
          ...(result.ref !== undefined ? { refId: result.ref } : {}),
          filters: parsedFilters,
          ids: result.card.ids,
          count: result.card.count,
          total: result.card.total,
          ...toCompactPage(result.card),
          aggregate: aggregateName,
          ...(deliveredOriginalPreview.length > 0
            ? { preview: deliveredOriginalPreview }
            : {}),
        },
      });
    };

    if (selectOptions?.deferLedger === true) {
      return { output: finalOutput, writeSelectionLedger };
    }

    await writeSelectionLedger(finalOutput);
    return { output: finalOutput, writeSelectionLedger };
  };

  const runSelectToolCall = async (
    ctx: TCtx | null,
    entityName: string,
    rawParams: unknown,
  ): Promise<SelectToolResult> => {
    const { output } = await runSelectToolCallDetailed(
      createScopeRequest(normalizeCtx(ctx)),
      entityName,
      rawParams,
    );
    return output;
  };

  const query = async (
    ctx: TCtx | null,
    entityName: string,
    rawParams?: unknown,
    options?: QueryOptions,
  ): Promise<QueryResult> => {
    const { result } = await runQueryInternal(
      createScopeRequest(normalizeCtx(ctx)),
      entityName,
      rawParams,
      options,
      false,
    );
    return result;
  };

  const expand = async (
    ctx: TCtx | null,
    entityName: string,
    input: ExpandInput,
  ): Promise<ExpandToolResult> => {
    const effectiveCtx = normalizeCtx(ctx);
    const authenticated = effectiveCtx !== null;
    const request = createScopeRequest(effectiveCtx);
    const entity = await requireEntity(entityName, effectiveCtx);
    await assertCanReadEntity(entity, effectiveCtx);

    if (entity.lazyRelationNames.length === 0) {
      throw new TalvyError(
        "INVALID_INPUT",
        `Entity "${entity.name}" has no lazy relations configured for expand`,
      );
    }

    if (!Array.isArray(input.relations) || input.relations.length === 0) {
      throw new TalvyError(
        "INVALID_INPUT",
        `Expand for entity "${entity.name}" requires at least one relation`,
      );
    }

    const seenRelations = new Set<string>();
    for (const relName of input.relations) {
      if (seenRelations.has(relName)) {
        throw new TalvyError(
          "INVALID_INPUT",
          `Duplicate relation "${relName}" in expand request for entity "${entity.name}"`,
        );
      }
      const meta = Object.prototype.hasOwnProperty.call(entity.relationMeta, relName)
        ? entity.relationMeta[relName]
        : undefined;
      if (meta === undefined || !meta.lazy) {
        throw new TalvyError(
          "INVALID_INPUT",
          `Relation "${relName}" is not a declared lazy relation on entity "${entity.name}"`,
        );
      }
      await assertRelationAccessible(entity, relName, request);
      seenRelations.add(relName);
    }

    if (
      input.limitPerParent !== undefined &&
      (!Number.isInteger(input.limitPerParent) ||
        input.limitPerParent < 1 ||
        input.limitPerParent > 100)
    ) {
      throw new TalvyError(
        "INVALID_INPUT",
        `Expand "limitPerParent" must be an integer between 1 and 100`,
      );
    }

    const hasIds = input.ids !== undefined;
    const hasRef = input.ref !== undefined;
    if (hasIds === hasRef) {
      throw new TalvyError(
        "INVALID_INPUT",
        `Expand for entity "${entity.name}" requires exactly one of "ids" or "ref"`,
      );
    }

    let ids: readonly EntityId[];
    if (input.ids !== undefined) {
      ids = parseValidatedIds(entity, input.ids);
    } else if (input.ref !== undefined) {
      if (!authenticated) {
        throw new TalvyError("UNAUTHORIZED", "Authentication required");
      }
      const key = toSessionKey(effectiveCtx);
      const refRecord = await store.getRef(key, input.ref);
      if (refRecord === null || refRecord.entity !== entity.name) {
        throw new TalvyError(
          "UNKNOWN_REF",
          `Selection reference "${input.ref}" was not found for entity "${entity.name}"`,
          {
            hint: `Query "${entity.name}" first to obtain a valid selection reference for this session.`,
          },
        );
      }
      if (refRecord.stale || refRecord.expiresAt <= now()) {
        throw new TalvyError(
          "STALE_REF",
          `Selection reference "${input.ref}" is stale or expired; run a fresh query`,
          {
            hint: `Query "${entity.name}" again to obtain a fresh selection reference before retrying.`,
          },
        );
      }
      ids = parseValidatedIds(entity, refRecord.ids);
    } else {
      throw new TalvyError(
        "INVALID_INPUT",
        `Expand for entity "${entity.name}" requires "ids" or "ref"`,
      );
    }

    // Re-verify parent visibility under the caller's scope before expanding child relations.
    await loadAndValidateRows(entity, request, ids);

    const expanded = await expandRelationsForIds(
      entity,
      request,
      ids,
      input.relations,
      input.limitPerParent,
      input.relationFields,
    );

    const items: ExpandItem[] = ids.map((id) => ({
      id,
      data: expanded.dataById.get(String(id)) ?? {},
    }));

    const rawOutput: ExpandToolResult = {
      entity: entity.name,
      relations: [...input.relations],
      items,
      sqlQueries: expanded.sqlQueries,
    };

    const maxResponseTokens =
      entity.optimization?.maxResponseTokens ?? runtimeOptimization?.maxResponseTokens;
    const estimateTokens =
      entity.optimization?.estimateTokens ?? runtimeOptimization?.estimateTokens;

    if (maxResponseTokens !== undefined) {
      return budgetExpandOutput({
        output: rawOutput,
        maxResponseTokens,
        ...(estimateTokens !== undefined ? { estimateTokens } : {}),
      });
    }

    return rawOutput;
  };

  const stageConfirmation = async (
    key: SessionKey,
    input: Omit<CreateConfirmationInput, "ttlMs">,
  ): Promise<PendingConfirmationView> => {
    const pending = await store.createConfirmation(key, {
      ...input,
      summary: keepReadingOrder(input.summary),
      ttlMs: confirmationTtlMs,
    });
    return {
      confirmationId: pending.confirmationId,
      entity: pending.entity,
      action: pending.action,
      summary: pending.summary,
      ids: pending.ids,
      total: null,
      expiresAt: new Date(pending.expiresAt).toISOString(),
    };
  };

  const recordMutation = async (
    key: SessionKey,
    { receiptId, entity, action, ids, actor, uiEvent }: ExecutionRecord,
    outcome: Pick<LedgerMutationEntry, "outcome"> = {},
  ): Promise<void> => {
    try {
      // Talvy does not know what a standalone action changed, so no selection made before it can be trusted.
      await (entity === STANDALONE_ENTITY ? store.invalidateRefs(key) : store.invalidateRefs(key, entity));

      const session = await store.getOrCreateSession(key);
      await store.appendLedgerEntry(key, {
        epoch: session.currentEpoch,
        turn: session.currentTurn,
        kind: "mutation",
        payload: { turn: session.currentTurn, receiptId, entity, action, ids, total: null, actor, ...outcome },
      });

      if (uiEvent !== undefined) {
        await store.appendUiEvent(key, {
          entity,
          eventType: uiEvent.eventType,
          summary: { ...uiEvent.summary, action, ids, receiptId, ...outcome },
        });
      }
    } catch (error) {
      if (outcome.outcome !== "unknown") throw new TalvyPostCommitError(receiptId, error);
      console.error(`Action "${action}" ran with receipt "${receiptId}", but the session store failed afterwards.`, error);
    }
  };

  const recordExecution = async (
    key: SessionKey | null,
    record: ExecutionRecord,
    data: unknown,
  ): Promise<ActionExecutionResult> => {
    if (key !== null) {
      await recordMutation(key, record);
    }
    const { receiptId, entity, action, ids } = record;
    return {
      status: "executed",
      done: true,
      receiptId,
      entity,
      action,
      ids,
      ...(data !== undefined ? { data } : {}),
    };
  };

  /** Runs an action that no transaction can undo, so an unexpected error does not say that nothing happened. */
  const runExternalAction = async (
    key: SessionKey | null,
    compiledAction: ExternalRuntimeAction<TCtx>,
    input: CompiledActionCallbackInput<Readonly<Record<string, unknown>>, TCtx | null>,
    record: ExecutionRecord,
  ): Promise<ActionExecutionResult> => {
    const { receiptId, entity, action, ids } = record;
    let data: unknown;
    try {
      data = await compiledAction.execute({ ...input, ids, idempotencyKey: receiptId });
    } catch (error) {
      const refusal = isTalvyError(error) ? error : undefined;
      // Only one record, or a service that changes all or none, leaves no doubt about what a refusal covers.
      if (refusal !== undefined && (ids.length < 2 || compiledAction.allOrNothing === true)) {
        throw refusal;
      }
      console.error(error);
      if (key !== null) {
        await recordMutation(key, record, { outcome: "unknown" });
      }
      return {
        status: "outcome_unknown",
        done: false,
        receiptId,
        entity,
        action,
        ids,
        reason:
          refusal !== undefined
            ? `"${action}" stopped before it finished, with "${refusal.message}". Some of the ${ids.length} records may have changed already. Check them before you run it again.`
            : `Nobody knows whether "${action}" ran, because its service failed without a clear answer. Check there before you run it again.`,
      };
    }
    return recordExecution(key, record, data);
  };

  const loadPendingConfirmation = async (
    ctx: TCtx,
    confirmationId: string,
    currentMs: number,
  ): Promise<PendingConfirmationRecord> => {
    const key = toSessionKey(ctx);
    const existing = await store.getConfirmation(key, confirmationId);
    if (existing === null) {
      throw new TalvyError(
        "NOT_FOUND",
        `Confirmation "${confirmationId}" was not found`,
        {
          hint: "Stage a fresh confirmation by running the irreversible action again in this session.",
        },
      );
    }
    if (existing.status === "consumed") {
      throw new TalvyError(
        "CONFIRMATION_CONSUMED",
        `Confirmation "${confirmationId}" has already been consumed`,
        {
          hint: "Each confirmation is single-use. Stage a new confirmation if you intend to run the action again.",
        },
      );
    }
    if (existing.status === "cancelled") {
      throw new TalvyError(
        "CONFIRMATION_INVALID",
        `Confirmation "${confirmationId}" was cancelled`,
        {
          hint: "Stage a fresh confirmation by running the action again.",
        },
      );
    }
    if (existing.status === "expired" || existing.expiresAt <= currentMs) {
      await store.consumeConfirmation(key, confirmationId, currentMs);
      throw new TalvyError(
        "CONFIRMATION_EXPIRED",
        `Confirmation "${confirmationId}" has expired`,
        {
          hint: `Stage a fresh confirmation by invoking "${existing.action}"${existing.entity === STANDALONE_ENTITY ? "" : ` on "${existing.entity}"`} again.`,
        },
      );
    }
    if (
      existing.tenantId !== ctx.tenantId ||
      existing.userId !== ctx.userId ||
      existing.sessionId !== ctx.sessionId
    ) {
      throw new TalvyError(
        "FORBIDDEN",
        `Confirmation "${confirmationId}" does not belong to this session`,
        {
          hint: "Approve the confirmation from the same signed-in user session that staged it.",
        },
      );
    }
    return existing;
  };

  /** Reads the clock again, because the checks before it can outlast the confirmation and `checkApproval` would say so. */
  const decideConfirmation = async (
    key: SessionKey,
    confirmationId: string,
    decision: "approve" | "refuse",
  ): Promise<PendingConfirmationRecord> => {
    const consumed = decision === "approve"
      ? await store.consumeConfirmation(key, confirmationId, now())
      : await store.cancelPendingConfirmation(key, confirmationId, now());
    if (!consumed.ok) {
      switch (consumed.reason) {
        case "not_found":
          throw new TalvyError(
            "NOT_FOUND",
            `Confirmation "${confirmationId}" was not found`,
          );
        case "expired":
          throw new TalvyError(
            "CONFIRMATION_EXPIRED",
            `Confirmation "${confirmationId}" has expired`,
          );
        case "already_consumed":
          throw new TalvyError(
            "CONFIRMATION_CONSUMED",
            `Confirmation "${confirmationId}" has already been consumed`,
          );
        case "cancelled":
          throw new TalvyError(
            "CONFIRMATION_INVALID",
            `Confirmation "${confirmationId}" was cancelled`,
          );
        default: {
          const _exhaustive: never = consumed.reason;
          return _exhaustive;
        }
      }
    }

    return consumed.record;
  };

  const requireStandaloneAction = async (
    actionName: string,
    ctx: TCtx | null,
  ): Promise<ExternalRuntimeAction<TCtx>> => {
    const action = standaloneActions.get(actionName);
    if (!hasSession(ctx)) {
      if (action === undefined || action.access !== "public" || action.risk !== "reversible") {
        throw new TalvyError("UNAUTHORIZED", "Authentication required");
      }
      return action;
    }
    if (action === undefined) {
      const owners: string[] = [];
      for (const entity of orderedEntities) {
        if (entity.actionNames.includes(actionName) && (await canReadEntity(entity, ctx))) {
          owners.push(entity.name);
        }
      }
      throw new TalvyError("INVALID_INPUT", `Unknown action "${actionName}" without an entity`, {
        hint:
          owners.length > 0
            ? `Set entity to run it: ${owners.join(", ")}.`
            : `Actions without an entity: ${[...standaloneActions.keys()].join(", ") || "none"}.`,
      });
    }
    return action;
  };

  /** Runs `authorize` and `guard`, and returns the reason of a guard that says no. */
  const checkStandaloneAction = async (
    action: RuntimeAction<TCtx>,
    input: CompiledActionCallbackInput<Readonly<Record<string, unknown>>, TCtx | null>,
  ): Promise<string | undefined> => {
    if (!(await action.authorize(input))) {
      throw new TalvyError("FORBIDDEN", `Not authorized to execute "${action.name}"`);
    }
    const guard = await action.guard?.(input);
    return guard?.ok === false ? guard.reason : undefined;
  };

  const executeStandaloneAction = async (
    ctx: TCtx | null,
    actionName: string,
    { params: rawParams, ...target }: ExecuteActionInput,
    options?: ExecuteActionOptions,
  ): Promise<ActionExecutionResult> => {
    const effectiveCtx = normalizeCtx(ctx);
    const authenticated = effectiveCtx !== null;
    const action = await requireStandaloneAction(actionName, effectiveCtx);
    if (Object.values(target).some((value) => value !== undefined)) {
      throw new TalvyError("INVALID_INPUT", `Action "${actionName}" takes only "params", because it acts on no records`);
    }

    const key = authenticated ? toSessionKey(effectiveCtx) : null;
    const rawInput = extractConfirmationRawParams(action.paramSchema, rawParams);
    const params = parseCallParams(action, rawParams);
    const input = { ctx: effectiveCtx, rows: [], params };
    const rejection = await checkStandaloneAction(action, input);
    if (rejection !== undefined) {
      return { status: "guard_rejected", done: false, reason: rejection, total: null };
    }

    const call = { entity: STANDALONE_ENTITY, action: action.name, ids: [], params };
    if (action.risk === "irreversible") {
      if (key === null) {
        throw new TalvyError("UNAUTHORIZED", "Authentication required");
      }
      const confirmation = await stageConfirmation(key, {
        ...call,
        params: packConfirmationParams(params, rawInput),
        payloadHash: await computePayloadHash(call),
        summary: action.summarize?.(input) ?? describeCall(call),
      });
      return { status: "awaiting_human_confirmation", done: false, confirmation };
    }

    const actor = options?.actor ?? "agent";
    return runExternalAction(key, action, input, {
      ...call,
      receiptId: createReceiptId(),
      actor,
      ...(authenticated && actor === "human" && options?.recordUiEvent !== false
        ? { uiEvent: { eventType: "action" } }
        : {}),
    });
  };

  const confirmStandaloneAction = async (
    ctx: TCtx,
    pending: PendingConfirmationRecord,
  ): Promise<ActionExecutionResult> => {
    const { confirmationId } = pending;
    const action = await requireStandaloneAction(pending.action, ctx);
    const unpacked = unpackConfirmationParams(pending.params);
    const restoredParams = unpacked.isRaw
      ? restoreStoredRawParams(action.paramSchema, unpacked.params)
      : acceptStoredParams(action.paramSchema, unpacked.params);
    if (restoredParams === null) {
      throw new TalvyError(
        "CONFIRMATION_INVALID",
        `Confirmation "${confirmationId}" no longer matches the parameters a person was shown`,
        { hint: "Stage a fresh confirmation by running the action again." },
      );
    }
    const call = { entity: STANDALONE_ENTITY, action: action.name, ids: [], params: restoredParams };
    if ((await computePayloadHash(call)) !== pending.payloadHash) {
      throw new TalvyError(
        "CONFIRMATION_INVALID",
        `Confirmation "${confirmationId}" no longer matches the parameters a person was shown`,
        { hint: "Stage a fresh confirmation by running the action again." },
      );
    }

    const input = { ctx, rows: [], params: call.params };
    const rejection = await checkStandaloneAction(action, input);
    if (rejection !== undefined) {
      return { status: "guard_rejected", done: false, reason: rejection, total: null };
    }

    const key = toSessionKey(ctx);
    await decideConfirmation(key, confirmationId, "approve");
    return runExternalAction(key, action, input, {
      ...call,
      receiptId: createReceiptId(confirmationId),
      actor: "human",
      uiEvent: { eventType: "confirm", summary: { confirmationId } },
    });
  };

  const executeAction = async (
    ctx: TCtx | null,
    entityName: string,
    actionName: string,
    input: ExecuteActionInput,
    options?: ExecuteActionOptions,
  ): Promise<ActionExecutionResult> => {
    if (entityName === STANDALONE_ENTITY) {
      return executeStandaloneAction(ctx, actionName, input, options);
    }

    const effectiveCtx = normalizeCtx(ctx);
    const authenticated = effectiveCtx !== null;
    const request = createScopeRequest(effectiveCtx);
    const entity = await requireEntity(entityName, effectiveCtx);
    await assertCanReadEntity(entity, effectiveCtx);
    const compiledAction = (() => {
      if (!authenticated) {
        const candidate = Object.prototype.hasOwnProperty.call(entity.actions, actionName)
          ? entity.actions[actionName]
          : undefined;
        if (candidate === undefined || candidate.access !== "public" || candidate.risk !== "reversible") {
          throw new TalvyError("UNAUTHORIZED", "Authentication required");
        }
        return candidate;
      }
      return getOwnAction(entity, actionName);
    })();
    const key = authenticated ? toSessionKey(effectiveCtx) : null;

    const targetCount =
      Number(input.ids !== undefined) +
      Number(input.ref !== undefined) +
      Number(input.where !== undefined);
    if (targetCount !== 1) {
      throw new TalvyError(
        "INVALID_INPUT",
        `Action "${actionName}" requires exactly one of "ids", "ref", or "where"`,
      );
    }

    let ids: readonly EntityId[];
    let whereConditions: readonly ParsedFilterCondition[] | undefined;
    let rawUniqueWhere: Readonly<Record<string, unknown>> | undefined;

    if (input.ids !== undefined) {
      ids = parseValidatedIds(entity, input.ids);
      if (input.expect === "unique" && ids.length !== 1) {
        return {
          status: "ambiguous_match",
          done: false,
          entity: entity.name,
          action: compiledAction.name,
          matchCount: ids.length,
          reason: `Expected 1 "${entity.name}" target for "${compiledAction.name}", received ${ids.length} ids. Zero writes performed.`,
        };
      }
    } else if (input.ref !== undefined) {
      if (key === null) {
        throw new TalvyError("UNAUTHORIZED", "Authentication required");
      }
      const refRecord = await store.getRef(key, input.ref);
      if (refRecord === null || refRecord.entity !== entity.name) {
        throw new TalvyError(
          "UNKNOWN_REF",
          `Selection reference "${input.ref}" was not found for entity "${entity.name}"`,
          {
            hint: `Query "${entity.name}" first to obtain a valid selection reference for this session.`,
          },
        );
      }
      if (refRecord.stale || refRecord.expiresAt <= now()) {
        throw new TalvyError(
          "STALE_REF",
          `Selection reference "${input.ref}" is stale or expired; run a fresh query`,
          {
            hint: `Query "${entity.name}" again to obtain a fresh selection reference before retrying.`,
          },
        );
      }
      ids = parseValidatedIds(entity, refRecord.ids);
      if (input.expect === "unique" && ids.length !== 1) {
        return {
          status: "ambiguous_match",
          done: false,
          entity: entity.name,
          action: compiledAction.name,
          matchCount: ids.length,
          reason: `Expected 1 "${entity.name}" target for "${compiledAction.name}", reference "${input.ref}" resolved to ${ids.length} records. Zero writes performed.`,
        };
      }
    } else if (input.where !== undefined) {
      if (input.expect !== "unique") {
        throw new TalvyError(
          "INVALID_INPUT",
          `Targeting "${actionName}" on "${entity.name}" with "where" requires expect: "unique"`,
          {
            hint: 'Pass expect: "unique" alongside "where" so ambiguous filters abort with zero writes.',
          },
        );
      }

      const conditions = entity.parseWhere(input.where, { publicOnly: !authenticated });
      if (conditions.length === 0) {
        throw new TalvyError(
          "INVALID_INPUT",
          `"where" for action "${actionName}" on "${entity.name}" must specify at least one filter condition`,
        );
      }

      const conditionRelations = new Set<string>();
      for (const condition of conditions) {
        if (condition.relationName !== null) {
          conditionRelations.add(condition.relationName);
        }
      }
      for (const relName of conditionRelations) {
        await assertRelationAccessible(entity, relName, request);
      }

      // Bad parameters fail before the filter costs a query.
      parseCallParams(compiledAction, input.params);

      const matched = await entity.adapter.select({
        ctx: effectiveCtx,
        request,
        filters: {},
        conditions,
        orderBy: entity.defaultOrderBy,
        limit: AMBIGUOUS_CANDIDATE_LIMIT + 1,
        offset: 0,
        aggregate: { kind: "count" },
      });

      const safeMatched = matched.rows.map((row) => entity.parseRow(row));
      if (safeMatched.length === 0) {
        return {
          status: "no_match",
          done: false,
          entity: entity.name,
          action: compiledAction.name,
          reason: `No "${entity.name}" record matched the filter. Zero writes performed.`,
        };
      }
      if (safeMatched.length > 1) {
        const matchCount = matched.totalCount ?? safeMatched.length;
        return {
          status: "ambiguous_match",
          done: false,
          entity: entity.name,
          action: compiledAction.name,
          matchCount,
          reason: `Expected 1 "${entity.name}" match for "${compiledAction.name}", found ${matchCount}. Zero writes performed; retry with an explicit id or narrower filter.`,
          candidates: buildCandidatesTable(entity, safeMatched),
        };
      }

      const singleRow = safeMatched[0];
      if (singleRow === undefined) {
        throw new TalvyError("INTERNAL_ERROR", "Missing unique matched row");
      }
      ids = [entity.getPrimaryId(singleRow)];
      whereConditions = conditions;
      rawUniqueWhere = input.where;
    } else {
      throw new TalvyError(
        "INVALID_INPUT",
        `Action "${actionName}" requires "ids", "ref", or "where"`,
      );
    }

    const rawInput = extractConfirmationRawParams(compiledAction.paramSchema, input.params);
    const params = parseCallParams(compiledAction, input.params);

    const rows = await loadAndValidateRows(entity, request, ids);

    const authorized = await compiledAction.authorize({ ctx: effectiveCtx, rows, params });
    if (!authorized) {
      throw new TalvyError(
        "FORBIDDEN",
        `Not authorized to execute "${actionName}" on entity "${entity.name}"`,
      );
    }

    if (compiledAction.guard !== undefined) {
      const guardResult = await compiledAction.guard({ ctx: effectiveCtx, rows, params });
      if (!guardResult.ok) {
        return {
          status: "guard_rejected",
          done: false,
          reason: guardResult.reason,
          total: null,
        };
      }
    }

    if (whereConditions !== undefined && !(await checkActionAvailability(compiledAction, effectiveCtx, rows))) {
      return {
        status: "guard_rejected",
        done: false,
        reason: `Action "${compiledAction.name}" is not available for the matched "${entity.name}" record.`,
        total: null,
      };
    }

    const actor: ExecutionActor = options?.actor ?? "agent";
    const mustStageConfirmation = compiledAction.risk === "irreversible";

    if (mustStageConfirmation) {
      if (key === null) {
        throw new TalvyError("UNAUTHORIZED", "Authentication required");
      }
      const confirmation = await stageConfirmation(key, {
        entity: entity.name,
        action: compiledAction.name,
        ids,
        params: packConfirmationParams(params, rawInput, rawUniqueWhere),
        payloadHash: await computePayloadHash({
          entity: entity.name,
          action: compiledAction.name,
          ids,
          params,
          rows,
          ...(rawUniqueWhere !== undefined ? { uniqueWhere: rawUniqueWhere } : {}),
        }),
        summary:
          compiledAction.summarize?.({ ctx: effectiveCtx, rows, params }) ??
          describeCall({ entity: entity.name, action: compiledAction.name, ids, params }),
      });

      // Who may ask for the action but not read the entity gets the confirmation without the rows.
      const canRead = await canReadEntity(entity, effectiveCtx);
      const shownRows = canRead ? attachRowActions(rows, await resolveRowActions(entity, effectiveCtx, rows)) : [];
      const card: CardDescriptor = {
        kind: "talvy_card",
        entity: entity.name,
        query: {},
        rows: shownRows,
        ids,
        total: null,
        aggregate: { kind: "count" },
        count: shownRows.length,
        pendingConfirmation: confirmation,
      };

      return {
        status: "awaiting_human_confirmation",
        done: false,
        confirmation,
        card,
      };
    }

    const execution: Omit<ExecutionRecord, "ids"> = {
      receiptId: createReceiptId(),
      entity: entity.name,
      action: compiledAction.name,
      actor,
      ...(authenticated && actor === "human" && options?.recordUiEvent !== false
        ? { uiEvent: { eventType: "action" } }
        : {}),
    };
    if (compiledAction.execution === "external") {
      return runExternalAction(key, compiledAction, { ctx: effectiveCtx, rows, params }, { ...execution, ids });
    }

    const txOutcome = await entity.adapter.transaction<TxExecutionOutcome>(
      async (tx) => {
        let effectiveIds = ids;
        if (whereConditions !== undefined) {
          const txMatched = await entity.adapter.select({
            ctx: effectiveCtx,
            request,
            filters: {},
            conditions: whereConditions,
            orderBy: entity.defaultOrderBy,
            limit: AMBIGUOUS_CANDIDATE_LIMIT + 1,
            offset: 0,
            aggregate: { kind: "count" },
            tx,
          });
          const safeTxMatched = txMatched.rows.map((row) => entity.parseRow(row));
          if (safeTxMatched.length === 0) {
            return { kind: "no_match" };
          }
          if (safeTxMatched.length > 1) {
            return {
              kind: "ambiguous_match",
              matchCount: txMatched.totalCount ?? safeTxMatched.length,
              candidates: buildCandidatesTable(entity, safeTxMatched),
            };
          }
          const txSingle = safeTxMatched[0];
          if (txSingle === undefined) {
            return { kind: "no_match" };
          }
          effectiveIds = [entity.getPrimaryId(txSingle)];
        }

        const freshRows = await loadAndValidateRows(entity, request, effectiveIds, tx);

        const txAuthorized = await compiledAction.authorize({
          ctx: effectiveCtx,
          rows: freshRows,
          params,
        });
        if (!txAuthorized) {
          throw new TalvyError(
            "FORBIDDEN",
            `Not authorized to execute "${actionName}" on entity "${entity.name}"`,
          );
        }

        if (compiledAction.guard !== undefined) {
          const txGuard = await compiledAction.guard({
            ctx: effectiveCtx,
            rows: freshRows,
            params,
          });
          if (!txGuard.ok) {
            return { kind: "guard_rejected", reason: txGuard.reason };
          }
        }

        if (
          whereConditions !== undefined &&
          !(await checkActionAvailability(compiledAction, effectiveCtx, freshRows))
        ) {
          return {
            kind: "guard_rejected",
            reason: `Action "${compiledAction.name}" is not available for the matched "${entity.name}" record.`,
          };
        }

        const data = await compiledAction.execute({
          ctx: effectiveCtx,
          rows: freshRows,
          ids: effectiveIds,
          params,
          idempotencyKey: execution.receiptId,
          tx,
        });
        return { kind: "executed", data, ids: effectiveIds };
      },
      whereConditions !== undefined ? { isolation: "serializable" } : undefined,
    );

    if (txOutcome.kind === "guard_rejected") {
      return {
        status: "guard_rejected",
        done: false,
        reason: txOutcome.reason,
        total: null,
      };
    }
    if (txOutcome.kind === "no_match") {
      return {
        status: "no_match",
        done: false,
        entity: entity.name,
        action: compiledAction.name,
        reason: `No "${entity.name}" record matched the filter inside transaction. Zero writes performed.`,
      };
    }
    if (txOutcome.kind === "ambiguous_match") {
      return {
        status: "ambiguous_match",
        done: false,
        entity: entity.name,
        action: compiledAction.name,
        matchCount: txOutcome.matchCount,
        reason: `Expected 1 "${entity.name}" match for "${compiledAction.name}", found ${txOutcome.matchCount}. Zero writes performed.`,
        candidates: txOutcome.candidates,
      };
    }

    return recordExecution(key, { ...execution, ids: txOutcome.ids }, txOutcome.data);
  };

  const confirmAction = async (
    ctx: TCtx,
    confirmationId: string,
  ): Promise<ActionExecutionResult> => {
    const key = toSessionKey(ctx);
    const existing = await loadPendingConfirmation(ctx, confirmationId, now());
    if (existing.entity === STANDALONE_ENTITY) {
      return confirmStandaloneAction(ctx, existing);
    }

    // A new request, so the scope answers again now that the person has approved. Access can end while they decide.
    const request = createScopeRequest(ctx);
    const entity = await requireEntity(existing.entity, ctx);
    await assertCanReadEntity(entity, ctx);
    const compiledAction = getOwnAction(entity, existing.action);
    const ids = parseValidatedIds(entity, existing.ids);
    const unpacked = unpackConfirmationParams(existing.params);
    const uniqueWhereConditions =
      unpacked.uniqueWhere !== undefined ? entity.parseWhere(unpacked.uniqueWhere) : undefined;

    const params = unpacked.isRaw
      ? restoreStoredRawParams(compiledAction.paramSchema, unpacked.params)
      : acceptStoredParams(compiledAction.paramSchema, unpacked.params);
    if (params === null) {
      throw new TalvyError(
        "CONFIRMATION_INVALID",
        `Stored parameters for confirmation "${confirmationId}" are invalid`,
      );
    }

    // Pre-check row integrity, unique filter, authorization, and guards before consuming so transient failures do not burn the confirmation.
    const preRows = await loadAndValidateRows(entity, request, ids);
    const preRowHash = await computePayloadHash({
      entity: existing.entity,
      action: existing.action,
      ids,
      params,
      rows: preRows,
      ...(unpacked.uniqueWhere !== undefined ? { uniqueWhere: unpacked.uniqueWhere } : {}),
    });
    if (preRowHash !== existing.payloadHash) {
      throw new TalvyError(
        "CONFIRMATION_INVALID",
        `Confirmation "${confirmationId}" failed payload or approved-row integrity verification`,
        {
          hint: "The underlying records changed after confirmation was staged. Re-select and stage a fresh confirmation.",
        },
      );
    }

    if (uniqueWhereConditions !== undefined) {
      const preMatched = await entity.adapter.select({
        ctx,
        request,
        filters: {},
        conditions: uniqueWhereConditions,
        orderBy: entity.defaultOrderBy,
        limit: 2,
        offset: 0,
        aggregate: { kind: "count" },
      });
      const safePreMatched = preMatched.rows.map((row) => entity.parseRow(row));
      if (
        safePreMatched.length !== 1 ||
        safePreMatched[0] === undefined ||
        entity.getPrimaryId(safePreMatched[0]) !== ids[0]
      ) {
        throw new TalvyError(
          "CONFIRMATION_INVALID",
          `Original unique filter for confirmation "${confirmationId}" no longer matches the single approved record`,
          {
            hint: "Matching records changed while approval was pending. Re-select and stage a fresh confirmation.",
          },
        );
      }
    }

    const preAuthorized = await compiledAction.authorize({
      ctx,
      rows: preRows,
      params,
    });
    if (!preAuthorized) {
      throw new TalvyError(
        "FORBIDDEN",
        `Not authorized to execute "${compiledAction.name}" on entity "${entity.name}"`,
      );
    }

    if (compiledAction.guard !== undefined) {
      const preGuard = await compiledAction.guard({
        ctx,
        rows: preRows,
        params,
      });
      if (!preGuard.ok) {
        return {
          status: "guard_rejected",
          done: false,
          reason: preGuard.reason,
          total: null,
        };
      }
    }

    const record = await decideConfirmation(key, confirmationId, "approve");
    const execution: ExecutionRecord = {
      receiptId: createReceiptId(confirmationId),
      entity: entity.name,
      action: compiledAction.name,
      ids,
      actor: "human",
      uiEvent: { eventType: "confirm", summary: { confirmationId } },
    };
    if (compiledAction.execution === "external") {
      return runExternalAction(key, compiledAction, { ctx, rows: preRows, params }, execution);
    }

    const txOutcome = await entity.adapter.transaction<TxExecutionOutcome>(
      async (tx) => {
        await assertCanReadEntity(entity, ctx);
        if (uniqueWhereConditions !== undefined) {
          const txMatched = await entity.adapter.select({
            ctx,
            request,
            filters: {},
            conditions: uniqueWhereConditions,
            orderBy: entity.defaultOrderBy,
            limit: 2,
            offset: 0,
            aggregate: { kind: "count" },
            tx,
          });
          const safeTxMatched = txMatched.rows.map((row) => entity.parseRow(row));
          if (
            safeTxMatched.length !== 1 ||
            safeTxMatched[0] === undefined ||
            entity.getPrimaryId(safeTxMatched[0]) !== ids[0]
          ) {
            throw new TalvyError(
              "CONFIRMATION_INVALID",
              `Original unique filter for confirmation "${confirmationId}" no longer matches the single approved record`,
            );
          }
        }

        const freshRows = await loadAndValidateRows(entity, request, ids, tx);

        const freshHash = await computePayloadHash({
          entity: record.entity,
          action: record.action,
          ids,
          params,
          rows: freshRows,
          ...(unpacked.uniqueWhere !== undefined ? { uniqueWhere: unpacked.uniqueWhere } : {}),
        });
        if (freshHash !== record.payloadHash) {
          throw new TalvyError(
            "CONFIRMATION_INVALID",
            `Approved records changed before confirmation "${confirmationId}" committed`,
          );
        }

        const authorized = await compiledAction.authorize({
          ctx,
          rows: freshRows,
          params,
        });
        if (!authorized) {
          throw new TalvyError(
            "FORBIDDEN",
            `Not authorized to execute "${compiledAction.name}" on entity "${entity.name}"`,
          );
        }

        if (compiledAction.guard !== undefined) {
          const guardResult = await compiledAction.guard({
            ctx,
            rows: freshRows,
            params,
          });
          if (!guardResult.ok) {
            return { kind: "guard_rejected", reason: guardResult.reason };
          }
        }

        const data = await compiledAction.execute({
          ctx,
          rows: freshRows,
          ids,
          params,
          idempotencyKey: execution.receiptId,
          tx,
        });
        return { kind: "executed", data, ids };
      },
      uniqueWhereConditions !== undefined ? { isolation: "serializable" } : undefined,
    );

    if (txOutcome.kind === "guard_rejected") {
      return {
        status: "guard_rejected",
        done: false,
        reason: txOutcome.reason,
        total: null,
      };
    }
    if (txOutcome.kind !== "executed") {
      throw new TalvyError("INTERNAL_ERROR", "Unexpected confirmation transaction outcome");
    }

    return recordExecution(key, execution, txOutcome.data);
  };

  const runBatchToolCall = async (
    ctx: TCtx | null,
    rawBatch: readonly unknown[],
    entityNames: { readonly fixed?: string; readonly fallback?: string },
  ): Promise<BatchSelectToolResult> => {
    const effectiveCtx = normalizeCtx(ctx);
    const { fixed: fixedEntityName, fallback: fallbackEntityName } = entityNames;
    if (rawBatch.length === 0 || rawBatch.length > MAX_BATCH_QUERIES) {
      throw new TalvyError(
        "INVALID_INPUT",
        `Batch query requires between 1 and ${MAX_BATCH_QUERIES} sub-queries`,
      );
    }

    const validatedItems: Array<{
      readonly entityName: string;
      readonly queryParams: Record<string, unknown>;
      readonly label?: string;
    }> = [];

    for (let i = 0; i < rawBatch.length; i += 1) {
      const parsedItem = subQueryItemSchema.safeParse(normalizeQueryInput(rawBatch[i]));
      if (!parsedItem.success) {
        throw new TalvyError(
          "INVALID_INPUT",
          `Invalid sub-query at batch[${i}]`,
          { details: parsedItem.error.issues, hint: describeIssues(parsedItem.error) },
        );
      }
      const itemData = parsedItem.data;
      if (itemData.ref !== undefined) {
        throw new TalvyError(
          "INVALID_INPUT",
          `Sub-query at batch[${i}] does not support "ref"`,
          { hint: 'Use "as" to label a batch item, or expand "ref" outside "batch".' },
        );
      }
      const resolvedEntity = fixedEntityName ?? itemData.entity ?? fallbackEntityName;
      if (resolvedEntity === undefined) {
        throw new TalvyError(
          "INVALID_INPUT",
          `Sub-query at batch[${i}] requires an "entity" field`,
          { hint: 'Set "entity" on the item, or once next to "batch" for every item that omits it.' },
        );
      }
      if (fixedEntityName !== undefined && itemData.entity !== undefined && itemData.entity !== fixedEntityName) {
        throw new TalvyError(
          "INVALID_INPUT",
          `Sub-query at batch[${i}] cannot target entity "${itemData.entity}" inside "${fixedEntityName}_select"`,
        );
      }
      const entity = await requireEntity(resolvedEntity, effectiveCtx);
      await assertCanReadEntity(entity, effectiveCtx);
      const { entity: _ignoredEntity, as: rawAs, ref: _ignoredRef, ...queryParams } = itemData;
      const label = rawAs;
      // Validate query filter/fields/include up front before running any query.
      entity.parseFilter(queryParams, { publicOnly: !hasSession(effectiveCtx) });
      validatedItems.push({
        entityName: resolvedEntity,
        queryParams,
        ...(label !== undefined ? { label } : {}),
      });
    }

    const detailedResults: Array<{
      readonly output: SelectToolResult;
      readonly label?: string;
      readonly writeSelectionLedger: (deliveredOutput: BatchSelectItem | SelectToolResult) => Promise<void>;
    }> = [];
    const request = createScopeRequest(effectiveCtx);
    for (const item of validatedItems) {
      const detail = await runSelectToolCallDetailed(request, item.entityName, item.queryParams, {
        deferLedger: true,
      });
      detailedResults.push({
        ...detail,
        ...(item.label !== undefined ? { label: item.label } : {}),
      });
    }

    const firstCard = detailedResults[0]?.output._talvyCard;
    const rawBatchOutput: BatchSelectToolResult = {
      results: detailedResults.map((entry) => ({
        ...(entry.label !== undefined ? { as: entry.label } : {}),
        ...stripCardFromSelect(entry.output),
      })),
      ...(firstCard !== undefined ? { _talvyCard: firstCard } : {}),
    };

    const entityCaps = validatedItems
      .map((item) => entityMap.get(item.entityName)?.optimization?.maxResponseTokens)
      .filter((cap): cap is number => cap !== undefined);
    const maxResponseTokens =
      runtimeOptimization?.maxResponseTokens ??
      (entityCaps.length > 0 ? Math.min(...entityCaps) : undefined);
    const estimateTokens = runtimeOptimization?.estimateTokens;
    const finalBatch =
      maxResponseTokens !== undefined
        ? budgetBatchOutput({
            output: rawBatchOutput,
            maxResponseTokens,
            ...(estimateTokens !== undefined ? { estimateTokens } : {}),
          })
        : rawBatchOutput;

    for (let i = 0; i < finalBatch.results.length; i += 1) {
      const delivered = finalBatch.results[i];
      const writer = detailedResults[i]?.writeSelectionLedger;
      if (delivered !== undefined && writer !== undefined) {
        await writer(delivered);
      }
    }

    return finalBatch;
  };

  const handleQueryOrSelect = async (
    ctx: TCtx | null,
    rawData: Record<string, unknown>,
    fixedEntityName?: string,
  ): Promise<SelectToolResult | BatchSelectToolResult | ExpandToolResult> => {
    const rawBatch = rawData["batch"];
    if (Array.isArray(rawBatch)) {
      const extraKeys = Object.keys(rawData).filter(
        (key) => key !== "batch" && key !== "entity" && rawData[key] !== undefined,
      );
      if (extraKeys.length > 0) {
        throw new TalvyError(
          "INVALID_INPUT",
          `Cannot combine "batch" with single-query option(s): ${extraKeys.join(", ")}`,
          { hint: "Move these options into each batch item." },
        );
      }
      const batchEntity = rawData["entity"];
      return runBatchToolCall(ctx, rawBatch, {
        ...(fixedEntityName !== undefined ? { fixed: fixedEntityName } : {}),
        ...(typeof batchEntity === "string" ? { fallback: batchEntity } : {}),
      });
    }

    const entityName =
      fixedEntityName ?? (typeof rawData["entity"] === "string" ? rawData["entity"] : undefined);
    if (entityName === undefined) {
      const available = (await getReadableEntityNames(ctx)).join(", ");
      throw new TalvyError(
        "INVALID_INPUT",
        `Query requires either "entity" or "batch"`,
        ...(available.length > 0 ? [{ hint: `Registered entities: ${available}.` }] : []),
      );
    }

    const rawRef = typeof rawData["ref"] === "string" ? rawData["ref"] : undefined;
    if (rawRef !== undefined) {
      const rawInclude = rawData["include"];
      if (!Array.isArray(rawInclude) || rawInclude.length === 0) {
        throw new TalvyError(
          "INVALID_INPUT",
          `Expanding reference "${rawRef}" requires a non-empty "include" relation list`,
        );
      }
      const relations = rawInclude.filter((item): item is string => typeof item === "string");
      const rawLimitPerParent =
        typeof rawData["limitPerParent"] === "number" ? rawData["limitPerParent"] : undefined;
      return expand(ctx, entityName, {
        ref: rawRef,
        relations,
        ...(rawLimitPerParent !== undefined ? { limitPerParent: rawLimitPerParent } : {}),
      });
    }

    const { entity: _ignoredEntity, batch: _ignoredBatch, ref: _ignoredRef, ...queryParams } = rawData;
    return runSelectToolCall(ctx, entityName, queryParams);
  };

  const executeForTool: typeof executeAction = async (...args) => toSerializableResult(await executeAction(...args));

  const sanitizeToolValidationError = async (
    ctx: TCtx | null,
    descriptor: TalvyToolDescriptor,
    error: z.ZodError,
  ): Promise<{ readonly details: readonly unknown[]; readonly hint: string }> => {
    const authenticated = hasSession(ctx);
    const hasRestrictedEntities =
      descriptor.entity === "*" &&
      (!authenticated || orderedEntities.some((entity) => entity.authorizeRead !== undefined));
    const hasRestrictedActions =
      !authenticated &&
      descriptor.kind === "act" &&
      descriptor.entity !== "*";
    const isEntityEnumIssue = (issue: z.ZodError["issues"][number]): boolean =>
      (issue.path[0] === "entity" || issue.path[0] === "entities") &&
      (issue.code === "invalid_value" || issue.code === "invalid_union" || "values" in issue);
    const isActionEnumIssue = (issue: z.ZodError["issues"][number]): boolean =>
      issue.path[0] === "action" &&
      (issue.code === "invalid_value" || issue.code === "invalid_union" || "values" in issue);

    const needsEntitySanitize = hasRestrictedEntities && error.issues.some(isEntityEnumIssue);
    const needsActionSanitize = hasRestrictedActions && error.issues.some(isActionEnumIssue);

    if (!needsEntitySanitize && !needsActionSanitize) {
      return {
        details: error.issues,
        hint: describeIssues(error),
      };
    }

    let allowedForTool: readonly string[] = [];
    if (needsEntitySanitize) {
      const readableNames = await getReadableEntityNames(ctx);
      allowedForTool =
        descriptor.kind === "act"
          ? [
              ...readableNames.filter((name) => {
                const entity = entityMap.get(name);
                if (entity === undefined) return false;
                return authenticated
                  ? entity.actionNames.length > 0
                  : Object.values(entity.actions).some((action) => action.access === "public");
              }),
              ...([...standaloneActions.values()].some((action) => authenticated || action.access === "public")
                ? [STANDALONE_ENTITY]
                : []),
            ]
          : readableNames;
    }

    let allowedActionsForTool: readonly string[] = [];
    if (needsActionSanitize) {
      if (descriptor.entity === STANDALONE_ENTITY) {
        allowedActionsForTool = [...standaloneActions.values()]
          .filter((action) => action.access === "public")
          .map((action) => action.name);
      } else {
        const entity = entityMap.get(descriptor.entity);
        allowedActionsForTool =
          entity !== undefined
            ? entity.actionNames.filter((name) => entity.actions[name]?.access === "public")
            : [];
      }
    }

    const sanitizedDetails: Record<string, unknown>[] = [];
    const hintParts: string[] = [];

    for (const issue of error.issues) {
      const pathStr = issue.path.join(".");
      if (needsEntitySanitize && isEntityEnumIssue(issue)) {
        const message =
          allowedForTool.length > 0
            ? `Invalid entity. Expected one of: ${allowedForTool.join(", ")}`
            : "No accessible entities for this operation";
        sanitizedDetails.push({
          code: issue.code,
          path: issue.path,
          message,
          ...(allowedForTool.length > 0 ? { values: allowedForTool } : {}),
        });
        hintParts.push(pathStr.length > 0 ? `${pathStr}: ${message}.` : `${message}.`);
      } else if (needsActionSanitize && isActionEnumIssue(issue)) {
        const message =
          allowedActionsForTool.length > 0
            ? `Invalid action. Expected one of: ${allowedActionsForTool.join(", ")}`
            : "No accessible actions for this operation";
        sanitizedDetails.push({
          code: issue.code,
          path: issue.path,
          message,
          ...(allowedActionsForTool.length > 0 ? { values: allowedActionsForTool } : {}),
        });
        hintParts.push(pathStr.length > 0 ? `${pathStr}: ${message}.` : `${message}.`);
      } else {
        sanitizedDetails.push({ ...issue });
        hintParts.push(pathStr.length > 0 ? `${pathStr}: ${issue.message}.` : `${issue.message}.`);
      }
    }

    return {
      details: sanitizedDetails,
      hint: hintParts.join(" "),
    };
  };

  const callTool = async (
    ctx: TCtx | null,
    toolName: string,
    rawArgs?: unknown,
  ): Promise<ToolCallOutput> => {
    const effectiveCtx = normalizeCtx(ctx);
    const authenticated = effectiveCtx !== null;
    const descriptor = toolRegistry.get(toolName);
    if (descriptor === undefined) {
      throw new TalvyError("INVALID_INPUT", `Unknown tool "${toolName}"`);
    }

    if (descriptor.entity !== "*" && descriptor.entity !== STANDALONE_ENTITY) {
      const targetEntity = entityMap.get(descriptor.entity);
      if (targetEntity !== undefined) {
        await assertCanReadEntity(targetEntity, effectiveCtx);
      }
    }

    if (!authenticated && descriptor.kind === "act") {
      if (descriptor.entity === STANDALONE_ENTITY) {
        const hasPublicStandalone = [...standaloneActions.values()].some(
          (action) => action.access === "public",
        );
        if (!hasPublicStandalone) {
          throw new TalvyError("UNAUTHORIZED", "Authentication required");
        }
      } else if (descriptor.entity !== "*") {
        const targetEntity = entityMap.get(descriptor.entity);
        const hasPublicAction =
          targetEntity !== undefined &&
          Object.values(targetEntity.actions).some((action) => action.access === "public");
        if (!hasPublicAction) {
          throw new TalvyError("UNAUTHORIZED", "Authentication required");
        }
      }
    }

    const parsed = descriptor.inputSchema.safeParse(parseJsonString(rawArgs ?? {}));
    if (!parsed.success) {
      if (!authenticated) {
        const rawInput = parseJsonString(rawArgs ?? {});
        if (isPlainObject(rawInput)) {
          const target = rawInput["entity"];
          if (typeof target === "string" && target !== STANDALONE_ENTITY) {
            await requireEntity(target, null);
          }
          const targets = rawInput["entities"];
          if (Array.isArray(targets)) {
            for (const entry of targets) {
              if (typeof entry === "string") {
                await requireEntity(entry, null);
              }
            }
          }
          if (descriptor.kind === "act" && typeof rawInput["action"] === "string") {
            const requestedAction = rawInput["action"];
            if (descriptor.entity === STANDALONE_ENTITY) {
              const candidate = standaloneActions.get(requestedAction);
              if (
                candidate === undefined ||
                candidate.access !== "public" ||
                candidate.risk !== "reversible"
              ) {
                throw new TalvyError("UNAUTHORIZED", "Authentication required");
              }
            } else if (descriptor.entity !== "*") {
              const targetEntity = entityMap.get(descriptor.entity);
              const candidate =
                targetEntity !== undefined &&
                Object.prototype.hasOwnProperty.call(targetEntity.actions, requestedAction)
                  ? targetEntity.actions[requestedAction]
                  : undefined;
              if (
                candidate === undefined ||
                candidate.access !== "public" ||
                candidate.risk !== "reversible"
              ) {
                throw new TalvyError("UNAUTHORIZED", "Authentication required");
              }
            }
          }
        }
      }
      const { details, hint } = await sanitizeToolValidationError(effectiveCtx, descriptor, parsed.error);
      throw new TalvyError(
        "INVALID_INPUT",
        `Invalid arguments for tool "${toolName}"`,
        { details, hint },
      );
    }

    switch (descriptor.kind) {
      case "query":
        return handleQueryOrSelect(effectiveCtx, parsed.data);
      case "select":
        return handleQueryOrSelect(effectiveCtx, parsed.data, descriptor.entity);
      case "describe": {
        const args = describeArgsSchema.parse(parsed.data);
        const requestedEntities: AnyCompiledEntity<TCtx>[] = [];
        for (const name of args.entities) {
          const entity = await requireEntity(name, effectiveCtx);
          await assertCanReadEntity(entity, effectiveCtx);
          requestedEntities.push(entity);
        }
        const allowedEntities = await getAllowedEntitiesForDescribe(effectiveCtx, requestedEntities);
        const details = requestedEntities.map((entity) =>
          formatEntityDescribeDetail(entity, allowedEntities, !authenticated),
        );
        return { entities: details };
      }
      case "act": {
        const args = actArgsSchema.parse(Object.fromEntries(Object.entries(parsed.data).filter(([, value]) => value !== undefined)));
        const targetEntity =
          descriptor.entity === "*" ? (args.entity ?? STANDALONE_ENTITY) : descriptor.entity;
        const result = await executeForTool(
          effectiveCtx,
          targetEntity,
          args.action,
          {
            ...(args.ids !== undefined ? { ids: args.ids } : {}),
            ...(args.ref !== undefined ? { ref: args.ref } : {}),
            ...(args.where !== undefined ? { where: args.where } : {}),
            ...(args.expect !== undefined ? { expect: args.expect } : {}),
            ...(args.params !== undefined ? { params: args.params } : {}),
          },
          { actor: "agent", recordUiEvent: false },
        );
        if (result.status === "awaiting_human_confirmation" && result.card !== undefined) {
          return {
            ...result,
            _talvyCard: result.card,
          };
        }
        return result;
      }
      default: {
        const _exhaustive: never = descriptor.kind;
        return _exhaustive;
      }
    }
  };

  return {
    entities: entityMap,
    actions: standaloneActions,
    hasPublicSurface,
    ledger,
    store,
    toolMode,
    getEntity,
    getToolDescriptors,
    query,
    expand,
    executeAction,
    confirmAction,
    async cancelConfirmation(ctx, confirmationId, reason) {
      const key = toSessionKey(ctx);
      const pending = await loadPendingConfirmation(ctx, confirmationId, now());
      if (reason !== undefined && (typeof reason !== "string" || reason.length > 1000)) {
        throw new TalvyError("INVALID_INPUT", "The reason must be at most 1000 characters");
      }
      await decideConfirmation(key, confirmationId, "refuse");
      const cleanReason = reason?.replace(/[\p{Bidi_Control}\p{Cc}]/gu, "");
      if (cleanReason) {
        await store.appendUiEvent(key, {
          entity: pending.entity, eventType: "confirm", summary: { confirmationId, status: "refused", reason: cleanReason },
        });
      }
      return readApproval(store, key, confirmationId, now());
    },
    checkApproval: (ctx, confirmationId) => readApproval(store, toSessionKey(ctx), confirmationId, now()),
    callTool,
  };
}
