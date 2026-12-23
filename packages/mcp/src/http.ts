import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  TalvyError,
  toPublicError,
  type TalvyContext,
  type TalvyRuntime,
} from "@talvy/core";
import { createTalvyMcpServer } from "./server.js";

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
    });

    const transport = new WebStandardStreamableHTTPServerTransport({
      enableJsonResponse,
    });

    try {
      await server.connect(transport);
      const response = await transport.handleRequest(req);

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
