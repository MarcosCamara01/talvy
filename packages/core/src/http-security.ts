import { toPublicError } from "./errors.js";
import type { TalvyContext } from "./types.js";

export function hasSession<TCtx extends TalvyContext>(ctx: TCtx | null): ctx is TCtx {
  return ctx != null &&
    [ctx.tenantId, ctx.userId, ctx.sessionId].every((id) => typeof id === "string" && id.trim() !== "") &&
    Array.isArray(ctx.roles) && ctx.roles.every((role) => typeof role === "string");
}

export type AuthorizationHeaderKind = "none" | "bearer" | "other";

/**
 * Classifies an incoming HTTP `Authorization` header so hybrid public+private endpoints
 * fail closed (`401`) on invalid credentials instead of downgrading to anonymous access.
 */
export function inspectAuthorizationHeader(req: Request | undefined): AuthorizationHeaderKind {
  const raw = req?.headers.get("authorization");
  if (raw === null || raw === undefined) {
    return "none";
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return "none";
  }
  return /^Bearer(?:\s|$)/i.test(trimmed) ? "bearer" : "other";
}

export function hasAuthorizationHeader(req: Request | undefined): boolean {
  return inspectAuthorizationHeader(req) !== "none";
}

export interface ValidateOriginOptions {
  readonly requireOrigin?: boolean;
}

const SAFE_HTTP_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const STRICT_ORIGIN_PATTERN = /^https?:\/\/[^/?#@\s\u0000-\u001f\u007f]+$/i;
const IPV6_HOST_PATTERN = /^\[[0-9a-fA-F:]+\](?::[0-9]{1,5})?$/;
const HOSTNAME_HOST_PATTERN = /^[a-zA-Z0-9.-]+(?::[0-9]{1,5})?$/;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

function isHttpProtocol(protocol: string): boolean {
  return protocol === "http:" || protocol === "https:";
}

function parseStrictOrigin(raw: string): string | null {
  if (!STRICT_ORIGIN_PATTERN.test(raw) || raw.endsWith(":")) {
    return null;
  }
  try {
    const parsed = new URL(raw);
    if (
      !isHttpProtocol(parsed.protocol) ||
      parsed.origin === "null" ||
      parsed.username !== "" ||
      parsed.password !== "" ||
      parsed.pathname !== "/" ||
      parsed.search !== "" ||
      parsed.hash !== ""
    ) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function parseAllowedOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  const withoutTrailingSlash =
    trimmed.endsWith("/") && !trimmed.endsWith("//") ? trimmed.slice(0, -1) : trimmed;
  return parseStrictOrigin(withoutTrailingSlash);
}

function parseRefererOrigin(raw: string): string | null {
  if (raw === "" || CONTROL_CHAR_PATTERN.test(raw) || raw !== raw.trim()) {
    return null;
  }
  try {
    const parsed = new URL(raw);
    if (
      !isHttpProtocol(parsed.protocol) ||
      parsed.origin === "null" ||
      parsed.username !== "" ||
      parsed.password !== ""
    ) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function parseHostHeader(raw: string, protocol: string): string | null {
  if (!isHttpProtocol(protocol) || raw === "" || CONTROL_CHAR_PATTERN.test(raw)) {
    return null;
  }
  if (raw !== raw.trim() || raw.endsWith(":")) {
    return null;
  }
  if (!IPV6_HOST_PATTERN.test(raw) && !HOSTNAME_HOST_PATTERN.test(raw)) {
    return null;
  }
  try {
    const candidate = new URL(`${protocol}//${raw}`);
    if (
      candidate.origin === "null" ||
      candidate.pathname !== "/" ||
      candidate.username !== "" ||
      candidate.password !== "" ||
      candidate.search !== "" ||
      candidate.hash !== ""
    ) {
      return null;
    }
    return candidate.origin;
  } catch {
    return null;
  }
}

function resolveRequestOwnOrigins(req: Request): Set<string> {
  const ownOrigins = new Set<string>();
  let url: URL;
  try {
    url = new URL(req.url);
  } catch {
    return ownOrigins;
  }

  if (isHttpProtocol(url.protocol) && url.origin !== "null") {
    ownOrigins.add(url.origin);
  }

  const hostHeader = req.headers.get("host");
  if (hostHeader !== null) {
    const hostOrigin = parseHostHeader(hostHeader, url.protocol);
    if (hostOrigin !== null) {
      ownOrigins.add(hostOrigin);
    }
  }

  return ownOrigins;
}

function isTrustedOrigin(
  candidateOrigin: string,
  req: Request,
  allowedOrigins?: readonly string[],
): boolean {
  if (allowedOrigins !== undefined) {
    for (const allowed of allowedOrigins) {
      const normalizedAllowed = parseAllowedOrigin(allowed);
      if (normalizedAllowed !== null && normalizedAllowed === candidateOrigin) {
        return true;
      }
    }
    return false;
  }

  return resolveRequestOwnOrigins(req).has(candidateOrigin);
}

/**
 * Whether a state-changing request comes from a trusted origin. When `allowedOrigins` is supplied, it acts as an
 * exclusive allowlist (blocking DNS rebinding via `Host`); when omitted, the server's own origin is accepted.
 */
export function validateOrigin(
  req: Request,
  allowedOrigins?: readonly string[],
  options?: ValidateOriginOptions,
): boolean {
  if (SAFE_HTTP_METHODS.has(req.method.toUpperCase())) {
    return true;
  }

  const originHeader = req.headers.get("origin");
  if (originHeader !== null) {
    const normalizedOrigin = parseStrictOrigin(originHeader);
    if (normalizedOrigin === null) {
      return false;
    }
    return isTrustedOrigin(normalizedOrigin, req, allowedOrigins);
  }

  if (options?.requireOrigin === true) {
    return false;
  }

  const secFetchSite = req.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (secFetchSite === "cross-site") {
    return false;
  }

  const refererHeader = req.headers.get("referer");
  if (refererHeader !== null) {
    const refererOrigin = parseRefererOrigin(refererHeader);
    if (refererOrigin === null) {
      return false;
    }
    return isTrustedOrigin(refererOrigin, req, allowedOrigins);
  }

  return true;
}

/** Turns any error into a JSON answer. What is not a `TalvyError` goes to the server log and out as a plain 500. */
export function toErrorResponse(error: unknown): Response {
  const publicError = toPublicError(error);
  return Response.json(publicError.toPublicJson(), { status: publicError.httpStatus });
}
