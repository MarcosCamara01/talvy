import {
  TalvyError,
  buildDiscoveryLinkHeader,
  buildWwwAuthenticateHeader,
  type TalvyContext,
} from "@talvy/core";
import {
  answerTalvyRequest,
  inspectAuthorizationHeader,
  resolveUnauthorizedWwwAuthenticate,
  type TalvyFetchHandlerConfig,
} from "@talvy/core/http";
import type { NextRequest, NextResponse } from "next/server.js";
import { toNextResponse } from "./response.js";
import { toErrorResponse, validateOrigin } from "./security.js";

const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const POST_ROUTES = new Set([
  "query",
  "expand",
  "action",
  "confirm",
  "confirmations",
  "ui-state",
]);
const NON_NEGATIVE_INT_PATTERN = /^\d+$/;

export interface TalvyNextRouteContext {
  readonly params: Promise<{
    readonly talvy?: readonly string[] | undefined;
  }>;
}

export interface TalvyNextHandlerConfig<TCtx extends TalvyContext>
  extends TalvyFetchHandlerConfig<TCtx, NextRequest> {}

export interface TalvyNextHandler {
  readonly GET: (
    req: NextRequest,
    routeCtx: TalvyNextRouteContext,
  ) => Promise<NextResponse>;
  readonly POST: (
    req: NextRequest,
    routeCtx: TalvyNextRouteContext,
  ) => Promise<NextResponse>;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isValidContext<TCtx extends TalvyContext>(value: unknown): value is TCtx {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  return (
    "tenantId" in value &&
    isNonEmptyString(value.tenantId) &&
    "userId" in value &&
    isNonEmptyString(value.userId) &&
    "sessionId" in value &&
    isNonEmptyString(value.sessionId) &&
    "roles" in value &&
    Array.isArray(value.roles) &&
    value.roles.every((role) => typeof role === "string")
  );
}

function resolveMaxBodyBytes(configured: number | undefined): number {
  if (configured === undefined) {
    return DEFAULT_MAX_BODY_BYTES;
  }
  if (!Number.isFinite(configured) || configured <= 0) {
    throw new TalvyError("INTERNAL_ERROR", "Invalid maxBodyBytes handler configuration");
  }
  return Math.trunc(configured);
}

function assertJsonContentType(req: Request): void {
  const raw = req.headers.get("content-type");
  if (raw === null) {
    throw new TalvyError("INVALID_INPUT", "Content-Type must be application/json", {
      httpStatus: 415,
    });
  }

  const parts = raw.split(";").map((part) => part.trim());
  const mediaType = parts[0]?.toLowerCase() ?? "";
  if (mediaType !== "application/json") {
    throw new TalvyError("INVALID_INPUT", "Content-Type must be application/json", {
      httpStatus: 415,
    });
  }

  for (const param of parts.slice(1)) {
    if (param === "") {
      continue;
    }
    const eqIndex = param.indexOf("=");
    if (eqIndex === -1) {
      continue;
    }
    const key = param.slice(0, eqIndex).trim().toLowerCase();
    if (key !== "charset") {
      continue;
    }
    const rawValue = param.slice(eqIndex + 1).trim();
    const unquoted =
      rawValue.length >= 2 && rawValue.startsWith('"') && rawValue.endsWith('"')
        ? rawValue.slice(1, -1)
        : rawValue;
    const charset = unquoted.trim().toLowerCase();
    if (charset !== "utf-8" && charset !== "utf8") {
      throw new TalvyError("INVALID_INPUT", "Content-Type charset must be utf-8", {
        httpStatus: 415,
      });
    }
  }
}

async function readValidatedUtf8Body(req: Request, maxBytes: number): Promise<string> {
  const refuseOversized = (): never => {
    throw new TalvyError("INVALID_INPUT", `The request body is larger than ${maxBytes} bytes`, {
      httpStatus: 413,
      hint: "Send less at once, or raise maxBodyBytes in the handler config.",
    });
  };

  const contentLengthHeader = req.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const trimmed = contentLengthHeader.trim();
    if (!NON_NEGATIVE_INT_PATTERN.test(trimmed)) {
      throw new TalvyError("INVALID_INPUT", "Invalid Content-Length header", {
        httpStatus: 400,
      });
    }
    if (Number(trimmed) > maxBytes) {
      refuseOversized();
    }
  }

  const decoder = new TextDecoder("utf-8", { fatal: true });
  const reader = req.body?.getReader();

  try {
    if (reader === undefined) {
      const buffer = new Uint8Array(await req.arrayBuffer());
      if (buffer.byteLength > maxBytes) {
        refuseOversized();
      }
      return decoder.decode(buffer);
    }

    let text = "";
    let size = 0;
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      size += chunk.value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        refuseOversized();
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
    return text + decoder.decode();
  } catch (error) {
    if (error instanceof TalvyError) {
      throw error;
    }
    throw new TalvyError("INVALID_INPUT", "Request body must be valid UTF-8", {
      httpStatus: 400,
      cause: error,
    });
  }
}

function buildForwardedPostRequest(req: Request, bodyText: string): Request {
  const headers = new Headers(req.headers);
  headers.delete("content-length");
  return new Request(req.url, {
    method: req.method,
    headers,
    body: bodyText,
    ...(req.signal !== undefined ? { signal: req.signal } : {}),
  });
}

function stripResponseBodyForHead(response: Response): Response {
  if (response.body !== null) {
    void response.body.cancel().catch(() => undefined);
  }
  return new Response(null, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

/** The client API for `app/api/talvy/[...talvy]/route.ts`. Outside Next.js, use `createTalvyFetchHandler`. */
export function createTalvyHandler<TCtx extends TalvyContext>(
  config: TalvyNextHandlerConfig<TCtx>,
): TalvyNextHandler {
  if (config.resourceMetadataUrl !== undefined) {
    buildWwwAuthenticateHeader({ resourceMetadataUrl: config.resourceMetadataUrl });
  }
  let discoveryLink: string | undefined;
  if (config.discoveryLinkHeader !== undefined) {
    if (typeof config.discoveryLinkHeader === "string") {
      if (CONTROL_CHAR_PATTERN.test(config.discoveryLinkHeader)) {
        throw new TalvyError("INVALID_INPUT", "Invalid discoveryLinkHeader value");
      }
      discoveryLink = config.discoveryLinkHeader;
    } else {
      discoveryLink = buildDiscoveryLinkHeader(config.discoveryLinkHeader);
    }
  }

  const answer = async (
    req: NextRequest,
    routeCtx: TalvyNextRouteContext,
  ): Promise<NextResponse> => {
    const authKind = inspectAuthorizationHeader(req);
    try {
      const { talvy } = await routeCtx.params;
      const segment = Array.isArray(talvy) && talvy.length === 1 ? talvy[0] : undefined;

      const rawCtx = await config.getContext(req);
      const ctx = isValidContext<TCtx>(rawCtx) ? rawCtx : null;
      const method = req.method.toUpperCase();
      const canServeAnonymous =
        ctx === null &&
        authKind === "none" &&
        config.runtime.hasPublicSurface &&
        method === "POST" &&
        (segment === "query" || segment === "expand" || segment === "action");

      if (ctx === null && !canServeAnonymous) {
        throw new TalvyError("UNAUTHORIZED", "Authentication required", {
          hint: "Sign in or establish a valid server session before calling Talvy endpoints.",
        });
      }

      const resolvedConfig: TalvyFetchHandlerConfig<TCtx, Request> = {
        ...config,
        getContext: () => ctx,
      };

      if (method === "GET" || method === "HEAD") {
        const response = await answerTalvyRequest(resolvedConfig, req, segment);
        return toNextResponse(
          method === "HEAD" ? stripResponseBodyForHead(response) : response,
          { noStore: true },
        );
      }

      if (
        !validateOrigin(req, config.allowedOrigins, {
          ...(config.requireOrigin !== undefined ? { requireOrigin: config.requireOrigin } : {}),
        })
      ) {
        throw new TalvyError("FORBIDDEN", "Cross-origin request rejected", {
          hint:
            config.allowedOrigins !== undefined
              ? "Add the request origin to allowedOrigins in the handler config."
              : "Send requests from a same-origin page or configure allowedOrigins in the handler config.",
        });
      }

      if (method !== "POST" || segment === undefined || !POST_ROUTES.has(segment)) {
        throw new TalvyError("NOT_FOUND", "Unknown Talvy route");
      }

      assertJsonContentType(req);
      const maxBodyBytes = resolveMaxBodyBytes(config.maxBodyBytes);
      const bodyText = await readValidatedUtf8Body(req, maxBodyBytes);
      const forwardedReq = buildForwardedPostRequest(req, bodyText);
      const response = await answerTalvyRequest(resolvedConfig, forwardedReq, segment);
      return toNextResponse(response, { noStore: true });
    } catch (error) {
      const response = toErrorResponse(error);
      if (response.status === 401) {
        const wwwAuthenticate = resolveUnauthorizedWwwAuthenticate(authKind, {
          ...(config.resourceMetadataUrl !== undefined
            ? { resourceMetadataUrl: config.resourceMetadataUrl }
            : {}),
        });
        if (wwwAuthenticate !== undefined) {
          response.headers.set("www-authenticate", wwwAuthenticate);
        }
        if (discoveryLink !== undefined) {
          response.headers.set("link", discoveryLink);
        }
      }
      if (req.method.toUpperCase() === "HEAD") {
        return toNextResponse(stripResponseBodyForHead(response), { noStore: true });
      }
      return response;
    }
  };
  return { GET: answer, POST: answer };
}
