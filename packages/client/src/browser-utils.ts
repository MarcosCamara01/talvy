import {
  TalvyError,
  type PendingConfirmationView,
  type TalvyErrorCode,
} from "@talvy/core/client";

export const TALVY_CONFIRMATION_REQUIRED_EVENT =
  "talvy:confirmation-required" as const;

export const DEFAULT_HUMAN_QUERY_PARAM = "talvy_ui";

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const MAX_JSON_DEPTH = 64;

export interface IsJsonSafeOptions {
  readonly allowUndefinedProperties?: boolean;
}

export interface SanitizeApprovalUrlOptions {
  /** Base URI of the document (defaults to `globalThis.document?.baseURI`). */
  readonly baseURI?: string;
  /**
   * When true, a root-relative path whose `document.baseURI` resolves to another origin
   * is expanded to an absolute URL on `rpcEndpoint`'s origin instead of being rejected.
   */
  readonly resolveCrossOriginRelative?: boolean;
}

export function isAutomatedBrowser(): boolean {
  return (
    typeof globalThis.navigator === "object" &&
    globalThis.navigator !== null &&
    globalThis.navigator.webdriver === true
  );
}

export function isHumanUiOverride(paramName = DEFAULT_HUMAN_QUERY_PARAM): boolean {
  const search = globalThis.location?.search;
  if (typeof search !== "string" || search === "") {
    return false;
  }
  try {
    return new URLSearchParams(search).getAll(paramName).includes("human");
  } catch {
    return false;
  }
}

export function joinUrl(baseUrl: string | undefined, path: string): string {
  if (baseUrl === undefined || baseUrl.trim() === "" || /^https?:\/\//i.test(path)) {
    return path;
  }
  const trimmedBase = baseUrl.replace(/\/+$/, "");
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  return `${trimmedBase}${normalizedPath}`;
}

export function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isReservedObjectKey(key: string): boolean {
  return key === "__proto__" || key === "constructor" || key === "prototype";
}

function checkJsonSafe(
  value: unknown,
  allowUndefinedProperties: boolean,
  ancestors: Set<object>,
  depth: number,
): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return true;
  }
  if (typeof value !== "object") {
    return typeof value === "number" && Number.isFinite(value);
  }
  if (depth >= MAX_JSON_DEPTH || ancestors.has(value)) {
    return false;
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      if (Object.getOwnPropertySymbols(value).length > 0) {
        return false;
      }
      for (let i = 0; i < value.length; i += 1) {
        if (
          !(i in value) ||
          !checkJsonSafe(value[i], allowUndefinedProperties, ancestors, depth + 1)
        ) {
          return false;
        }
      }
      return true;
    }
    if (
      !isPlainRecord(value) ||
      Object.getOwnPropertySymbols(value).length > 0 ||
      Object.getOwnPropertyNames(value).some((key) => isReservedObjectKey(key))
    ) {
      return false;
    }
    for (const [, item] of Object.entries(value)) {
      if (item === undefined && allowUndefinedProperties) {
        continue;
      }
      if (!checkJsonSafe(item, allowUndefinedProperties, ancestors, depth + 1)) {
        return false;
      }
    }
    return true;
  } finally {
    ancestors.delete(value);
  }
}

export function isJsonSafe(value: unknown, options?: IsJsonSafeOptions): boolean {
  return checkJsonSafe(value, options?.allowUndefinedProperties === true, new Set<object>(), 0);
}

function getSafeDocumentElement(): HTMLElement | null {
  const doc = globalThis.document;
  if (doc === undefined || doc === null || typeof HTMLElement === "undefined") {
    return null;
  }
  const getter =
    typeof Document !== "undefined"
      ? Object.getOwnPropertyDescriptor(Document.prototype, "documentElement")?.get
      : undefined;
  let candidate: unknown;
  try {
    candidate = getter !== undefined ? getter.call(doc) : doc.documentElement;
  } catch {
    return null;
  }
  return candidate instanceof HTMLElement ? candidate : null;
}

export function setDocumentSurfaceDataset(value: string | undefined): void {
  const root = getSafeDocumentElement();
  if (root === null) {
    return;
  }
  try {
    if (value === undefined) {
      delete root.dataset.talvySurface;
    } else {
      root.dataset.talvySurface = value;
    }
  } catch {
    // Ignore restricted DOM environments.
  }
}

export function getDocumentSurfaceDataset(): string | undefined {
  const root = getSafeDocumentElement();
  if (root === null) {
    return undefined;
  }
  try {
    return root.dataset.talvySurface;
  } catch {
    return undefined;
  }
}

export function parseUrlSafe(raw: string, base?: string | URL): URL | null {
  try {
    return base !== undefined ? new URL(raw, base) : new URL(raw);
  } catch {
    return null;
  }
}

export function sanitizeDisplayText(value: string): string {
  return value
    .replace(/\p{Bidi_Control}/gu, "")
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function sanitizeOriginSafeApprovalUrl(
  candidate: unknown,
  rpcEndpoint: string,
  options: SanitizeApprovalUrlOptions = {},
): string | undefined {
  if (typeof candidate !== "string" || CONTROL_CHAR_PATTERN.test(candidate)) {
    return undefined;
  }
  const trimmed = candidate.trim();
  if (trimmed === "" || trimmed.includes("\\")) {
    return undefined;
  }
  const fallbackBase = globalThis.location?.href ?? "https://talvy.invalid/";
  const rpcUrl = parseUrlSafe(rpcEndpoint, fallbackBase);
  if (rpcUrl === null || (rpcUrl.protocol !== "http:" && rpcUrl.protocol !== "https:")) {
    return undefined;
  }
  const allowedOrigin = rpcUrl.origin;

  if (trimmed.startsWith("/")) {
    if (trimmed.startsWith("//")) {
      return undefined;
    }
    const parsedOnOrigin = parseUrlSafe(trimmed, allowedOrigin);
    if (
      parsedOnOrigin === null ||
      (parsedOnOrigin.protocol !== "http:" && parsedOnOrigin.protocol !== "https:") ||
      parsedOnOrigin.username !== "" ||
      parsedOnOrigin.password !== "" ||
      parsedOnOrigin.origin !== allowedOrigin
    ) {
      return undefined;
    }
    const docBase =
      options.baseURI ??
      (typeof globalThis.document === "object" &&
      globalThis.document !== null &&
      typeof globalThis.document.baseURI === "string" &&
      globalThis.document.baseURI !== ""
        ? globalThis.document.baseURI
        : allowedOrigin);
    const resolvedWithBase = parseUrlSafe(trimmed, docBase);
    if (
      resolvedWithBase !== null &&
      (resolvedWithBase.protocol === "http:" || resolvedWithBase.protocol === "https:") &&
      resolvedWithBase.username === "" &&
      resolvedWithBase.password === "" &&
      resolvedWithBase.origin === allowedOrigin
    ) {
      return trimmed;
    }
    return options.resolveCrossOriginRelative === true ? parsedOnOrigin.href : undefined;
  }

  const parsed = parseUrlSafe(trimmed);
  if (
    parsed === null ||
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.origin !== allowedOrigin
  ) {
    return undefined;
  }
  return parsed.href;
}

export function emitConfirmationRequired(
  confirmation: PendingConfirmationView,
  callback: ((confirmation: PendingConfirmationView) => void) | undefined,
): void {
  callback?.(confirmation);
  if (
    typeof globalThis.dispatchEvent === "function" &&
    typeof globalThis.CustomEvent === "function"
  ) {
    globalThis.dispatchEvent(
      new globalThis.CustomEvent(TALVY_CONFIRMATION_REQUIRED_EVENT, {
        detail: confirmation,
      }),
    );
  }
}

export function statusToErrorCode(status: number): TalvyErrorCode {
  switch (status) {
    case 400:
      return "INVALID_INPUT";
    case 401:
      return "UNAUTHORIZED";
    case 403:
      return "FORBIDDEN";
    case 404:
      return "NOT_FOUND";
    case 409:
      return "CONFLICT";
    case 410:
      return "CONFIRMATION_EXPIRED";
    default:
      return "INTERNAL_ERROR";
  }
}

export function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

export function createAbortError(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) {
    return signal.reason;
  }
  return new DOMException("The operation was aborted.", "AbortError");
}

export function extractRequestInfo(
  input: Parameters<typeof globalThis.fetch>[0],
  init: Parameters<typeof globalThis.fetch>[1],
): {
  readonly rawUrl: string;
  readonly method: string;
  readonly signal: AbortSignal | undefined;
} {
  const isRequest = typeof Request !== "undefined" && input instanceof Request;
  const rawUrl =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
  const method = (init?.method ?? (isRequest ? input.method : "GET")).toUpperCase();
  const signal = init?.signal ?? (isRequest ? input.signal : undefined);
  return { rawUrl, method, signal: signal ?? undefined };
}

export async function readJsonRequestBody(
  input: Parameters<typeof globalThis.fetch>[0],
  init: Parameters<typeof globalThis.fetch>[1],
  label = "Talvy request",
): Promise<Readonly<Record<string, unknown>>> {
  let rawText: string;
  const body = init?.body;
  if (typeof body === "string") {
    rawText = body;
  } else if (body instanceof Uint8Array) {
    rawText = new TextDecoder().decode(body);
  } else if (body instanceof ArrayBuffer) {
    rawText = new TextDecoder().decode(new Uint8Array(body));
  } else if (ArrayBuffer.isView(body)) {
    rawText = new TextDecoder().decode(
      new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
    );
  } else if (body === undefined && typeof Request !== "undefined" && input instanceof Request) {
    rawText = await input.clone().text();
  } else {
    throw new TalvyError("INVALID_INPUT", `${label} requires a JSON object body`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (cause) {
    throw new TalvyError("INVALID_INPUT", `Invalid JSON in ${label} body`, { cause });
  }
  if (!isPlainRecord(parsed)) {
    throw new TalvyError("INVALID_INPUT", `${label} body must be a plain JSON object`);
  }
  return parsed;
}
