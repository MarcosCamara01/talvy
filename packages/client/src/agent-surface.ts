import {
  STANDALONE_ENTITY,
  TALVY_ROUTES,
  TALVY_SOURCE_HEADER,
  TALVY_WEBMCP_SOURCE,
  TalvyError,
  talvyActionRequestSchema,
  talvyActionResponseSchema,
  talvyDiscoveryManifestSchema,
  type PendingConfirmationView,
  type TalvyActionResponse,
  type TalvyDiscoveryAction,
  type TalvyDiscoveryEntity,
  type TalvyDiscoveryManifest,
} from "@talvy/core/client";
import { checkedUrl, isReservedKey } from "./input.js";
import { CLIENT_TALVY_RPC_PREFIX } from "./client-action-core.js";
import { parseErrorResponse } from "./rpc.js";
import {
  STATIC_TALVY_RPC_PREFIX,
  createStaticTalvyFetch,
  isStaticDiscoveryManifest,
} from "./static-fetch.js";
import { TALVY_CONFIRMATION_REQUIRED_EVENT, getModelContext } from "./webmcp.js";

export type TalvyAgentSurfaceMode = "surface" | "api-only";

export type TalvyAgentSurfaceInactiveReason =
  | "not-webdriver"
  | "human-override"
  | "webmcp-present"
  | "unauthenticated"
  | "disposed";

export type TalvyAgentSurfaceState =
  | { readonly kind: "inactive"; readonly reason: TalvyAgentSurfaceInactiveReason }
  | { readonly kind: "api-only"; readonly manifest: TalvyDiscoveryManifest }
  | { readonly kind: "surface-active"; readonly manifest: TalvyDiscoveryManifest }
  | { readonly kind: "switched-to-human"; readonly manifest: TalvyDiscoveryManifest };

export interface TalvyWindowApi {
  readonly describe: () => Promise<TalvyDiscoveryManifest>;
  readonly query: (request: Readonly<Record<string, unknown>>) => Promise<Record<string, unknown>>;
  readonly act: (request: Readonly<Record<string, unknown>>) => Promise<Record<string, unknown>>;
  readonly check: (
    confirmationId: string | { readonly confirmationId: string },
  ) => Promise<Record<string, unknown>>;
}

export interface RegisterTalvyAgentSurfaceOptions {
  readonly mode?: TalvyAgentSurfaceMode;
  readonly title?: string;
  readonly identity?: string;
  readonly manifest?: TalvyDiscoveryManifest;
  readonly getManifest?: () => TalvyDiscoveryManifest;
  readonly subscribeManifest?: (listener: () => void) => () => void;
  readonly manifestUrl?: string;
  readonly endpoint?: string;
  readonly baseUrl?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly headers?: Readonly<Record<string, string>>;
  readonly target?: HTMLElement | null;
  readonly humanQueryParam?: string;
  readonly skipWhenWebMcpSupported?: boolean;
  readonly detectAutomatedBrowser?: () => boolean;
  readonly globalName?: string;
  readonly approvalUrl?: (confirmationId: string) => string;
  readonly onConfirmationRequired?: (confirmation: PendingConfirmationView) => void;
  readonly signal?: AbortSignal;
}

export interface TalvyAgentSurfaceRegistration {
  readonly state: TalvyAgentSurfaceState;
  readonly api: TalvyWindowApi | null;
  switchToStandardUi(): void;
  dispose(): void;
}

interface SavedElementState {
  readonly style: CSSStyleDeclaration;
  readonly hiddenAttrValue: string | null;
  readonly inlineDisplay: string;
  readonly inlineDisplayPriority: string;
}

interface ActionCatalogEntry {
  readonly entity: string | null;
  readonly action: TalvyDiscoveryAction;
}

const DEFAULT_MANIFEST_URL = "/.well-known/talvy.json";
const DEFAULT_GLOBAL_NAME = "talvy";
const DEFAULT_HUMAN_QUERY_PARAM = "talvy_ui";
const VALID_JS_IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const SKIP_HIDE_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"]);

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  );
}

const MAX_JSON_DEPTH = 64;

function isJsonSafe(value: unknown, ancestors = new Set<object>(), depth = 0): boolean {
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
        if (!(i in value) || !isJsonSafe(value[i], ancestors, depth + 1)) {
          return false;
        }
      }
      return true;
    }
    if (
      !isPlainRecord(value) ||
      Object.getOwnPropertySymbols(value).length > 0 ||
      Object.getOwnPropertyNames(value).some((key) => isReservedKey(key))
    ) {
      return false;
    }
    for (const [, item] of Object.entries(value)) {
      if (item === undefined) {
        continue;
      }
      if (!isJsonSafe(item, ancestors, depth + 1)) {
        return false;
      }
    }
    return true;
  } finally {
    ancestors.delete(value);
  }
}

function getSafeDocumentBody(doc: Document | undefined): HTMLElement | null {
  if (doc === undefined || doc === null) {
    return null;
  }
  const bodyGetter =
    Object.getOwnPropertyDescriptor(Document.prototype, "body")?.get ??
    (typeof HTMLDocument !== "undefined"
      ? Object.getOwnPropertyDescriptor(HTMLDocument.prototype, "body")?.get
      : undefined);
  let candidate: unknown;
  try {
    candidate = bodyGetter !== undefined ? bodyGetter.call(doc) : doc.body;
  } catch {
    return null;
  }
  return candidate instanceof HTMLElement ? candidate : null;
}

function getSafeDocumentReadyState(doc: Document | undefined): string {
  if (doc === undefined || doc === null) {
    return "complete";
  }
  try {
    const state: unknown = doc.readyState;
    return typeof state === "string" ? state : "complete";
  } catch {
    return "complete";
  }
}

async function waitForDocumentBody(
  doc: Document | undefined,
  signal: AbortSignal,
): Promise<HTMLElement | null> {
  const existing = getSafeDocumentBody(doc);
  if (existing !== null || doc === undefined || doc === null) {
    return existing;
  }
  if (getSafeDocumentReadyState(doc) !== "loading" || signal.aborted) {
    return getSafeDocumentBody(doc);
  }
  await new Promise<void>((resolve) => {
    const cleanup = (): void => {
      doc.removeEventListener("DOMContentLoaded", onReady);
      signal.removeEventListener("abort", onAbort);
    };
    const onReady = (): void => {
      cleanup();
      resolve();
    };
    const onAbort = (): void => {
      cleanup();
      resolve();
    };
    doc.addEventListener("DOMContentLoaded", onReady, { once: true });
    signal.addEventListener("abort", onAbort, { once: true });
  });
  if (signal.aborted) {
    return null;
  }
  return getSafeDocumentBody(doc);
}

function sanitizeInlineText(value: string): string {
  return value
    .replace(/\p{Bidi_Control}/gu, "")
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function validateGlobalName(name: string): string {
  if (
    typeof name !== "string" ||
    name.trim() !== name ||
    name.length === 0 ||
    isReservedKey(name) ||
    !VALID_JS_IDENTIFIER.test(name)
  ) {
    throw new TalvyError("INVALID_INPUT", `Invalid Talvy globalName "${String(name)}"`);
  }
  return name;
}

function joinUrl(baseUrl: string | undefined, path: string): string {
  if (baseUrl === undefined || baseUrl.trim() === "" || /^https?:\/\//i.test(path)) {
    return path;
  }
  const trimmedBase = baseUrl.replace(/\/+$/, "");
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  return `${trimmedBase}${normalizedPath}`;
}

function resolveUrl(value: string, base?: string | URL): URL {
  const path = checkedUrl(value);
  const url = new URL(path, base ?? globalThis.location?.href ?? "https://talvy.invalid/");
  if (!path || url.username || url.password || !["http:", "https:"].includes(url.protocol)) {
    throw new TalvyError("INVALID_INPUT", "Invalid Talvy endpoint");
  }
  return url;
}

function sanitizeOriginSafeApprovalUrl(
  candidate: unknown,
  rpcEndpoint: string,
): string | undefined {
  if (typeof candidate !== "string" || /[\u0000-\u001f\u007f]/.test(candidate)) {
    return undefined;
  }
  try {
    const path = checkedUrl(candidate);
    const origin = new URL(rpcEndpoint).origin;
    const parsed = path.startsWith("/") ? new URL(path, origin) : new URL(path);
    if (parsed.username || parsed.password || parsed.origin !== origin) {
      return undefined;
    }
    if (path.startsWith("/") && new URL(path, globalThis.document?.baseURI ?? origin).origin === origin) {
      return path;
    }
    return parsed.href;
  } catch {
    return undefined;
  }
}

function emitConfirmationRequired(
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

function defaultDetectAutomatedBrowser(): boolean {
  return (
    typeof globalThis.navigator === "object" &&
    globalThis.navigator !== null &&
    globalThis.navigator.webdriver === true
  );
}

function hasHumanOverride(paramName: string): boolean {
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

function collectManifestActions(manifest: TalvyDiscoveryManifest): readonly ActionCatalogEntry[] {
  const entries: ActionCatalogEntry[] = [];
  for (const entity of manifest.entities) {
    for (const action of entity.actions) {
      entries.push({ entity: entity.name, action });
    }
  }
  for (const action of manifest.actions ?? []) {
    entries.push({ entity: null, action });
  }
  return entries;
}

function pickSampleFilterValue(entity: TalvyDiscoveryEntity, filterField: string): string {
  if (typeof entity.description === "string" && entity.description.length > 0) {
    const escaped = filterField.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = new RegExp(`\\b${escaped}\\s*\\(([A-Za-z0-9_-]+)`).exec(entity.description);
    if (match?.[1] !== undefined) {
      const cleaned = sanitizeInlineText(match[1]).replace(/\|/g, "");
      if (cleaned.length > 0) {
        return cleaned;
      }
    }
  }
  return "...";
}

function exampleJson(payload: Record<string, unknown>): string {
  return JSON.stringify(payload).replaceAll("|", "\\u007c");
}

function isKeyLikeField(field: string, entityKey: string): boolean {
  return (
    field === entityKey ||
    field === "id" ||
    field.endsWith(".id") ||
    field.endsWith("_id") ||
    /Id$/.test(field)
  );
}

function extractAggregateField(agg: string): string | null {
  const match = /^(?:sum|avg|min|max)_(.+)$/.exec(agg);
  return match?.[1] ?? null;
}

function isMeaningfulAggregate(agg: string, entityKey: string): boolean {
  const field = extractAggregateField(agg);
  return field !== null && !isKeyLikeField(field, entityKey);
}

function formatClientActionSignature(action: TalvyDiscoveryAction): string {
  const cleanName = sanitizeInlineText(action.name).replace(/\|/g, "") || "action";
  const props = isPlainRecord(action.paramsSchema["properties"])
    ? action.paramsSchema["properties"]
    : {};
  const required = new Set(
    Array.isArray(action.paramsSchema["required"])
      ? action.paramsSchema["required"].filter((entry): entry is string => typeof entry === "string")
      : [],
  );
  const paramNames = Object.keys(props)
    .filter((key) => !isReservedKey(key))
    .map((key) => {
      const cleaned = sanitizeInlineText(key).replace(/\|/g, "");
      return cleaned.length > 0 ? `${cleaned}${required.has(key) ? "" : "?"}` : "";
    })
    .filter((key) => key.length > 0);
  const destructiveTag =
    action.readOnly !== true && action.destructive === true ? "[destructive]" : "";
  return `${cleanName}(${paramNames.join(",")})${destructiveTag}`;
}

function buildSampleActionPayload(entry: ActionCatalogEntry): Record<string, unknown> {
  const props = isPlainRecord(entry.action.paramsSchema["properties"])
    ? entry.action.paramsSchema["properties"]
    : {};
  const sampleParams: Record<string, string> = {};
  for (const key of Object.keys(props).slice(0, 3)) {
    if (!isReservedKey(key)) {
      const cleanKey = sanitizeInlineText(key);
      if (cleanKey.length > 0 && !isReservedKey(cleanKey)) {
        sampleParams[cleanKey] = "...";
      }
    }
  }
  const actionName = sanitizeInlineText(entry.action.name) || "action";
  return entry.entity === null
    ? {
        action: actionName,
        ...(Object.keys(sampleParams).length > 0 ? { params: sampleParams } : {}),
      }
    : {
        entity: sanitizeInlineText(entry.entity) || "entity",
        action: actionName,
        ids: ["..."],
        ...(Object.keys(sampleParams).length > 0 ? { params: sampleParams } : {}),
      };
}

export function formatAgentSurfaceGuide(
  manifest: TalvyDiscoveryManifest,
  globalName = "window.talvy",
): string {
  const apiName = sanitizeInlineText(globalName) || "window.talvy";
  const entities = manifest.entities;
  const actions = collectManifestActions(manifest);

  if (manifest.transport === "client" && entities.length === 0) {
    if (actions.length > 0) {
      const actionList = actions.map((entry) => formatClientActionSignature(entry.action)).join(", ");
      const line1 = `${apiName} | Client actions: ${actionList}`;
      const line2 = `await ${apiName}.act(${exampleJson(buildSampleActionPayload(actions[0]!))})`;
      const line3 = `await ${apiName}.describe()`;
      return [line1, line2, line3].join("\n");
    }
    return [
      `${apiName} | Client actions: none`,
      "No client actions registered.",
      `await ${apiName}.describe()`,
    ].join("\n");
  }

  let line1: string;
  let line2: string;

  const primary =
    entities.find((entity) =>
      entity.aggregates.some((agg) => agg.startsWith("sum_") && isMeaningfulAggregate(agg, entity.key)),
    ) ??
    entities.find((entity) =>
      entity.aggregates.some((agg) => isMeaningfulAggregate(agg, entity.key)),
    ) ??
    entities[0];

  const isStatic = isStaticDiscoveryManifest(manifest);
  const staticLazyRelations =
    isStatic && primary !== undefined
      ? primary.lazyRelations
          .map((rel) => sanitizeInlineText(rel))
          .filter((rel) => rel.length > 0)
      : [];

  if (primary === undefined) {
    line1 = `${apiName} | Entities: none`;
    line2 = "No entities available to query.";
  } else {
    const entityNames = entities.map((entity) => sanitizeInlineText(entity.name)).join(",");
    const primaryName = sanitizeInlineText(primary.name) || "entity";
    const isLazyField = (field: string): boolean =>
      primary.lazyRelations.some((rel) => field.startsWith(`${rel}.`));
    const isUrlLikeField = (field: string): boolean => /(?:^|\.)url$|Url$/i.test(field);
    const nonLazyFields = primary.exposedFields.filter((field) => !isLazyField(field));

    const sampleFilterRaw =
      primary.filters.find(
        (field) =>
          !field.includes("_") &&
          !isKeyLikeField(field, primary.key) &&
          !isLazyField(field) &&
          !isUrlLikeField(field),
      ) ??
      primary.filters.find(
        (field) =>
          !field.includes("_") && !isKeyLikeField(field, primary.key) && !isLazyField(field),
      ) ??
      primary.filters.find((field) => nonLazyFields.includes(field));
    const sampleFilterField = sampleFilterRaw && sanitizeInlineText(sampleFilterRaw);

    const aggregates = primary.aggregates
      .map((agg) => sanitizeInlineText(agg))
      .filter((agg) => agg.length > 0);
    const primarySumAgg =
      aggregates.find((agg) => agg.startsWith("sum_") && isMeaningfulAggregate(agg, primary.key)) ??
      aggregates.find((agg) => isMeaningfulAggregate(agg, primary.key));
    const sampleAgg = primarySumAgg ?? (aggregates.includes("count") ? "count" : undefined);

    const primaryNumericField =
      primarySumAgg !== undefined ? (extractAggregateField(primarySumAgg) ?? undefined) : undefined;

    const sampleGroupRaw =
      nonLazyFields.find(
        (field) =>
          field.includes(".") &&
          !isKeyLikeField(field, primary.key) &&
          field !== primaryNumericField,
      ) ??
      nonLazyFields.find(
        (field) =>
          !isKeyLikeField(field, primary.key) &&
          !isUrlLikeField(field) &&
          field !== primaryNumericField &&
          field !== sampleFilterField,
      ) ??
      nonLazyFields.find(
        (field) => !isKeyLikeField(field, primary.key) && field !== primaryNumericField,
      ) ??
      nonLazyFields.find(
        (field) => field !== primary.key && field !== primaryNumericField,
      ) ??
      nonLazyFields[0];
    const sampleGroupField = sampleGroupRaw && sanitizeInlineText(sampleGroupRaw);

    const summaryFields: string[] = [];
    for (const candidate of [
      primary.key,
      sampleFilterField,
      primaryNumericField,
      sampleGroupField,
      ...nonLazyFields,
    ]) {
      if (candidate === undefined) {
        continue;
      }
      const cleaned = sanitizeInlineText(candidate);
      if (cleaned.length > 0 && !summaryFields.includes(cleaned)) {
        summaryFields.push(cleaned);
        if (summaryFields.length >= 5) {
          break;
        }
      }
    }

    const aggDisplay =
      aggregates.length === 0
        ? ""
        : (() => {
            const meaningfulAggs = aggregates.filter(
              (agg) => agg === "count" || isMeaningfulAggregate(agg, primary.key),
            );
            const shown =
              primarySumAgg !== undefined && aggregates.includes("count")
                ? ["count", primarySumAgg]
                : meaningfulAggs.length > 0
                  ? meaningfulAggs.slice(0, 3)
                  : [];
            return shown.length > 0
              ? ` | aggregates: ${shown.join(",")} (page totals; groupBy for all matches)`
              : "";
          })();

    const includeDisplay =
      staticLazyRelations.length > 0 ? ` | include: ${staticLazyRelations.join(",")}` : "";
    const actionsDisplay =
      isStatic && actions.length > 0
        ? ` | Actions: ${actions.map((entry) => formatClientActionSignature(entry.action)).join(", ")}`
        : "";

    line1 = `${apiName} | Entities: ${entityNames} | ${primaryName}: ${summaryFields.join(",")}${includeDisplay}${aggDisplay}${actionsDisplay}`;

    const queryPayload: Record<string, unknown> = { entity: primaryName };
    if (sampleFilterField && !isReservedKey(sampleFilterField)) {
      queryPayload["where"] = { [sampleFilterField]: pickSampleFilterValue(primary, sampleFilterField) };
    }
    if (sampleAgg !== undefined) {
      queryPayload["aggregate"] = sampleAgg;
      if (sampleGroupField && sampleGroupField !== "count" && sampleGroupField !== sampleAgg) {
        queryPayload["groupBy"] = [sampleGroupField];
      }
    } else {
      queryPayload["limit"] = 10;
    }
    line2 = `await ${apiName}.query(${exampleJson(queryPayload)})`;
  }

  const line3Parts: string[] = [];
  const firstAction = actions[0];
  if (firstAction !== undefined) {
    line3Parts.push(`await ${apiName}.act(${exampleJson(buildSampleActionPayload(firstAction))})`);
    if (!isStatic) {
      line3Parts.push(`await ${apiName}.check(id)`);
    }
  } else if (isStatic && primary !== undefined && staticLazyRelations[0] !== undefined) {
    const primaryName = sanitizeInlineText(primary.name) || "entity";
    const keyField = sanitizeInlineText(primary.key) || "id";
    const hasExcerptContains =
      primary.filters.includes("excerpt_contains") ||
      primary.filters.includes("excerpt");
    const includePayload: Record<string, unknown> = {
      entity: primaryName,
      where: hasExcerptContains
        ? { excerpt: { contains: "..." } }
        : isReservedKey(keyField)
          ? {}
          : { [keyField]: "..." },
      include: [staticLazyRelations[0]],
    };
    line3Parts.push(`await ${apiName}.query(${exampleJson(includePayload)})`);
  } else {
    line3Parts.push(`await ${apiName}.check(id)`);
  }
  line3Parts.push(`await ${apiName}.describe()`);

  return [line1, line2, line3Parts.join(" | ")].join("\n");
}

function normalizeAggregateValue(raw: unknown): unknown {
  if (typeof raw !== "string") {
    return raw;
  }
  const trimmed = raw.trim();
  const fnMatch = /^(sum|avg|min|max)\(\s*([A-Za-z0-9_.]+)\s*\)$/i.exec(trimmed);
  if (fnMatch !== null) {
    return `${fnMatch[1]!.toLowerCase()}_${fnMatch[2]!}`;
  }
  if (/^count\(\s*\*?\s*\)$/i.test(trimmed)) {
    return "count";
  }
  return trimmed;
}

function normalizeQueryPayload(request: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(request)) {
    if (value !== undefined) {
      body[key] = value;
    }
  }
  if ("aggregate" in body) {
    body["aggregate"] = normalizeAggregateValue(body["aggregate"]);
  }
  if (typeof body["groupBy"] === "string" && body["groupBy"].trim().length > 0) {
    body["groupBy"] = [body["groupBy"].trim()];
  }
  if (Array.isArray(body["batch"])) {
    body["batch"] = body["batch"].map((item: unknown) =>
      isPlainRecord(item) ? normalizeQueryPayload(item) : item,
    );
  }
  // A bare { entity } selects the legacy card response on the shared RPC route.
  if (Object.keys(body).length === 1 && typeof body["entity"] === "string") {
    body["where"] = {};
  }
  return body;
}

const TARGET_KEYS = new Set(["id", "ids", "ref", "where", "expect"]);
const ACTION_KEYS = new Set(["action", "entity", "input", "params", ...TARGET_KEYS]);

function resolveActionWirePayload(
  request: Readonly<Record<string, unknown>>,
  manifest: TalvyDiscoveryManifest,
): Record<string, unknown> {
  const input = request["input"] ?? {};
  const params = request["params"] ?? {};
  if (
    Object.entries(request).some(([key, value]) => value !== undefined && !ACTION_KEYS.has(key)) ||
    typeof request["action"] !== "string" ||
    (request["entity"] !== undefined &&
      (typeof request["entity"] !== "string" || !request["entity"].trim())) ||
    request["input"] === null || request["params"] === null ||
    !isPlainRecord(input) || !isPlainRecord(params)
  ) {
    throw new TalvyError("INVALID_INPUT", "Invalid action request");
  }

  let action = request["action"].trim();
  let entity = typeof request["entity"] === "string" ? request["entity"].trim() : "";
  const standalone = manifest.actions ?? [];
  const hasStandalone = (name: string) => standalone.some((entry) => entry.name === name);
  const dot = action.indexOf(".");
  const literalName = entity === STANDALONE_ENTITY || !entity
    ? hasStandalone(action)
    : manifest.entities.some((entry) => entry.name === entity && entry.actions.some((item) => item.name === action));
  if (dot >= 0 && !literalName) {
    const prefix = action.slice(0, dot).trim();
    if (!prefix || (entity && entity !== prefix)) {
      throw new TalvyError("INVALID_INPUT", "Conflicting action entity");
    }
    entity = prefix;
    action = action.slice(dot + 1).trim();
  }

  const matches = manifest.entities.filter((entry) =>
    entry.actions.some((candidate) => candidate.name === action),
  );
  const hasTopLevelTarget = [...TARGET_KEYS].some((key) => request[key] !== undefined);
  if (!entity) {
    if (hasTopLevelTarget && matches.length > 0) {
      if (matches.length === 1) entity = matches[0]!.name;
    } else if (hasStandalone(action)) {
      entity = STANDALONE_ENTITY;
    } else if (matches.length === 1) {
      entity = matches[0]!.name;
    }
  }
  const isStandalone = entity === STANDALONE_ENTITY;
  if (isStandalone ? !hasStandalone(action) : !matches.some((entry) => entry.name === entity)) {
    throw new TalvyError("INVALID_INPUT", "Unknown or ambiguous action");
  }

  const target: Record<string, unknown> = {};
  const mergedParams: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) {
      mergedParams[key] = value;
    }
  }
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) {
      continue;
    }
    if (!isStandalone && TARGET_KEYS.has(key)) {
      if (request[key] !== undefined) throw new TalvyError("INVALID_INPUT", "Duplicate action target");
      target[key] = value;
    } else {
      if (Object.hasOwn(mergedParams, key)) throw new TalvyError("INVALID_INPUT", "Duplicate action parameter");
      mergedParams[key] = value;
    }
  }
  for (const key of TARGET_KEYS) {
    if (request[key] !== undefined) target[key] = request[key];
  }
  const selectors = Object.keys(target).filter((key) => key !== "expect");
  if (isStandalone ? Object.keys(target).length !== 0 : selectors.length !== 1) {
    throw new TalvyError(
      "INVALID_INPUT",
      isStandalone ? "Standalone actions take only parameters" : "Specify exactly one of id, ids, ref, or where",
    );
  }
  if ("id" in target) {
    target["ids"] = [target["id"]];
    delete target["id"];
  } else if ("ids" in target && !Array.isArray(target["ids"])) {
    target["ids"] = [target["ids"]];
  }

  const parsed = talvyActionRequestSchema.safeParse({
    entity,
    action,
    ...target,
    ...(Object.keys(mergedParams).length > 0 ? { params: mergedParams } : {}),
  });
  if (
    !parsed.success ||
    parsed.data.ids?.some((id) => typeof id === "string" && !id.trim()) ||
    parsed.data.ref?.trim() === "" ||
    (parsed.data.where && (parsed.data.expect !== "unique" || !Object.keys(parsed.data.where).length))
  ) {
    throw new TalvyError("INVALID_INPUT", "Invalid action target");
  }
  const { entity: resolvedEntity, ...body } = parsed.data;
  return isStandalone ? body : { entity: resolvedEntity, ...body };
}

function reportActionResponse(
  response: TalvyActionResponse,
  rpcEndpoint: string,
  onConfirmationRequired: RegisterTalvyAgentSurfaceOptions["onConfirmationRequired"],
  approvalUrlBuilder: RegisterTalvyAgentSurfaceOptions["approvalUrl"],
): Record<string, unknown> {
  const { approvalUrl, ...payload } = response;
  const { result } = payload;
  if (result.status !== "awaiting_human_confirmation") {
    return payload;
  }

  const { approvalUrl: nestedUrl, ...confirmation } = result.confirmation;
  const safeUrl =
    sanitizeOriginSafeApprovalUrl(approvalUrl ?? nestedUrl, rpcEndpoint) ??
    sanitizeOriginSafeApprovalUrl(approvalUrlBuilder?.(confirmation.confirmationId), rpcEndpoint);
  const review = safeUrl === undefined ? {} : { approvalUrl: safeUrl };
  emitConfirmationRequired({ ...confirmation, ...review }, onConfirmationRequired);
  return { ...payload, ...review, result: { ...result, confirmation } };
}

async function resolveManifestFailClosed(
  options: RegisterTalvyAgentSurfaceOptions,
  signal: AbortSignal,
): Promise<
  | {
      readonly ok: true;
      readonly manifest: TalvyDiscoveryManifest;
      readonly rpcEndpoint: string;
      readonly indexUrl?: string;
    }
  | { readonly ok: false; readonly reason: "unauthenticated" | "disposed" }
> {
  const failed = { ok: false, reason: "unauthenticated" } as const;
  const disposed = { ok: false, reason: "disposed" } as const;
  if (signal.aborted) return disposed;

  const hasInlineManifest =
    options.manifest !== undefined || options.getManifest !== undefined;
  let payload: unknown = options.getManifest ? options.getManifest() : options.manifest;
  let source: URL;
  try {
    const manifestPath = !hasInlineManifest ? options.manifestUrl : undefined;
    source = resolveUrl(joinUrl(options.baseUrl, manifestPath ?? DEFAULT_MANIFEST_URL));
    if (!hasInlineManifest) {
      const fetchFn = options.fetch ?? globalThis.fetch;
      const response = await fetchFn(source.href, {
        method: "GET",
        credentials: "same-origin",
        redirect: "error",
        signal,
        headers: { Accept: "application/json", ...options.headers },
      });
      if (signal.aborted) return disposed;
      if (typeof response.url === "string" && response.url !== "") {
        const responseOrigin = new URL(response.url, source.href).origin;
        if (responseOrigin !== source.origin) return failed;
      }
      if (!response.ok) return failed;
      payload = await response.json();
    }
  } catch {
    return signal.aborted ? disposed : failed;
  }
  if (signal.aborted) return disposed;
  const parsed = talvyDiscoveryManifestSchema.safeParse(payload);
  if (!parsed.success) return failed;

  try {
    if (options.endpoint !== undefined) {
      const rpc = resolveUrl(joinUrl(options.baseUrl, options.endpoint));
      if (/[?#]/.test(rpc.href)) {
        throw new TalvyError("INVALID_INPUT", "RPC endpoint cannot contain a query or fragment");
      }
      return { ok: true, manifest: parsed.data, rpcEndpoint: rpc.href.replace(/\/+$/, "") };
    }

    if (parsed.data.transport === "client") {
      const rawRpc = parsed.data.endpoints.rpc ?? CLIENT_TALVY_RPC_PREFIX;
      const rpc = resolveUrl(joinUrl(options.baseUrl, rawRpc), source);
      if (/[?#]/.test(rpc.href)) {
        throw new TalvyError("INVALID_INPUT", "RPC endpoint cannot contain a query or fragment");
      }
      if (rpc.origin !== source.origin) {
        return failed;
      }
      return { ok: true, manifest: parsed.data, rpcEndpoint: rpc.href.replace(/\/+$/, "") };
    }

    if (isStaticDiscoveryManifest(parsed.data)) {
      const rawIndex = parsed.data.endpoints.index;
      if (rawIndex === undefined) return failed;
      const index = resolveUrl(joinUrl(options.baseUrl, rawIndex), source);
      if (/[?#]/.test(index.href)) return failed;
      if (index.origin !== source.origin) {
        return failed;
      }
      return {
        ok: true,
        manifest: parsed.data,
        rpcEndpoint: `${index.origin}${STATIC_TALVY_RPC_PREFIX}`,
        indexUrl: index.href,
      };
    }

    const rawRpc = parsed.data.endpoints.rpc;
    if (rawRpc === undefined) return failed;
    const rpc = resolveUrl(joinUrl(options.baseUrl, rawRpc), source);
    if (/[?#]/.test(rpc.href)) {
      throw new TalvyError("INVALID_INPUT", "RPC endpoint cannot contain a query or fragment");
    }
    if (rpc.origin !== source.origin) return failed;
    return { ok: true, manifest: parsed.data, rpcEndpoint: rpc.href.replace(/\/+$/, "") };
  } catch (error) {
    if (options.endpoint !== undefined) throw error;
    return failed;
  }
}

function createInactiveRegistration(
  reason: TalvyAgentSurfaceInactiveReason,
): TalvyAgentSurfaceRegistration {
  const state: TalvyAgentSurfaceState = Object.freeze({ kind: "inactive", reason });
  return {
    get state() {
      return state;
    },
    get api() {
      return null;
    },
    switchToStandardUi() {},
    dispose() {},
  };
}

const activeApis = new WeakSet<TalvyWindowApi>();
const activeTargets = new WeakSet<HTMLElement>();

function createWindowApi(
  getCurrentManifest: () => TalvyDiscoveryManifest,
  rpcEndpoint: string,
  fetchFn: typeof globalThis.fetch,
  headers: Readonly<Record<string, string>> | undefined,
  signal: AbortSignal,
  onConfirmationRequired: RegisterTalvyAgentSurfaceOptions["onConfirmationRequired"],
  approvalUrlBuilder: RegisterTalvyAgentSurfaceOptions["approvalUrl"],
): TalvyWindowApi {
  async function postJson(
    route: typeof TALVY_ROUTES.query | typeof TALVY_ROUTES.action | typeof TALVY_ROUTES.confirmations,
    body: Readonly<Record<string, unknown>>,
  ): Promise<Record<string, unknown>> {
    if (signal.aborted) {
      throw new TalvyError("FORBIDDEN", "Talvy agent surface has been disposed");
    }
    const requestHeaders = new Headers(headers);
    requestHeaders.set("Content-Type", "application/json");
    requestHeaders.set("Accept", "application/json");
    requestHeaders.set(TALVY_SOURCE_HEADER, TALVY_WEBMCP_SOURCE);

    const response = await fetchFn(`${rpcEndpoint}/${route}`, {
      method: "POST",
      credentials: "same-origin",
      redirect: "error",
      signal,
      headers: requestHeaders,
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      throw await parseErrorResponse(response);
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch (cause) {
      throw new TalvyError("INTERNAL_ERROR", `Failed to decode Talvy ${route} JSON response`, {
        httpStatus: response.status,
        cause,
      });
    }

    if (signal.aborted) {
      throw new TalvyError("FORBIDDEN", "Talvy agent surface has been disposed");
    }

    if (!isPlainRecord(payload)) {
      throw new TalvyError("INTERNAL_ERROR", `Invalid Talvy ${route} response payload`);
    }
    return { ...payload };
  }

  const api: TalvyWindowApi = {
    async describe(): Promise<TalvyDiscoveryManifest> {
      if (signal.aborted) {
        throw new TalvyError("FORBIDDEN", "Talvy agent surface has been disposed");
      }
      return structuredClone(getCurrentManifest());
    },

    async query(request: Readonly<Record<string, unknown>>): Promise<Record<string, unknown>> {
      if (!isPlainRecord(request) || !isJsonSafe(request)) {
        throw new TalvyError("INVALID_INPUT", "Query request must be a plain JSON object");
      }
      return postJson(TALVY_ROUTES.query, normalizeQueryPayload(request));
    },

    async act(request: Readonly<Record<string, unknown>>): Promise<Record<string, unknown>> {
      if (!isPlainRecord(request) || !isJsonSafe(request)) {
        throw new TalvyError("INVALID_INPUT", "Action request must be a plain JSON object");
      }
      const wireBody = resolveActionWirePayload(request, getCurrentManifest());
      const rawResponse = await postJson(TALVY_ROUTES.action, wireBody);
      const parsed = talvyActionResponseSchema.safeParse(rawResponse);
      if (!parsed.success) {
        throw new TalvyError("INTERNAL_ERROR", "Invalid Talvy action response payload", {
          details: parsed.error.issues,
        });
      }
      return reportActionResponse(
        parsed.data,
        rpcEndpoint,
        onConfirmationRequired,
        approvalUrlBuilder,
      );
    },

    async check(
      confirmationId: string | { readonly confirmationId: string },
    ): Promise<Record<string, unknown>> {
      const id =
        typeof confirmationId === "string"
          ? confirmationId.trim()
          : isPlainRecord(confirmationId) && typeof confirmationId["confirmationId"] === "string"
            ? confirmationId["confirmationId"].trim()
            : "";
      if (id.length === 0) {
        throw new TalvyError("INVALID_INPUT", "confirmationId must be a non-empty string");
      }
      return postJson(TALVY_ROUTES.confirmations, { confirmationId: id });
    },
  };

  return Object.freeze(api);
}

export async function registerTalvyAgentSurface(
  options: RegisterTalvyAgentSurfaceOptions = {},
): Promise<TalvyAgentSurfaceRegistration> {
  const globalName = validateGlobalName(options.globalName ?? DEFAULT_GLOBAL_NAME);
  const humanQueryParam = options.humanQueryParam ?? DEFAULT_HUMAN_QUERY_PARAM;
  const mode: TalvyAgentSurfaceMode = options.mode ?? "surface";

  if (options.signal?.aborted === true) {
    return createInactiveRegistration("disposed");
  }

  const isAutomated = (options.detectAutomatedBrowser ?? defaultDetectAutomatedBrowser)();
  if (!isAutomated) {
    return createInactiveRegistration("not-webdriver");
  }

  if (hasHumanOverride(humanQueryParam)) {
    return createInactiveRegistration("human-override");
  }

  if ((options.skipWhenWebMcpSupported ?? true) && getModelContext() !== null) {
    return createInactiveRegistration("webmcp-present");
  }

  const getTarget = (): HTMLElement | null => {
    if (mode !== "surface") return null;
    const target =
      options.target === undefined ? getSafeDocumentBody(globalThis.document) : options.target;
    if (target && Reflect.get(Node.prototype, "ownerDocument", target) !== globalThis.document) {
      throw new TalvyError("INVALID_INPUT", "Surface target must belong to the current document");
    }
    return target;
  };
  let target = getTarget();

  const controller = new AbortController();
  const host = globalThis.window ?? globalThis;
  let state: TalvyAgentSurfaceState = { kind: "inactive", reason: "unauthenticated" };
  let currentManifest: TalvyDiscoveryManifest | null = null;
  let surfaceElement: HTMLElement | null = null;
  let guideElement: HTMLPreElement | null = null;
  let switchButton: HTMLButtonElement | null = null;
  const hiddenSiblings = new Map<HTMLElement, SavedElementState>();
  let previousGlobalDescriptor: PropertyDescriptor | undefined;
  let apiInstance: TalvyWindowApi | null = null;
  let unsubscribeManifest: (() => void) | null = null;

  const restoreDom = (): void => {
    switchButton?.removeEventListener("click", switchToStandardUi);
    switchButton = null;
    guideElement = null;
    if (surfaceElement !== null) {
      surfaceElement.remove();
      surfaceElement = null;
      if (target) activeTargets.delete(target);
    }
    for (const [element, saved] of hiddenSiblings) {
      if (Element.prototype.getAttribute.call(element, "hidden") === "") {
        if (saved.hiddenAttrValue === null) {
          Element.prototype.removeAttribute.call(element, "hidden");
        } else {
          Element.prototype.setAttribute.call(element, "hidden", saved.hiddenAttrValue);
        }
      }
      const { style } = saved;
      if (style.getPropertyValue("display") === "none" && style.getPropertyPriority("display") === "important") {
        style.setProperty("display", saved.inlineDisplay, saved.inlineDisplayPriority);
      }
    }
    hiddenSiblings.clear();
  };

  const onAbort = (): void => {
    // A custom element can abort synchronously while its attributes change during mount.
    if (state.kind === "inactive") controller.abort();
    else dispose();
  };

  const dispose = (): void => {
    if (state.kind === "inactive" && state.reason === "disposed") return;
    state = Object.freeze({ kind: "inactive", reason: "disposed" });
    unsubscribeManifest?.();
    unsubscribeManifest = null;
    options.signal?.removeEventListener("abort", onAbort);
    controller.abort();
    restoreDom();
    if (apiInstance !== null) {
      activeApis.delete(apiInstance);
      if (Object.getOwnPropertyDescriptor(host, globalName)?.value === apiInstance) {
        if (previousGlobalDescriptor !== undefined) {
          Object.defineProperty(host, globalName, previousGlobalDescriptor);
        } else {
          Reflect.deleteProperty(host, globalName);
        }
      }
      apiInstance = null;
    }
  };

  const switchToStandardUi = (): void => {
    if (state.kind !== "surface-active") return;
    state = Object.freeze({ kind: "switched-to-human", manifest: state.manifest });
    restoreDom();
    try {
      const win = globalThis.window;
      if (win?.location?.href && typeof win.history?.replaceState === "function") {
        const nextUrl = new URL(win.location.href);
        nextUrl.searchParams.set(humanQueryParam, "human");
        win.history.replaceState(win.history.state, "", nextUrl.toString());
      }
    } catch {
      // Ignore restricted history environments.
    }
  };

  function mount(manifest: TalvyDiscoveryManifest, target: HTMLElement): void {
    const doc = globalThis.document;
    const surface = doc.createElement("section");
    surfaceElement = surface;
    activeTargets.add(target);
    const children: HTMLCollection = Reflect.get(Element.prototype, "children", target);
    for (const child of Array.from(children)) {
      if (!(child instanceof HTMLElement) || SKIP_HIDE_TAGS.has(Reflect.get(Element.prototype, "tagName", child))) {
        continue;
      }
      // Named form controls can shadow native DOM properties and methods.
      const style: CSSStyleDeclaration = Reflect.get(HTMLElement.prototype, "style", child);
      hiddenSiblings.set(child, {
        style,
        hiddenAttrValue: Element.prototype.getAttribute.call(child, "hidden"),
        inlineDisplay: style.getPropertyValue("display"),
        inlineDisplayPriority: style.getPropertyPriority("display"),
      });
      Element.prototype.setAttribute.call(child, "hidden", "");
      if (controller.signal.aborted) return;
      style.setProperty("display", "none", "important");
      if (controller.signal.aborted) return;
    }

    surface.setAttribute("data-talvy-agent-surface", "js-pure");
    surface.setAttribute("aria-label", "Talvy agent interface");
    surface.style.cssText =
      "font-family:ui-monospace,SFMono-Regular,Menlo,monospace;padding:16px;max-width:960px;margin:0 auto;color:#111827;background:#ffffff;";

    const header = doc.createElement("header");
    header.style.cssText =
      "display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:12px;";

    const headingGroup = doc.createElement("div");
    headingGroup.style.cssText = "display:flex;align-items:center;gap:8px;flex-wrap:wrap;";

    const heading = doc.createElement("h1");
    heading.style.cssText = "margin:0;font-size:16px;font-weight:600;";
    heading.textContent = sanitizeInlineText(options.title ?? manifest.name) || "Talvy";
    headingGroup.appendChild(heading);

    if (typeof options.identity === "string") {
      const cleanIdentity = sanitizeInlineText(options.identity);
      if (cleanIdentity.length > 0) {
        const badge = doc.createElement("span");
        badge.style.cssText = "font-size:12px;color:#4b5563;";
        badge.textContent = cleanIdentity;
        headingGroup.appendChild(badge);
      }
    }

    switchButton = doc.createElement("button");
    switchButton.type = "button";
    switchButton.textContent = "Switch to standard UI";
    switchButton.addEventListener("click", switchToStandardUi);

    header.appendChild(headingGroup);
    header.appendChild(switchButton);

    const guide = doc.createElement("pre");
    guide.style.cssText = "margin:0;white-space:pre-wrap;font-size:13px;line-height:1.5;";
    guide.textContent = formatAgentSurfaceGuide(manifest, `window.${globalName}`);
    guideElement = guide;

    surface.appendChild(header);
    surface.appendChild(guide);
    Node.prototype.appendChild.call(target, surface);
  }

  const refreshManifest = (): void => {
    if (controller.signal.aborted || options.getManifest === undefined) {
      return;
    }
    const parsed = talvyDiscoveryManifestSchema.safeParse(options.getManifest());
    if (!parsed.success) {
      return;
    }
    currentManifest = parsed.data;
    if (guideElement !== null) {
      guideElement.textContent = formatAgentSurfaceGuide(currentManifest, `window.${globalName}`);
    }
    if (state.kind === "surface-active" || state.kind === "api-only" || state.kind === "switched-to-human") {
      state = Object.freeze({ kind: state.kind, manifest: currentManifest });
    }
  };

  options.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const result = await resolveManifestFailClosed(options, controller.signal);
    if (!result.ok) return createInactiveRegistration(result.reason);
    if (controller.signal.aborted) return createInactiveRegistration("disposed");
    if (hasHumanOverride(humanQueryParam)) return createInactiveRegistration("human-override");

    const baseFetchFn = options.fetch ?? globalThis.fetch;
    if (typeof baseFetchFn !== "function") return createInactiveRegistration("unauthenticated");
    target = getTarget();
    if (mode === "surface" && options.target === undefined && target === null) {
      target = await waitForDocumentBody(globalThis.document, controller.signal);
      if (controller.signal.aborted) return createInactiveRegistration("disposed");
      if (hasHumanOverride(humanQueryParam)) return createInactiveRegistration("human-override");
    }
    previousGlobalDescriptor = Object.getOwnPropertyDescriptor(host, globalName);
    if (activeApis.has(previousGlobalDescriptor?.value) || (target && activeTargets.has(target))) {
      throw new TalvyError("INVALID_INPUT", "Talvy global or surface target is already registered");
    }
    const { manifest, rpcEndpoint, indexUrl } = result;
    currentManifest = manifest;
    if (options.getManifest !== undefined) {
      const latest = talvyDiscoveryManifestSchema.safeParse(options.getManifest());
      if (latest.success) {
        currentManifest = latest.data;
      }
    }
    const fetchFn =
      indexUrl !== undefined
        ? createStaticTalvyFetch({
            indexUrl,
            ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
            fetch: baseFetchFn,
            ...(options.headers !== undefined ? { headers: options.headers } : {}),
          })
        : baseFetchFn;
    apiInstance = createWindowApi(
      () => currentManifest ?? manifest,
      rpcEndpoint,
      fetchFn,
      options.headers,
      controller.signal,
      options.onConfirmationRequired,
      options.approvalUrl,
    );
    Object.defineProperty(host, globalName, {
      value: apiInstance,
      configurable: true,
      enumerable: true,
      writable: false,
    });
    activeApis.add(apiInstance);
    if (target) mount(currentManifest, target);
    if (controller.signal.aborted) return createInactiveRegistration("disposed");
    state = Object.freeze({ kind: target ? "surface-active" : "api-only", manifest: currentManifest });
    if (options.subscribeManifest !== undefined) {
      unsubscribeManifest = options.subscribeManifest(refreshManifest);
      refreshManifest();
    }
  } finally {
    if (state.kind === "inactive") dispose();
  }

  return {
    get state() {
      return state;
    },
    get api() {
      return apiInstance;
    },
    switchToStandardUi,
    dispose,
  };
}
