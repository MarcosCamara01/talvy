import { TalvyError } from "@talvy/core/client";
import {
  registerTalvyAgentSurface,
  type TalvyAgentSurfaceMode,
  type TalvyAgentSurfaceRegistration,
  type TalvyAgentSurfaceState,
} from "./agent-surface.js";
import {
  CLIENT_TALVY_RPC_PREFIX,
  createClientActionDiscoveryManifest,
  createClientActionRegistry,
  createClientActionsFetch,
  defineClientAction,
  deleteRegistrySurfaceHost,
  getDefaultClientActionRegistry,
  getRegistrySurfaceHost,
  setRegistrySurfaceHost,
  validateClientActionDefinition,
  type AnyClientActionDefinition,
  type ClientActionDefinition,
  type ClientActionMetadata,
  type ClientActionRegistry,
  type CreateClientActionDiscoveryManifestOptions,
  type CreateClientActionsFetchOptions,
  type DefineClientActionConfig,
  type RegistrySurfaceHost,
} from "./client-action-core.js";
import {
  getModelContext,
  registerWebMcpClientActionTools,
  type BrowserModelContext,
  type TalvyWebMcpRegistration,
} from "./webmcp.js";

export {
  CLIENT_TALVY_RPC_PREFIX,
  createClientActionDiscoveryManifest,
  createClientActionRegistry,
  createClientActionsFetch,
  defineClientAction,
  getDefaultClientActionRegistry,
  type AnyClientActionDefinition,
  type ClientActionDefinition,
  type ClientActionMetadata,
  type ClientActionRegistry,
  type CreateClientActionDiscoveryManifestOptions,
  type CreateClientActionsFetchOptions,
  type DefineClientActionConfig,
};

const DEFAULT_HUMAN_QUERY_PARAM = "talvy_ui";
const DEFAULT_GLOBAL_NAME = "talvy";

export interface RegisterClientActionOptions {
  readonly registry?: ClientActionRegistry;
  readonly name?: string;
  readonly description?: string;
  readonly mode?: TalvyAgentSurfaceMode;
  readonly title?: string;
  readonly globalName?: string;
  readonly humanQueryParam?: string;
  readonly target?: HTMLElement | null;
  readonly modelContext?: BrowserModelContext | null;
  readonly detectAutomatedBrowser?: () => boolean;
  readonly signal?: AbortSignal;
}

export interface RegisterClientActionsConfig extends RegisterClientActionOptions {
  readonly actions: readonly AnyClientActionDefinition[];
}

export type ClientActionsRegistration =
  | {
      readonly kind: "inactive";
      readonly reason: "not-webdriver" | "human-override" | "disposed";
      readonly registeredActions: readonly string[];
      dispose(): void;
    }
  | {
      readonly kind: "webmcp";
      readonly registration: TalvyWebMcpRegistration;
      readonly registeredActions: readonly string[];
      dispose(): void;
    }
  | {
      readonly kind: "agent-surface";
      readonly registration: TalvyAgentSurfaceRegistration;
      readonly registeredActions: readonly string[];
      dispose(): void;
    };

function defaultWebdriverCheck(): boolean {
  return (
    typeof globalThis.navigator === "object" &&
    globalThis.navigator !== null &&
    globalThis.navigator.webdriver === true
  );
}

function hasHumanOverride(paramName: string): boolean {
  const search = globalThis.location?.search;
  if (typeof search !== "string" || search === "") {
    return false;
  }
  try {
    return new URLSearchParams(search).getAll(paramName).includes("human");
  } catch {
    return false;
  }
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function createDelegatedSurfaceHandle(
  getCurrent: () => TalvyAgentSurfaceRegistration | null,
): TalvyAgentSurfaceRegistration {
  const disposedState: TalvyAgentSurfaceState = Object.freeze({
    kind: "inactive",
    reason: "disposed",
  });
  return {
    get state() {
      return getCurrent()?.state ?? disposedState;
    },
    get api() {
      return getCurrent()?.api ?? null;
    },
    switchToStandardUi() {
      getCurrent()?.switchToStandardUi();
    },
    dispose() {
      getCurrent()?.dispose();
    },
  };
}

function createInactiveClientActionsRegistration(
  reason: "not-webdriver" | "human-override" | "disposed",
): ClientActionsRegistration {
  return {
    kind: "inactive",
    reason,
    registeredActions: [],
    dispose() {},
  };
}

function unregisterNames(registry: ClientActionRegistry, names: readonly string[]): void {
  for (let i = names.length - 1; i >= 0; i -= 1) {
    const name = names[i];
    if (name !== undefined) {
      registry.unregister(name);
    }
  }
}

function registerBatchInRegistry(
  registry: ClientActionRegistry,
  actions: readonly AnyClientActionDefinition[],
): readonly string[] {
  const added: string[] = [];
  try {
    for (const action of actions) {
      registry.register(action);
      added.push(action.name);
    }
  } catch (error) {
    unregisterNames(registry, added);
    throw error;
  }
  return added;
}

export async function registerClientActions(
  actionsOrConfig: readonly AnyClientActionDefinition[] | RegisterClientActionsConfig,
  maybeOptions?: RegisterClientActionOptions,
): Promise<ClientActionsRegistration> {
  let actions: readonly AnyClientActionDefinition[];
  let options: RegisterClientActionOptions;

  if (Array.isArray(actionsOrConfig)) {
    actions = actionsOrConfig;
    options = maybeOptions ?? {};
  } else if (
    typeof actionsOrConfig === "object" &&
    actionsOrConfig !== null &&
    Array.isArray((actionsOrConfig as RegisterClientActionsConfig).actions)
  ) {
    const { actions: configActions, ...rest } = actionsOrConfig as RegisterClientActionsConfig;
    actions = configActions;
    options = { ...rest, ...maybeOptions };
  } else {
    throw new TalvyError(
      "INVALID_INPUT",
      "registerClientActions requires an array of actions or a config object with actions",
    );
  }

  if (isAborted(options.signal)) {
    return createInactiveClientActionsRegistration("disposed");
  }

  // Validate action definitions eagerly so developer errors surface even on human browsers.
  const validatedActions: AnyClientActionDefinition[] = actions.map(
    (action) => validateClientActionDefinition(action).definition,
  );

  const humanQueryParam = options.humanQueryParam ?? DEFAULT_HUMAN_QUERY_PARAM;
  if (hasHumanOverride(humanQueryParam)) {
    return createInactiveClientActionsRegistration("human-override");
  }

  const modelContext = getModelContext(options.modelContext);
  if (modelContext !== null) {
    const registry = options.registry ?? getDefaultClientActionRegistry();
    const addedNames = registerBatchInRegistry(registry, validatedActions);
    let disposed = false;

    try {
      const registration = await registerWebMcpClientActionTools({
        actions: validatedActions,
        registry,
        modelContext,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });

      const dispose = (): void => {
        if (disposed) return;
        disposed = true;
        options.signal?.removeEventListener("abort", dispose);
        registration.dispose();
        unregisterNames(registry, addedNames);
      };

      if (isAborted(options.signal)) {
        dispose();
        return createInactiveClientActionsRegistration("disposed");
      }

      options.signal?.addEventListener("abort", dispose, { once: true });

      return {
        kind: "webmcp",
        registration,
        registeredActions: addedNames,
        dispose,
      };
    } catch (error) {
      unregisterNames(registry, addedNames);
      throw error;
    }
  }

  const isAutomated = (options.detectAutomatedBrowser ?? defaultWebdriverCheck)();
  if (!isAutomated) {
    return createInactiveClientActionsRegistration("not-webdriver");
  }

  const registry = options.registry ?? getDefaultClientActionRegistry();
  const globalName = options.globalName ?? DEFAULT_GLOBAL_NAME;
  const addedNames = registerBatchInRegistry(registry, validatedActions);
  const token = Symbol("client-action-registration");

  let hostEntry = getRegistrySurfaceHost<TalvyAgentSurfaceRegistration>(registry, globalName);
  let createdStandaloneHost = false;

  if (hostEntry === undefined) {
    createdStandaloneHost = true;
    const hostController = new AbortController();
    let resolvedRegistration: TalvyAgentSurfaceRegistration | null = null;
    let entryRef: RegistrySurfaceHost<TalvyAgentSurfaceRegistration> | null = null;

    const buildManifest = () => {
      const name = entryRef !== null ? entryRef.name : options.name;
      const description = entryRef !== null ? entryRef.description : options.description;
      return createClientActionDiscoveryManifest(registry, {
        ...(name !== undefined ? { name } : {}),
        ...(description !== undefined ? { description } : {}),
        rpcPrefix: CLIENT_TALVY_RPC_PREFIX,
      });
    };

    const surfacePromise = registerTalvyAgentSurface({
      mode: options.mode ?? "surface",
      manifest: buildManifest(),
      getManifest: buildManifest,
      subscribeManifest: (listener) => registry.subscribe(listener),
      endpoint: CLIENT_TALVY_RPC_PREFIX,
      fetch: createClientActionsFetch({
        registry,
        rpcPrefix: CLIENT_TALVY_RPC_PREFIX,
      }),
      ...(options.title !== undefined ? { title: options.title } : {}),
      globalName,
      humanQueryParam,
      skipWhenWebMcpSupported: false,
      ...(options.target !== undefined ? { target: options.target } : {}),
      ...(options.detectAutomatedBrowser !== undefined
        ? { detectAutomatedBrowser: options.detectAutomatedBrowser }
        : {}),
      signal: hostController.signal,
    }).then((reg) => {
      resolvedRegistration = reg;
      if (hostController.signal.aborted) {
        reg.dispose();
        if (entryRef !== null && entryRef.currentRegistration === reg) {
          entryRef.currentRegistration = null;
        }
      } else if (entryRef !== null) {
        entryRef.currentRegistration = reg;
      }
      return reg;
    });

    const entry: RegistrySurfaceHost<TalvyAgentSurfaceRegistration> = {
      kind: "client-standalone",
      activeTokens: new Set<symbol>([token]),
      currentRegistration: null,
      handle: createDelegatedSurfaceHandle(() => entry.currentRegistration),
      ...(options.name !== undefined ? { name: options.name } : {}),
      ...(options.description !== undefined ? { description: options.description } : {}),
      surfacePromise,
      disposeSurface(): void {
        hostController.abort();
        const current = resolvedRegistration;
        resolvedRegistration = null;
        if (entry.currentRegistration === current) {
          entry.currentRegistration = null;
        }
        current?.dispose();
      },
    };
    entryRef = entry;

    setRegistrySurfaceHost(registry, globalName, entry);
    hostEntry = entry;
  } else {
    hostEntry.activeTokens.add(token);
    if (hostEntry.kind === "client-standalone") {
      if (hostEntry.name === undefined && options.name !== undefined) {
        hostEntry.name = options.name;
      }
      if (hostEntry.description === undefined && options.description !== undefined) {
        hostEntry.description = options.description;
      }
    }
  }

  let disposed = false;
  const currentHostEntry = hostEntry;

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    options.signal?.removeEventListener("abort", dispose);
    unregisterNames(registry, addedNames);
    currentHostEntry.activeTokens.delete(token);
    if (
      currentHostEntry.kind === "client-standalone" &&
      currentHostEntry.activeTokens.size === 0 &&
      getRegistrySurfaceHost(registry, globalName) === currentHostEntry
    ) {
      deleteRegistrySurfaceHost(registry, globalName, currentHostEntry);
      currentHostEntry.disposeSurface();
    }
  };

  if (isAborted(options.signal)) {
    dispose();
    return createInactiveClientActionsRegistration("disposed");
  }
  options.signal?.addEventListener("abort", dispose, { once: true });

  try {
    let awaitedPromise = currentHostEntry.surfacePromise;
    let surfaceReg = await awaitedPromise;
    while (currentHostEntry.surfacePromise !== awaitedPromise) {
      awaitedPromise = currentHostEntry.surfacePromise;
      surfaceReg = await awaitedPromise;
    }
    if (disposed || isAborted(options.signal)) {
      dispose();
      return createInactiveClientActionsRegistration("disposed");
    }
    if (surfaceReg.state.kind === "inactive") {
      const reason = surfaceReg.state.reason;
      dispose();
      return createInactiveClientActionsRegistration(
        reason === "human-override" || reason === "not-webdriver" ? reason : "disposed",
      );
    }
    return {
      kind: "agent-surface",
      registration: currentHostEntry.handle,
      registeredActions: addedNames,
      dispose,
    };
  } catch (error) {
    dispose();
    if (createdStandaloneHost && currentHostEntry.activeTokens.size === 0) {
      deleteRegistrySurfaceHost(registry, globalName, currentHostEntry);
    }
    throw error;
  }
}

export async function registerClientAction(
  action: AnyClientActionDefinition,
  options: RegisterClientActionOptions = {},
): Promise<ClientActionsRegistration> {
  return registerClientActions([action], options);
}
