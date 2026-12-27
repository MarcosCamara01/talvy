import { TalvyError, type TalvyContext } from "@talvy/core";
import { createTalvyWellKnownFetchHandler, type TalvyWellKnownOptions } from "@talvy/core/http";
import { NextResponse, type NextRequest } from "next/server.js";
import { toNextResponse } from "./response.js";

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const WHITESPACE_PATTERN = /\s/;

export type TalvyWellKnownHandlerOptions<TCtx extends TalvyContext = TalvyContext> =
  TalvyWellKnownOptions<TCtx>;

export type TalvyWellKnownHandler = (
  req?: NextRequest | Request,
) => Promise<NextResponse> | NextResponse;

function hasTraversalSegment(pathname: string): boolean {
  for (const segment of pathname.split("/")) {
    let decoded = segment;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return true;
    }
    if (decoded === ".." || decoded === "." || decoded.includes("/") || decoded.includes("\\")) {
      return true;
    }
  }
  return false;
}

function assertSafeDiscoveryEndpoint(label: string, value: string): void {
  if (
    value === "" ||
    CONTROL_CHAR_PATTERN.test(value) ||
    WHITESPACE_PATTERN.test(value) ||
    value.includes("\\") ||
    value.includes("?") ||
    value.includes("#")
  ) {
    throw new TalvyError("INVALID_INPUT", `Unsafe discovery endpoint "${label}"`);
  }

  if (value.startsWith("/")) {
    if (value.startsWith("//") || hasTraversalSegment(value)) {
      throw new TalvyError("INVALID_INPUT", `Unsafe discovery endpoint "${label}"`);
    }
    return;
  }

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new TalvyError("INVALID_INPUT", `Unsafe discovery endpoint "${label}"`);
  }

  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    hasTraversalSegment(parsed.pathname)
  ) {
    throw new TalvyError("INVALID_INPUT", `Unsafe discovery endpoint "${label}"`);
  }
}

function validateWellKnownOptions<TCtx extends TalvyContext>(
  options: TalvyWellKnownHandlerOptions<TCtx>,
): void {
  if (options.cacheControl !== undefined) {
    if (
      options.cacheControl.trim() === "" ||
      CONTROL_CHAR_PATTERN.test(options.cacheControl)
    ) {
      throw new TalvyError("INVALID_INPUT", "Invalid Cache-Control header value");
    }
  }

  const endpoints = "manifest" in options ? options.manifest.endpoints : options.endpoints;
  if (endpoints !== undefined) {
    if (endpoints.rpc !== undefined) {
      assertSafeDiscoveryEndpoint("rpc", endpoints.rpc);
    }
    if (endpoints.mcp !== undefined) {
      assertSafeDiscoveryEndpoint("mcp", endpoints.mcp);
    }
    if (endpoints.manifest !== undefined) {
      assertSafeDiscoveryEndpoint("manifest", endpoints.manifest);
    }
  }
}

export function createTalvyWellKnownHandler<TCtx extends TalvyContext = TalvyContext>(
  options: TalvyWellKnownHandlerOptions<TCtx>,
): TalvyWellKnownHandler {
  validateWellKnownOptions(options);
  const answer = createTalvyWellKnownFetchHandler(options);

  return async function GET(req) {
    if (req !== undefined) {
      const method = req.method.toUpperCase();
      if (method !== "GET" && method !== "HEAD") {
        return NextResponse.json(
          { error: { code: "INVALID_INPUT", message: "Method not allowed" } },
          {
            status: 405,
            headers: {
              allow: "GET, HEAD",
              "cache-control": "no-store",
              "content-type": "application/json; charset=utf-8",
              "x-content-type-options": "nosniff",
            },
          },
        );
      }
    }

    return toNextResponse(await answer(req));
  };
}
