import {
  TALVY_ROUTES,
  TalvyError,
  assertSafeStaticSitePath,
  createStaticSiteRuntime,
  executeStaticSiteQuery,
  isTalvyError,
  staticSiteIndexSchema,
  type StaticPageRecord,
  type StaticSiteIndex,
  type TalvyDiscoveryManifest,
  type TalvyErrorCode,
} from "@talvy/core/client";
import {
  assertJsonSafePlainObject,
  executeClientActionHttpBody,
  resolveClientActionRegistry,
  type AnyClientActionDefinition,
  type ClientActionRegistry,
} from "./client-action-core.js";
import { checkedUrl } from "./input.js";

export const STATIC_TALVY_RPC_PREFIX = "/__talvy_static__" as const;

const DEFAULT_INDEX_URL = "/talvy/index.json";

export interface CreateStaticTalvyFetchOptions {
  readonly baseUrl?: string;
  readonly indexUrl?: string;
  readonly rpcPrefix?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly headers?: Readonly<Record<string, string>>;
  readonly clientActions?: ClientActionRegistry | readonly AnyClientActionDefinition[];
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  );
}

function joinUrl(baseUrl: string | undefined, path: string): string {
  if (baseUrl === undefined || baseUrl.trim() === "" || /^https?:\/\//i.test(path)) {
    return path;
  }
  const trimmedBase = baseUrl.replace(/\/+$/, "");
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  return `${trimmedBase}${normalizedPath}`;
}

export function isStaticDiscoveryManifest(manifest: TalvyDiscoveryManifest): boolean {
  return (
    manifest.transport === "static" ||
    (manifest.endpoints.rpc === undefined && manifest.endpoints.index !== undefined)
  );
}

export function resolveStaticUrl(value: string, baseUrl?: string): URL {
  const joined = checkedUrl(joinUrl(baseUrl, value));
  const fallbackBase =
    baseUrl !== undefined && baseUrl.trim() !== ""
      ? checkedUrl(baseUrl)
      : (globalThis.location?.href ?? "https://talvy.invalid/");
  let url: URL;
  try {
    url = new URL(joined, fallbackBase);
  } catch (cause) {
    throw new TalvyError("INVALID_INPUT", "Invalid static Talvy URL", { cause });
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== "" ||
    /[?#]/.test(url.href)
  ) {
    throw new TalvyError("INVALID_INPUT", "Invalid static Talvy URL");
  }
  return url;
}

function normalizeStaticBasePath(basePath: string | undefined): string {
  if (basePath === undefined || basePath === "" || basePath === "/") {
    return "";
  }
  const withoutTrailing = basePath.replace(/\/+$/, "");
  return assertSafeStaticSitePath("basePath", withoutTrailing);
}

function statusToErrorCode(status: number): TalvyErrorCode {
  switch (status) {
    case 400:
      return "INVALID_INPUT";
    case 401:
      return "UNAUTHORIZED";
    case 403:
      return "FORBIDDEN";
    case 404:
      return "NOT_FOUND";
    case 409:
      return "CONFLICT";
    case 410:
      return "CONFIRMATION_EXPIRED";
    default:
      return "INTERNAL_ERROR";
  }
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function createAbortError(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) {
    return signal.reason;
  }
  return new DOMException("The operation was aborted.", "AbortError");
}

function extractRequestInfo(
  input: Parameters<typeof globalThis.fetch>[0],
  init: Parameters<typeof globalThis.fetch>[1],
): {
  readonly rawUrl: string;
  readonly method: string;
  readonly signal: AbortSignal | undefined;
} {
  const isRequest = typeof Request !== "undefined" && input instanceof Request;
  const rawUrl =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
  const method = (init?.method ?? (isRequest ? input.method : "GET")).toUpperCase();
  const signal = init?.signal ?? (isRequest ? input.signal : undefined);
  return { rawUrl, method, signal: signal ?? undefined };
}

async function readJsonRequestBody(
  input: Parameters<typeof globalThis.fetch>[0],
  init: Parameters<typeof globalThis.fetch>[1],
): Promise<Readonly<Record<string, unknown>>> {
  let rawText: string;
  const body = init?.body;
  if (typeof body === "string") {
    rawText = body;
  } else if (body instanceof Uint8Array) {
    rawText = new TextDecoder().decode(body);
  } else if (body instanceof ArrayBuffer) {
    rawText = new TextDecoder().decode(new Uint8Array(body));
  } else if (ArrayBuffer.isView(body)) {
    rawText = new TextDecoder().decode(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
  } else if (body === undefined && typeof Request !== "undefined" && input instanceof Request) {
    rawText = await input.clone().text();
  } else {
    throw new TalvyError("INVALID_INPUT", "Static Talvy query requires a JSON object body");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (cause) {
    throw new TalvyError("INVALID_INPUT", "Invalid JSON in static Talvy query body", { cause });
  }
  if (!isPlainRecord(parsed)) {
    throw new TalvyError("INVALID_INPUT", "Static Talvy query body must be a plain JSON object");
  }
  return parsed;
}

export function createStaticTalvyFetch(
  options: CreateStaticTalvyFetchOptions = {},
): typeof globalThis.fetch {
  const resolvedIndexUrl = resolveStaticUrl(
    options.indexUrl ?? DEFAULT_INDEX_URL,
    options.baseUrl,
  );
  const resolvedBaseUrl =
    options.baseUrl !== undefined && options.baseUrl.trim() !== ""
      ? resolveStaticUrl(options.baseUrl)
      : null;

  const rawPrefix = (options.rpcPrefix ?? STATIC_TALVY_RPC_PREFIX).replace(/\/+$/, "");
  const rpcPrefix = assertSafeStaticSitePath("rpcPrefix", rawPrefix);
  const queryPath = `${rpcPrefix}/${TALVY_ROUTES.query}`;
  const actionPath = `${rpcPrefix}/${TALVY_ROUTES.action}`;
  const confirmPath = `${rpcPrefix}/${TALVY_ROUTES.confirm}`;
  const confirmationsPath = `${rpcPrefix}/${TALVY_ROUTES.confirmations}`;
  const clientActionRegistry =
    options.clientActions !== undefined
      ? resolveClientActionRegistry(options.clientActions)
      : null;

  const allowedOrigins = new Set<string>([resolvedIndexUrl.origin]);
  if (resolvedBaseUrl !== null) {
    allowedOrigins.add(resolvedBaseUrl.origin);
  }

  const getBaseFetch = (): typeof globalThis.fetch => {
    const fn = options.fetch ?? globalThis.fetch;
    if (typeof fn !== "function") {
      throw new TalvyError(
        "INTERNAL_ERROR",
        "Global fetch is unavailable; pass a custom fetch to createStaticTalvyFetch",
      );
    }
    return fn;
  };

  let runtimePromise: Promise<ReturnType<typeof createStaticSiteRuntime>> | null = null;
  const markdownCache = new Map<string, Promise<string>>();

  const loadRuntime = (): Promise<ReturnType<typeof createStaticSiteRuntime>> => {
    if (runtimePromise !== null) {
      return runtimePromise;
    }

    const promise = (async () => {
      const response = await getBaseFetch()(resolvedIndexUrl.href, {
        method: "GET",
        credentials: "same-origin",
        redirect: "error",
        headers: {
          Accept: "application/json",
          ...options.headers,
        },
      });
      if (!response.ok) {
        throw new TalvyError(
          statusToErrorCode(response.status),
          `Failed to load static Talvy index from "${resolvedIndexUrl.href}" (HTTP ${response.status})`,
          { httpStatus: response.status },
        );
      }

      let rawJson: unknown;
      try {
        rawJson = await response.json();
      } catch (cause) {
        throw new TalvyError(
          "INVALID_INPUT",
          `Failed to decode static Talvy index JSON from "${resolvedIndexUrl.href}"`,
          { cause },
        );
      }

      let parsedIndex: StaticSiteIndex;
      try {
        parsedIndex = staticSiteIndexSchema.parse(rawJson);
      } catch (cause) {
        if (isTalvyError(cause)) {
          throw cause;
        }
        throw new TalvyError("INVALID_INPUT", "Invalid static Talvy site index", { cause });
      }

      const normalizedBasePath = normalizeStaticBasePath(parsedIndex.basePath);

      const loadMarkdown = (page: StaticPageRecord): Promise<string> => {
        const safePath = assertSafeStaticSitePath("markdownUrl", page.markdownUrl);
        const effectivePath =
          normalizedBasePath !== "" &&
          safePath !== normalizedBasePath &&
          !safePath.startsWith(`${normalizedBasePath}/`)
            ? `${normalizedBasePath}${safePath}`
            : safePath;
        const target = new URL(effectivePath, resolvedIndexUrl.origin);
        if (
          target.origin !== resolvedIndexUrl.origin ||
          target.username !== "" ||
          target.password !== "" ||
          /[?#]/.test(target.href)
        ) {
          throw new TalvyError(
            "INVALID_INPUT",
            `Unsafe static markdown URL "${page.markdownUrl}"`,
          );
        }

        const cached = markdownCache.get(page.markdownUrl);
        if (cached !== undefined) {
          return cached;
        }

        const textPromise = (async () => {
          const mdResponse = await getBaseFetch()(target.href, {
            method: "GET",
            credentials: "same-origin",
            redirect: "error",
            headers: {
              Accept: "text/markdown, text/plain;q=0.9",
              ...options.headers,
            },
          });
          if (!mdResponse.ok) {
            throw new TalvyError(
              statusToErrorCode(mdResponse.status),
              `Failed to load static markdown "${page.markdownUrl}" (HTTP ${mdResponse.status})`,
              { httpStatus: mdResponse.status },
            );
          }
          return await mdResponse.text();
        })().catch((error: unknown) => {
          markdownCache.delete(page.markdownUrl);
          throw error;
        });

        markdownCache.set(page.markdownUrl, textPromise);
        return textPromise;
      };

      return createStaticSiteRuntime({
        index: parsedIndex,
        loadMarkdown,
      });
    })().catch((error: unknown) => {
      runtimePromise = null;
      throw error;
    });

    runtimePromise = promise;
    return promise;
  };

  return (async (
    input: Parameters<typeof globalThis.fetch>[0],
    init?: Parameters<typeof globalThis.fetch>[1],
  ): Promise<Response> => {
    const { rawUrl, method, signal } = extractRequestInfo(input, init);
    const resolveBase =
      resolvedBaseUrl?.href ?? globalThis.location?.href ?? resolvedIndexUrl.origin;

    let requestUrl: URL;
    try {
      requestUrl = new URL(rawUrl, resolveBase);
    } catch {
      return getBaseFetch()(input, init);
    }

    if (method !== "POST" || !allowedOrigins.has(requestUrl.origin)) {
      return getBaseFetch()(input, init);
    }

    if (requestUrl.pathname === confirmationsPath || requestUrl.pathname === confirmPath) {
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
      const hasClientActions = clientActionRegistry !== null && clientActionRegistry.size > 0;
      return jsonResponse(
        {
          error: {
            code: "FORBIDDEN",
            message: hasClientActions
              ? "Client-side Talvy actions do not use server confirmations"
              : "Static Talvy sites are read-only",
          },
        },
        403,
      );
    }

    if (requestUrl.pathname === actionPath) {
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
      if (clientActionRegistry === null || clientActionRegistry.size === 0) {
        return jsonResponse(
          { error: { code: "FORBIDDEN", message: "Static Talvy sites are read-only" } },
          403,
        );
      }
      try {
        const rawBody = await readJsonRequestBody(input, init);
        const body = assertJsonSafePlainObject(
          rawBody,
          "Client action request body must be a plain JSON object",
        );
        if (signal?.aborted) {
          throw createAbortError(signal);
        }
        const response = await executeClientActionHttpBody(clientActionRegistry, body);
        if (signal?.aborted) {
          throw createAbortError(signal);
        }
        return jsonResponse(response, 200);
      } catch (error) {
        if (signal?.aborted) {
          throw createAbortError(signal);
        }
        if (isTalvyError(error)) {
          return jsonResponse(error.toPublicJson(), error.httpStatus);
        }
        return jsonResponse(
          { error: { code: "INTERNAL_ERROR", message: "Internal server error" } },
          500,
        );
      }
    }

    if (requestUrl.pathname !== queryPath) {
      return getBaseFetch()(input, init);
    }

    if (signal?.aborted) {
      throw createAbortError(signal);
    }

    try {
      const body = await readJsonRequestBody(input, init);
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
      const runtime = await loadRuntime();
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
      const result = await executeStaticSiteQuery(runtime, body);
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
      return jsonResponse(result, 200);
    } catch (error) {
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
      if (isTalvyError(error)) {
        return jsonResponse(error.toPublicJson(), error.httpStatus);
      }
      return jsonResponse(
        { error: { code: "INTERNAL_ERROR", message: "Internal server error" } },
        500,
      );
    }
  }) as typeof globalThis.fetch;
}
