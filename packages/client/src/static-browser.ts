import {
  TALVY_ROUTES,
  isTalvyError,
  talvyDiscoveryManifestSchema,
  type TalvyDiscoveryManifest,
} from "@talvy/core/client";
import {
  registerTalvyAgentSurface,
  type TalvyAgentSurfaceMode,
  type TalvyAgentSurfaceRegistration,
  type TalvyAgentSurfaceState,
} from "./agent-surface.js";
import {
  createClientActionDiscoveryManifest,
  deleteRegistrySurfaceHost,
  getDefaultClientActionRegistry,
  getMountedRegistryActionNames,
  getRegistrySurfaceHost,
  markRegistryActionsMounted,
  setRegistrySurfaceHost,
  unmarkRegistryActionsMounted,
  validateClientActionDefinition,
  type AnyClientActionDefinition,
  type ClientActionRegistry,
  type RegistrySurfaceHost,
} from "./client-action-core.js";
import { checkedUrl } from "./input.js";
import {
  STATIC_TALVY_RPC_PREFIX,
  createStaticTalvyFetch,
  isStaticDiscoveryManifest,
  resolveStaticUrl,
  type CreateStaticTalvyFetchOptions,
} from "./static-fetch.js";
import {
  getModelContext,
  registerTalvyWebMcp,
  type BrowserModelContext,
  type TalvyWebMcpRegistration,
} from "./webmcp.js";

export {
  STATIC_TALVY_RPC_PREFIX,
  createStaticTalvyFetch,
  type CreateStaticTalvyFetchOptions,
};

const DEFAULT_HUMAN_QUERY_PARAM = "talvy_ui";
const DEFAULT_MANIFEST_URL = "/.well-known/talvy.json";
const DEFAULT_GLOBAL_NAME = "talvy";

export interface RegisterStaticTalvyBrowserOptions {
  readonly baseUrl?: string;
  readonly manifestUrl?: string;
  readonly indexUrl?: string;
  readonly actions?: readonly AnyClientActionDefinition[];
  readonly clientActions?: ClientActionRegistry;
  readonly mode?: TalvyAgentSurfaceMode;
  readonly title?: string;
  readonly globalName?: string;
  readonly humanQueryParam?: string;
  readonly target?: HTMLElement | null;
  readonly fetch?: typeof globalThis.fetch;
  readonly headers?: Readonly<Record<string, string>>;
  readonly modelContext?: BrowserModelContext | null;
  readonly detectAutomatedBrowser?: () => boolean;
  readonly signal?: AbortSignal;
}

export type StaticTalvyBrowserRegistration =
  | {
      readonly kind: "inactive";
      readonly reason: "not-webdriver" | "human-override" | "unauthenticated" | "disposed";
      dispose(): void;
    }
  | {
      readonly kind: "webmcp";
      readonly registration: TalvyWebMcpRegistration;
      dispose(): void;
    }
  | {
      readonly kind: "agent-surface";
      readonly registration: TalvyAgentSurfaceRegistration;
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

function createInactiveStaticRegistration(
  reason: "not-webdriver" | "human-override" | "unauthenticated" | "disposed",
): StaticTalvyBrowserRegistration {
  return {
    kind: "inactive",
    reason,
    dispose() {},
  };
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function joinUrl(baseUrl: string | undefined, path: string): string {
  if (baseUrl === undefined || baseUrl.trim() === "" || /^https?:\/\//i.test(path)) {
    return path;
  }
  const trimmedBase = baseUrl.replace(/\/+$/, "");
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  return `${trimmedBase}${normalizedPath}`;
}

function unregisterNames(registry: ClientActionRegistry, names: readonly string[]): void {
  for (let i = names.length - 1; i >= 0; i -= 1) {
    const name = names[i];
    if (name !== undefined) {
      registry.unregister(name);
    }
  }
}

function registerInlineActions(
  registry: ClientActionRegistry,
  actions: readonly AnyClientActionDefinition[] | undefined,
): readonly string[] {
  if (actions === undefined || actions.length === 0) {
    return [];
  }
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

function mergeStaticManifestWithRegistry(
  staticManifest: TalvyDiscoveryManifest,
  registry: ClientActionRegistry,
): TalvyDiscoveryManifest {
  const clientActions = registry.toDiscoveryActions();
  if (clientActions.length === 0) {
    return staticManifest;
  }
  return {
    ...staticManifest,
    actions: [...(staticManifest.actions ?? []), ...clientActions],
  };
}

async function fetchStaticManifestFailClosed(
  options: RegisterStaticTalvyBrowserOptions,
): Promise<
  | {
      readonly ok: true;
      readonly manifest: TalvyDiscoveryManifest;
      readonly indexUrl: URL;
    }
  | { readonly ok: false; readonly reason: "unauthenticated" | "disposed" }
> {
  if (isAborted(options.signal)) {
    return { ok: false, reason: "disposed" };
  }
  const fetchFn = options.fetch ?? globalThis.fetch;
  if (typeof fetchFn !== "function") {
    return { ok: false, reason: "unauthenticated" };
  }

  try {
    const hasExplicitBaseUrl =
      options.baseUrl !== undefined && options.baseUrl.trim() !== "";
    const pageBase = globalThis.location?.href ?? "https://talvy.invalid/";
    const pageOrigin = new URL(pageBase).origin;
    const explicitBaseOrigin = hasExplicitBaseUrl
      ? new URL(checkedUrl(options.baseUrl!), pageBase).origin
      : null;

    const manifestPath = checkedUrl(
      joinUrl(options.baseUrl, options.manifestUrl ?? DEFAULT_MANIFEST_URL),
    );
    const source = new URL(manifestPath, pageBase);
    if (
      source.username !== "" ||
      source.password !== "" ||
      !["http:", "https:"].includes(source.protocol)
    ) {
      return { ok: false, reason: "unauthenticated" };
    }
    if (!hasExplicitBaseUrl && source.origin !== pageOrigin) {
      return { ok: false, reason: "unauthenticated" };
    }
    if (explicitBaseOrigin !== null && source.origin !== explicitBaseOrigin) {
      return { ok: false, reason: "unauthenticated" };
    }

    const response = await fetchFn(source.href, {
      method: "GET",
      credentials: "same-origin",
      redirect: "error",
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      headers: {
        Accept: "application/json",
        ...options.headers,
      },
    });
    if (isAborted(options.signal)) {
      return { ok: false, reason: "disposed" };
    }
    if (typeof response.url === "string" && response.url !== "") {
      const responseOrigin = new URL(response.url, source.href).origin;
      if (responseOrigin !== source.origin) {
        return { ok: false, reason: "unauthenticated" };
      }
    }
    if (!response.ok) {
      return { ok: false, reason: "unauthenticated" };
    }

    const payload: unknown = await response.json();
    if (isAborted(options.signal)) {
      return { ok: false, reason: "disposed" };
    }
    const parsed = talvyDiscoveryManifestSchema.safeParse(payload);
    if (!parsed.success || !isStaticDiscoveryManifest(parsed.data)) {
      return { ok: false, reason: "unauthenticated" };
    }

    if (options.indexUrl !== undefined) {
      const indexUrl = resolveStaticUrl(options.indexUrl, options.baseUrl);
      const allowedByExplicitBase =
        explicitBaseOrigin !== null && indexUrl.origin === explicitBaseOrigin;
      if (indexUrl.origin !== source.origin && !allowedByExplicitBase) {
        return { ok: false, reason: "unauthenticated" };
      }
      return { ok: true, manifest: parsed.data, indexUrl };
    }

    const rawIndex = parsed.data.endpoints.index;
    if (rawIndex === undefined) {
      return { ok: false, reason: "unauthenticated" };
    }
    const indexUrl = resolveStaticUrl(rawIndex, options.baseUrl);
    if (indexUrl.origin !== source.origin) {
      return { ok: false, reason: "unauthenticated" };
    }
    return { ok: true, manifest: parsed.data, indexUrl };
  } catch {
    return { ok: false, reason: isAborted(options.signal) ? "disposed" : "unauthenticated" };
  }
}

export async function registerStaticTalvyBrowser(
  options: RegisterStaticTalvyBrowserOptions = {},
): Promise<StaticTalvyBrowserRegistration> {
  if (isAborted(options.signal)) {
    return createInactiveStaticRegistration("disposed");
  }

  // Validate inline action definitions eagerly even on human browsers.
  if (options.actions !== undefined) {
    for (const action of options.actions) {
      validateClientActionDefinition(action);
    }
  }

  const humanQueryParam = options.humanQueryParam ?? DEFAULT_HUMAN_QUERY_PARAM;
  if (hasHumanOverride(humanQueryParam)) {
    return createInactiveStaticRegistration("human-override");
  }

  const modelContext = getModelContext(options.modelContext);
  if (modelContext !== null) {
    const registry = options.clientActions ?? getDefaultClientActionRegistry();
    const inlineActionNames = registerInlineActions(registry, options.actions);
    const mounted = getMountedRegistryActionNames(modelContext, registry);
    const unmountedActions = registry
      .toDiscoveryActions()
      .filter((action) => !mounted.has(action.name));
    const unmountedNames = unmountedActions.map((action) => action.name);
    // Reserve unmounted action names before awaiting so concurrent callers do not double-register.
    markRegistryActionsMounted(modelContext, registry, unmountedNames);

    const rollback = (): void => {
      unmarkRegistryActionsMounted(modelContext, registry, unmountedNames);
      unregisterNames(registry, inlineActionNames);
    };

    try {
      const resolved = await fetchStaticManifestFailClosed(options);
      if (!resolved.ok) {
        rollback();
        return createInactiveStaticRegistration(resolved.reason);
      }

      const mergedManifest: TalvyDiscoveryManifest =
        unmountedActions.length > 0
          ? {
              ...resolved.manifest,
              actions: [...(resolved.manifest.actions ?? []), ...unmountedActions],
            }
          : resolved.manifest;

      const staticFetch = createStaticTalvyFetch({
        indexUrl: resolved.indexUrl.href,
        ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
        ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
        ...(options.headers !== undefined ? { headers: options.headers } : {}),
        clientActions: registry,
      });

      const registration = await registerTalvyWebMcp({
        mode: "compact",
        manifest: mergedManifest,
        endpoint: `${resolved.indexUrl.origin}${STATIC_TALVY_RPC_PREFIX}`,
        fetch: staticFetch,
        ...(options.headers !== undefined ? { headers: options.headers } : {}),
        modelContext,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });
      if (isAborted(options.signal)) {
        registration.dispose();
        rollback();
        return createInactiveStaticRegistration("disposed");
      }
      if (!registration.supported) {
        rollback();
        return createInactiveStaticRegistration("unauthenticated");
      }

      let disposed = false;
      const dispose = (): void => {
        if (disposed) return;
        disposed = true;
        options.signal?.removeEventListener("abort", dispose);
        registration.dispose();
        rollback();
      };
      options.signal?.addEventListener("abort", dispose, { once: true });

      return {
        kind: "webmcp",
        registration,
        dispose,
      };
    } catch (error) {
      rollback();
      if (isAborted(options.signal)) {
        return createInactiveStaticRegistration("disposed");
      }
      if (isTalvyError(error) && (error.code === "UNAUTHORIZED" || error.httpStatus === 401)) {
        return createInactiveStaticRegistration("unauthenticated");
      }
      throw error;
    }
  }

  const isAutomated = (options.detectAutomatedBrowser ?? defaultWebdriverCheck)();
  if (!isAutomated) {
    return createInactiveStaticRegistration("not-webdriver");
  }

  const registry = options.clientActions ?? getDefaultClientActionRegistry();
  const inlineActionNames = registerInlineActions(registry, options.actions);

  const resolved = await fetchStaticManifestFailClosed(options);
  if (!resolved.ok) {
    unregisterNames(registry, inlineActionNames);
    return createInactiveStaticRegistration(resolved.reason);
  }

  const globalName = options.globalName ?? DEFAULT_GLOBAL_NAME;
  const existingHost = getRegistrySurfaceHost<TalvyAgentSurfaceRegistration>(registry, globalName);
  const reusingStandaloneHost = existingHost?.kind === "client-standalone";
  if (reusingStandaloneHost) {
    try {
      await existingHost.surfacePromise;
    } catch {
      // Ignore failures from the superseded standalone surface.
    }
  }

  if (isAborted(options.signal)) {
    unregisterNames(registry, inlineActionNames);
    return createInactiveStaticRegistration("disposed");
  }
  if (hasHumanOverride(humanQueryParam)) {
    unregisterNames(registry, inlineActionNames);
    return createInactiveStaticRegistration("human-override");
  }

  if (reusingStandaloneHost) {
    existingHost.disposeSurface();
  }

  let staticDisposed = false;
  const extraManifestListeners = new Set<() => void>();
  const notifyExtraListeners = (): void => {
    for (const listener of [...extraManifestListeners]) {
      try {
        listener();
      } catch {
        // Listener failures must not disrupt manifest updates or disposal.
      }
    }
  };

  const baseStaticFetch = createStaticTalvyFetch({
    indexUrl: resolved.indexUrl.href,
    ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
    ...(options.headers !== undefined ? { headers: options.headers } : {}),
    clientActions: registry,
  });

  const staticQueryPath = `${STATIC_TALVY_RPC_PREFIX}/${TALVY_ROUTES.query}`;
  const staticFetch = ((
    input: Parameters<typeof globalThis.fetch>[0],
    init?: Parameters<typeof globalThis.fetch>[1],
  ): Promise<Response> => {
    if (staticDisposed) {
      const rawUrl =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const isRequest = typeof Request !== "undefined" && input instanceof Request;
      const method = (init?.method ?? (isRequest ? input.method : "GET")).toUpperCase();
      try {
        const parsedUrl = new URL(rawUrl, resolved.indexUrl.origin);
        if (
          method === "POST" &&
          parsedUrl.origin === resolved.indexUrl.origin &&
          parsedUrl.pathname === staticQueryPath
        ) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                error: {
                  code: "FORBIDDEN",
                  message: "Client-only Talvy pages do not expose queryable entities",
                },
              }),
              {
                status: 403,
                headers: { "Content-Type": "application/json" },
              },
            ),
          );
        }
      } catch {
        // Fall through to base static fetch.
      }
    }
    return baseStaticFetch(input, init);
  }) as typeof globalThis.fetch;

  const surfaceController = new AbortController();
  let resolvedSurfaceReg: TalvyAgentSurfaceRegistration | null = null;
  let hostEntryRef: RegistrySurfaceHost<TalvyAgentSurfaceRegistration> | null =
    reusingStandaloneHost ? existingHost : null;

  const getManifest = (): TalvyDiscoveryManifest => {
    if (staticDisposed) {
      const name = hostEntryRef?.name;
      const description = hostEntryRef?.description;
      return createClientActionDiscoveryManifest(registry, {
        ...(name !== undefined ? { name } : {}),
        ...(description !== undefined ? { description } : {}),
        rpcPrefix: STATIC_TALVY_RPC_PREFIX,
      });
    }
    return mergeStaticManifestWithRegistry(resolved.manifest, registry);
  };

  const subscribeManifest = (listener: () => void): (() => void) => {
    const unsubscribeRegistry = registry.subscribe(listener);
    extraManifestListeners.add(listener);
    return () => {
      unsubscribeRegistry();
      extraManifestListeners.delete(listener);
    };
  };

  const surfacePromise = registerTalvyAgentSurface({
    mode: options.mode ?? "surface",
    manifest: getManifest(),
    getManifest,
    subscribeManifest,
    endpoint: `${resolved.indexUrl.origin}${STATIC_TALVY_RPC_PREFIX}`,
    fetch: staticFetch,
    ...(options.title !== undefined ? { title: options.title } : {}),
    globalName,
    humanQueryParam,
    skipWhenWebMcpSupported: false,
    ...(options.target !== undefined ? { target: options.target } : {}),
    ...(options.headers !== undefined ? { headers: options.headers } : {}),
    ...(options.detectAutomatedBrowser !== undefined
      ? { detectAutomatedBrowser: options.detectAutomatedBrowser }
      : {}),
    signal: surfaceController.signal,
  }).then((reg) => {
    resolvedSurfaceReg = reg;
    if (surfaceController.signal.aborted) {
      reg.dispose();
      if (hostEntryRef !== null && hostEntryRef.currentRegistration === reg) {
        hostEntryRef.currentRegistration = null;
      }
    } else if (hostEntryRef !== null) {
      hostEntryRef.currentRegistration = reg;
    }
    return reg;
  });

  const disposeThisSurface = (): void => {
    surfaceController.abort();
    const current = resolvedSurfaceReg;
    resolvedSurfaceReg = null;
    if (hostEntryRef !== null && hostEntryRef.currentRegistration === current) {
      hostEntryRef.currentRegistration = null;
    }
    current?.dispose();
  };

  let hostEntry: RegistrySurfaceHost<TalvyAgentSurfaceRegistration>;
  if (reusingStandaloneHost) {
    existingHost.kind = "static-combined";
    existingHost.surfacePromise = surfacePromise;
    existingHost.disposeSurface = disposeThisSurface;
    hostEntry = existingHost;
  } else {
    const createdEntry: RegistrySurfaceHost<TalvyAgentSurfaceRegistration> = {
      kind: "static-combined",
      activeTokens: new Set<symbol>(),
      currentRegistration: null,
      handle: createDelegatedSurfaceHandle(() => createdEntry.currentRegistration),
      surfacePromise,
      disposeSurface: disposeThisSurface,
    };
    hostEntry = createdEntry;
    hostEntryRef = createdEntry;
    setRegistrySurfaceHost(registry, globalName, createdEntry);
  }

  const onPreMountAbort = (): void => {
    if (hostEntry.activeTokens.size === 0) {
      surfaceController.abort();
    }
  };
  options.signal?.addEventListener("abort", onPreMountAbort, { once: true });

  try {
    const registration = await surfacePromise;
    options.signal?.removeEventListener("abort", onPreMountAbort);

    if (isAborted(options.signal)) {
      unregisterNames(registry, inlineActionNames);
      if (hostEntry.activeTokens.size > 0) {
        staticDisposed = true;
        hostEntry.kind = "client-standalone";
        notifyExtraListeners();
      } else {
        deleteRegistrySurfaceHost(registry, globalName, hostEntry);
        hostEntry.disposeSurface();
      }
      return createInactiveStaticRegistration("disposed");
    }

    if (registration.state.kind === "inactive") {
      unregisterNames(registry, inlineActionNames);
      if (hostEntry.activeTokens.size === 0) {
        deleteRegistrySurfaceHost(registry, globalName, hostEntry);
      } else {
        hostEntry.kind = "client-standalone";
      }
      const reason = registration.state.reason;
      return createInactiveStaticRegistration(
        reason === "webmcp-present" ? "unauthenticated" : reason,
      );
    }

    let disposed = false;
    const dispose = (): void => {
      if (disposed) return;
      disposed = true;
      options.signal?.removeEventListener("abort", dispose);
      unregisterNames(registry, inlineActionNames);
      if (hostEntry.activeTokens.size > 0) {
        staticDisposed = true;
        hostEntry.kind = "client-standalone";
        notifyExtraListeners();
        return;
      }
      deleteRegistrySurfaceHost(registry, globalName, hostEntry);
      hostEntry.disposeSurface();
    };
    options.signal?.addEventListener("abort", dispose, { once: true });

    return {
      kind: "agent-surface",
      registration: hostEntry.handle,
      dispose,
    };
  } catch (error) {
    options.signal?.removeEventListener("abort", onPreMountAbort);
    unregisterNames(registry, inlineActionNames);
    if (hostEntry.activeTokens.size === 0) {
      deleteRegistrySurfaceHost(registry, globalName, hostEntry);
      hostEntry.disposeSurface();
    } else {
      hostEntry.kind = "client-standalone";
    }
    throw error;
  }
}
