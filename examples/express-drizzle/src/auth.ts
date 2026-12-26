import { createHmac, timingSafeEqual } from "node:crypto";
import type { TalvyContext } from "@talvy/core";
import type { Request as ExpressRequest } from "express";
import { z } from "zod";

export const SESSION_COOKIE_NAME = "talvy_ops_session";

const DEFAULT_DEV_SIGNING_KEY = "local-dev-express-drizzle-signing-key";

const sessionPayloadSchema = z.strictObject({
  tenantId: z.string().min(1),
  userId: z.string().min(1),
  sessionId: z.string().min(1),
  roles: z.array(z.string().min(1)).min(1),
});

export interface SessionAuthConfig {
  readonly signingKey?: string;
}

function resolveSigningKey(config?: SessionAuthConfig): string {
  const fromConfig = config?.signingKey?.trim();
  if (fromConfig !== undefined && fromConfig.length > 0) {
    return fromConfig;
  }
  const fromEnv = process.env["SESSION_SIGNING_KEY"]?.trim();
  if (fromEnv !== undefined && fromEnv.length > 0) {
    return fromEnv;
  }
  return DEFAULT_DEV_SIGNING_KEY;
}

function computeSignature(payloadB64: string, signingKey: string): Buffer {
  return createHmac("sha256", signingKey).update(payloadB64).digest();
}

export function signSessionToken(
  ctx: TalvyContext,
  config?: SessionAuthConfig,
): string {
  const payload = sessionPayloadSchema.parse({
    tenantId: ctx.tenantId,
    userId: ctx.userId,
    sessionId: ctx.sessionId,
    roles: [...ctx.roles],
  });
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signatureB64 = computeSignature(payloadB64, resolveSigningKey(config)).toString("base64url");
  return `${payloadB64}.${signatureB64}`;
}

export function verifySessionToken(
  token: string,
  config?: SessionAuthConfig,
): TalvyContext | null {
  const dotIndex = token.indexOf(".");
  if (dotIndex <= 0 || dotIndex !== token.lastIndexOf(".")) {
    return null;
  }

  const payloadB64 = token.slice(0, dotIndex);
  const signatureB64 = token.slice(dotIndex + 1);
  if (payloadB64.length === 0 || signatureB64.length === 0) {
    return null;
  }

  let providedSig: Buffer;
  try {
    providedSig = Buffer.from(signatureB64, "base64url");
  } catch {
    return null;
  }

  const expectedSig = computeSignature(payloadB64, resolveSigningKey(config));
  if (
    providedSig.length !== expectedSig.length ||
    !timingSafeEqual(providedSig, expectedSig)
  ) {
    return null;
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
  } catch {
    return null;
  }

  const parsed = sessionPayloadSchema.safeParse(decoded);
  if (!parsed.success) {
    return null;
  }

  return {
    tenantId: parsed.data.tenantId,
    userId: parsed.data.userId,
    sessionId: parsed.data.sessionId,
    roles: parsed.data.roles,
  };
}

function readCookie(cookieHeader: string | null, name: string): string | null {
  if (cookieHeader === null || cookieHeader.trim().length === 0) {
    return null;
  }
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }
    if (trimmed.slice(0, eqIndex).trim() !== name) {
      continue;
    }
    const raw = trimmed.slice(eqIndex + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return null;
}

function readBearerToken(authHeader: string | null): string | null {
  if (authHeader === null) {
    return null;
  }
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  return match?.[1] ?? null;
}

function resolveFromRawHeaders(
  authorization: string | null,
  cookie: string | null,
  config?: SessionAuthConfig,
): TalvyContext | null {
  const token =
    readBearerToken(authorization) ?? readCookie(cookie, SESSION_COOKIE_NAME);
  if (token === null) {
    return null;
  }
  return verifySessionToken(token, config);
}

export function createFetchSessionResolver(
  config?: SessionAuthConfig,
): (req: Request) => TalvyContext | null {
  return (req: Request): TalvyContext | null =>
    resolveFromRawHeaders(
      req.headers.get("authorization"),
      req.headers.get("cookie"),
      config,
    );
}

export function resolveExpressSession(
  req: ExpressRequest,
  config?: SessionAuthConfig,
): TalvyContext | null {
  const authHeader =
    typeof req.headers.authorization === "string" ? req.headers.authorization : null;
  const cookieHeader =
    typeof req.headers.cookie === "string" ? req.headers.cookie : null;
  return resolveFromRawHeaders(authHeader, cookieHeader, config);
}
