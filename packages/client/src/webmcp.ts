import {
  MAX_QUERY_OFFSET,
  STANDALONE_ENTITY,
  TALVY_ROUTES,
  TALVY_SOURCE_HEADER,
  TALVY_WEBMCP_SOURCE,
  TalvyError,
  TalvyPostCommitError,
  describeIssues,
  entityIdSchema,
  isTalvyError,
  talvyActionResponseSchema,
  strictArguments,
  talvyDiscoveryManifestSchema,
  type EntityId,
  type PendingConfirmationView,
  type TalvyActionResponse,
  type TalvyDiscoveryAction,
  type TalvyDiscoveryEntity,
  type TalvyDiscoveryManifest,
} from "@talvy/core/client";
import { z } from "zod";
import {
  DEFAULT_HUMAN_QUERY_PARAM,
  TALVY_CONFIRMATION_REQUIRED_EVENT,
  emitConfirmationRequired,
  isHumanUiOverride,
  isPlainRecord,
  joinUrl,
  sanitizeOriginSafeApprovalUrl,
} from "./browser-utils.js";
import { getDocumentSurfaceDataset, setDocumentSurfaceDataset } from "./browser-host.js";
import { checkedUrl, isReservedKey } from "./input.js";
import {
  createClientReceiptId,
  markRegistryActionsMounted,
  unmarkRegistryActionsMounted,
  type AnyClientActionDefinition,
  type ClientActionRegistry,
} from "./client-action-core.js";
import {
  createTalvyClient,
  getTalvyClientInternals,
  parseErrorResponse,
  type TalvyActionInput,
  type TalvyClient,
  type TalvyRequestOptions,
} from "./rpc.js";
import {
  STATIC_TALVY_RPC_PREFIX,
  createStaticTalvyFetch,
  isStaticDiscoveryManifest,
  resolveStaticUrl,
} from "./static-fetch.js";

export { TALVY_CONFIRMATION_REQUIRED_EVENT };

export type WebMcpRegistrationMode = "compact" | "entity";

export interface WebMcpToolAnnotations {
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
}

export interface WebMcpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly annotations?: WebMcpToolAnnotations;
  execute(input: Readonly<Record<string, unknown>>): Promise<unknown>;
}

/**
 * The WebMCP members that browsers have shipped. Chrome 147 removed `provideContext` and `clearContext`, and
 * Chrome 148 replaced `unregisterTool` with the abort signal. Older browsers and polyfills still have them.
 */
export interface BrowserModelContext {
  registerTool?(
    tool: WebMcpToolDefinition,
    options?: { readonly signal?: AbortSignal },
  ): void | Promise<void>;
  unregisterTool?(name: string): void;
  provideContext?(context: { readonly tools: readonly WebMcpToolDefinition[] }): void;
  clearContext?(): void;
}

export interface RegisterTalvyWebMcpOptions {
  /**
   * Tool registration layout.
   * - `"entity"` (default): registers per-entity `{entity}_select`, `{entity}_expand`, and `{entity}_{action}` tools.
   * - `"compact"` (recommended for paginated and multi-entity apps): registers exactly 3 tools
   *   (`talvy_query`, `talvy_act`, `talvy_check`) wired to `/query`, `/action`, and `/confirmations`.
   */
  readonly mode?: WebMcpRegistrationMode;
  readonly manifest?: TalvyDiscoveryManifest;
  readonly manifestUrl?: string;
  readonly client?: TalvyClient;
  readonly baseUrl?: string;
  readonly endpoint?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly headers?: Readonly<Record<string, string>>;
  readonly humanQueryParam?: string;
  readonly modelContext?: BrowserModelContext | null;
  /** Optional origin-safe approval URL builder used in compact mode when the server omits `approvalUrl`. */
  readonly approvalUrl?: (confirmationId: string) => string;
  readonly onConfirmationRequired?: (confirmation: PendingConfirmationView) => void;
  /**
   * Takes the tools back when it aborts, also while the registration still runs. Abort it in the cleanup of an effect
   * that registers. `dispose` comes too late there, because React strict mode runs the effect again right away and the
   * browser refuses a second tool with the same name.
   */
  readonly signal?: AbortSignal;
}

export interface TalvyWebMcpRegistration {
  readonly supported: boolean;
  /** Empty when `signal` aborted before the registration ended. */
  readonly registeredTools: readonly string[];
  dispose(): void;
}

const DEFAULT_MANIFEST_URL = "/.well-known/talvy.json";
const COMPACT_QUERY_OPERATOR_NOTE =
  "Operators vary by field. Prefer eq/in for IDs and enums. Match in values to field types.";

const WEBMCP_REQUEST_OPTIONS: TalvyRequestOptions = {
  headers: {
    [TALVY_SOURCE_HEADER]: TALVY_WEBMCP_SOURCE,
  },
};

const expandToolInputSchema = strictArguments({
  ids: z.array(entityIdSchema).min(1).exactOptional(),
  ref: z.string().min(1).exactOptional(),
  relations: z.array(z.string().min(1)).min(1),
  limitPerParent: z.number().int().min(1).max(100).exactOptional(),
});

const actionToolInputSchema = strictArguments({
  ids: z.array(entityIdSchema).min(1).exactOptional(),
  ref: z.string().min(1).exactOptional(),
  params: z.record(z.string(), z.unknown()).exactOptional(),
});

const compactQueryToolInputSchema = strictArguments({
  entity: z.string().min(1).exactOptional(),
  where: z.record(z.string(), z.unknown()).exactOptional(),
  fields: z.array(z.string().min(1)).min(1).max(1000).exactOptional(),
  include: z.array(z.string().min(1)).min(1).max(1000).exactOptional(),
  limitPerParent: z.number().int().min(1).max(100).exactOptional(),
  ref: z.string().min(1).exactOptional(),
  orderBy: z.string().min(1).exactOptional(),
  limit: z.number().int().min(1).exactOptional(),
  offset: z.number().int().min(0).max(MAX_QUERY_OFFSET).exactOptional(),
  aggregate: z.string().min(1).exactOptional(),
  groupBy: z.array(z.string().min(1)).min(1).max(5).exactOptional(),
  batch: z.array(z.record(z.string(), z.unknown())).min(1).max(10).exactOptional(),
});

const compactActToolInputSchema = strictArguments({
  entity: z.string().min(1).exactOptional(),
  action: z.string().min(1),
  where: z.record(z.string(), z.unknown()).exactOptional(),
  expect: z.literal("unique").exactOptional(),
  ids: z.array(entityIdSchema).min(1).max(10_000).exactOptional(),
  ref: z.string().min(1).exactOptional(),
  params: z.record(z.string(), z.unknown()).exactOptional(),
});

const compactCheckToolInputSchema = strictArguments({
  confirmationId: z.string().min(1),
});

function isBrowserModelContext(candidate: unknown): candidate is BrowserModelContext {
  if (typeof candidate !== "object" || candidate === null) {
    return false;
  }
  try {
    if (
      (typeof globalThis.Node === "function" && candidate instanceof globalThis.Node) ||
      (typeof globalThis.Window === "function" && candidate instanceof globalThis.Window) ||
      candidate === globalThis ||
      Reflect.get(candidate, "window") === candidate
    ) {
      return false;
    }
    const hasRegister =
      "registerTool" in candidate && typeof candidate.registerTool === "function";
    const hasProvide =
      "provideContext" in candidate && typeof candidate.provideContext === "function";
    return hasRegister || hasProvide;
  } catch {
    return false;
  }
}

function readDocumentModelContext(): unknown {
  try {
    const doc: unknown = globalThis.document;
    if (typeof doc !== "object" || doc === null) {
      return undefined;
    }
    if (typeof globalThis.Document === "function" && doc instanceof globalThis.Document) {
      const protoGetter = Object.getOwnPropertyDescriptor(
        globalThis.Document.prototype,
        "modelContext",
      )?.get;
      if (typeof protoGetter === "function") {
        return protoGetter.call(doc);
      }
    }
    return Reflect.get(doc, "modelContext");
  } catch {
    return undefined;
  }
}

function readNavigatorModelContext(): unknown {
  try {
    const nav: unknown = globalThis.navigator;
    if (typeof nav !== "object" || nav === null) {
      return undefined;
    }
    return Reflect.get(nav, "modelContext");
  } catch {
    return undefined;
  }
}

/**
 * Resolves the browser's WebMCP host using the W3C draft `document.modelContext`
 * with automatic fallback to `navigator.modelContext`.
 */
export function getModelContext(
  override?: BrowserModelContext | null,
): BrowserModelContext | null {
  if (override !== undefined) {
    return override !== null && isBrowserModelContext(override) ? override : null;
  }
  // Chrome 150 moved `modelContext` from navigator to document, and Chrome 152 removed the old name.
  const docCandidate = readDocumentModelContext();
  if (isBrowserModelContext(docCandidate)) {
    return docCandidate;
  }
  const navCandidate = readNavigatorModelContext();
  if (isBrowserModelContext(navCandidate)) {
    return navCandidate;
  }
  return null;
}

const WEBMCP_ACTIVE_NAMES_KEY = Symbol.for("talvy.webMcpActiveNames.v1");
const WEBMCP_HOSTS_KEY = Symbol.for("talvy.webMcpHost.v1");

function getActiveNamesMap(): WeakMap<BrowserModelContext, Set<string>> {
  const existing: unknown = Reflect.get(globalThis, WEBMCP_ACTIVE_NAMES_KEY);
  if (existing instanceof WeakMap) {
    return existing as WeakMap<BrowserModelContext, Set<string>>;
  }
  const created = new WeakMap<BrowserModelContext, Set<string>>();
  Reflect.set(globalThis, WEBMCP_ACTIVE_NAMES_KEY, created);
  return created;
}

interface CompactQuerySlice {
  readonly kind: "backend" | "static";
  readonly manifest: TalvyDiscoveryManifest;
  readonly executor: CompactTransportExecutor;
  readonly signal: AbortSignal;
}

interface WebMcpCompositionState {
  activeRegistrations: number;
  ownsDataset: boolean;
  previousDataset: string | undefined;
  compactBackend: CompactQuerySlice | null;
  compactStatic: CompactQuerySlice | null;
  sharedQueryTool: {
    readonly controller: AbortController;
    readonly tool: WebMcpToolDefinition;
  } | null;
  queryToolGeneration: number;
  queryToolBusy: boolean;
  queryToolQueue: Promise<void>;
  inFlightQueryController: AbortController | null;
  readonly providedGroups: Map<symbol, readonly WebMcpToolDefinition[]>;
}

function getCompositionHostsMap(): WeakMap<BrowserModelContext, WebMcpCompositionState> {
  const existing: unknown = Reflect.get(globalThis, WEBMCP_HOSTS_KEY);
  if (existing instanceof WeakMap) {
    return existing as WeakMap<BrowserModelContext, WebMcpCompositionState>;
  }
  const created = new WeakMap<BrowserModelContext, WebMcpCompositionState>();
  Reflect.set(globalThis, WEBMCP_HOSTS_KEY, created);
  return created;
}

function getOrCreateCompositionState(modelContext: BrowserModelContext): WebMcpCompositionState {
  const hosts = getCompositionHostsMap();
  let state = hosts.get(modelContext);
  if (state === undefined) {
    state = {
      activeRegistrations: 0,
      ownsDataset: false,
      previousDataset: undefined,
      compactBackend: null,
      compactStatic: null,
      sharedQueryTool: null,
      queryToolGeneration: 0,
      queryToolBusy: false,
      queryToolQueue: Promise.resolve(),
      inFlightQueryController: null,
      providedGroups: new Map(),
    };
    hosts.set(modelContext, state);
  }
  return state;
}

function acquireWebMcpDataset(state: WebMcpCompositionState): void {
  state.activeRegistrations += 1;
  if (state.activeRegistrations === 1) {
    const current = getDocumentSurfaceDataset();
    if (current === undefined) {
      state.ownsDataset = true;
      state.previousDataset = current;
      setDocumentSurfaceDataset("webmcp");
    }
  }
}

function releaseWebMcpDataset(state: WebMcpCompositionState): void {
  state.activeRegistrations = Math.max(0, state.activeRegistrations - 1);
  if (state.activeRegistrations === 0 && state.ownsDataset) {
    state.ownsDataset = false;
    if (getDocumentSurfaceDataset() === "webmcp") {
      setDocumentSurfaceDataset(state.previousDataset);
    }
  }
}

function flushProvideContextTools(
  modelContext: BrowserModelContext,
  state: WebMcpCompositionState,
): void {
  if (typeof modelContext.registerTool === "function") {
    return;
  }
  const allTools: WebMcpToolDefinition[] = [];
  if (state.sharedQueryTool !== null) {
    allTools.push(state.sharedQueryTool.tool);
  }
  for (const group of state.providedGroups.values()) {
    allTools.push(...group);
  }
  modelContext.provideContext?.({ tools: allTools });
}

function buildComposedCompactQueryTool(
  backend: CompactQuerySlice | null,
  staticSlice: CompactQuerySlice | null,
  signal: AbortSignal,
): WebMcpToolDefinition | null {
  const entities: TalvyDiscoveryEntity[] = [];
  const ownerByEntity = new Map<string, CompactQuerySlice>();
  if (backend !== null) {
    for (const entity of backend.manifest.entities) {
      entities.push(entity);
      ownerByEntity.set(entity.name, backend);
    }
  }
  if (staticSlice !== null) {
    for (const entity of staticSlice.manifest.entities) {
      if (!ownerByEntity.has(entity.name)) {
        entities.push(entity);
        ownerByEntity.set(entity.name, staticSlice);
      }
    }
  }
  if (entities.length === 0) {
    return null;
  }

  const entityNames = entities.map((entity) => entity.name);
  const hasAnyLazy = entities.some((entity) => entity.lazyRelations.length > 0);
  const entityCatalogLines = entities.map((entity) => {
    const lazySuffix =
      entity.lazyRelations.length > 0 ? `; include: ${entity.lazyRelations.join(",")}` : "";
    const aggSuffix =
      entity.aggregates.length > 0 ? `; agg: ${entity.aggregates.join("|")}` : "";
    return `- ${entity.name}: ${entity.exposedFields.join(",")}${lazySuffix}${aggSuffix}`;
  });
  const queryDescription = [
    `Query 1 entity or batch:[{entity,...}]. Combine where, orderBy, limit, fields${hasAnyLazy ? ", include" : ""} in 1 call. Page with offset if hasMore.`,
    "where:{f:v|null|{eq,gt,gte,lt,lte,contains,in,isNull}} aggregate:count|sum_f|avg_f|min_f|max_f (single string, never array; use groupBy:[f,...] for all matches).",
    COMPACT_QUERY_OPERATOR_NOTE,
    ...entityCatalogLines,
  ].join("\n");

  const queryProperties: Record<string, unknown> = {
    entity: { type: "string", enum: entityNames },
    where: { type: "object", additionalProperties: true },
    fields: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
    ...(hasAnyLazy
      ? {
          include: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
          limitPerParent: { type: "integer", minimum: 1, maximum: 100 },
          ref: { type: "string", minLength: 1 },
        }
      : {}),
    orderBy: { type: "string" },
    limit: { type: "integer", minimum: 1 },
    offset: { type: "integer", minimum: 0, maximum: MAX_QUERY_OFFSET },
    aggregate: { type: "string" },
    groupBy: { type: "array", minItems: 1, maxItems: 5, items: { type: "string", minLength: 1 } },
    batch: {
      type: "array",
      minItems: 1,
      maxItems: 10,
      items: { type: "object", additionalProperties: true },
    },
  };

  return answerErrors(
    {
      name: "talvy_query",
      description: queryDescription,
      inputSchema: {
        type: "object",
        properties: queryProperties,
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
      async execute(input) {
        const parsed = compactQueryToolInputSchema.safeParse(input);
        if (!parsed.success) {
          throw new TalvyError("INVALID_INPUT", 'Invalid arguments for "talvy_query"', {
            details: parsed.error.issues,
            hint: describeIssues(parsed.error),
          });
        }
        const data = parsed.data;
        if (data.entity === undefined && data.batch === undefined) {
          throw new TalvyError("INVALID_INPUT", 'Specify either "entity" or "batch" for "talvy_query"');
        }
        if (data.batch !== undefined) {
          const backendIndexed: { readonly index: number; readonly item: Readonly<Record<string, unknown>> }[] = [];
          const staticIndexed: { readonly index: number; readonly item: Readonly<Record<string, unknown>> }[] = [];
          for (const [i, item] of data.batch.entries()) {
            const name = typeof item["entity"] === "string" ? item["entity"] : "";
            const owner = ownerByEntity.get(name) ?? backend ?? staticSlice;
            if (owner === backend) {
              backendIndexed.push({ index: i, item });
            } else if (owner === staticSlice) {
              staticIndexed.push({ index: i, item });
            } else {
              throw new TalvyError("INVALID_INPUT", `Unknown entity "${name}"`);
            }
          }
          if (backendIndexed.length > 0 && staticIndexed.length === 0 && backend !== null) {
            return backend.executor.query(data);
          }
          if (staticIndexed.length > 0 && backendIndexed.length === 0 && staticSlice !== null) {
            return staticSlice.executor.query(data);
          }
          if (backend !== null && staticSlice !== null) {
            const [backendRes, staticRes] = await Promise.all([
              backend.executor.query({ batch: backendIndexed.map((entry) => entry.item) }),
              staticSlice.executor.query({ batch: staticIndexed.map((entry) => entry.item) }),
            ]);
            const backendResults =
              isPlainRecord(backendRes) && Array.isArray(backendRes["results"])
                ? backendRes["results"]
                : [];
            const staticResults =
              isPlainRecord(staticRes) && Array.isArray(staticRes["results"])
                ? staticRes["results"]
                : [];
            const mergedResults: unknown[] = new Array(data.batch.length);
            for (const [idx, entry] of backendIndexed.entries()) {
              mergedResults[entry.index] = backendResults[idx];
            }
            for (const [idx, entry] of staticIndexed.entries()) {
              mergedResults[entry.index] = staticResults[idx];
            }
            return { results: mergedResults };
          }
        }
        const entityName = data.entity;
        if (entityName === undefined) {
          throw new TalvyError("INVALID_INPUT", 'Specify either "entity" or "batch" for "talvy_query"');
        }
        const owner = ownerByEntity.get(entityName);
        if (owner === undefined) {
          throw new TalvyError("INVALID_INPUT", `Unknown entity "${entityName}"`);
        }
        const payload =
          Object.keys(data).length === 1 && data.entity !== undefined ? { ...data, where: {} } : data;
        return owner.executor.query(payload);
      },
    },
    signal,
  );
}

type StartedQueryToolRegistration =
  | { readonly kind: "sync"; readonly registered: boolean }
  | {
      readonly kind: "async";
      readonly promise: Promise<void>;
      readonly controller: AbortController;
      readonly tool: WebMcpToolDefinition;
    };

function clearSharedQueryTool(
  modelContext: BrowserModelContext,
  state: WebMcpCompositionState,
  active: Set<string>,
): void {
  if (state.sharedQueryTool !== null) {
    state.sharedQueryTool.controller.abort();
    state.sharedQueryTool = null;
  }
  active.delete("talvy_query");
  if (typeof modelContext.registerTool === "function") {
    removeTools(modelContext, ["talvy_query"]);
  } else {
    flushProvideContextTools(modelContext, state);
  }
}

async function awaitAsyncQueryTool(
  modelContext: BrowserModelContext,
  state: WebMcpCompositionState,
  active: Set<string>,
  myGeneration: number,
  attachingSignal: AbortSignal | undefined,
  promise: Promise<void>,
  controller: AbortController,
  tool: WebMcpToolDefinition,
): Promise<{ readonly hasError: boolean; readonly error?: unknown }> {
  try {
    await promise;
  } catch (error) {
    if (state.inFlightQueryController === controller) {
      state.inFlightQueryController = null;
    }
    controller.abort();
    if (state.sharedQueryTool === null) {
      removeTools(modelContext, ["talvy_query"]);
    }
    if (myGeneration === state.queryToolGeneration) {
      return { hasError: true, error };
    }
    return { hasError: false };
  }

  if (state.inFlightQueryController === controller) {
    state.inFlightQueryController = null;
  }
  if (myGeneration !== state.queryToolGeneration || attachingSignal?.aborted === true) {
    controller.abort();
    if (state.sharedQueryTool === null) {
      removeTools(modelContext, ["talvy_query"]);
    }
    return { hasError: false };
  }
  state.sharedQueryTool = { controller, tool };
  active.add("talvy_query");
  return { hasError: false };
}

async function syncSharedCompactQueryTool(
  modelContext: BrowserModelContext,
  state: WebMcpCompositionState,
  active: Set<string>,
  attachingSignal?: AbortSignal,
): Promise<boolean> {
  const myGeneration = ++state.queryToolGeneration;
  state.inFlightQueryController?.abort();

  // Tear down immediately when no compact slice remains so synchronous dispose stays deterministic.
  if (state.compactBackend === null && state.compactStatic === null) {
    clearSharedQueryTool(modelContext, state, active);
    return false;
  }

  const registerTool = modelContext.registerTool;
  if (typeof registerTool !== "function") {
    if (state.sharedQueryTool !== null) {
      state.sharedQueryTool.controller.abort();
      state.sharedQueryTool = null;
    }
    const nextController = new AbortController();
    const nextTool = buildComposedCompactQueryTool(
      state.compactBackend,
      state.compactStatic,
      nextController.signal,
    );
    if (nextTool === null) {
      active.delete("talvy_query");
      flushProvideContextTools(modelContext, state);
      return false;
    }
    state.sharedQueryTool = { controller: nextController, tool: nextTool };
    active.add("talvy_query");
    flushProvideContextTools(modelContext, state);
    return true;
  }

  const startRegistration = (): StartedQueryToolRegistration => {
    if (myGeneration !== state.queryToolGeneration) {
      return { kind: "sync", registered: false };
    }
    if (attachingSignal?.aborted === true) {
      attachingSignal.throwIfAborted();
    }
    if (state.sharedQueryTool !== null) {
      state.sharedQueryTool.controller.abort();
      removeTools(modelContext, ["talvy_query"]);
      state.sharedQueryTool = null;
      active.delete("talvy_query");
    }

    const nextController = new AbortController();
    const nextTool = buildComposedCompactQueryTool(
      state.compactBackend,
      state.compactStatic,
      nextController.signal,
    );
    if (nextTool === null) {
      active.delete("talvy_query");
      return { kind: "sync", registered: false };
    }

    const answer = registerTool.call(modelContext, nextTool, { signal: nextController.signal });
    if (answer === undefined) {
      if (myGeneration !== state.queryToolGeneration || attachingSignal?.aborted === true) {
        nextController.abort();
        if (state.sharedQueryTool === null) {
          removeTools(modelContext, ["talvy_query"]);
        }
        if (attachingSignal?.aborted === true) {
          attachingSignal.throwIfAborted();
        }
        return { kind: "sync", registered: false };
      }
      state.sharedQueryTool = { controller: nextController, tool: nextTool };
      active.add("talvy_query");
      return { kind: "sync", registered: true };
    }

    state.inFlightQueryController = nextController;
    return {
      kind: "async",
      promise: Promise.resolve(answer),
      controller: nextController,
      tool: nextTool,
    };
  };

  // Synchronous fast path when idle and registerTool returns undefined.
  if (!state.queryToolBusy) {
    const started = startRegistration();
    if (started.kind === "sync") {
      if (myGeneration !== state.queryToolGeneration) {
        while (state.queryToolBusy) {
          await state.queryToolQueue;
        }
        if (attachingSignal?.aborted === true) {
          attachingSignal.throwIfAborted();
        }
        return state.sharedQueryTool !== null;
      }
      return started.registered;
    }

    state.queryToolBusy = true;
    let outcome: { readonly hasError: boolean; readonly error?: unknown } = { hasError: false };
    const task = (async () => {
      outcome = await awaitAsyncQueryTool(
        modelContext,
        state,
        active,
        myGeneration,
        attachingSignal,
        started.promise,
        started.controller,
        started.tool,
      );
    })();
    const queueTail = task.finally(() => {
      if (state.queryToolQueue === queueTail) {
        state.queryToolBusy = false;
      }
    });
    state.queryToolQueue = queueTail;

    await queueTail;
    if (outcome.hasError) {
      throw outcome.error;
    }
    if (attachingSignal?.aborted === true) {
      attachingSignal.throwIfAborted();
    }
    if (myGeneration !== state.queryToolGeneration) {
      while (state.queryToolBusy) {
        await state.queryToolQueue;
      }
      if (attachingSignal?.aborted === true) {
        attachingSignal.throwIfAborted();
      }
    }
    return state.sharedQueryTool !== null && attachingSignal?.aborted !== true;
  }

  // Busy path: serialize onto queryToolQueue so two async registerTool("talvy_query") calls never overlap.
  let outcome: { readonly hasError: boolean; readonly error?: unknown } = { hasError: false };
  const previousQueue = state.queryToolQueue;
  const runAfterPrevious = async (): Promise<void> => {
    await previousQueue;
    if (myGeneration !== state.queryToolGeneration || attachingSignal?.aborted === true) {
      return;
    }
    let started: StartedQueryToolRegistration;
    try {
      started = startRegistration();
    } catch (error) {
      if (myGeneration === state.queryToolGeneration) {
        outcome = { hasError: true, error };
      }
      return;
    }
    if (started.kind === "sync") {
      return;
    }
    outcome = await awaitAsyncQueryTool(
      modelContext,
      state,
      active,
      myGeneration,
      attachingSignal,
      started.promise,
      started.controller,
      started.tool,
    );
  };
  const queueTail = runAfterPrevious().finally(() => {
    if (state.queryToolQueue === queueTail) {
      state.queryToolBusy = false;
    }
  });
  state.queryToolQueue = queueTail;

  await queueTail;
  if (outcome.hasError) {
    throw outcome.error;
  }
  if (attachingSignal?.aborted === true) {
    attachingSignal.throwIfAborted();
  }
  if (myGeneration !== state.queryToolGeneration) {
    while (state.queryToolBusy) {
      await state.queryToolQueue;
    }
    if (attachingSignal?.aborted === true) {
      attachingSignal.throwIfAborted();
    }
  }
  return state.sharedQueryTool !== null && attachingSignal?.aborted !== true;
}

async function addTools(
  modelContext: BrowserModelContext,
  tools: readonly WebMcpToolDefinition[],
  names: string[],
  signal: AbortSignal,
  provideGroupToken?: symbol,
): Promise<void> {
  signal.throwIfAborted();
  if (typeof modelContext.registerTool !== "function") {
    const state = getOrCreateCompositionState(modelContext);
    if (provideGroupToken !== undefined) {
      state.providedGroups.set(provideGroupToken, tools);
      flushProvideContextTools(modelContext, state);
    } else {
      modelContext.provideContext?.({ tools });
    }
    names.push(...tools.map((tool) => tool.name));
    return;
  }
  const active = getActiveNamesMap().get(modelContext);
  for (const tool of tools) {
    const answer = modelContext.registerTool(tool, { signal });
    if (answer !== undefined) await answer;
    if (signal.aborted) {
      if (!active?.has(tool.name)) removeTools(modelContext, [tool.name]);
      signal.throwIfAborted();
    }
    names.push(tool.name);
  }
}

function removeTools(
  modelContext: BrowserModelContext,
  names: readonly string[],
  provideGroupToken?: symbol,
): void {
  if (typeof modelContext.unregisterTool === "function") {
    for (const name of names) {
      try {
        modelContext.unregisterTool(name);
      } catch {
        // The tool is already gone, and the other tools still have to go.
      }
    }
  } else if (typeof modelContext.registerTool !== "function") {
    if (provideGroupToken !== undefined) {
      const state = getOrCreateCompositionState(modelContext);
      const existed = state.providedGroups.delete(provideGroupToken);
      if (existed || names.length > 0) {
        flushProvideContextTools(modelContext, state);
      }
    } else if (names.length > 0) {
      // clearContext() would also drop what other scripts provided.
      modelContext.provideContext?.({ tools: [] });
    }
  }
}

function mergeHeaders(
  base: Readonly<Record<string, string>> | undefined,
  override: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> | undefined {
  if (base === undefined && override === undefined) {
    return undefined;
  }
  const merged = new Headers();
  if (base !== undefined) {
    for (const [key, value] of Object.entries(base)) {
      merged.set(key, value);
    }
  }
  if (override !== undefined) {
    for (const [key, value] of Object.entries(override)) {
      merged.set(key, value);
    }
  }
  return Object.fromEntries(merged.entries());
}

function validateRpcUrl(raw: string, base: string | URL): URL {
  const checked = checkedUrl(raw);
  let url: URL;
  try {
    url = new URL(checked, base);
  } catch (cause) {
    throw new TalvyError("INVALID_INPUT", "Invalid Talvy RPC endpoint", { cause });
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== "" ||
    /[?#]/.test(checked)
  ) {
    throw new TalvyError(
      "INVALID_INPUT",
      "Invalid Talvy RPC endpoint: credentials, query strings, and fragments are not allowed",
    );
  }
  return url;
}

function compileJsonSchema(
  schema: Readonly<Record<string, unknown>>,
  label: string,
): z.ZodType {
  try {
    return z.fromJSONSchema(schema);
  } catch (cause) {
    throw new TalvyError("INVALID_INPUT", `Invalid JSON schema for ${label}`, { cause });
  }
}

interface ResolvedManifestResult {
  readonly manifest: TalvyDiscoveryManifest;
  readonly source: URL | null;
}

async function resolveManifest(
  options: RegisterTalvyWebMcpOptions,
  effectiveFetch: typeof globalThis.fetch | undefined,
  effectiveHeaders: Readonly<Record<string, string>> | undefined,
): Promise<ResolvedManifestResult> {
  const fallbackBase = globalThis.location?.href ?? "https://talvy.invalid/";

  if (options.manifest !== undefined) {
    const parsed = talvyDiscoveryManifestSchema.safeParse(options.manifest);
    if (!parsed.success) {
      throw new TalvyError("INVALID_INPUT", "Invalid Talvy discovery manifest", {
        details: parsed.error.issues,
      });
    }
    if (!options.client && options.endpoint === undefined && parsed.data.endpoints.rpc !== undefined) {
      validateRpcUrl(joinUrl(options.baseUrl, parsed.data.endpoints.rpc), fallbackBase);
    }
    return { manifest: parsed.data, source: null };
  }

  const fetchFn = effectiveFetch ?? globalThis.fetch;
  if (typeof fetchFn !== "function") {
    throw new TalvyError(
      "INTERNAL_ERROR",
      "Global fetch is unavailable; pass manifest or a custom fetch to registerTalvyWebMcp",
    );
  }

  const manifestUrl = checkedUrl(
    joinUrl(options.baseUrl, options.manifestUrl ?? DEFAULT_MANIFEST_URL),
  );
  const source = new URL(manifestUrl, fallbackBase);
  if (
    !["http:", "https:"].includes(source.protocol) ||
    source.username !== "" ||
    source.password !== ""
  ) {
    throw new TalvyError("INVALID_INPUT", "Invalid Talvy discovery manifest URL");
  }

  const response = await fetchFn(manifestUrl, {
    method: "GET",
    credentials: "same-origin",
    redirect: "error",
    ...(options.signal ? { signal: options.signal } : {}),
    headers: {
      Accept: "application/json",
      ...effectiveHeaders,
    },
  });

  if (typeof response.url === "string" && response.url !== "") {
    let responseUrl: URL;
    try {
      responseUrl = new URL(response.url, source.href);
    } catch (cause) {
      throw new TalvyError("INVALID_INPUT", "Invalid discovery manifest response URL", { cause });
    }
    if (responseUrl.origin !== source.origin) {
      throw new TalvyError(
        "INVALID_INPUT",
        "Discovery manifest response origin does not match request origin",
      );
    }
  }

  if (!response.ok) {
    const code =
      response.status === 401 || response.status === 403 ? "UNAUTHORIZED" : "INTERNAL_ERROR";
    throw new TalvyError(
      code,
      `Failed to fetch Talvy discovery manifest from "${manifestUrl}" (HTTP ${response.status})`,
      { httpStatus: response.status },
    );
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch (cause) {
    throw new TalvyError(
      "INTERNAL_ERROR",
      `Failed to decode Talvy discovery manifest JSON from "${manifestUrl}"`,
      { cause },
    );
  }

  const parsed = talvyDiscoveryManifestSchema.safeParse(payload);
  if (!parsed.success) {
    throw new TalvyError(
      "INVALID_INPUT",
      `Discovery manifest at "${manifestUrl}" failed schema validation`,
      { details: parsed.error.issues },
    );
  }

  if (!options.client && options.endpoint === undefined) {
    if (isStaticDiscoveryManifest(parsed.data)) {
      const rawIndex = parsed.data.endpoints.index;
      if (rawIndex === undefined) {
        throw new TalvyError("INVALID_INPUT", "Static discovery manifest is missing endpoints.index");
      }
      const indexUrl =
        options.baseUrl !== undefined
          ? resolveStaticUrl(rawIndex, options.baseUrl)
          : validateRpcUrl(rawIndex, source);
      if (indexUrl.origin !== source.origin) {
        throw new TalvyError("INVALID_INPUT", "Discovery cannot change the index origin");
      }
    } else if (parsed.data.endpoints.rpc !== undefined) {
      const rpc = validateRpcUrl(joinUrl(options.baseUrl, parsed.data.endpoints.rpc), source);
      if (rpc.origin !== source.origin) {
        throw new TalvyError("INVALID_INPUT", "Discovery cannot change the RPC origin");
      }
    } else {
      throw new TalvyError("INVALID_INPUT", "Discovery manifest is missing an RPC endpoint");
    }
  }
  return { manifest: parsed.data, source };
}

function buildSelectInputSchema(entity: TalvyDiscoveryEntity): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  for (const filterName of entity.filters) {
    if (isReservedKey(filterName)) throw new TalvyError("INVALID_INPUT", "Reserved filter name");
    properties[filterName] = {
      description: `Filter "${entity.name}" by ${filterName}`,
    };
  }
  if (entity.orderBy.length > 0) {
    properties["orderBy"] = {
      type: "string",
      enum: [...entity.orderBy],
    };
  }
  properties["limit"] = {
    type: "integer",
    minimum: 1,
  };
  properties["offset"] = {
    type: "integer",
    minimum: 0,
    maximum: MAX_QUERY_OFFSET,
  };
  if (entity.aggregates.length > 0) {
    properties["aggregate"] = {
      type: "string",
      enum: [...entity.aggregates],
    };
  }
  return {
    type: "object",
    properties,
    additionalProperties: false,
  };
}

function buildExpandInputSchema(entity: TalvyDiscoveryEntity): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      ids: {
        type: "array",
        minItems: 1,
        items: { anyOf: [{ type: "string" }, { type: "number" }] },
      },
      ref: {
        type: "string",
        minLength: 1,
      },
      relations: {
        type: "array",
        minItems: 1,
        items: {
          type: "string",
          enum: [...entity.lazyRelations],
        },
      },
      limitPerParent: {
        type: "integer",
        minimum: 1,
        maximum: 100,
      },
    },
    required: ["relations"],
    additionalProperties: false,
  };
}

function buildActionInputSchema(action: TalvyDiscoveryAction): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      ids: {
        type: "array",
        minItems: 1,
        items: { anyOf: [{ type: "string" }, { type: "number" }] },
      },
      ref: {
        type: "string",
        minLength: 1,
      },
      params: action.paramsSchema,
    },
    additionalProperties: false,
  };
}

function describeActionTool(
  { description, risk, readOnly, destructive }: TalvyDiscoveryAction,
  fallback: string,
): Pick<WebMcpToolDefinition, "description" | "annotations"> {
  const isIrreversible = risk === "irreversible";
  const readOnlyHint = readOnly === true;
  const destructiveHint = readOnlyHint ? false : (destructive ?? isIrreversible);
  const riskNote = isIrreversible
    ? " Irreversible action: stages a server confirmation for human approval."
    : "";
  return {
    description: `${description ?? fallback}.${riskNote}`,
    annotations: { readOnlyHint, destructiveHint },
  };
}

function isJsonArgument(value: unknown, ancestors = new Set<object>()): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value !== "object") return typeof value === "number" && Number.isFinite(value);
  if (ancestors.has(value)) return false;
  ancestors.add(value);
  const valid = Array.isArray(value)
    ? Object.getOwnPropertySymbols(value).length === 0 &&
      value.every((item: unknown) => isJsonArgument(item, ancestors))
    : (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null) &&
      Object.getOwnPropertySymbols(value).length === 0 &&
      Object.getOwnPropertyNames(value).every((key) => !isReservedKey(key)) &&
      Object.entries(value).every(([, item]) => isJsonArgument(item, ancestors));
  ancestors.delete(value);
  return valid;
}

/** Browsers report a tool that throws as failed and drop the reason, so an agent could not correct its call. */
function answerErrors(tool: WebMcpToolDefinition, signal: AbortSignal): WebMcpToolDefinition {
  return {
    ...tool,
    async execute(input) {
      try {
        if (signal.aborted) throw new TalvyError("FORBIDDEN", "Tool registration ended");
        if (!input || typeof input !== "object" || Array.isArray(input) || !isJsonArgument(input)) {
          throw new TalvyError("INVALID_INPUT", "Expected an object with valid argument names");
        }
        const result = await tool.execute(input);
        if (signal.aborted) throw new TalvyError("FORBIDDEN", "Tool registration ended");
        return result;
      } catch (error) {
        if (error instanceof TalvyPostCommitError) {
          return { isError: true, ...error.toPublicJson() };
        }
        if (isTalvyError(error) && error.code !== "INTERNAL_ERROR" && error.httpStatus < 500) {
          return { isError: true, ...error.toPublicJson() };
        }
        return { isError: true, error: { code: "INTERNAL_ERROR", message: "Internal server error" } };
      }
    },
  };
}

function formatCompactActionSummary(action: TalvyDiscoveryAction): string {
  const props = isPlainRecord(action.paramsSchema["properties"])
    ? action.paramsSchema["properties"]
    : {};
  const required = new Set(
    Array.isArray(action.paramsSchema["required"])
      ? action.paramsSchema["required"].filter((entry): entry is string => typeof entry === "string")
      : [],
  );
  const keys = Object.keys(props);
  const paramsPart =
    keys.length > 0
      ? `(${keys
          .map((key) => {
            const raw = props[key];
            const type =
              isPlainRecord(raw) && typeof raw["type"] === "string"
                ? raw["type"] === "string"
                  ? "str"
                  : raw["type"] === "integer"
                    ? "int"
                    : raw["type"] === "number"
                      ? "num"
                      : raw["type"] === "boolean"
                        ? "bool"
                        : raw["type"]
                : "any";
            return `${key}${required.has(key) ? "" : "?"}:${type}`;
          })
          .join(",")})`
      : "";
  const riskTag = action.risk === "irreversible" ? "[confirm]" : "";
  const desc = action.description !== undefined ? `: ${action.description}` : "";
  return `${action.name}${paramsPart}${riskTag}${desc}`;
}

function reportAction(
  response: TalvyActionResponse,
  rpcEndpoint: string,
  onConfirmationRequired: RegisterTalvyWebMcpOptions["onConfirmationRequired"],
  approvalUrlBuilder?: RegisterTalvyWebMcpOptions["approvalUrl"],
): TalvyActionResponse {
  const { approvalUrl, ...payload } = response;
  const { result } = payload;
  if (result.status !== "awaiting_human_confirmation") return payload;

  const { approvalUrl: nestedUrl, ...confirmation } = result.confirmation;
  const safeUrl = sanitizeOriginSafeApprovalUrl(approvalUrl ?? nestedUrl, rpcEndpoint) ??
    sanitizeOriginSafeApprovalUrl(approvalUrlBuilder?.(confirmation.confirmationId), rpcEndpoint);
  const review = safeUrl === undefined ? {} : { approvalUrl: safeUrl };
  emitConfirmationRequired({ ...confirmation, ...review }, onConfirmationRequired);
  return { ...payload, ...review, result: { ...result, confirmation } };
}

async function postCompactEndpoint(
  url: string,
  body: Readonly<Record<string, unknown>>,
  fetchFn: typeof globalThis.fetch,
  headers: Readonly<Record<string, string>> | undefined,
  signal: AbortSignal,
): Promise<unknown> {
  const requestHeaders = new Headers(headers);
  requestHeaders.set("Content-Type", "application/json");
  requestHeaders.set("Accept", "application/json");
  requestHeaders.set(TALVY_SOURCE_HEADER, TALVY_WEBMCP_SOURCE);
  const response = await fetchFn(url, {
    method: "POST",
    credentials: "same-origin",
    redirect: "error",
    signal,
    headers: requestHeaders,
    body: JSON.stringify(body),
  });
  if (typeof response.url === "string" && response.url !== "") {
    const base = globalThis.location?.href ?? "https://talvy.invalid/";
    const expectedOrigin = new URL(url, base).origin;
    let actualOrigin: string;
    try {
      actualOrigin = new URL(response.url, base).origin;
    } catch (cause) {
      throw new TalvyError("INTERNAL_ERROR", "Invalid RPC response URL", { cause });
    }
    if (actualOrigin !== expectedOrigin) {
      throw new TalvyError("FORBIDDEN", "RPC response origin does not match request origin");
    }
  }
  if (!response.ok) throw await parseErrorResponse(response);
  const payload: unknown = await response.json();
  signal.throwIfAborted();
  if (!isPlainRecord(payload)) throw new TalvyError("INTERNAL_ERROR", "Invalid RPC response");
  return payload;
}

interface CompactTransportExecutor {
  readonly query: (data: Readonly<Record<string, unknown>>) => Promise<unknown>;
  readonly act: (data: TalvyActionInput) => Promise<TalvyActionResponse>;
  readonly check: (data: { readonly confirmationId: string }) => Promise<unknown>;
}

function buildCompactToolsForManifest(
  manifest: TalvyDiscoveryManifest,
  rpcEndpoint: string,
  executor: CompactTransportExecutor,
  signal: AbortSignal,
  onConfirmationRequired: ((confirmation: PendingConfirmationView) => void) | undefined,
  approvalUrlBuilder: ((confirmationId: string) => string) | undefined,
): readonly WebMcpToolDefinition[] {
  const normalizedRpc = rpcEndpoint.replace(/\/+$/, "");
  const entityNames = manifest.entities.map((entity) => entity.name);
  const entityByName = new Map(manifest.entities.map((entity) => [entity.name, entity]));
  const hasAnyLazy = manifest.entities.some((entity) => entity.lazyRelations.length > 0);

  const entityCatalogLines = manifest.entities.map((entity) => {
    const lazySuffix =
      entity.lazyRelations.length > 0 ? `; include: ${entity.lazyRelations.join(",")}` : "";
    const aggSuffix =
      entity.aggregates.length > 0 ? `; agg: ${entity.aggregates.join("|")}` : "";
    return `- ${entity.name}: ${entity.exposedFields.join(",")}${lazySuffix}${aggSuffix}`;
  });

  const queryDescription = [
    `Query 1 entity or batch:[{entity,...}]. Combine where, orderBy, limit, fields${hasAnyLazy ? ", include" : ""} in 1 call. Page with offset if hasMore.`,
    "where:{f:v|null|{eq,gt,gte,lt,lte,contains,in,isNull}} aggregate:count|sum_f|avg_f|min_f|max_f (single string, never array; use groupBy:[f,...] for all matches).",
    COMPACT_QUERY_OPERATOR_NOTE,
    ...entityCatalogLines,
  ].join("\n");

  const queryProperties: Record<string, unknown> = {
    entity: entityNames.length > 0 ? { type: "string", enum: entityNames } : { type: "string" },
    where: { type: "object", additionalProperties: true },
    fields: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
    ...(hasAnyLazy
      ? {
          include: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
          limitPerParent: { type: "integer", minimum: 1, maximum: 100 },
          ref: { type: "string", minLength: 1 },
        }
      : {}),
    orderBy: { type: "string" },
    limit: { type: "integer", minimum: 1 },
    offset: { type: "integer", minimum: 0, maximum: MAX_QUERY_OFFSET },
    aggregate: { type: "string" },
    groupBy: { type: "array", minItems: 1, maxItems: 5, items: { type: "string", minLength: 1 } },
    batch: {
      type: "array",
      minItems: 1,
      maxItems: 10,
      items: { type: "object", additionalProperties: true },
    },
  };

  const entitiesWithActions = manifest.entities.filter((entity) => entity.actions.length > 0);
  const standaloneActions = manifest.actions ?? [];
  const hasStandalone = standaloneActions.length > 0;
  const actEntityNames = entitiesWithActions.map((entity) => entity.name);
  const hasIrreversible =
    entitiesWithActions.some((entity) =>
      entity.actions.some((action) => action.risk === "irreversible"),
    ) || standaloneActions.some((action) => action.risk === "irreversible");

  const actionLines = [
    ...entitiesWithActions.map(
      (entity) =>
        `- ${entity.name}: ${entity.actions.map((action) => formatCompactActionSummary(action)).join("; ")}`,
    ),
    ...standaloneActions.map((action) => `- ${formatCompactActionSummary(action)}`),
  ];

  const actDescription = [
    'Run or stage an action. Prefer where+expect:"unique" for 1 match, or pass ids or ref. [confirm] stages human approval.',
    ...actionLines,
  ].join("\n");

  const actEntityEnum = hasStandalone ? [...actEntityNames, STANDALONE_ENTITY] : actEntityNames;
  const actInputSchema: Record<string, unknown> = {
    type: "object",
    properties: {
      entity:
        actEntityEnum.length > 0
          ? { type: "string", enum: actEntityEnum }
          : { type: "string", minLength: 1 },
      action: { type: "string", minLength: 1 },
      where: { type: "object", additionalProperties: true },
      expect: { type: "string", const: "unique" },
      ids: {
        type: "array",
        minItems: 1,
        maxItems: 10_000,
        items: { anyOf: [{ type: "string" }, { type: "number" }] },
      },
      ref: { type: "string", minLength: 1 },
      params: { type: "object", additionalProperties: true },
    },
    required: hasStandalone || actEntityNames.length === 0 ? ["action"] : ["entity", "action"],
    additionalProperties: false,
  };

  const checkInputSchema: Record<string, unknown> = {
    type: "object",
    properties: {
      confirmationId: { type: "string", minLength: 1 },
    },
    required: ["confirmationId"],
    additionalProperties: false,
  };

  const isClientTransport = manifest.transport === "client";
  const isStaticTransport = isStaticDiscoveryManifest(manifest);
  const useClientActionTools =
    isClientTransport ||
    (isStaticTransport && entitiesWithActions.length === 0 && standaloneActions.length > 0);

  const tools: WebMcpToolDefinition[] = [];

  if (manifest.entities.length > 0) {
    tools.push({
      name: "talvy_query",
      description: queryDescription,
      inputSchema: {
        type: "object",
        properties: queryProperties,
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
      async execute(input) {
        const parsed = compactQueryToolInputSchema.safeParse(input);
        if (!parsed.success) {
          throw new TalvyError("INVALID_INPUT", 'Invalid arguments for "talvy_query"', {
            details: parsed.error.issues,
            hint: describeIssues(parsed.error),
          });
        }
        const data = parsed.data;
        if (data.entity === undefined && data.batch === undefined) {
          throw new TalvyError("INVALID_INPUT", 'Specify either "entity" or "batch" for "talvy_query"');
        }
        if (data.entity !== undefined && !entityByName.has(data.entity)) {
          throw new TalvyError("INVALID_INPUT", `Unknown entity "${data.entity}"`);
        }
        return executor.query(
          // A bare { entity } selects the legacy card response on the shared RPC route.
          Object.keys(data).length === 1 && data.entity !== undefined ? { ...data, where: {} } : data,
        );
      },
    });
  }

  const isReadOnlyStatic =
    isStaticTransport &&
    entitiesWithActions.length === 0 &&
    standaloneActions.length === 0;

  if (useClientActionTools) {
    for (const action of standaloneActions) {
      if (
        action.name === "confirm" ||
        action.name === "talvy_check" ||
        action.name === "talvy_query" ||
        action.name === "talvy_act"
      ) {
        throw new TalvyError("INVALID_INPUT", `Forbidden client action name "${action.name}"`);
      }
      const readOnlyHint = action.readOnly === true;
      const destructiveHint = readOnlyHint
        ? false
        : (action.destructive ?? action.risk === "irreversible");
      const paramValidator = compileJsonSchema(action.paramsSchema, `action "${action.name}"`);
      tools.push({
        name: action.name,
        description: action.description ?? `Execute "${action.name}"`,
        inputSchema: action.paramsSchema,
        annotations: { readOnlyHint, destructiveHint },
        async execute(input) {
          if (!paramValidator.safeParse(input).success) {
            throw new TalvyError("INVALID_INPUT", `Invalid parameters for "${action.name}"`);
          }
          const response = await executor.act({ action: action.name, params: input });
          signal.throwIfAborted();
          return reportAction(response, normalizedRpc, onConfirmationRequired, approvalUrlBuilder);
        },
      });
    }
  } else if (!isReadOnlyStatic) {
    const cachedParamValidators = new Map<TalvyDiscoveryAction, z.ZodType>();
    for (const entity of entitiesWithActions) {
      for (const action of entity.actions) {
        cachedParamValidators.set(
          action,
          compileJsonSchema(action.paramsSchema, `action "${entity.name}.${action.name}"`),
        );
      }
    }
    for (const action of standaloneActions) {
      cachedParamValidators.set(
        action,
        compileJsonSchema(action.paramsSchema, `action "${action.name}"`),
      );
    }

    tools.push({
      name: "talvy_act",
      description: actDescription,
      inputSchema: actInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: hasIrreversible },
      async execute(input) {
        const parsed = compactActToolInputSchema.safeParse(input);
        if (!parsed.success) {
          throw new TalvyError("INVALID_INPUT", 'Invalid arguments for "talvy_act"', {
            details: parsed.error.issues,
            hint: describeIssues(parsed.error),
          });
        }
        const data = parsed.data;
        const targetEntity = data.entity ?? STANDALONE_ENTITY;
        const actionDef =
          targetEntity === STANDALONE_ENTITY
            ? standaloneActions.find((action) => action.name === data.action)
            : entityByName.get(targetEntity)?.actions.find((action) => action.name === data.action);
        if (actionDef === undefined) {
          throw new TalvyError("INVALID_INPUT", `Unknown action "${data.action}"`);
        }
        const paramValidator = cachedParamValidators.get(actionDef);
        if (paramValidator === undefined || !paramValidator.safeParse(data.params ?? {}).success) {
          throw new TalvyError("INVALID_INPUT", `Invalid parameters for "${data.action}"`);
        }

        const response = await executor.act({
          ...(data.entity !== undefined ? { entity: data.entity } : {}),
          action: data.action,
          ...(data.where !== undefined ? { where: data.where } : {}),
          ...(data.expect !== undefined ? { expect: data.expect } : {}),
          ...(data.ids !== undefined ? { ids: data.ids as readonly EntityId[] } : {}),
          ...(data.ref !== undefined ? { ref: data.ref } : {}),
          ...(data.params !== undefined ? { params: data.params } : {}),
        });
        signal.throwIfAborted();
        return reportAction(response, normalizedRpc, onConfirmationRequired, approvalUrlBuilder);
      },
    });

    if (hasIrreversible) {
      tools.push({
        name: "talvy_check",
        description:
          "Check the approval status of a staged [confirm] action by confirmationId. Read-only; never approves anything.",
        inputSchema: checkInputSchema,
        annotations: { readOnlyHint: true, destructiveHint: false },
        async execute(input) {
          const parsed = compactCheckToolInputSchema.safeParse(input);
          if (!parsed.success) {
            throw new TalvyError("INVALID_INPUT", 'Invalid arguments for "talvy_check"', {
              details: parsed.error.issues,
              hint: describeIssues(parsed.error),
            });
          }
          return executor.check(parsed.data);
        },
      });
    }
  }

  return tools.map((tool) => answerErrors(tool, signal));
}

function buildToolsForManifest(
  manifest: TalvyDiscoveryManifest,
  client: TalvyClient,
  signal: AbortSignal,
  onConfirmationRequired: ((confirmation: PendingConfirmationView) => void) | undefined,
): readonly WebMcpToolDefinition[] {
  const tools: WebMcpToolDefinition[] = [];

  const act = async (input: TalvyActionInput): Promise<TalvyActionResponse> => {
    const response = await client.act(input, WEBMCP_REQUEST_OPTIONS);
    signal.throwIfAborted();
    return reportAction(response, client.endpoint, onConfirmationRequired);
  };

  for (const entity of manifest.entities) {
    const entityIntro = entity.description !== undefined ? `${entity.description}. ` : "";
    const selectSchema = buildSelectInputSchema(entity);
    const select = compileJsonSchema(selectSchema, `entity "${entity.name}" select`);
    tools.push({
      name: `${entity.name}_select`,
      description: `${entityIntro}Query "${entity.name}" records. Exposed fields: ${entity.exposedFields.join(", ")}. Page with offset while hasMore is true.`,
      inputSchema: selectSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
      },
      async execute(input) {
        if (!select.safeParse(input).success) {
          throw new TalvyError("INVALID_INPUT", `Invalid arguments for "${entity.name}_select"`);
        }
        return client.query(entity.name, input, WEBMCP_REQUEST_OPTIONS);
      },
    });

    if (entity.lazyRelations.length > 0) {
      tools.push({
        name: `${entity.name}_expand`,
        description: `Expand lazy relations (${entity.lazyRelations.join(", ")}) for "${entity.name}" records.`,
        inputSchema: buildExpandInputSchema(entity),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
        },
        async execute(input) {
          const parsed = expandToolInputSchema.safeParse(input);
          if (!parsed.success) {
            throw new TalvyError("INVALID_INPUT", `Invalid arguments for "${entity.name}_expand"`, {
              details: parsed.error.issues,
              hint: describeIssues(parsed.error),
            });
          }
          const { ids, ref, relations, limitPerParent } = parsed.data;
          if (relations.some((name) => !entity.lazyRelations.includes(name))) {
            throw new TalvyError("INVALID_INPUT", "Unknown relation");
          }
          return client.expand(
            {
              entity: entity.name,
              ...(ids !== undefined ? { ids: ids as readonly EntityId[] } : {}),
              ...(ref !== undefined ? { ref } : {}),
              relations,
              ...(limitPerParent !== undefined ? { limitPerParent } : {}),
            },
            WEBMCP_REQUEST_OPTIONS,
          );
        },
      });
    }

    for (const action of entity.actions) {
      const schema = compileJsonSchema(action.paramsSchema, `action "${entity.name}.${action.name}"`);
      tools.push({
        ...describeActionTool(action, `Execute "${action.name}" on "${entity.name}" records`),
        name: `${entity.name}_${action.name}`,
        inputSchema: buildActionInputSchema(action),
        async execute(input) {
          const parsed = actionToolInputSchema.safeParse(input);
          if (!parsed.success) {
            throw new TalvyError(
              "INVALID_INPUT",
              `Invalid arguments for "${entity.name}_${action.name}"`,
              { details: parsed.error.issues, hint: describeIssues(parsed.error) },
            );
          }
          const { ids, ref, params } = parsed.data;
          if (!schema.safeParse(params ?? {}).success) {
            throw new TalvyError("INVALID_INPUT", `Invalid parameters for "${action.name}"`);
          }
          return act({
            entity: entity.name,
            action: action.name,
            ...(ids !== undefined ? { ids: ids as readonly EntityId[] } : {}),
            ...(ref !== undefined ? { ref } : {}),
            ...(params !== undefined ? { params } : {}),
          });
        },
      });
    }
  }

  for (const action of manifest.actions ?? []) {
    const schema = compileJsonSchema(action.paramsSchema, `action "${action.name}"`);
    tools.push({
      ...describeActionTool(action, `Execute "${action.name}"`),
      name: action.name,
      inputSchema: action.paramsSchema,
      async execute(params) {
        if (!schema.safeParse(params).success) {
          throw new TalvyError("INVALID_INPUT", `Invalid parameters for "${action.name}"`);
        }
        return act({ action: action.name, params });
      },
    });
  }

  return tools.map((tool) => answerErrors(tool, signal));
}

/** @internal */
export async function registerWebMcpClientActionTools(options: {
  readonly actions: readonly AnyClientActionDefinition[];
  readonly registry: ClientActionRegistry;
  readonly modelContext: BrowserModelContext;
  readonly signal?: AbortSignal;
}): Promise<TalvyWebMcpRegistration> {
  const { actions, registry, modelContext } = options;
  const activeNamesMap = getActiveNamesMap();
  const active = activeNamesMap.get(modelContext) ?? new Set<string>();
  activeNamesMap.set(modelContext, active);
  const compState = getOrCreateCompositionState(modelContext);
  const provideGroupToken = Symbol("webmcp-client-actions");
  const reserved = new Set<string>();
  const names: string[] = [];
  const registration = new AbortController();
  let acquiredDataset = false;

  const dispose = (): void => {
    if (!registration.signal.aborted) {
      options.signal?.removeEventListener("abort", dispose);
      registration.abort();
      for (const name of reserved) {
        active.delete(name);
      }
      unmarkRegistryActionsMounted(modelContext, registry, [...reserved]);
      removeTools(modelContext, names, provideGroupToken);
      if (acquiredDataset) {
        acquiredDataset = false;
        releaseWebMcpDataset(compState);
      }
    }
  };

  if (options.signal?.aborted === true) {
    dispose();
  } else {
    options.signal?.addEventListener("abort", dispose, { once: true });
  }

  try {
    registration.signal.throwIfAborted();
    const tools: WebMcpToolDefinition[] = actions.map((action) =>
      answerErrors(
        {
          name: action.name,
          description: action.description,
          inputSchema: structuredClone(action.paramsSchema) as Readonly<Record<string, unknown>>,
          annotations: {
            readOnlyHint: action.readOnly,
            destructiveHint: action.destructive,
          },
          async execute(input) {
            const data = await registry.execute(action.name, input);
            return {
              result: {
                status: "executed",
                done: true,
                receiptId: createClientReceiptId(),
                entity: STANDALONE_ENTITY,
                action: action.name,
                ids: [],
                data,
              },
            };
          },
        },
        registration.signal,
      ),
    );

    for (const { name } of tools) {
      if (active.has(name)) {
        throw new TalvyError("INVALID_INPUT", `Duplicate tool "${name}"`);
      }
      active.add(name);
      reserved.add(name);
    }
    markRegistryActionsMounted(modelContext, registry, [...reserved]);
    await addTools(modelContext, tools, names, registration.signal, provideGroupToken);
    registration.signal.throwIfAborted();
    if (names.length > 0) {
      acquireWebMcpDataset(compState);
      acquiredDataset = true;
    }
    return { supported: true, registeredTools: [...names], dispose };
  } catch (error) {
    const wasCancelled = registration.signal.aborted;
    names.reverse();
    dispose();
    if (wasCancelled) {
      return { supported: true, registeredTools: [], dispose };
    }
    throw error;
  }
}

export async function registerTalvyWebMcp(
  options: RegisterTalvyWebMcpOptions = {},
): Promise<TalvyWebMcpRegistration> {
  const humanQueryParam = options.humanQueryParam ?? DEFAULT_HUMAN_QUERY_PARAM;
  if (isHumanUiOverride(humanQueryParam)) {
    return {
      supported: false,
      registeredTools: [],
      dispose() {},
    };
  }

  const modelContext = getModelContext(options.modelContext);
  if (modelContext === null) {
    return {
      supported: false,
      registeredTools: [],
      dispose() {},
    };
  }

  const mode: WebMcpRegistrationMode = options.mode ?? "entity";
  const activeNamesMap = getActiveNamesMap();
  const active = activeNamesMap.get(modelContext) ?? new Set<string>();
  activeNamesMap.set(modelContext, active);
  const compState = getOrCreateCompositionState(modelContext);
  const provideGroupToken = Symbol("webmcp-registration");
  const reserved = new Set<string>();
  const names: string[] = [];
  const registration = new AbortController();
  let acquiredDataset = false;
  let ownedCompactSlice: CompactQuerySlice | null = null;
  let registeredQueryTool = false;

  const dispose = (): void => {
    if (!registration.signal.aborted) {
      options.signal?.removeEventListener("abort", dispose);
      registration.abort();
      for (const name of reserved) active.delete(name);
      removeTools(modelContext, names, provideGroupToken);
      if (ownedCompactSlice !== null) {
        const slice = ownedCompactSlice;
        ownedCompactSlice = null;
        if (slice.kind === "backend" && compState.compactBackend === slice) {
          compState.compactBackend = null;
        } else if (slice.kind === "static" && compState.compactStatic === slice) {
          compState.compactStatic = null;
        }
        void syncSharedCompactQueryTool(modelContext, compState, active).catch(() => undefined);
      }
      if (acquiredDataset) {
        acquiredDataset = false;
        releaseWebMcpDataset(compState);
      }
    }
  };

  if (options.signal?.aborted === true) {
    dispose();
  } else {
    options.signal?.addEventListener("abort", dispose, { once: true });
  }

  try {
    registration.signal.throwIfAborted();
    const clientInternals =
      options.client !== undefined ? getTalvyClientInternals(options.client) : undefined;
    const effectiveHeaders = mergeHeaders(clientInternals?.headers, options.headers);
    const effectiveFetch = options.fetch ?? clientInternals?.fetch;
    const { manifest, source: manifestSource } = await resolveManifest(
      options,
      effectiveFetch,
      effectiveHeaders,
    );
    registration.signal.throwIfAborted();

    const fallbackBase = globalThis.location?.href ?? "https://talvy.invalid/";
    const resolveRpcEndpoint = (rawEndpoint: string, fromManifest: boolean): string => {
      const joined = joinUrl(options.baseUrl, rawEndpoint);
      const base = fromManifest && manifestSource !== null ? manifestSource : fallbackBase;
      const validated = validateRpcUrl(joined, base);
      if (fromManifest && manifestSource !== null) {
        return manifestSource.origin === "https://talvy.invalid"
          ? validated.pathname
          : validated.href;
      }
      return checkedUrl(joined);
    };

    let tools: readonly WebMcpToolDefinition[];
    let compactSliceCandidate: CompactQuerySlice | null = null;
    if (mode === "compact") {
      const useCustomClientTransport =
        options.fetch === undefined &&
        options.client !== undefined &&
        (clientInternals === undefined || clientInternals.transport !== undefined);

      const useStaticTransport =
        options.client === undefined &&
        options.endpoint === undefined &&
        isStaticDiscoveryManifest(manifest);

      let rpcEndpoint: string;
      let executor: CompactTransportExecutor;

      if (useCustomClientTransport && options.client !== undefined) {
        const delegatedClient = options.client;
        rpcEndpoint =
          options.endpoint !== undefined
            ? resolveRpcEndpoint(options.endpoint, false)
            : delegatedClient.endpoint;
        const compactReqOptions: TalvyRequestOptions = {
          headers: {
            ...effectiveHeaders,
            [TALVY_SOURCE_HEADER]: TALVY_WEBMCP_SOURCE,
          },
        };
        executor = {
          async query(data) {
            if (typeof data["entity"] !== "string") {
              throw new TalvyError(
                "INVALID_INPUT",
                "Batch queries are not supported by custom client transports",
              );
            }
            const { entity, ...params } = data;
            const result = await delegatedClient.query(entity, params, compactReqOptions);
            registration.signal.throwIfAborted();
            return result;
          },
          async act(data) {
            const response = await delegatedClient.act(data, compactReqOptions);
            registration.signal.throwIfAborted();
            return response;
          },
          async check() {
            throw new TalvyError(
              "INVALID_INPUT",
              "Confirmation status polling requires HTTP fetch transport",
            );
          },
        };
      } else {
        const baseFetchFn = effectiveFetch ?? globalThis.fetch;
        if (typeof baseFetchFn !== "function") {
          throw new TalvyError(
            "INTERNAL_ERROR",
            "Global fetch is unavailable; pass fetch to registerTalvyWebMcp in compact mode",
          );
        }

        let fetchFn = baseFetchFn;
        if (useStaticTransport) {
          const rawIndex = manifest.endpoints.index;
          if (rawIndex === undefined) {
            throw new TalvyError("INVALID_INPUT", "Static discovery manifest is missing endpoints.index");
          }
          const resolvedIndex =
            options.baseUrl !== undefined
              ? resolveStaticUrl(rawIndex, options.baseUrl)
              : manifestSource !== null
                ? validateRpcUrl(rawIndex, manifestSource)
                : resolveStaticUrl(rawIndex);
          fetchFn = createStaticTalvyFetch({
            indexUrl: resolvedIndex.href,
            ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
            fetch: baseFetchFn,
            ...(effectiveHeaders !== undefined ? { headers: effectiveHeaders } : {}),
          });
          rpcEndpoint = `${resolvedIndex.origin}${STATIC_TALVY_RPC_PREFIX}`;
        } else if (options.endpoint !== undefined) {
          rpcEndpoint = resolveRpcEndpoint(options.endpoint, false);
        } else if (options.client !== undefined) {
          validateRpcUrl(options.client.endpoint, fallbackBase);
          rpcEndpoint = checkedUrl(options.client.endpoint);
        } else {
          const rawEndpoint = manifest.endpoints.rpc;
          if (rawEndpoint === undefined) {
            throw new TalvyError("INVALID_INPUT", "Discovery manifest is missing an RPC endpoint");
          }
          rpcEndpoint = resolveRpcEndpoint(rawEndpoint, true);
        }

        const normalizedRpc = rpcEndpoint.replace(/\/+$/, "");
        executor = {
          query: (data) =>
            postCompactEndpoint(
              `${normalizedRpc}/${TALVY_ROUTES.query}`,
              data,
              fetchFn,
              effectiveHeaders,
              registration.signal,
            ),
          async act(data) {
            const payload = await postCompactEndpoint(
              `${normalizedRpc}/${TALVY_ROUTES.action}`,
              { ...data },
              fetchFn,
              effectiveHeaders,
              registration.signal,
            );
            return talvyActionResponseSchema.parse(payload);
          },
          check: (data) =>
            postCompactEndpoint(
              `${normalizedRpc}/${TALVY_ROUTES.confirmations}`,
              data,
              fetchFn,
              effectiveHeaders,
              registration.signal,
            ),
        };
      }

      const builtCompactTools = buildCompactToolsForManifest(
        manifest,
        rpcEndpoint,
        executor,
        registration.signal,
        options.onConfirmationRequired,
        options.approvalUrl,
      );
      if (manifest.entities.length > 0) {
        const sliceKind: "backend" | "static" = isStaticDiscoveryManifest(manifest)
          ? "static"
          : "backend";
        if (
          (sliceKind === "backend" && compState.compactBackend !== null) ||
          (sliceKind === "static" && compState.compactStatic !== null)
        ) {
          throw new TalvyError("INVALID_INPUT", 'Duplicate tool "talvy_query"');
        }
        compactSliceCandidate = {
          kind: sliceKind,
          manifest,
          executor,
          signal: registration.signal,
        };
        tools = builtCompactTools.filter((tool) => tool.name !== "talvy_query");
      } else {
        tools = builtCompactTools;
      }
    } else {
      if (isStaticDiscoveryManifest(manifest) || manifest.endpoints.rpc === undefined) {
        throw new TalvyError("INVALID_INPUT", 'Static manifests require WebMCP mode "compact"');
      }
      if (manifest.transport === "client") {
        const hasClientFetchOrTransport =
          options.fetch !== undefined ||
          (options.client !== undefined &&
            (clientInternals === undefined ||
              clientInternals.fetch !== undefined ||
              clientInternals.transport !== undefined));
        if (!hasClientFetchOrTransport) {
          throw new TalvyError(
            "INVALID_INPUT",
            'Client-action manifests require WebMCP mode "compact" or a client actions fetch',
          );
        }
      }
      const client =
        options.client ??
        createTalvyClient({
          endpoint:
            options.endpoint !== undefined
              ? resolveRpcEndpoint(options.endpoint, false)
              : resolveRpcEndpoint(manifest.endpoints.rpc, true),
          ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
          headers: {
            ...options.headers,
            [TALVY_SOURCE_HEADER]: TALVY_WEBMCP_SOURCE,
          },
        });
      tools = buildToolsForManifest(
        manifest,
        client,
        registration.signal,
        options.onConfirmationRequired,
      );
    }

    for (const { name } of tools) {
      if (active.has(name)) throw new TalvyError("INVALID_INPUT", `Duplicate tool "${name}"`);
      active.add(name);
      reserved.add(name);
    }

    if (compactSliceCandidate !== null) {
      if (compactSliceCandidate.kind === "backend") {
        compState.compactBackend = compactSliceCandidate;
      } else {
        compState.compactStatic = compactSliceCandidate;
      }
      ownedCompactSlice = compactSliceCandidate;
      registeredQueryTool = await syncSharedCompactQueryTool(
        modelContext,
        compState,
        active,
        registration.signal,
      );
    }

    await addTools(modelContext, tools, names, registration.signal, provideGroupToken);
    registration.signal.throwIfAborted();
    const registeredTools = registeredQueryTool ? ["talvy_query", ...names] : [...names];
    if (registeredTools.length > 0) {
      acquireWebMcpDataset(compState);
      acquiredDataset = true;
    }
    return { supported: true, registeredTools, dispose };
  } catch (error) {
    const wasCancelled = registration.signal.aborted;
    names.reverse();
    dispose();
    if (wasCancelled) {
      return { supported: true, registeredTools: [], dispose };
    }
    throw error;
  }
}
