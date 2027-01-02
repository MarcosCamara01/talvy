import {
  STANDALONE_ENTITY,
  TalvyError,
  TalvyPostCommitError,
  isTalvyError,
  type TalvyActionResponse,
  type TalvyDiscoveryManifest,
} from "@talvy/core/client";
import {
  getDocumentSurfaceDataset,
  isJsonSafe,
  setDocumentSurfaceDataset,
} from "./browser-utils.js";
import {
  createClientReceiptId,
  markRegistryActionsMounted,
  unmarkRegistryActionsMounted,
  type AnyClientActionDefinition,
  type ClientActionRegistry,
} from "./client-action-core.js";
import type { TalvyActionInput } from "./rpc.js";
import type {
  BrowserModelContext,
  TalvyWebMcpRegistration,
  WebMcpToolDefinition,
} from "./webmcp.js";

export interface CompactTransportExecutor {
  readonly query: (data: Readonly<Record<string, unknown>>) => Promise<unknown>;
  readonly act: (data: TalvyActionInput) => Promise<TalvyActionResponse>;
  readonly check: (data: { readonly confirmationId: string }) => Promise<unknown>;
}

export interface CompactQuerySlice {
  readonly kind: "backend" | "static";
  readonly manifest: TalvyDiscoveryManifest;
  readonly executor: CompactTransportExecutor;
  readonly signal: AbortSignal;
}

export interface WebMcpCompositionState {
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

const WEBMCP_ACTIVE_NAMES_KEY = Symbol.for("talvy.webMcpActiveNames.v1");
const WEBMCP_HOSTS_KEY = Symbol.for("talvy.webMcpHost.v1");

export function getActiveNamesMap(): WeakMap<BrowserModelContext, Set<string>> {
  const existing: unknown = Reflect.get(globalThis, WEBMCP_ACTIVE_NAMES_KEY);
  if (existing instanceof WeakMap) {
    return existing as WeakMap<BrowserModelContext, Set<string>>;
  }
  const created = new WeakMap<BrowserModelContext, Set<string>>();
  Reflect.set(globalThis, WEBMCP_ACTIVE_NAMES_KEY, created);
  return created;
}

export function getCompositionHostsMap(): WeakMap<BrowserModelContext, WebMcpCompositionState> {
  const existing: unknown = Reflect.get(globalThis, WEBMCP_HOSTS_KEY);
  if (existing instanceof WeakMap) {
    return existing as WeakMap<BrowserModelContext, WebMcpCompositionState>;
  }
  const created = new WeakMap<BrowserModelContext, WebMcpCompositionState>();
  Reflect.set(globalThis, WEBMCP_HOSTS_KEY, created);
  return created;
}

export function getOrCreateCompositionState(
  modelContext: BrowserModelContext,
): WebMcpCompositionState {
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

export function acquireWebMcpDataset(state: WebMcpCompositionState): void {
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

export function releaseWebMcpDataset(state: WebMcpCompositionState): void {
  state.activeRegistrations = Math.max(0, state.activeRegistrations - 1);
  if (state.activeRegistrations === 0 && state.ownsDataset) {
    state.ownsDataset = false;
    if (getDocumentSurfaceDataset() === "webmcp") {
      setDocumentSurfaceDataset(state.previousDataset);
    }
  }
}

export function flushProvideContextTools(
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

export async function addTools(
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

export function removeTools(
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

/** Browsers report a tool that throws as failed and drop the reason, so an agent could not correct its call. */
export function answerErrors(tool: WebMcpToolDefinition, signal: AbortSignal): WebMcpToolDefinition {
  return {
    ...tool,
    async execute(input) {
      try {
        if (signal.aborted) throw new TalvyError("FORBIDDEN", "Tool registration ended");
        if (!input || typeof input !== "object" || Array.isArray(input) || !isJsonSafe(input)) {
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
