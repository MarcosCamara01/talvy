import { z } from "zod";
import { describeIssues } from "./arguments.js";
import {
  budgetExpandOutput,
  budgetSelectOutput,
  fingerprintRow,
  type OptimizationConfig,
  type TruncationInfo,
} from "./budget.js";
import { computePayloadHash } from "./confirmation.js";
import type {
  ActionAvailabilityInput,
  CompiledActionCallbackInput,
  CompiledActionExecuteInput,
  CompiledEntity,
  EntityAdapter,
  EntitySelectResult,
  GuardResult,
} from "./entity.js";
import { TalvyError } from "./errors.js";
import { createLedger, type LedgerConfig, type SessionLedger } from "./ledger.js";
import type { PageInfo } from "./pagination.js";
import { attachRowActions, resolveRowActions } from "./row-actions.js";
import type { LedgerSelectionEntry, SessionStore } from "./store.js";
import { buildEntityToolDescriptors, type TalvyToolDescriptor } from "./tools.js";
import {
  entityIdSchema,
  type ActionExecutionResult,
  type ActionRisk,
  type AggregateSpec,
  type CardDescriptor,
  type EntityId,
  type ExecutionActor,
  type PendingConfirmationView,
  type SessionKey,
  type TalvyContext,
} from "./types.js";

const DEFAULT_REF_TTL_MS = 15 * 60 * 1000;
const DEFAULT_CONFIRMATION_TTL_MS = 5 * 60 * 1000;
const DEFAULT_PREVIEW_LIMIT = 5;

const applySelectionArgsSchema = z.strictObject({
  ref: z.string().min(1),
  action: z.string().min(1),
  params: z.record(z.string(), z.unknown()).exactOptional(),
});

const commitArgsSchema = z.strictObject({
  ids: z.array(entityIdSchema).min(1),
  action: z.string().min(1),
  params: z.record(z.string(), z.unknown()).exactOptional(),
});

const expandArgsSchema = z.strictObject({
  ref: z.string().min(1).exactOptional(),
  ids: z.array(entityIdSchema).min(1).exactOptional(),
  relations: z.array(z.string().min(1)).min(1),
  limitPerParent: z.number().int().min(1).max(100).exactOptional(),
});

export interface RuntimeAction<TCtx extends TalvyContext = TalvyContext> {
  readonly name: string;
  readonly risk: ActionRisk;
  readonly description?: string;
  readonly discoverable: boolean;
  readonly paramSchema: z.ZodObject<z.ZodRawShape>;
  available?(
    input: ActionAvailabilityInput<Readonly<Record<string, unknown>>, TCtx>,
  ): boolean | Promise<boolean>;
  authorize(
    input: CompiledActionCallbackInput<Readonly<Record<string, unknown>>, TCtx>,
  ): boolean | Promise<boolean>;
  guard?(
    input: CompiledActionCallbackInput<Readonly<Record<string, unknown>>, TCtx>,
  ): GuardResult | Promise<GuardResult>;
  summarize?(
    input: CompiledActionCallbackInput<Readonly<Record<string, unknown>>, TCtx>,
  ): string;
  execute(
    input: CompiledActionExecuteInput<Readonly<Record<string, unknown>>, TCtx, unknown>,
  ): Promise<unknown>;
}

export interface AnyCompiledEntity<TCtx extends TalvyContext = TalvyContext>
  extends Omit<
    CompiledEntity<Readonly<Record<string, unknown>>, TCtx, unknown>,
    "actions" | "adapter"
  > {
  readonly actions: Readonly<Record<string, RuntimeAction<TCtx>>>;
  readonly adapter: EntityAdapter<Readonly<Record<string, unknown>>, unknown>;
}

export interface TalvyRuntimeConfig<TCtx extends TalvyContext = TalvyContext> {
  readonly entities: readonly AnyCompiledEntity<TCtx>[];
  readonly store: SessionStore;
  readonly ledger?: LedgerConfig;
  readonly optimization?: OptimizationConfig;
  readonly refTtlMs?: number;
  readonly confirmationTtlMs?: number;
  readonly previewLimit?: number;
  readonly compose?: boolean;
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
  readonly params?: Readonly<Record<string, unknown>>;
}

export interface ExecuteActionOptions {
  readonly actor?: ExecutionActor;
  readonly recordUiEvent?: boolean;
}

export interface SelectToolResult {
  readonly entity: string;
  readonly count: number;
  readonly total: number | null;
  readonly offset?: number;
  readonly totalCount?: number;
  readonly hasMore?: boolean;
  readonly aggregate: AggregateSpec;
  readonly ids: readonly EntityId[];
  readonly ref?: string;
  readonly preview?: readonly Readonly<Record<string, unknown>>[];
  readonly expandable?: readonly string[];
  readonly truncated?: TruncationInfo;
  readonly _talvyCard: CardDescriptor;
}

export interface ExpandInput {
  readonly ref?: string;
  readonly ids?: readonly EntityId[];
  readonly relations: readonly string[];
  readonly limitPerParent?: number;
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

export type ToolCallOutput = SelectToolResult | ExpandToolResult | ActionToolResult;

export interface TalvyRuntime<TCtx extends TalvyContext = TalvyContext> {
  readonly entities: ReadonlyMap<string, AnyCompiledEntity<TCtx>>;
  readonly ledger: SessionLedger;
  readonly store: SessionStore;
  getEntity(name: string): AnyCompiledEntity<TCtx> | undefined;
  getToolDescriptors(): readonly TalvyToolDescriptor[];
  query(
    ctx: TCtx,
    entityName: string,
    rawParams?: unknown,
    options?: QueryOptions,
  ): Promise<QueryResult>;
  expand(
    ctx: TCtx,
    entityName: string,
    input: ExpandInput,
  ): Promise<ExpandToolResult>;
  executeAction(
    ctx: TCtx,
    entityName: string,
    actionName: string,
    input: ExecuteActionInput,
    options?: ExecuteActionOptions,
  ): Promise<ActionExecutionResult>;
  confirmAction(ctx: TCtx, confirmationId: string): Promise<ActionExecutionResult>;
  callTool(ctx: TCtx, toolName: string, rawArgs?: unknown): Promise<ToolCallOutput>;
}

function toSessionKey(ctx: TalvyContext): SessionKey {
  return {
    tenantId: ctx.tenantId,
    userId: ctx.userId,
    sessionId: ctx.sessionId,
  };
}

function createReceiptId(): string {
  return `rcpt_${globalThis.crypto.randomUUID()}`;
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
  ctx: TCtx,
  ids: readonly EntityId[],
  tx?: unknown,
): Promise<readonly Record<string, unknown>[]> {
  const rawRows = await entity.adapter.loadByIds(
    tx !== undefined ? { ctx, ids, tx } : { ctx, ids },
  );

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

type TxExecutionOutcome =
  | { readonly kind: "executed"; readonly data: unknown }
  | { readonly kind: "guard_rejected"; readonly reason: string };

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
    if (entry.kind === "mutation" && entry.payload.entity === entityName) {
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

export function createTalvyRuntime<TCtx extends TalvyContext = TalvyContext>(
  config: TalvyRuntimeConfig<TCtx>,
): TalvyRuntime<TCtx> {
  const refTtlMs = assertPositiveFinite(config.refTtlMs ?? DEFAULT_REF_TTL_MS, "refTtlMs");
  const confirmationTtlMs = assertPositiveFinite(
    config.confirmationTtlMs ?? DEFAULT_CONFIRMATION_TTL_MS,
    "confirmationTtlMs",
  );
  const previewLimit = assertPositiveInt(
    config.previewLimit ?? DEFAULT_PREVIEW_LIMIT,
    "previewLimit",
  );
  if (config.optimization?.maxResponseTokens !== undefined) {
    assertPositiveInt(
      config.optimization.maxResponseTokens,
      "optimization.maxResponseTokens",
    );
  }
  const runtimeOptimization = config.optimization;
  const compose = config.compose ?? true;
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
  const toolDescriptors: TalvyToolDescriptor[] = [];
  const toolRegistry = new Map<string, TalvyToolDescriptor>();

  for (const entity of config.entities) {
    if (entityMap.has(entity.name)) {
      throw new TalvyError(
        "INVALID_ENTITY",
        `Duplicate entity registration "${entity.name}"`,
      );
    }
    entityMap.set(entity.name, entity);

    const descriptors = buildEntityToolDescriptors(entity, { compose });
    for (const descriptor of descriptors) {
      if (toolRegistry.has(descriptor.name)) {
        throw new TalvyError(
          "INVALID_ENTITY",
          `Duplicate tool name "${descriptor.name}"`,
        );
      }
      toolDescriptors.push(descriptor);
      toolRegistry.set(descriptor.name, descriptor);
    }
  }

  const requireEntity = (entityName: string): AnyCompiledEntity<TCtx> => {
    const entity = entityMap.get(entityName);
    if (entity === undefined) {
      throw new TalvyError("INVALID_ENTITY", `Unknown entity "${entityName}"`);
    }
    return entity;
  };

  const getEntity = (name: string): AnyCompiledEntity<TCtx> | undefined =>
    entityMap.get(name);

  const getToolDescriptors = (): readonly TalvyToolDescriptor[] => toolDescriptors;

  const runQueryInternal = async (
    ctx: TCtx,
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
  }> => {
    const entity = requireEntity(entityName);

    if (entity.authorizeRead !== undefined) {
      const allowed = await entity.authorizeRead(ctx);
      if (!allowed) {
        throw new TalvyError("FORBIDDEN", `Not authorized to read entity "${entity.name}"`);
      }
    }

    const parsedQuery = entity.parseFilter(rawParams);
    const selectResult = await entity.adapter.select({
      ctx,
      filters: parsedQuery.filters,
      orderBy: parsedQuery.orderBy,
      limit: parsedQuery.limit,
      offset: parsedQuery.offset,
      aggregate: parsedQuery.aggregate,
    });
    const pageInfo = readPageInfo(entity.name, parsedQuery.offset, selectResult);

    const safeRows = selectResult.rows.map((row) => entity.parseRow(row));
    const ids: readonly EntityId[] =
      selectResult.ids.length > 0
        ? parseValidatedIds(entity, selectResult.ids)
        : safeRows.map((row) => entity.getPrimaryId(row));

    const querySummary: Record<string, unknown> = {
      ...parsedQuery.filters,
      orderBy: `${parsedQuery.orderBy.field}:${parsedQuery.orderBy.direction}`,
      limit: parsedQuery.limit,
      ...(parsedQuery.offset > 0 ? { offset: parsedQuery.offset } : {}),
      aggregate: parsedQuery.aggregateName,
    };

    const key = toSessionKey(ctx);
    const session = await store.getOrCreateSession(key);

    const seenRowFingerprints = collectSeenFingerprints
      ? await loadEpochSeenRowFingerprints(
          store,
          key,
          session.currentEpoch,
          entity.name,
          entity.key,
        )
      : undefined;

    let refId: string | undefined;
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

    const rowActions = await resolveRowActions(entity, ctx, safeRows);
    const previewRows = attachRowActions(
      safeRows
        .slice(0, previewLimit)
        .map((row) => (entity.compactPreview !== undefined ? entity.compactPreview(row) : row)),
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

    if (!skipLedgerAppend) {
      await store.appendLedgerEntry(key, {
        epoch: session.currentEpoch,
        turn: session.currentTurn,
        kind: "selection",
        payload: {
          turn: session.currentTurn,
          entity: entity.name,
          ...(refId !== undefined ? { refId } : {}),
          filters: parsedQuery.filters,
          ids,
          count: safeRows.length,
          total: selectResult.total,
          ...toCompactPage(card),
          aggregate: parsedQuery.aggregateName,
          // Human UI clicks do not enter the LLM context, so omit preview to avoid false _seen dedup hits.
          ...(!isHumanActor && previewRows.length > 0 ? { preview: previewRows } : {}),
        },
      });
    }

    if (isHumanActor && options?.recordUiEvent !== false) {
      await store.appendUiEvent(key, {
        entity: entity.name,
        eventType: "query",
        summary: {
          filters: parsedQuery.filters,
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

    return {
      result: {
        card,
        sqlQueries: selectResult.sqlQueries,
        ...(refId !== undefined ? { ref: refId } : {}),
        ...(previewRows.length > 0 ? { preview: previewRows } : {}),
      },
      pageInfo,
      ...(seenRowFingerprints !== undefined ? { seenRowFingerprints } : {}),
      epoch: session.currentEpoch,
      turn: session.currentTurn,
      parsedFilters: parsedQuery.filters,
      aggregateName: parsedQuery.aggregateName,
    };
  };

  const query = async (
    ctx: TCtx,
    entityName: string,
    rawParams?: unknown,
    options?: QueryOptions,
  ): Promise<QueryResult> => {
    const { result } = await runQueryInternal(ctx, entityName, rawParams, options, false);
    return result;
  };

  const expand = async (
    ctx: TCtx,
    entityName: string,
    input: ExpandInput,
  ): Promise<ExpandToolResult> => {
    const entity = requireEntity(entityName);

    if (entity.authorizeRead !== undefined) {
      const allowed = await entity.authorizeRead(ctx);
      if (!allowed) {
        throw new TalvyError("FORBIDDEN", `Not authorized to read entity "${entity.name}"`);
      }
    }

    if (entity.lazyRelationNames.length === 0) {
      throw new TalvyError(
        "INVALID_INPUT",
        `Entity "${entity.name}" has no lazy relations configured for expand`,
      );
    }

    const expandAdapter = entity.adapter.expand;
    if (expandAdapter === undefined) {
      throw new TalvyError(
        "INVALID_ENTITY",
        `Entity "${entity.name}" adapter does not implement expand()`,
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

    const key = toSessionKey(ctx);
    let ids: readonly EntityId[];
    if (input.ids !== undefined) {
      ids = parseValidatedIds(entity, input.ids);
    } else if (input.ref !== undefined) {
      const refRecord = await store.getRef(key, input.ref);
      if (refRecord === null || refRecord.entity !== entity.name) {
        throw new TalvyError(
          "UNKNOWN_REF",
          `Selection reference "${input.ref}" was not found for entity "${entity.name}"`,
          {
            hint: `Run "${entity.name}_select" to obtain a valid selection reference for this session.`,
          },
        );
      }
      if (refRecord.stale || refRecord.expiresAt <= now()) {
        throw new TalvyError(
          "STALE_REF",
          `Selection reference "${input.ref}" is stale or expired; run a fresh query`,
          {
            hint: `Run "${entity.name}_select" again to obtain a fresh selection reference before retrying.`,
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
    await loadAndValidateRows(entity, ctx, ids);

    const expandResult = await expandAdapter({
      ctx,
      parentIds: ids,
      relations: input.relations,
      ...(input.limitPerParent !== undefined ? { limitPerParent: input.limitPerParent } : {}),
    });

    const items: ExpandItem[] = [];
    for (const id of ids) {
      const parentKey = String(id);
      const rawParentData = Object.prototype.hasOwnProperty.call(
        expandResult.expandedByParentId,
        parentKey,
      )
        ? expandResult.expandedByParentId[parentKey]
        : undefined;

      const safeData: Record<string, unknown> = {};
      for (const relName of input.relations) {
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
        const parsedValue = entity.parseExpandedRelation(relName, rawValue);

        if (meta.cardinality === "many" && Array.isArray(parsedValue)) {
          const effectiveLimit = Math.min(
            input.limitPerParent ?? meta.maxItemsPerParent,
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

      items.push({ id, data: safeData });
    }

    const rawOutput: ExpandToolResult = {
      entity: entity.name,
      relations: [...input.relations],
      items,
      sqlQueries: expandResult.sqlQueries,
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

  const executeAction = async (
    ctx: TCtx,
    entityName: string,
    actionName: string,
    input: ExecuteActionInput,
    options?: ExecuteActionOptions,
  ): Promise<ActionExecutionResult> => {
    const entity = requireEntity(entityName);
    const compiledAction = getOwnAction(entity, actionName);
    const key = toSessionKey(ctx);

    const hasIds = input.ids !== undefined;
    const hasRef = input.ref !== undefined;
    if (hasIds === hasRef) {
      throw new TalvyError(
        "INVALID_INPUT",
        `Action "${actionName}" requires exactly one of "ids" or "ref"`,
      );
    }

    let ids: readonly EntityId[];
    if (input.ids !== undefined) {
      ids = parseValidatedIds(entity, input.ids);
    } else if (input.ref !== undefined) {
      const refRecord = await store.getRef(key, input.ref);
      if (refRecord === null || refRecord.entity !== entity.name) {
        throw new TalvyError(
          "UNKNOWN_REF",
          `Selection reference "${input.ref}" was not found for entity "${entity.name}"`,
          {
            hint: `Run "${entity.name}_select" to obtain a valid selection reference for this session.`,
          },
        );
      }
      if (refRecord.stale || refRecord.expiresAt <= now()) {
        throw new TalvyError(
          "STALE_REF",
          `Selection reference "${input.ref}" is stale or expired; run a fresh query`,
          {
            hint: `Run "${entity.name}_select" again to obtain a fresh selection reference before retrying.`,
          },
        );
      }
      ids = parseValidatedIds(entity, refRecord.ids);
    } else {
      throw new TalvyError("INVALID_INPUT", `Action "${actionName}" requires "ids" or "ref"`);
    }

    const parsedParams = compiledAction.paramSchema.safeParse(input.params ?? {});
    if (!parsedParams.success) {
      throw new TalvyError(
        "INVALID_INPUT",
        `Invalid parameters for action "${actionName}"`,
        { details: parsedParams.error.issues, hint: describeIssues(parsedParams.error) },
      );
    }
    const params = parsedParams.data;

    const rows = await loadAndValidateRows(entity, ctx, ids);

    const authorized = await compiledAction.authorize({ ctx, rows, params });
    if (!authorized) {
      throw new TalvyError(
        "FORBIDDEN",
        `Not authorized to execute "${actionName}" on entity "${entity.name}"`,
      );
    }

    if (compiledAction.guard !== undefined) {
      const guardResult = await compiledAction.guard({ ctx, rows, params });
      if (!guardResult.ok) {
        return {
          status: "guard_rejected",
          done: false,
          reason: guardResult.reason,
          total: null,
        };
      }
    }

    const actor: ExecutionActor = options?.actor ?? "agent";
    const mustStageConfirmation = compiledAction.risk === "irreversible";

    if (mustStageConfirmation) {
      const payloadHash = await computePayloadHash({
        entity: entity.name,
        action: compiledAction.name,
        ids,
        params,
        rows,
      });
      const summary =
        compiledAction.summarize !== undefined
          ? compiledAction.summarize({ ctx, rows, params })
          : `Confirm "${compiledAction.name}" on ${ids.length} "${entity.name}" record(s)`;

      const pending = await store.createConfirmation(key, {
        entity: entity.name,
        action: compiledAction.name,
        ids,
        params,
        payloadHash,
        summary,
        ttlMs: confirmationTtlMs,
      });

      const confirmation: PendingConfirmationView = {
        confirmationId: pending.confirmationId,
        entity: pending.entity,
        action: pending.action,
        summary: pending.summary,
        ids: pending.ids,
        total: null,
        expiresAt: new Date(pending.expiresAt).toISOString(),
      };

      const card: CardDescriptor = {
        kind: "talvy_card",
        entity: entity.name,
        query: {},
        rows: attachRowActions(rows, await resolveRowActions(entity, ctx, rows)),
        ids,
        total: null,
        aggregate: { kind: "count" },
        count: rows.length,
        pendingConfirmation: confirmation,
      };

      return {
        status: "awaiting_human_confirmation",
        done: false,
        confirmation,
        card,
      };
    }

    const txOutcome = await entity.adapter.transaction<TxExecutionOutcome>(async (tx) => {
      const freshRows = await loadAndValidateRows(entity, ctx, ids, tx);

      const txAuthorized = await compiledAction.authorize({
        ctx,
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
          ctx,
          rows: freshRows,
          params,
        });
        if (!txGuard.ok) {
          return { kind: "guard_rejected", reason: txGuard.reason };
        }
      }

      const data = await compiledAction.execute({
        ctx,
        rows: freshRows,
        ids,
        params,
        tx,
      });
      return { kind: "executed", data };
    });

    if (txOutcome.kind === "guard_rejected") {
      return {
        status: "guard_rejected",
        done: false,
        reason: txOutcome.reason,
        total: null,
      };
    }

    await store.invalidateRefs(key, entity.name);
    const session = await store.getOrCreateSession(key);
    const receiptId = createReceiptId();

    await store.appendLedgerEntry(key, {
      epoch: session.currentEpoch,
      turn: session.currentTurn,
      kind: "mutation",
      payload: {
        turn: session.currentTurn,
        receiptId,
        entity: entity.name,
        action: compiledAction.name,
        ids,
        total: null,
        actor,
      },
    });

    if (actor === "human" && options?.recordUiEvent !== false) {
      await store.appendUiEvent(key, {
        entity: entity.name,
        eventType: "action",
        summary: {
          action: compiledAction.name,
          ids,
          receiptId,
        },
      });
    }

    return {
      status: "executed",
      done: true,
      receiptId,
      entity: entity.name,
      action: compiledAction.name,
      ids,
      total: null,
      ...(txOutcome.data !== undefined ? { data: txOutcome.data } : {}),
    };
  };

  const confirmAction = async (
    ctx: TCtx,
    confirmationId: string,
  ): Promise<ActionExecutionResult> => {
    const key = toSessionKey(ctx);
    const currentMs = now();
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
          hint: `Stage a fresh confirmation by invoking "${existing.entity}_${existing.action}" again.`,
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

    const entity = requireEntity(existing.entity);
    const compiledAction = getOwnAction(entity, existing.action);
    const ids = parseValidatedIds(entity, existing.ids);

    const parsedParams = compiledAction.paramSchema.safeParse(existing.params);
    if (!parsedParams.success) {
      throw new TalvyError(
        "CONFIRMATION_INVALID",
        `Stored parameters for confirmation "${confirmationId}" are invalid`,
        { details: parsedParams.error.issues },
      );
    }
    const params = parsedParams.data;

    // Pre-check row integrity, authorization, and guards before consuming so transient failures do not burn the confirmation.
    const preRows = await loadAndValidateRows(entity, ctx, ids);
    const preRowHash = await computePayloadHash({
      entity: existing.entity,
      action: existing.action,
      ids,
      params,
      rows: preRows,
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

    const consumed = await store.consumeConfirmation(key, confirmationId, currentMs);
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

    const record = consumed.record;

    const txOutcome = await entity.adapter.transaction<TxExecutionOutcome>(async (tx) => {
      const freshRows = await loadAndValidateRows(entity, ctx, ids, tx);

      const freshHash = await computePayloadHash({
        entity: record.entity,
        action: record.action,
        ids,
        params,
        rows: freshRows,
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
        tx,
      });
      return { kind: "executed", data };
    });

    if (txOutcome.kind === "guard_rejected") {
      return {
        status: "guard_rejected",
        done: false,
        reason: txOutcome.reason,
        total: null,
      };
    }

    await store.invalidateRefs(key, entity.name);
    const session = await store.getOrCreateSession(key);
    const receiptId = createReceiptId();

    await store.appendLedgerEntry(key, {
      epoch: session.currentEpoch,
      turn: session.currentTurn,
      kind: "mutation",
      payload: {
        turn: session.currentTurn,
        receiptId,
        entity: entity.name,
        action: compiledAction.name,
        ids,
        total: null,
        actor: "human",
      },
    });

    await store.appendUiEvent(key, {
      entity: entity.name,
      eventType: "confirm",
      summary: {
        confirmationId,
        action: compiledAction.name,
        ids,
        receiptId,
      },
    });

    return {
      status: "executed",
      done: true,
      receiptId,
      entity: entity.name,
      action: compiledAction.name,
      ids,
      total: null,
      ...(txOutcome.data !== undefined ? { data: txOutcome.data } : {}),
    };
  };

  const callTool = async (
    ctx: TCtx,
    toolName: string,
    rawArgs?: unknown,
  ): Promise<ToolCallOutput> => {
    const descriptor = toolRegistry.get(toolName);
    if (descriptor === undefined) {
      throw new TalvyError("INVALID_INPUT", `Unknown tool "${toolName}"`);
    }

    const parsed = descriptor.inputSchema.safeParse(rawArgs ?? {});
    if (!parsed.success) {
      throw new TalvyError(
        "INVALID_INPUT",
        `Invalid arguments for tool "${toolName}"`,
        { details: parsed.error.issues, hint: describeIssues(parsed.error) },
      );
    }

    switch (descriptor.kind) {
      case "select": {
        const entity = requireEntity(descriptor.entity);
        const maxResponseTokens =
          entity.optimization?.maxResponseTokens ?? runtimeOptimization?.maxResponseTokens;
        const deduplicate =
          entity.optimization?.deduplicate ?? runtimeOptimization?.deduplicate ?? false;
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
        } = await runQueryInternal(
          ctx,
          descriptor.entity,
          parsed.data,
          {
            actor: "agent",
            recordUiEvent: false,
          },
          deduplicate,
          true,
        );

        const selectOutput: SelectToolResult = {
          entity: result.card.entity,
          count: result.card.count,
          total: result.card.total,
          ...pageInfo,
          aggregate: result.card.aggregate,
          ids: result.card.ids,
          ...(result.ref !== undefined ? { ref: result.ref } : {}),
          ...(result.preview !== undefined ? { preview: result.preview } : {}),
          ...(entity.lazyRelationNames.length > 0
            ? { expandable: entity.lazyRelationNames }
            : {}),
          _talvyCard: result.card,
        };

        let finalOutput: SelectToolResult = selectOutput;
        if (deduplicate || maxResponseTokens !== undefined) {
          const rowFingerprints = deduplicate
            ? buildPreviewRowFingerprints(result.preview, result.card.ids, entity.key)
            : undefined;
          finalOutput = budgetSelectOutput({
            output: selectOutput,
            ...(maxResponseTokens !== undefined ? { maxResponseTokens } : {}),
            ...(estimateTokens !== undefined ? { estimateTokens } : {}),
            ...(deduplicate && seenRowFingerprints !== undefined && rowFingerprints !== undefined
              ? { seenRowFingerprints, rowFingerprints }
              : {}),
          });
        }

        // Persist only the rows actually delivered to the model so budgeted-out rows are never falsely marked _seen on subsequent turns.
        const deliveredPreviewCount = finalOutput.preview?.length ?? 0;
        const deliveredOriginalPreview =
          result.preview !== undefined && deliveredPreviewCount > 0
            ? result.preview.slice(0, deliveredPreviewCount).filter((_, idx) => {
                const emitted = finalOutput.preview?.[idx];
                return emitted !== undefined && emitted["_seen"] !== true;
              })
            : [];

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

        return finalOutput;
      }
      case "expand": {
        const args = expandArgsSchema.parse(parsed.data);
        return expand(ctx, descriptor.entity, {
          ...(args.ref !== undefined ? { ref: args.ref } : {}),
          ...(args.ids !== undefined ? { ids: args.ids } : {}),
          relations: args.relations,
          ...(args.limitPerParent !== undefined
            ? { limitPerParent: args.limitPerParent }
            : {}),
        });
      }
      case "apply_selection": {
        const args = applySelectionArgsSchema.parse(parsed.data);
        const result = await executeAction(
          ctx,
          descriptor.entity,
          args.action,
          {
            ref: args.ref,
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
      case "commit": {
        const args = commitArgsSchema.parse(parsed.data);
        const result = await executeAction(
          ctx,
          descriptor.entity,
          args.action,
          {
            ids: args.ids,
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
    ledger,
    store,
    getEntity,
    getToolDescriptors,
    query,
    expand,
    executeAction,
    confirmAction,
    callTool,
  };
}
