import { isTalvyError, type TalvyPublicErrorJson } from "@talvy/core";
import { NextResponse, type NextRequest } from "next/server";

export interface ValidateOriginOptions {
  readonly requireOrigin?: boolean;
}

const INTERNAL_ERROR_PAYLOAD: TalvyPublicErrorJson = {
  error: {
    code: "INTERNAL_ERROR",
    message: "Internal server error",
  },
};

function normalizeOrigin(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.origin === "null") {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function resolveRequestOwnOrigins(req: NextRequest): Set<string> {
  const ownOrigins = new Set<string>();

  const nextUrlOrigin = normalizeOrigin(req.nextUrl.origin);
  if (nextUrlOrigin !== null) {
    ownOrigins.add(nextUrlOrigin);
  }

  const hostHeader = req.headers.get("host");
  if (hostHeader !== null && hostHeader.trim() !== "") {
    const protocol = req.nextUrl.protocol || "http:";
    try {
      const candidate = new URL(`${protocol}//${hostHeader.trim()}`);
      if (
        candidate.origin !== "null" &&
        candidate.pathname === "/" &&
        candidate.username === "" &&
        candidate.password === "" &&
        candidate.search === "" &&
        candidate.hash === ""
      ) {
        ownOrigins.add(candidate.origin);
      }
    } catch {
      // Ignore malformed Host headers.
    }
  }

  return ownOrigins;
}

export function validateOrigin(
  req: NextRequest,
  allowedOrigins?: readonly string[],
  options?: ValidateOriginOptions,
): boolean {
  if (req.method.toUpperCase() !== "POST") {
    return true;
  }

  const originHeader = req.headers.get("origin");
  if (originHeader === null) {
    return options?.requireOrigin !== true;
  }

  const normalizedOrigin = normalizeOrigin(originHeader);
  if (normalizedOrigin === null) {
    return false;
  }

  if (allowedOrigins !== undefined) {
    for (const allowed of allowedOrigins) {
      const normalizedAllowed = normalizeOrigin(allowed);
      if (normalizedAllowed !== null && normalizedAllowed === normalizedOrigin) {
        return true;
      }
    }
  }

  const ownOrigins = resolveRequestOwnOrigins(req);
  return ownOrigins.has(normalizedOrigin);
}

export function toErrorResponse(error: unknown): NextResponse<TalvyPublicErrorJson> {
  if (isTalvyError(error)) {
    return NextResponse.json(error.toPublicJson(), { status: error.httpStatus });
  }
  return NextResponse.json(INTERNAL_ERROR_PAYLOAD, { status: 500 });
}
