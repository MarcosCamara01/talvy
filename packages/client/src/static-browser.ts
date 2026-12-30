import {
  registerTalvyAgentSurface,
  type TalvyAgentSurfaceMode,
  type TalvyAgentSurfaceRegistration,
} from "./agent-surface.js";
import {
  STATIC_TALVY_RPC_PREFIX,
  createStaticTalvyFetch,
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

export interface RegisterStaticTalvyBrowserOptions {
  readonly baseUrl?: string;
  readonly manifestUrl?: string;
  readonly indexUrl?: string;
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

export async function registerStaticTalvyBrowser(
  options: RegisterStaticTalvyBrowserOptions = {},
): Promise<StaticTalvyBrowserRegistration> {
  if (isAborted(options.signal)) {
    return createInactiveStaticRegistration("disposed");
  }

  const humanQueryParam = options.humanQueryParam ?? DEFAULT_HUMAN_QUERY_PARAM;
  if (hasHumanOverride(humanQueryParam)) {
    return createInactiveStaticRegistration("human-override");
  }

  const indexOverride =
    options.indexUrl !== undefined
      ? {
          endpoint: `${resolveStaticUrl(options.indexUrl, options.baseUrl).origin}${STATIC_TALVY_RPC_PREFIX}`,
          fetch: createStaticTalvyFetch({
            indexUrl: options.indexUrl,
            ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
            ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
            ...(options.headers !== undefined ? { headers: options.headers } : {}),
          }),
        }
      : null;

  const modelContext = getModelContext(options.modelContext);
  if (modelContext !== null) {
    try {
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
        return createInactiveStaticRegistration("disposed");
      }
      if (!registration.supported) {
        return createInactiveStaticRegistration("unauthenticated");
      }
      return {
        kind: "webmcp",
        registration,
        dispose() {
          registration.dispose();
        },
      };
    } catch {
      return createInactiveStaticRegistration(
        isAborted(options.signal) ? "disposed" : "unauthenticated",
      );
    }
  }

  const isAutomated = (options.detectAutomatedBrowser ?? defaultWebdriverCheck)();
  if (!isAutomated) {
    return createInactiveStaticRegistration("not-webdriver");
  }

  const registration = await registerTalvyAgentSurface({
    mode: options.mode ?? "surface",
    ...(options.manifestUrl !== undefined ? { manifestUrl: options.manifestUrl } : {}),
    ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
    ...(options.title !== undefined ? { title: options.title } : {}),
    ...(options.globalName !== undefined ? { globalName: options.globalName } : {}),
    humanQueryParam,
    skipWhenWebMcpSupported: false,
    ...(options.target !== undefined ? { target: options.target } : {}),
    ...(indexOverride !== null
      ? { endpoint: indexOverride.endpoint, fetch: indexOverride.fetch }
      : options.fetch !== undefined
        ? { fetch: options.fetch }
        : {}),
    ...(options.headers !== undefined ? { headers: options.headers } : {}),
    ...(options.detectAutomatedBrowser !== undefined
      ? { detectAutomatedBrowser: options.detectAutomatedBrowser }
      : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  });

  if (registration.state.kind === "inactive") {
    const reason = registration.state.reason;
    return createInactiveStaticRegistration(
      reason === "webmcp-present" ? "unauthenticated" : reason,
    );
  }

  return {
    kind: "agent-surface",
    registration,
    dispose() {
      registration.dispose();
    },
  };
}
