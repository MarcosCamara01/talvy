import {
  buildDiscoveryLinkHeader,
  createDiscoveryHandler,
  type CreateDiscoveryHandlerOptions,
  type DiscoveryPathsOptions,
  type TalvyContext,
  type TalvyRuntime,
} from "@talvy/core";
import type { NextRequest, NextResponse } from "next/server.js";
import { toNextResponse } from "./response.js";

export interface CreateNextDiscoveryHandlerOptions<TCtx extends TalvyContext = TalvyContext>
  extends Omit<CreateDiscoveryHandlerOptions<TCtx>, "getContext"> {
  readonly getContext?: (
    request: NextRequest | Request,
  ) => Promise<TCtx | null> | TCtx | null;
}

export type TalvyNextDiscoveryHandler = (
  request: NextRequest | Request,
) => Promise<NextResponse | null>;

export interface WithTalvyDiscoveryHeadersOptions extends DiscoveryPathsOptions {
  /** Adds `Accept` to the `Vary` header when the route also negotiates `Accept: text/markdown`. */
  readonly varyAccept?: boolean;
}

function mergeVaryHeader(existing: string | null, token: string): string {
  if (existing === null || existing.trim() === "") {
    return token;
  }
  const parts = existing
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const lower = new Set(parts.map((part) => part.toLowerCase()));
  if (lower.has("*")) return "*";
  if (!lower.has(token.toLowerCase())) {
    parts.push(token);
  }
  return parts.join(", ");
}

/**
 * Next.js App Router / middleware wrapper over `createDiscoveryHandler` from `@talvy/core`.
 * Returns `null` when the request does not match a discovery route or Markdown negotiation rule.
 */
export function createNextDiscoveryHandler<TCtx extends TalvyContext>(
  runtime: TalvyRuntime<TCtx>,
  options: CreateNextDiscoveryHandlerOptions<TCtx> = {},
): TalvyNextDiscoveryHandler {
  const { getContext, ...rest } = options;
  const handle = createDiscoveryHandler(runtime, {
    ...rest,
    ...(getContext !== undefined ? { getContext: (req) => getContext(req) } : {}),
  });

  return async function handleNextDiscovery(
    request: NextRequest | Request,
  ): Promise<NextResponse | null> {
    const response = await handle(request);
    return response === null ? null : toNextResponse(response);
  };
}

/**
 * Attaches RFC 8288 Talvy discovery `Link` headers (and optional `Vary: Accept`) to a Next.js response,
 * preserving existing status, body, and headers.
 */
export function withTalvyDiscoveryHeaders(
  response: Response | NextResponse,
  options?: WithTalvyDiscoveryHeadersOptions,
): NextResponse {
  const linkHeader = buildDiscoveryLinkHeader(options);
  const next = toNextResponse(response);
  const existingLink = next.headers.get("link");
  next.headers.set(
    "link",
    existingLink !== null && existingLink.trim() !== ""
      ? `${existingLink}, ${linkHeader}`
      : linkHeader,
  );
  if (options?.varyAccept === true) {
    next.headers.set("vary", mergeVaryHeader(next.headers.get("vary"), "Accept"));
  }
  return next;
}
