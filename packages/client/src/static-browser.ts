import {
  talvyDiscoveryManifestSchema,
  type TalvyDiscoveryManifest,
} from "@talvy/core/client";
import {
  registerTalvyAgentSurface,
  type TalvyAgentSurfaceMode,
  type TalvyAgentSurfaceRegistration,
} from "./agent-surface.js";
import {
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
    const manifestPath = checkedUrl(
      joinUrl(options.baseUrl, options.manifestUrl ?? DEFAULT_MANIFEST_URL),
    );
    const source = new URL(manifestPath, globalThis.location?.href ?? "https://talvy.invalid/");
    if (
      source.username !== "" ||
      source.password !== "" ||
      !["http:", "https:"].includes(source.protocol)
    ) {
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

    try {
      const mounted = getMountedRegistryActionNames(modelContext, registry);
      const unmountedActions = registry
        .toDiscoveryActions()
        .filter((action) => !mounted.has(action.name));

      if (unmountedActions.length === 0) {
        const indexOverride =
          options.indexUrl !== undefined
            ? {
                endpoint: `${resolveStaticUrl(options.indexUrl, options.baseUrl).origin}${STATIC_TALVY_RPC_PREFIX}`,
                fetch: createStaticTalvyFetch({
                  indexUrl: options.indexUrl,
                  ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
                  ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
                  ...(options.headers !== undefined ? { headers: options.headers } : {}),
                  clientActions: registry,
                }),
              }
            : null;

        const registration = await registerTalvyWebMcp({
          mode: "compact",
          ...(options.manifestUrl !== undefined ? { manifestUrl: options.manifestUrl } : {}),
          ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
          ...(indexOverride !== null
            ? { endpoint: indexOverride.endpoint, fetch: indexOverride.fetch }
            : options.fetch !== undefined
              ? { fetch: options.fetch }
              : {}),
          ...(options.headers !== undefined ? { headers: options.headers } : {}),
          modelContext,
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
        });
        if (isAborted(options.signal)) {
          registration.dispose();
          unregisterNames(registry, inlineActionNames);
          return createInactiveStaticRegistration("disposed");
        }
        if (!registration.supported) {
          unregisterNames(registry, inlineActionNames);
          return createInactiveStaticRegistration("unauthenticated");
        }
        let disposed = false;
        const dispose = (): void => {
          if (disposed) return;
          disposed = true;
          options.signal?.removeEventListener("abort", dispose);
          registration.dispose();
          unregisterNames(registry, inlineActionNames);
        };
        options.signal?.addEventListener("abort", dispose, { once: true });
        return {
          kind: "webmcp",
          registration,
          dispose,
        };
      }

      const resolved = await fetchStaticManifestFailClosed(options);
      if (!resolved.ok) {
        unregisterNames(registry, inlineActionNames);
        return createInactiveStaticRegistration(resolved.reason);
      }

      const mergedManifest: TalvyDiscoveryManifest = {
        ...resolved.manifest,
        actions: [...(resolved.manifest.actions ?? []), ...unmountedActions],
      };
      const staticFetch = createStaticTalvyFetch({
        indexUrl: resolved.indexUrl.href,
        ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
        ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
        ...(options.headers !== undefined ? { headers: options.headers } : {}),
        clientActions: registry,
      });

      const unmountedNames = unmountedActions.map((action) => action.name);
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
        unregisterNames(registry, inlineActionNames);
        return createInactiveStaticRegistration("disposed");
      }
      if (!registration.supported) {
        unregisterNames(registry, inlineActionNames);
        return createInactiveStaticRegistration("unauthenticated");
      }

      markRegistryActionsMounted(modelContext, registry, unmountedNames);
      let disposed = false;
      const dispose = (): void => {
        if (disposed) return;
        disposed = true;
        options.signal?.removeEventListener("abort", dispose);
        unmarkRegistryActionsMounted(modelContext, registry, unmountedNames);
        registration.dispose();
        unregisterNames(registry, inlineActionNames);
      };
      options.signal?.addEventListener("abort", dispose, { once: true });

      return {
        kind: "webmcp",
        registration,
        dispose,
      };
    } catch {
      unregisterNames(registry, inlineActionNames);
      return createInactiveStaticRegistration(
        isAborted(options.signal) ? "disposed" : "unauthenticated",
      );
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
  if (existingHost?.kind === "client-standalone") {
    try {
      await existingHost.surfacePromise;
    } catch {
      // Ignore failures from the superseded standalone surface.
    }
    deleteRegistrySurfaceHost(registry, globalName, existingHost);
    existingHost.disposeSurface();
  }

  if (isAborted(options.signal)) {
    unregisterNames(registry, inlineActionNames);
    return createInactiveStaticRegistration("disposed");
  }

  const staticFetch = createStaticTalvyFetch({
    indexUrl: resolved.indexUrl.href,
    ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
    ...(options.headers !== undefined ? { headers: options.headers } : {}),
    clientActions: registry,
  });

  const getManifest = () => mergeStaticManifestWithRegistry(resolved.manifest, registry);
  let resolvedSurfaceReg: TalvyAgentSurfaceRegistration | null = null;
  const hostEntry: RegistrySurfaceHost<TalvyAgentSurfaceRegistration> = {
    kind: "static-combined",
    activeTokens: new Set<symbol>(),
    surfacePromise: null as unknown as Promise<TalvyAgentSurfaceRegistration>,
    disposeSurface(): void {
      resolvedSurfaceReg?.dispose();
      resolvedSurfaceReg = null;
    },
  };

  const surfacePromise = registerTalvyAgentSurface({
    mode: options.mode ?? "surface",
    manifest: getManifest(),
    getManifest,
    subscribeManifest: (listener) => registry.subscribe(listener),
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
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  }).then((reg) => {
    resolvedSurfaceReg = reg;
    return reg;
  });

  (hostEntry as { surfacePromise: Promise<TalvyAgentSurfaceRegistration> }).surfacePromise =
    surfacePromise;
  setRegistrySurfaceHost(registry, globalName, hostEntry);

  try {
    const registration = await surfacePromise;
    if (registration.state.kind === "inactive") {
      deleteRegistrySurfaceHost(registry, globalName, hostEntry);
      unregisterNames(registry, inlineActionNames);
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
      deleteRegistrySurfaceHost(registry, globalName, hostEntry);
      unregisterNames(registry, inlineActionNames);
      registration.dispose();
    };
    options.signal?.addEventListener("abort", dispose, { once: true });

    return {
      kind: "agent-surface",
      registration,
      dispose,
    };
  } catch (error) {
    deleteRegistrySurfaceHost(registry, globalName, hostEntry);
    unregisterNames(registry, inlineActionNames);
    throw error;
  }
}
