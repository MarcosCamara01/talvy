import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  TalvyError,
  toPublicError,
  type TalvyContext,
  type TalvyRuntime,
} from "@talvy/core";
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

export interface TalvyMcpHttpConfig<TCtx extends TalvyContext = TalvyContext> {
  readonly name: string;
  readonly version: string;
  readonly runtime: TalvyRuntime<TCtx>;
  readonly getContext: (req: Request) => Promise<TCtx | null> | TCtx | null;
  readonly appEndpoint?: string;
  readonly enableJsonResponse?: boolean;
  /** Your page where a person approves an irreversible action. The agent gets the link, so it can pass it on. */
  readonly approvalUrl?: (confirmationId: string) => string;
  /**
   * Where the app publishes its OAuth protected resource metadata (RFC 9728). Every 401 then points there, and that
   * is how clients such as ChatGPT find out where people sign in.
   */
  readonly resourceMetadataUrl?: string;
  /** Controls whether UI cards are attached under `CallToolResult._meta.talvyCard` (default `"auto"`). */
  readonly mcpApps?: McpAppsMode;
}

function toErrorResponse(error: unknown, resourceMetadataUrl: string | undefined): Response {
  const publicError = toPublicError(error);
  const headers = new Headers({ "content-type": "application/json; charset=utf-8" });
  if (publicError.httpStatus === 401 && resourceMetadataUrl !== undefined) {
    headers.set("www-authenticate", `Bearer resource_metadata="${resourceMetadataUrl}"`);
  }
  return new Response(JSON.stringify(publicError.toPublicJson()), { status: publicError.httpStatus, headers });
}

export function createTalvyMcpHttpHandler<
  TCtx extends TalvyContext = TalvyContext,
>(config: TalvyMcpHttpConfig<TCtx>): (req: Request) => Promise<Response> {
  const enableJsonResponse = config.enableJsonResponse ?? true;

  return async (req: Request): Promise<Response> => {
    let ctx: TCtx | null;
    try {
      ctx = await config.getContext(req);
    } catch (error) {
      return toErrorResponse(error, config.resourceMetadataUrl);
    }

    if (ctx === null) {
      return toErrorResponse(new TalvyError("UNAUTHORIZED", "Authentication required"), config.resourceMetadataUrl);
    }

    const boundCtx = ctx;
    const server = createTalvyMcpServer({
      name: config.name,
      version: config.version,
      runtime: config.runtime,
      resolveContext: () => boundCtx,
      ...(config.appEndpoint !== undefined
        ? { appEndpoint: config.appEndpoint }
        : {}),
      ...(config.approvalUrl !== undefined ? { approvalUrl: config.approvalUrl } : {}),
      ...(config.mcpApps !== undefined ? { mcpApps: config.mcpApps } : {}),
      resolveMcpAppsSupport: (activeCtx) => lookupMcpAppsSupport(config.runtime, activeCtx),
    });

    const transport = new WebStandardStreamableHTTPServerTransport({
      enableJsonResponse,
    });

    try {
      await server.connect(transport);
      const response = await transport.handleRequest(req);
      const caps = server.server.getClientCapabilities();
      if (caps !== undefined) {
        rememberMcpAppsSupport(config.runtime, boundCtx, clientSupportsMcpApps(caps));
      }

      const contentType = response.headers.get("content-type") ?? "";
      if (contentType.includes("text/event-stream")) {
        if (req.signal.aborted) {
          await server.close();
        } else {
          req.signal.addEventListener(
            "abort",
            () => {
              void server.close();
            },
            { once: true },
          );
        }
      } else {
        await server.close();
      }

      return response;
    } catch (error) {
      await server.close();
      return toErrorResponse(error, config.resourceMetadataUrl);
    }
  };
}
