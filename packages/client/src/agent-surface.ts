import {
  TalvyError,
  talvyDiscoveryManifestSchema,
  type PendingConfirmationView,
  type TalvyDiscoveryManifest,
} from "@talvy/core/client";
import {
  acquireBrowserSurfaceHost,
  createSliceRegistrationHandle,
  formatAgentSurfaceGuide,
  resolveExplicitSurfaceTarget,
  validateGlobalName,
  waitForDocumentBody,
  type TalvyAgentSurfaceInactiveReason,
  type TalvyAgentSurfaceMode,
  type TalvyAgentSurfaceRegistration,
  type TalvyAgentSurfaceState,
  type TalvyWindowApi,
} from "./browser-host.js";
import {
  DEFAULT_HUMAN_QUERY_PARAM,
  isAutomatedBrowser,
  isHumanUiOverride,
  joinUrl,
} from "./browser-utils.js";
import { CLIENT_TALVY_RPC_PREFIX } from "./client-action-core.js";
import { checkedUrl } from "./input.js";
import {
  STATIC_TALVY_RPC_PREFIX,
  createStaticTalvyFetch,
  isStaticDiscoveryManifest,
} from "./static-fetch.js";
import { getModelContext } from "./webmcp.js";

export {
  formatAgentSurfaceGuide,
  type TalvyAgentSurfaceInactiveReason,
  type TalvyAgentSurfaceMode,
  type TalvyAgentSurfaceRegistration,
  type TalvyAgentSurfaceState,
  type TalvyWindowApi,
};

export interface RegisterTalvyAgentSurfaceOptions {
  readonly mode?: TalvyAgentSurfaceMode;
  readonly title?: string;
  readonly identity?: string;
  readonly manifest?: TalvyDiscoveryManifest;
  readonly getManifest?: () => TalvyDiscoveryManifest;
  readonly subscribeManifest?: (listener: () => void) => () => void;
  readonly manifestUrl?: string;
  readonly endpoint?: string;
  readonly baseUrl?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly headers?: Readonly<Record<string, string>>;
  readonly target?: HTMLElement | null;
  readonly humanQueryParam?: string;
  readonly skipWhenWebMcpSupported?: boolean;
  readonly detectAutomatedBrowser?: () => boolean;
  readonly globalName?: string;
  readonly approvalUrl?: (confirmationId: string) => string;
  readonly onConfirmationRequired?: (confirmation: PendingConfirmationView) => void;
  readonly signal?: AbortSignal;
}

const DEFAULT_MANIFEST_URL = "/.well-known/talvy.json";
const DEFAULT_GLOBAL_NAME = "talvy";

function resolveUrl(value: string, base?: string | URL): URL {
  const path = checkedUrl(value);
  const url = new URL(path, base ?? globalThis.location?.href ?? "https://talvy.invalid/");
  if (!path || url.username || url.password || !["http:", "https:"].includes(url.protocol)) {
    throw new TalvyError("INVALID_INPUT", "Invalid Talvy endpoint");
  }
  return url;
}

async function resolveManifestFailClosed(
  options: RegisterTalvyAgentSurfaceOptions,
  signal: AbortSignal,
): Promise<
  | {
      readonly ok: true;
      readonly manifest: TalvyDiscoveryManifest;
      readonly rpcEndpoint: string;
      readonly indexUrl?: string;
    }
  | { readonly ok: false; readonly reason: "unauthenticated" | "disposed" }
> {
  const failed = { ok: false, reason: "unauthenticated" } as const;
  const disposed = { ok: false, reason: "disposed" } as const;
  if (signal.aborted) return disposed;

  const hasInlineManifest =
    options.manifest !== undefined || options.getManifest !== undefined;
  let payload: unknown = options.getManifest ? options.getManifest() : options.manifest;
  let source: URL;
  try {
    const manifestPath = !hasInlineManifest ? options.manifestUrl : undefined;
    source = resolveUrl(joinUrl(options.baseUrl, manifestPath ?? DEFAULT_MANIFEST_URL));
    if (!hasInlineManifest) {
      const fetchFn = options.fetch ?? globalThis.fetch;
      const response = await fetchFn(source.href, {
        method: "GET",
        credentials: "same-origin",
        redirect: "error",
        signal,
        headers: { Accept: "application/json", ...options.headers },
      });
      if (signal.aborted) return disposed;
      if (typeof response.url === "string" && response.url !== "") {
        const responseOrigin = new URL(response.url, source.href).origin;
        if (responseOrigin !== source.origin) return failed;
      }
      if (!response.ok) return failed;
      payload = await response.json();
    }
  } catch {
    return signal.aborted ? disposed : failed;
  }
  if (signal.aborted) return disposed;
  const parsed = talvyDiscoveryManifestSchema.safeParse(payload);
  if (!parsed.success) return failed;

  try {
    if (options.endpoint !== undefined) {
      const rpc = resolveUrl(joinUrl(options.baseUrl, options.endpoint));
      if (/[?#]/.test(rpc.href)) {
        throw new TalvyError("INVALID_INPUT", "RPC endpoint cannot contain a query or fragment");
      }
      return { ok: true, manifest: parsed.data, rpcEndpoint: rpc.href.replace(/\/+$/, "") };
    }

    if (parsed.data.transport === "client") {
      const rawRpc = parsed.data.endpoints.rpc ?? CLIENT_TALVY_RPC_PREFIX;
      const rpc = resolveUrl(joinUrl(options.baseUrl, rawRpc), source);
      if (/[?#]/.test(rpc.href)) {
        throw new TalvyError("INVALID_INPUT", "RPC endpoint cannot contain a query or fragment");
      }
      if (rpc.origin !== source.origin) {
        return failed;
      }
      return { ok: true, manifest: parsed.data, rpcEndpoint: rpc.href.replace(/\/+$/, "") };
    }

    if (isStaticDiscoveryManifest(parsed.data)) {
      const rawIndex = parsed.data.endpoints.index;
      if (rawIndex === undefined) return failed;
      const index = resolveUrl(joinUrl(options.baseUrl, rawIndex), source);
      if (/[?#]/.test(index.href)) return failed;
      if (index.origin !== source.origin) {
        return failed;
      }
      return {
        ok: true,
        manifest: parsed.data,
        rpcEndpoint: `${index.origin}${STATIC_TALVY_RPC_PREFIX}`,
        indexUrl: index.href,
      };
    }

    const rawRpc = parsed.data.endpoints.rpc;
    if (rawRpc === undefined) return failed;
    const rpc = resolveUrl(joinUrl(options.baseUrl, rawRpc), source);
    if (/[?#]/.test(rpc.href)) {
      throw new TalvyError("INVALID_INPUT", "RPC endpoint cannot contain a query or fragment");
    }
    if (rpc.origin !== source.origin) return failed;
    return { ok: true, manifest: parsed.data, rpcEndpoint: rpc.href.replace(/\/+$/, "") };
  } catch (error) {
    if (options.endpoint !== undefined) throw error;
    return failed;
  }
}

function createInactiveRegistration(
  reason: TalvyAgentSurfaceInactiveReason,
): TalvyAgentSurfaceRegistration {
  const state: TalvyAgentSurfaceState = Object.freeze({ kind: "inactive", reason });
  return {
    get state() {
      return state;
    },
    get api() {
      return null;
    },
    switchToStandardUi() {},
    async refresh() {},
    dispose() {},
  };
}

function createRefreshableUnauthenticatedRegistration(
  options: RegisterTalvyAgentSurfaceOptions,
): TalvyAgentSurfaceRegistration {
  let active: TalvyAgentSurfaceRegistration | null = null;
  let inFlightRefresh: Promise<void> | null = null;
  const lifecycleController = new AbortController();
  let disposed = options.signal?.aborted === true;
  if (disposed) {
    lifecycleController.abort();
  }
  const inactiveState: TalvyAgentSurfaceState = Object.freeze({
    kind: "inactive",
    reason: "unauthenticated",
  });
  const disposedState: TalvyAgentSurfaceState = Object.freeze({
    kind: "inactive",
    reason: "disposed",
  });

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    options.signal?.removeEventListener("abort", onSignalAbort);
    const current = active;
    active = null;
    lifecycleController.abort();
    current?.dispose();
  };

  function onSignalAbort(): void {
    dispose();
  }

  if (!disposed) {
    options.signal?.addEventListener("abort", onSignalAbort, { once: true });
  }

  return {
    get state() {
      if (active !== null) return active.state;
      return disposed ? disposedState : inactiveState;
    },
    get api() {
      return active !== null ? active.api : null;
    },
    switchToStandardUi() {
      if (!disposed) {
        active?.switchToStandardUi();
      }
    },
    async refresh() {
      if (disposed || options.signal?.aborted === true) {
        dispose();
        return;
      }
      if (active !== null) {
        await active.refresh();
        return;
      }
      if (inFlightRefresh !== null) {
        return inFlightRefresh;
      }
      inFlightRefresh = (async () => {
        const next = await registerTalvyAgentSurface({
          ...options,
          signal: lifecycleController.signal,
        });
        if (disposed || lifecycleController.signal.aborted || options.signal?.aborted === true) {
          next.dispose();
          return;
        }
        if (next.state.kind !== "inactive") {
          active = next;
        } else {
          next.dispose();
        }
      })().finally(() => {
        inFlightRefresh = null;
      });
      return inFlightRefresh;
    },
    dispose,
  };
}

export async function registerTalvyAgentSurface(
  options: RegisterTalvyAgentSurfaceOptions = {},
): Promise<TalvyAgentSurfaceRegistration> {
  const globalName = validateGlobalName(options.globalName ?? DEFAULT_GLOBAL_NAME);
  const humanQueryParam = options.humanQueryParam ?? DEFAULT_HUMAN_QUERY_PARAM;
  const mode: TalvyAgentSurfaceMode = options.mode ?? "surface";

  if (options.signal?.aborted === true) {
    return createInactiveRegistration("disposed");
  }

  const isAutomated = (options.detectAutomatedBrowser ?? isAutomatedBrowser)();
  if (!isAutomated) {
    return createInactiveRegistration("not-webdriver");
  }

  if (isHumanUiOverride(humanQueryParam)) {
    return createInactiveRegistration("human-override");
  }

  if ((options.skipWhenWebMcpSupported ?? true) && getModelContext() !== null) {
    return createInactiveRegistration("webmcp-present");
  }

  // Validate any explicit target eagerly before awaiting discovery.
  resolveExplicitSurfaceTarget(mode, options.target);

  const controller = new AbortController();
  let detach: (() => void) | null = null;
  let registration: TalvyAgentSurfaceRegistration | null = null;
  let disposed = false;

  const onAbort = (): void => {
    if (registration !== null) {
      registration.dispose();
      return;
    }
    disposed = true;
    controller.abort();
    const fn = detach;
    detach = null;
    fn?.();
  };

  options.signal?.addEventListener("abort", onAbort, { once: true });

  const cleanupListener = (): void => {
    options.signal?.removeEventListener("abort", onAbort);
  };

  try {
    const result = await resolveManifestFailClosed(options, controller.signal);
    if (!result.ok) {
      cleanupListener();
      if (
        result.reason === "unauthenticated" &&
        options.manifest === undefined &&
        options.getManifest === undefined
      ) {
        return createRefreshableUnauthenticatedRegistration(options);
      }
      return createInactiveRegistration(result.reason);
    }
    if (disposed || controller.signal.aborted) {
      cleanupListener();
      return createInactiveRegistration("disposed");
    }
    if (isHumanUiOverride(humanQueryParam)) {
      cleanupListener();
      return createInactiveRegistration("human-override");
    }

    const baseFetchFn = options.fetch ?? globalThis.fetch;
    if (typeof baseFetchFn !== "function") {
      cleanupListener();
      return createInactiveRegistration("unauthenticated");
    }

    let target = resolveExplicitSurfaceTarget(mode, options.target);
    if (mode === "surface" && options.target === undefined && target === null) {
      target = await waitForDocumentBody(globalThis.document, controller.signal);
      if (disposed || controller.signal.aborted) {
        cleanupListener();
        return createInactiveRegistration("disposed");
      }
      if (isHumanUiOverride(humanQueryParam)) {
        cleanupListener();
        return createInactiveRegistration("human-override");
      }
    }

    let effectiveManifest = result.manifest;
    if (options.getManifest !== undefined) {
      const latest = talvyDiscoveryManifestSchema.safeParse(options.getManifest());
      if (latest.success) {
        effectiveManifest = latest.data;
      }
    }

    const fetchFn =
      result.indexUrl !== undefined
        ? createStaticTalvyFetch({
            indexUrl: result.indexUrl,
            ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
            fetch: baseFetchFn,
            ...(options.headers !== undefined ? { headers: options.headers } : {}),
          })
        : baseFetchFn;

    const host = acquireBrowserSurfaceHost(globalName);
    const hasInlineManifest =
      options.manifest !== undefined || options.getManifest !== undefined;

    if (isStaticDiscoveryManifest(effectiveManifest)) {
      detach = host.attachStatic(
        {
          manifest: effectiveManifest,
          rpcEndpoint: result.rpcEndpoint,
          fetch: fetchFn,
          ...(options.headers !== undefined ? { headers: options.headers } : {}),
          ...(options.title !== undefined ? { title: options.title } : {}),
          mode,
          target,
          humanQueryParam,
          ...(options.getManifest !== undefined ? { getManifest: options.getManifest } : {}),
          ...(options.subscribeManifest !== undefined
            ? { subscribeManifest: options.subscribeManifest }
            : {}),
        },
        controller.signal,
      );
    } else {
      const refetchManifest = !hasInlineManifest
        ? async (signal?: AbortSignal): Promise<TalvyDiscoveryManifest | null> => {
            const refreshed = await resolveManifestFailClosed(options, signal ?? controller.signal);
            return refreshed.ok ? refreshed.manifest : null;
          }
        : undefined;

      detach = host.attachBackend(
        {
          manifest: effectiveManifest,
          rpcEndpoint: result.rpcEndpoint,
          fetch: fetchFn,
          ...(options.headers !== undefined ? { headers: options.headers } : {}),
          ...(options.title !== undefined ? { title: options.title } : {}),
          ...(options.identity !== undefined ? { identity: options.identity } : {}),
          mode,
          target,
          humanQueryParam,
          ...(options.onConfirmationRequired !== undefined
            ? { onConfirmationRequired: options.onConfirmationRequired }
            : {}),
          ...(options.approvalUrl !== undefined ? { approvalUrl: options.approvalUrl } : {}),
          ...(options.getManifest !== undefined ? { getManifest: options.getManifest } : {}),
          ...(options.subscribeManifest !== undefined
            ? { subscribeManifest: options.subscribeManifest }
            : {}),
          ...(refetchManifest !== undefined ? { refetchManifest } : {}),
        },
        controller.signal,
      );
    }

    if (disposed || controller.signal.aborted) {
      onAbort();
      cleanupListener();
      return createInactiveRegistration("disposed");
    }

    const activeDetach = detach;
    registration = createSliceRegistrationHandle(host, activeDetach, () => {
      disposed = true;
      detach = null;
      cleanupListener();
      controller.abort();
    });
    return registration;
  } catch (error) {
    cleanupListener();
    controller.abort();
    throw error;
  }
}
