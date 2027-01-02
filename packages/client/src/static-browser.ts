import {
  isTalvyError,
  talvyDiscoveryManifestSchema,
  type TalvyDiscoveryManifest,
} from "@talvy/core/client";
import type {
  TalvyAgentSurfaceMode,
  TalvyAgentSurfaceRegistration,
} from "./agent-surface.js";
import {
  acquireBrowserSurfaceHost,
  createSliceRegistrationHandle,
  resolveExplicitSurfaceTarget,
  validateGlobalName,
  waitForDocumentBody,
} from "./browser-host.js";
import {
  DEFAULT_HUMAN_QUERY_PARAM,
  isAutomatedBrowser,
  isHumanUiOverride,
  joinUrl,
} from "./browser-utils.js";
import {
  getDefaultClientActionRegistry,
  getMountedRegistryActionNames,
  markRegistryActionsMounted,
  registerClientActionBatch,
  unmarkRegistryActionsMounted,
  unregisterClientActionNames,
  validateClientActionDefinition,
  type AnyClientActionDefinition,
  type ClientActionRegistry,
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
  if (isHumanUiOverride(humanQueryParam)) {
    return createInactiveStaticRegistration("human-override");
  }

  const modelContext = getModelContext(options.modelContext);
  if (modelContext !== null) {
    const registry = options.clientActions ?? getDefaultClientActionRegistry();
    const inlineActionNames = registerClientActionBatch(registry, options.actions);
    const mounted = getMountedRegistryActionNames(modelContext, registry);
    const unmountedActions = registry
      .toDiscoveryActions()
      .filter((action) => !mounted.has(action.name));
    const unmountedNames = unmountedActions.map((action) => action.name);
    // Reserve unmounted action names before awaiting so concurrent callers do not double-register.
    markRegistryActionsMounted(modelContext, registry, unmountedNames);

    const rollback = (): void => {
      unmarkRegistryActionsMounted(modelContext, registry, unmountedNames);
      unregisterClientActionNames(registry, inlineActionNames);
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

      const rawRegistration = await registerTalvyWebMcp({
        mode: "compact",
        manifest: mergedManifest,
        endpoint: `${resolved.indexUrl.origin}${STATIC_TALVY_RPC_PREFIX}`,
        fetch: staticFetch,
        ...(options.headers !== undefined ? { headers: options.headers } : {}),
        humanQueryParam,
        modelContext,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });
      if (isAborted(options.signal)) {
        rawRegistration.dispose();
        rollback();
        return createInactiveStaticRegistration("disposed");
      }
      if (!rawRegistration.supported) {
        rollback();
        return createInactiveStaticRegistration("unauthenticated");
      }

      let disposed = false;
      const dispose = (): void => {
        if (disposed) return;
        disposed = true;
        options.signal?.removeEventListener("abort", dispose);
        rawRegistration.dispose();
        rollback();
      };
      options.signal?.addEventListener("abort", dispose, { once: true });

      const registration: TalvyWebMcpRegistration = {
        supported: rawRegistration.supported,
        registeredTools: rawRegistration.registeredTools,
        dispose,
      };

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

  const isAutomated = (options.detectAutomatedBrowser ?? isAutomatedBrowser)();
  if (!isAutomated) {
    return createInactiveStaticRegistration("not-webdriver");
  }

  const globalName = validateGlobalName(options.globalName ?? DEFAULT_GLOBAL_NAME);
  const mode: TalvyAgentSurfaceMode = options.mode ?? "surface";
  resolveExplicitSurfaceTarget(mode, options.target);

  const registry = options.clientActions ?? getDefaultClientActionRegistry();
  const inlineActionNames = registerClientActionBatch(registry, options.actions);

  const resolved = await fetchStaticManifestFailClosed(options);
  if (!resolved.ok) {
    unregisterClientActionNames(registry, inlineActionNames);
    return createInactiveStaticRegistration(resolved.reason);
  }

  if (isAborted(options.signal)) {
    unregisterClientActionNames(registry, inlineActionNames);
    return createInactiveStaticRegistration("disposed");
  }
  if (isHumanUiOverride(humanQueryParam)) {
    unregisterClientActionNames(registry, inlineActionNames);
    return createInactiveStaticRegistration("human-override");
  }

  const controller = new AbortController();
  const onPreMountAbort = (): void => controller.abort();
  options.signal?.addEventListener("abort", onPreMountAbort, { once: true });

  let target = resolveExplicitSurfaceTarget(mode, options.target);
  if (mode === "surface" && options.target === undefined && target === null) {
    target = await waitForDocumentBody(globalThis.document, controller.signal);
    if (isAborted(options.signal) || controller.signal.aborted) {
      options.signal?.removeEventListener("abort", onPreMountAbort);
      unregisterClientActionNames(registry, inlineActionNames);
      return createInactiveStaticRegistration("disposed");
    }
    if (isHumanUiOverride(humanQueryParam)) {
      options.signal?.removeEventListener("abort", onPreMountAbort);
      unregisterClientActionNames(registry, inlineActionNames);
      return createInactiveStaticRegistration("human-override");
    }
  }
  options.signal?.removeEventListener("abort", onPreMountAbort);

  const staticFetch = createStaticTalvyFetch({
    indexUrl: resolved.indexUrl.href,
    ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
    ...(options.headers !== undefined ? { headers: options.headers } : {}),
    clientActions: registry,
  });

  const host = acquireBrowserSurfaceHost(globalName);
  let detach: () => void;
  try {
    detach = host.attachStatic(
      {
        manifest: resolved.manifest,
        rpcEndpoint: `${resolved.indexUrl.origin}${STATIC_TALVY_RPC_PREFIX}`,
        fetch: staticFetch,
        ...(options.headers !== undefined ? { headers: options.headers } : {}),
        ...(options.title !== undefined ? { title: options.title } : {}),
        mode,
        target,
        humanQueryParam,
        clientActions: registry,
      },
      controller.signal,
    );
  } catch (error) {
    unregisterClientActionNames(registry, inlineActionNames);
    throw error;
  }

  if (isAborted(options.signal) || controller.signal.aborted) {
    detach();
    unregisterClientActionNames(registry, inlineActionNames);
    return createInactiveStaticRegistration("disposed");
  }

  function dispose(): void {
    registration.dispose();
  }
  const registration = createSliceRegistrationHandle(host, detach, () => {
    options.signal?.removeEventListener("abort", dispose);
    controller.abort();
    unregisterClientActionNames(registry, inlineActionNames);
  });
  options.signal?.addEventListener("abort", dispose, { once: true });

  return {
    kind: "agent-surface",
    registration,
    dispose,
  };
}
