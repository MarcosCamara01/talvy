import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  isTalvyError,
  TalvyError,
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
}

function jsonErrorResponse(error: TalvyError): Response {
  return new Response(JSON.stringify(error.toPublicJson()), {
    status: error.httpStatus,
    headers: {
      "content-type": "application/json; charset=utf-8",
    },
  });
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
      if (isTalvyError(error)) {
        return jsonErrorResponse(error);
      }
      return jsonErrorResponse(
        new TalvyError("INTERNAL_ERROR", "Internal server error"),
      );
    }

    if (ctx === null) {
      return jsonErrorResponse(
        new TalvyError("UNAUTHORIZED", "Authentication required"),
      );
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
      if (isTalvyError(error)) {
        return jsonErrorResponse(error);
      }
      return jsonErrorResponse(
        new TalvyError("INTERNAL_ERROR", "Internal server error"),
      );
    }
  };
}
