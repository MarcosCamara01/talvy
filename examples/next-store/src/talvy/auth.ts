import type { TalvyContext } from "@talvy/core";
import { z } from "zod";

export const SESSION_COOKIE_NAME = "talvy_session";

// Next bundles routes separately. Share a random fallback for the lifetime of this demo server.
const server: typeof globalThis & { talvySessionSecret?: string } = globalThis;
const DEFAULT_TENANT_ID = "demo-store";
export const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24;

const sessionPayloadSchema = z.strictObject({
  tenantId: z.string().min(1),
  userId: z.string().min(1),
  sessionId: z.string().min(1),
  roles: z.array(z.string().min(1)).min(1),
  expiresAt: z.number().int().positive(),
});

export interface MintSessionInput {
  readonly tenantId?: string;
  readonly userId?: string;
  readonly sessionId?: string;
}

export interface MintedSession {
  readonly token: string;
  readonly ctx: TalvyContext;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function getSessionSecret(): string {
  const configured = process.env["TALVY_SESSION_SECRET"];
  return configured !== undefined && configured.trim().length > 0
    ? configured
    : (server.talvySessionSecret ??= crypto.randomUUID());
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return globalThis.crypto.subtle.importKey(
    "raw",
    textEncoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) {
    return null;
  }
  const padded = value
    .replaceAll("-", "+")
    .replaceAll("_", "/")
    .padEnd(Math.ceil(value.length / 4) * 4, "=");
  try {
    const binary = atob(padded);
    const buffer = new ArrayBuffer(binary.length);
    const bytes = new Uint8Array(buffer);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function readCookieValue(cookieHeader: string | null, name: string): string | null {
  if (cookieHeader === null || cookieHeader.trim() === "") {
    return null;
  }
  const segments = cookieHeader.split(";");
  for (const segment of segments) {
    const trimmed = segment.trim();
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }
    const key = trimmed.slice(0, eqIndex).trim();
    if (key !== name) {
      continue;
    }
    const rawValue = trimmed.slice(eqIndex + 1).trim();
    try {
      return decodeURIComponent(rawValue);
    } catch {
      return rawValue;
    }
  }
  return null;
}

export async function mintSessionToken(
  input?: MintSessionInput,
): Promise<MintedSession> {
  const tenantId = input?.tenantId?.trim() || DEFAULT_TENANT_ID;
  const userId =
    input?.userId?.trim() || `buyer_${globalThis.crypto.randomUUID()}`;
  const sessionId =
    input?.sessionId?.trim() || `sess_${globalThis.crypto.randomUUID()}`;

  const ctx: TalvyContext = {
    tenantId,
    userId,
    sessionId,
    roles: ["buyer"],
  };

  const expiresAt = Date.now() + SESSION_MAX_AGE_SECONDS * 1000;
  const payloadBytes = textEncoder.encode(JSON.stringify({ ...ctx, expiresAt }));
  const payloadB64 = encodeBase64Url(payloadBytes);
  const key = await importHmacKey(getSessionSecret());
  const signatureBuffer = await globalThis.crypto.subtle.sign(
    "HMAC",
    key,
    textEncoder.encode(payloadB64),
  );
  const signatureB64 = encodeBase64Url(new Uint8Array(signatureBuffer));

  return {
    token: `${payloadB64}.${signatureB64}`,
    ctx,
  };
}

export async function verifySessionToken(
  token: string,
  now = Date.now(),
): Promise<TalvyContext | null> {
  const parts = token.split(".");
  if (parts.length !== 2) {
    return null;
  }
  const [payloadB64, signatureB64] = parts;
  if (
    payloadB64 === undefined ||
    signatureB64 === undefined ||
    payloadB64.length === 0 ||
    signatureB64.length === 0
  ) {
    return null;
  }

  const signatureBytes = decodeBase64Url(signatureB64);
  if (signatureBytes === null) {
    return null;
  }

  const key = await importHmacKey(getSessionSecret());
  const validSignature = await globalThis.crypto.subtle.verify(
    "HMAC",
    key,
    signatureBytes,
    textEncoder.encode(payloadB64),
  );
  if (!validSignature) {
    return null;
  }

  const payloadBytes = decodeBase64Url(payloadB64);
  if (payloadBytes === null) {
    return null;
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(textDecoder.decode(payloadBytes));
  } catch {
    return null;
  }

  const parsed = sessionPayloadSchema.safeParse(decoded);
  if (!parsed.success || parsed.data.expiresAt <= now) {
    return null;
  }

  return {
    tenantId: parsed.data.tenantId,
    userId: parsed.data.userId,
    sessionId: parsed.data.sessionId,
    roles: parsed.data.roles,
  };
}

export async function getServerTalvyContext(
  req: Request,
): Promise<TalvyContext | null> {
  const token = readCookieValue(req.headers.get("cookie"), SESSION_COOKIE_NAME);
  if (token === null) {
    return null;
  }
  return verifySessionToken(token);
}

export function buildSessionSetCookieHeader(token: string): string {
  // Omit Secure on local HTTP so `next start` works over 127.0.0.1 in development and E2E tests.
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${SESSION_MAX_AGE_SECONDS}`;
}
