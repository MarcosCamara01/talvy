import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  TalvyError,
  toPublicError,
  type TalvyContext,
  type TalvyRuntime,
} from "@talvy/core";
import {
  buildWwwAuthenticateHeader,
  hasSession,
  inspectAuthorizationHeader,
  readBodyText,
  resolveUnauthorizedWwwAuthenticate,
  validateOrigin,
} from "@talvy/core/http";
import {
  clientSupportsMcpApps,
  createTalvyMcpServer,
  type McpAppsMode,
} from "./server.js";

const MAX_REMEMBERED_SESSIONS = 2048;
const rememberedMcpAppsByRuntime = new WeakMap<object, Map<string, boolean>>();

function sessionCacheKey(ctx: TalvyContext): string {
  return `${ctx.tenantId.length}:${ctx.tenantId}:${ctx.userId.length}:${ctx.userId}:${ctx.sessionId.length}:${ctx.sessionId}`;
}

function rememberMcpAppsSupport(
  runtime: object,
  ctx: TalvyContext,
  supported: boolean,
): void {
  let cache = rememberedMcpAppsByRuntime.get(runtime);
  if (cache === undefined) {
    cache = new Map<string, boolean>();
    rememberedMcpAppsByRuntime.set(runtime, cache);
  }
  const key = sessionCacheKey(ctx);
  if (cache.has(key)) {
    cache.delete(key);
  } else if (cache.size >= MAX_REMEMBERED_SESSIONS) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) {
      cache.delete(oldest);
    }
  }
  cache.set(key, supported);
}

function lookupMcpAppsSupport(runtime: object, ctx: TalvyContext): boolean | undefined {
  return rememberedMcpAppsByRuntime.get(runtime)?.get(sessionCacheKey(ctx));
}

/** Only the application can map a verified credential to a live, session-bound identity. */
export function createBearerContext<TCtx extends TalvyContext>(
  verify: (token: string) => Promise<TCtx | null> | TCtx | null,
): (request: Request) => Promise<TCtx | null> {
  return async (request) => {
    const token = /^Bearer +([a-z0-9._~+/-]+=*)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
    if (!token) return null;
    const ctx = await verify(token);
    return hasSession(ctx) ? ctx : null;
  };
}

export interface TalvyMcpHttpConfig<TCtx extends TalvyContext = TalvyContext> {
  readonly name: string;
  readonly version: string;
  readonly runtime: TalvyRuntime<TCtx>;
  readonly getContext: (req: Request) => Promise<TCtx | null> | TCtx | null;
  readonly appEndpoint?: string;
  /**
   * Exclusive allowlist of origins permitted to call this MCP endpoint. When supplied, only listed origins are
   * accepted (blocking DNS rebinding via the `Host` header). When omitted, the server's own origin from the URL and
   * `Host` header is accepted.
   */
  readonly allowedOrigins?: readonly string[];
  /** Rejects non-GET requests without an `Origin` header too. Defaults to `false` so non-browser MCP clients work. */
  readonly requireOrigin?: boolean;
  readonly enableJsonResponse?: boolean;
  /** Your page where a person approves an irreversible action. The agent gets the link, so it can pass it on. */
  readonly approvalUrl?: (confirmationId: string) => string;
  /**
   * Where the app publishes its OAuth protected resource metadata (RFC 9728). Every 401 then points there, and that
   * is how clients such as ChatGPT find out where people sign in.
   */
  readonly resourceMetadataUrl?: string;
  /**
   * Emits an RFC 6750 `WWW-Authenticate: Bearer` (or `Bearer error="invalid_token"` when credentials were supplied)
   * header on `401` responses when `resourceMetadataUrl` is not configured. Defaults to `false`.
   */
  readonly bearerChallenge?: boolean;
  /** The largest body of a POST, 1 MiB by default. A larger one gets a 413. */
  readonly maxBodyBytes?: number;
  /** Controls whether UI cards are attached under `CallToolResult._meta.talvyCard` (default `"auto"`). */
  readonly mcpApps?: McpAppsMode;
}

/** A JSON-RPC batch may hold this many messages, as many as `talvy_query` takes queries in one call. */
const MAX_BATCH_MESSAGES = 10;

function isCancellation(message: unknown): boolean {
  return (
    typeof message === "object" && message !== null && Reflect.get(message, "method") === "notifications/cancelled"
  );
}

/** Reads the body before the SDK does, to bound what one request can cost. */
async function limitRequest(req: Request, maxBodyBytes: number | undefined): Promise<Request> {
  if (req.method !== "POST") {
    return req;
  }
  const text = await readBodyText(req, maxBodyBytes);
  const headers = new Headers(req.headers);
  headers.delete("content-length");
  const rebuild = (body: string) => new Request(req.url, { method: "POST", headers, body, signal: req.signal });

  let message: unknown;
  try {
    message = JSON.parse(text);
  } catch {
    // The SDK answers with the JSON-RPC parse error.
    return rebuild(text);
  }
  if (!Array.isArray(message)) {
    return rebuild(text);
  }
  if (message.length > MAX_BATCH_MESSAGES) {
    throw new TalvyError("INVALID_INPUT", `A batch holds at most ${MAX_BATCH_MESSAGES} messages`);
  }
  // Every request has a server of its own, so there is nothing else to cancel than the calls of this batch. The SDK
  // would wait forever for their answers.
  const calls = message.filter((item) => !isCancellation(item));
  return calls.length > 0 ? rebuild(JSON.stringify(calls)) : rebuild(text);
}

function isAllowedMcpOrigin(
  req: Request,
  allowedOrigins: readonly string[] | undefined,
  requireOrigin: boolean | undefined,
): boolean {
  const method = req.method.toUpperCase();
  // validateOrigin allows GET/HEAD/OPTIONS without checking headers; Streamable HTTP GET opens an SSE stream,
  // so reject untrusted Origin, Referer, or cross-site Sec-Fetch-Site headers on GET as well.
  const checkRequest =
    method === "GET"
      ? new Request(req.url, { method: "POST", headers: req.headers })
      : req;
  const options =
    method === "GET"
      ? { requireOrigin: false }
      : requireOrigin !== undefined
        ? { requireOrigin }
        : undefined;
  return validateOrigin(checkRequest, allowedOrigins, options);
}

function toErrorResponse(error: unknown, wwwAuthenticate: string | undefined): Response {
  const publicError = toPublicError(error);
  const headers = new Headers({ "content-type": "application/json; charset=utf-8" });
  if (publicError.httpStatus === 401) {
    headers.set("cache-control", "no-store");
    if (wwwAuthenticate !== undefined) {
      headers.set("www-authenticate", wwwAuthenticate);
    }
  }
  return new Response(JSON.stringify(publicError.toPublicJson()), { status: publicError.httpStatus, headers });
}

const HYBRID_VARY_TOKENS = ["Accept", "Authorization", "Cookie"] as const;

function mergeVaryHeaders(existing: string | null, tokens: readonly string[]): string {
  if (existing === null || existing.trim() === "") {
    return tokens.join(", ");
  }
  const parts = existing
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const lower = new Set(parts.map((part) => part.toLowerCase()));
  if (lower.has("*")) {
    return "*";
  }
  for (const token of tokens) {
    if (!lower.has(token.toLowerCase())) {
      parts.push(token);
      lower.add(token.toLowerCase());
    }
  }
  return parts.join(", ");
}

function resolveResponseHeaders(response: Response, hasPublicSurface: boolean): Headers {
  if (!hasPublicSurface) {
    return response.headers;
  }
  const headers = new Headers(response.headers);
  headers.set("cache-control", "private, no-store");
  headers.set("vary", mergeVaryHeaders(headers.get("vary"), HYBRID_VARY_TOKENS));
  return headers;
}

export function createTalvyMcpHttpHandler<
  TCtx extends TalvyContext = TalvyContext,
>(config: TalvyMcpHttpConfig<TCtx>): (req: Request) => Promise<Response> {
  const enableJsonResponse = config.enableJsonResponse ?? true;
  if (config.resourceMetadataUrl !== undefined) {
    buildWwwAuthenticateHeader({ resourceMetadataUrl: config.resourceMetadataUrl });
  }

  return async (req: Request): Promise<Response> => {
    const authKind = inspectAuthorizationHeader(req);
    const challenge = resolveUnauthorizedWwwAuthenticate(authKind, {
      ...(config.resourceMetadataUrl !== undefined
        ? { resourceMetadataUrl: config.resourceMetadataUrl }
        : {}),
      ...(config.bearerChallenge !== undefined ? { bearerChallenge: config.bearerChallenge } : {}),
    });

    let ctx: TCtx | null;
    try {
      ctx = await config.getContext(req);
    } catch (error) {
      return toErrorResponse(error, challenge);
    }

    const hasValidSession = hasSession(ctx);
    if (!hasValidSession && (authKind !== "none" || !config.runtime.hasPublicSurface)) {
      return toErrorResponse(new TalvyError("UNAUTHORIZED", "Authentication required"), challenge);
    }

    if (!isAllowedMcpOrigin(req, config.allowedOrigins, config.requireOrigin)) {
      return toErrorResponse(
        new TalvyError("FORBIDDEN", "Cross-origin request rejected", {
          hint:
            config.allowedOrigins !== undefined
              ? "Add the request origin to allowedOrigins in the handler config."
              : "Send requests from a same-origin page or configure allowedOrigins in the handler config.",
        }),
        undefined,
      );
    }

    let request: Request;
    try {
      request = await limitRequest(req, config.maxBodyBytes);
    } catch (error) {
      return toErrorResponse(error, challenge);
    }

    const boundCtx: TCtx | null = hasValidSession ? ctx : null;
    const server = createTalvyMcpServer<TCtx>({
      name: config.name,
      version: config.version,
      runtime: config.runtime,
      resolveContext: () => boundCtx,
      ...(config.appEndpoint !== undefined
        ? { appEndpoint: config.appEndpoint }
        : {}),
      ...(config.approvalUrl !== undefined ? { approvalUrl: config.approvalUrl } : {}),
      ...(config.mcpApps !== undefined ? { mcpApps: config.mcpApps } : {}),
      ...(boundCtx !== null
        ? { resolveMcpAppsSupport: (activeCtx: TCtx) => lookupMcpAppsSupport(config.runtime, activeCtx) }
        : {}),
    });

    const transport = new WebStandardStreamableHTTPServerTransport({
      enableJsonResponse,
    });

    try {
      await server.connect(transport);
      const response = await transport.handleRequest(request);
      const caps = server.server.getClientCapabilities();
      if (caps !== undefined && boundCtx !== null) {
        rememberMcpAppsSupport(config.runtime, boundCtx, clientSupportsMcpApps(caps));
      }

      const responseHeaders = resolveResponseHeaders(response, config.runtime.hasPublicSurface);
      const contentType = response.headers.get("content-type") ?? "";
      if (contentType.includes("text/event-stream") && response.body !== null) {
        if (req.signal.aborted) {
          await server.close();
          return config.runtime.hasPublicSurface
            ? new Response(response.body, {
                status: response.status,
                statusText: response.statusText,
                headers: responseHeaders,
              })
            : response;
        }

        let closed = false;
        const closeServer = () => {
          if (closed) {
            return;
          }
          closed = true;
          req.signal.removeEventListener("abort", onAbort);
          void server.close().catch(() => undefined);
        };
        const onAbort = () => {
          closeServer();
        };
        req.signal.addEventListener("abort", onAbort, { once: true });

        const reader = response.body.getReader();
        const wrappedBody = new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const chunk = await reader.read();
              if (chunk.done) {
                controller.close();
                closeServer();
                return;
              }
              controller.enqueue(chunk.value);
            } catch (error) {
              closeServer();
              controller.error(error);
            }
          },
          async cancel(reason) {
            try {
              await reader.cancel(reason);
            } finally {
              closeServer();
            }
          },
        });

        return new Response(wrappedBody, {
          status: response.status,
          statusText: response.statusText,
          headers: responseHeaders,
        });
      }

      await server.close();
      return config.runtime.hasPublicSurface
        ? new Response(response.body, {
            status: response.status,
            statusText: response.statusText,
            headers: responseHeaders,
          })
        : response;
    } catch (error) {
      await server.close();
      return toErrorResponse(error, challenge);
    }
  };
}
