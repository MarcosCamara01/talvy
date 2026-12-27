import { toPublicError } from "./errors.js";
import type { TalvyContext } from "./types.js";

export function hasSession(ctx: TalvyContext | null): ctx is TalvyContext {
  return ctx != null &&
    [ctx.tenantId, ctx.userId, ctx.sessionId].every((id) => typeof id === "string" && id.trim() !== "") &&
    Array.isArray(ctx.roles) && ctx.roles.every((role) => typeof role === "string");
}

export interface ValidateOriginOptions {
  readonly requireOrigin?: boolean;
}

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

function resolveRequestOwnOrigins(req: Request): Set<string> {
  const ownOrigins = new Set<string>();
  const url = new URL(req.url);
  if (url.origin !== "null") {
    ownOrigins.add(url.origin);
  }

  const hostHeader = req.headers.get("host");
  if (hostHeader !== null && hostHeader.trim() !== "") {
    try {
      const candidate = new URL(`${url.protocol}//${hostHeader.trim()}`);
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

/** Whether a POST comes from the server's own origin or an allowed one. Every other method passes. */
export function validateOrigin(
  req: Request,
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

/** Turns any error into a JSON answer. What is not a `TalvyError` goes to the server log and out as a plain 500. */
export function toErrorResponse(error: unknown): Response {
  const publicError = toPublicError(error);
  return Response.json(publicError.toPublicJson(), { status: publicError.httpStatus });
}
