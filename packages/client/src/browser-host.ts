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
import {
  emitConfirmationRequired,
  isPlainRecord,
  sanitizeDisplayText,
  sanitizeOriginSafeApprovalUrl,
} from "./browser-utils.js";
import {
  CLIENT_TALVY_RPC_PREFIX,
  createClientActionDiscoveryManifest,
  executeClientActionHttpBody,
  type ClientActionRegistry,
} from "./client-action-core.js";
import { isReservedKey } from "./input.js";
import { parseErrorResponse } from "./rpc.js";
import { isStaticDiscoveryManifest } from "./static-fetch.js";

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

export interface TalvyAgentSurfaceRegistration {
  readonly state: TalvyAgentSurfaceState;
  readonly api: TalvyWindowApi | null;
  switchToStandardUi(): void;
  refresh(): Promise<void>;
  dispose(): void;
}

export interface BackendSurfaceSliceInput {
  readonly manifest: TalvyDiscoveryManifest;
  readonly rpcEndpoint: string;
  readonly fetch: typeof globalThis.fetch;
  readonly headers?: Readonly<Record<string, string>>;
  readonly title?: string;
  readonly identity?: string | undefined;
  readonly mode: TalvyAgentSurfaceMode;
  readonly target: HTMLElement | null;
  readonly humanQueryParam: string;
  readonly onConfirmationRequired?: (confirmation: PendingConfirmationView) => void;
  readonly approvalUrl?: (confirmationId: string) => string;
  readonly getManifest?: () => TalvyDiscoveryManifest;
  readonly subscribeManifest?: (listener: () => void) => () => void;
  readonly refetchManifest?: (signal?: AbortSignal) => Promise<TalvyDiscoveryManifest | null>;
}

export interface StaticSurfaceSliceInput {
  readonly manifest: TalvyDiscoveryManifest;
  readonly rpcEndpoint: string;
  readonly fetch: typeof globalThis.fetch;
  readonly headers?: Readonly<Record<string, string>>;
  readonly title?: string;
  readonly mode: TalvyAgentSurfaceMode;
  readonly target: HTMLElement | null;
  readonly humanQueryParam: string;
  readonly clientActions?: ClientActionRegistry;
  readonly getManifest?: () => TalvyDiscoveryManifest;
  readonly subscribeManifest?: (listener: () => void) => () => void;
}

export interface ClientActionsSurfaceSliceInput {
  readonly token: symbol;
  readonly registry: ClientActionRegistry;
  readonly name?: string;
  readonly description?: string;
  readonly title?: string;
  readonly mode: TalvyAgentSurfaceMode;
  readonly target: HTMLElement | null;
  readonly humanQueryParam: string;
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

interface InternalBackendSlice {
  manifest: TalvyDiscoveryManifest;
  readonly rpcEndpoint: string;
  readonly fetch: typeof globalThis.fetch;
  readonly configuredHeaders?: Readonly<Record<string, string>>;
  activeHeaders: Readonly<Record<string, string>> | undefined;
  readonly title?: string;
  readonly configuredIdentity?: string;
  authStatus: "active" | "revoked";
  readonly mode: TalvyAgentSurfaceMode;
  readonly target: HTMLElement | null;
  readonly humanQueryParam: string;
  readonly onConfirmationRequired?: (confirmation: PendingConfirmationView) => void;
  readonly approvalUrl?: (confirmationId: string) => string;
  readonly getManifest?: () => TalvyDiscoveryManifest;
  readonly refetchManifest?: (signal?: AbortSignal) => Promise<TalvyDiscoveryManifest | null>;
  readonly unsubscribeManifest?: () => void;
  readonly abortController: AbortController;
  rpcAbortController: AbortController;
}

interface InternalStaticSlice {
  manifest: TalvyDiscoveryManifest;
  readonly rpcEndpoint: string;
  readonly fetch: typeof globalThis.fetch;
  readonly headers?: Readonly<Record<string, string>>;
  readonly title?: string;
  readonly mode: TalvyAgentSurfaceMode;
  readonly target: HTMLElement | null;
  readonly humanQueryParam: string;
  readonly clientActions?: ClientActionRegistry;
  readonly getManifest?: () => TalvyDiscoveryManifest;
  readonly unsubscribeManifest?: () => void;
  readonly abortController: AbortController;
}

interface InternalClientActionsSlice {
  readonly token: symbol;
  readonly registry: ClientActionRegistry;
  readonly name?: string;
  readonly description?: string;
  readonly title?: string;
  readonly mode: TalvyAgentSurfaceMode;
  readonly target: HTMLElement | null;
  readonly humanQueryParam: string;
}

const SKIP_HIDE_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"]);
const VALID_JS_IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const MAX_JSON_DEPTH = 64;
const TARGET_KEYS = new Set(["id", "ids", "ref", "where", "expect"]);
const ACTION_KEYS = new Set(["action", "entity", "input", "params", ...TARGET_KEYS]);

export function validateGlobalName(name: string): string {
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

export function getSafeDocumentBody(doc: Document | undefined): HTMLElement | null {
  if (doc === undefined || doc === null || typeof HTMLElement === "undefined") {
    return null;
  }
  const bodyGetter =
    (typeof Document !== "undefined"
      ? Object.getOwnPropertyDescriptor(Document.prototype, "body")?.get
      : undefined) ??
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

export async function waitForDocumentBody(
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

export function resolveExplicitSurfaceTarget(
  mode: TalvyAgentSurfaceMode,
  optionTarget: HTMLElement | null | undefined,
): HTMLElement | null {
  if (mode !== "surface") {
    return null;
  }
  const target =
    optionTarget === undefined ? getSafeDocumentBody(globalThis.document) : optionTarget;
  if (target && Reflect.get(Node.prototype, "ownerDocument", target) !== globalThis.document) {
    throw new TalvyError("INVALID_INPUT", "Surface target must belong to the current document");
  }
  return target;
}

const BROWSER_HOSTS_KEY = Symbol.for("talvy.browserHost.v1");
const ACTIVE_TARGETS_KEY = Symbol.for("talvy.activeTargets.v1");
const ACTIVE_APIS_KEY = Symbol.for("talvy.activeApis.v1");

function getSharedWeakMap<K extends object, V>(symbol: symbol): WeakMap<K, V> {
  const existing: unknown = Reflect.get(globalThis, symbol);
  if (existing instanceof WeakMap) {
    return existing as WeakMap<K, V>;
  }
  const created = new WeakMap<K, V>();
  Reflect.set(globalThis, symbol, created);
  return created;
}

function getSharedWeakSet<K extends object>(symbol: symbol): WeakSet<K> {
  const existing: unknown = Reflect.get(globalThis, symbol);
  if (existing instanceof WeakSet) {
    return existing as WeakSet<K>;
  }
  const created = new WeakSet<K>();
  Reflect.set(globalThis, symbol, created);
  return created;
}

function getHostsByAnchor(): WeakMap<object, Map<string, SharedBrowserSurfaceHost>> {
  return getSharedWeakMap<object, Map<string, SharedBrowserSurfaceHost>>(BROWSER_HOSTS_KEY);
}

function getActiveTargets(): WeakMap<HTMLElement, SharedBrowserSurfaceHost> {
  return getSharedWeakMap<HTMLElement, SharedBrowserSurfaceHost>(ACTIVE_TARGETS_KEY);
}

function getActiveApis(): WeakSet<TalvyWindowApi> {
  return getSharedWeakSet<TalvyWindowApi>(ACTIVE_APIS_KEY);
}

function getHostAnchor(): object {
  return globalThis.window ?? globalThis.document ?? globalThis;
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
      const cleaned = sanitizeDisplayText(match[1]).replace(/\|/g, "");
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
  const cleanName = sanitizeDisplayText(action.name).replace(/\|/g, "") || "action";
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
      const cleaned = sanitizeDisplayText(key).replace(/\|/g, "");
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
      const cleanKey = sanitizeDisplayText(key);
      if (cleanKey.length > 0 && !isReservedKey(cleanKey)) {
        sampleParams[cleanKey] = "...";
      }
    }
  }
  const actionName = sanitizeDisplayText(entry.action.name) || "action";
  return entry.entity === null
    ? {
        action: actionName,
        ...(Object.keys(sampleParams).length > 0 ? { params: sampleParams } : {}),
      }
    : {
        entity: sanitizeDisplayText(entry.entity) || "entity",
        action: actionName,
        ids: ["..."],
        ...(Object.keys(sampleParams).length > 0 ? { params: sampleParams } : {}),
      };
}

export function formatAgentSurfaceGuide(
  manifest: TalvyDiscoveryManifest,
  globalName = "window.talvy",
): string {
  const apiName = sanitizeDisplayText(globalName) || "window.talvy";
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
          .map((rel) => sanitizeDisplayText(rel))
          .filter((rel) => rel.length > 0)
      : [];

  if (primary === undefined) {
    line1 = `${apiName} | Entities: none`;
    line2 = "No entities available to query.";
  } else {
    const entityNames = entities.map((entity) => sanitizeDisplayText(entity.name)).join(",");
    const primaryName = sanitizeDisplayText(primary.name) || "entity";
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
    const sampleFilterField = sampleFilterRaw && sanitizeDisplayText(sampleFilterRaw);

    const aggregates = primary.aggregates
      .map((agg) => sanitizeDisplayText(agg))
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
    const sampleGroupField = sampleGroupRaw && sanitizeDisplayText(sampleGroupRaw);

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
      const cleaned = sanitizeDisplayText(candidate);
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
    const primaryName = sanitizeDisplayText(primary.name) || "entity";
    const keyField = sanitizeDisplayText(primary.key) || "id";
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

function resolveActionWirePayload(
  request: Readonly<Record<string, unknown>>,
  manifest: TalvyDiscoveryManifest,
  backendRevoked = false,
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
  const singleMatch = matches.length === 1 ? matches[0] : undefined;
  const hasTopLevelTarget = [...TARGET_KEYS].some((key) => request[key] !== undefined);
  if (!entity) {
    if (hasTopLevelTarget && matches.length > 0) {
      if (singleMatch !== undefined) entity = singleMatch.name;
    } else if (hasStandalone(action)) {
      entity = STANDALONE_ENTITY;
    } else if (singleMatch !== undefined) {
      entity = singleMatch.name;
    }
  }
  const isStandalone = entity === STANDALONE_ENTITY;
  if (isStandalone ? !hasStandalone(action) : !matches.some((entry) => entry.name === entity)) {
    if (backendRevoked) {
      throw new TalvyError("UNAUTHORIZED", "Talvy backend session is no longer authenticated");
    }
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
  onConfirmationRequired: ((confirmation: PendingConfirmationView) => void) | undefined,
  approvalUrlBuilder: ((confirmationId: string) => string) | undefined,
): Record<string, unknown> {
  const { approvalUrl, ...payload } = response;
  const { result } = payload;
  if (result.status !== "awaiting_human_confirmation") {
    return payload;
  }

  const { approvalUrl: nestedUrl, ...confirmation } = result.confirmation;
  const safeUrl =
    sanitizeOriginSafeApprovalUrl(approvalUrl ?? nestedUrl, rpcEndpoint, {
      resolveCrossOriginRelative: true,
    }) ??
    sanitizeOriginSafeApprovalUrl(approvalUrlBuilder?.(confirmation.confirmationId), rpcEndpoint, {
      resolveCrossOriginRelative: true,
    });
  const review = safeUrl === undefined ? {} : { approvalUrl: safeUrl };
  emitConfirmationRequired({ ...confirmation, ...review }, onConfirmationRequired);
  return { ...payload, ...review, result: { ...result, confirmation } };
}

async function postJsonToSlice(
  slice: InternalBackendSlice | InternalStaticSlice,
  hostSignal: AbortSignal,
  route: typeof TALVY_ROUTES.query | typeof TALVY_ROUTES.action | typeof TALVY_ROUTES.confirmations,
  body: Readonly<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  if (hostSignal.aborted || slice.abortController.signal.aborted) {
    throw new TalvyError("FORBIDDEN", "Talvy agent surface has been disposed");
  }
  if ("authStatus" in slice && slice.authStatus === "revoked") {
    throw new TalvyError("UNAUTHORIZED", "Talvy backend session is no longer authenticated");
  }
  const rpcSignal =
    "rpcAbortController" in slice ? slice.rpcAbortController.signal : slice.abortController.signal;
  if (rpcSignal.aborted) {
    throw new TalvyError("UNAUTHORIZED", "Talvy backend session is no longer authenticated");
  }
  const sliceHeaders = "activeHeaders" in slice ? slice.activeHeaders : slice.headers;
  const requestHeaders = new Headers(sliceHeaders);
  requestHeaders.set("Content-Type", "application/json");
  requestHeaders.set("Accept", "application/json");
  requestHeaders.set(TALVY_SOURCE_HEADER, TALVY_WEBMCP_SOURCE);

  const response = await slice.fetch(`${slice.rpcEndpoint}/${route}`, {
    method: "POST",
    credentials: "same-origin",
    redirect: "error",
    signal: rpcSignal,
    headers: requestHeaders,
    body: JSON.stringify(body),
  });

  if (hostSignal.aborted || slice.abortController.signal.aborted) {
    throw new TalvyError("FORBIDDEN", "Talvy agent surface has been disposed");
  }
  if ("authStatus" in slice && (slice.authStatus === "revoked" || rpcSignal.aborted)) {
    throw new TalvyError("UNAUTHORIZED", "Talvy backend session is no longer authenticated");
  }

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

  if (hostSignal.aborted || slice.abortController.signal.aborted) {
    throw new TalvyError("FORBIDDEN", "Talvy agent surface has been disposed");
  }
  if ("authStatus" in slice && (slice.authStatus === "revoked" || rpcSignal.aborted)) {
    throw new TalvyError("UNAUTHORIZED", "Talvy backend session is no longer authenticated");
  }

  if (!isPlainRecord(payload)) {
    throw new TalvyError("INTERNAL_ERROR", `Invalid Talvy ${route} response payload`);
  }
  return { ...payload };
}

export class SharedBrowserSurfaceHost {
  readonly anchor: object;
  readonly globalName: string;

  private backend: InternalBackendSlice | null = null;
  private staticSlice: InternalStaticSlice | null = null;
  private readonly clientActions = new Map<symbol, InternalClientActionsSlice>();
  private readonly registrySubscriptions = new Map<ClientActionRegistry, { count: number; unsubscribe: () => void }>();

  private readonly hostController = new AbortController();
  private state: TalvyAgentSurfaceState = Object.freeze({ kind: "inactive", reason: "unauthenticated" });
  private currentManifest: TalvyDiscoveryManifest | null = null;
  private surfaceElement: HTMLElement | null = null;
  private headingElement: HTMLHeadingElement | null = null;
  private identityElement: HTMLSpanElement | null = null;
  private guideElement: HTMLPreElement | null = null;
  private switchButton: HTMLButtonElement | null = null;
  private mountedTarget: HTMLElement | null = null;
  private readonly hiddenSiblings = new Map<HTMLElement, SavedElementState>();
  private previousGlobalDescriptor: PropertyDescriptor | undefined;
  private previousDatasetSurface: string | undefined;
  private apiInstance: TalvyWindowApi | null = null;
  private switchedToHuman = false;
  private tornDown = false;
  private refreshGeneration = 0;
  private activeRefreshAbort: AbortController | null = null;

  constructor(anchor: object, globalName: string) {
    this.anchor = anchor;
    this.globalName = globalName;
  }

  private hasAnySlice(): boolean {
    return this.backend !== null || this.staticSlice !== null || this.clientActions.size > 0;
  }

  private getActiveRegistries(): readonly ClientActionRegistry[] {
    const seen = new Set<ClientActionRegistry>();
    const list: ClientActionRegistry[] = [];
    for (const slice of this.clientActions.values()) {
      if (!seen.has(slice.registry)) {
        seen.add(slice.registry);
        list.push(slice.registry);
      }
    }
    if (this.staticSlice?.clientActions !== undefined && !seen.has(this.staticSlice.clientActions)) {
      seen.add(this.staticSlice.clientActions);
      list.push(this.staticSlice.clientActions);
    }
    return list;
  }

  private subscribeRegistry(registry: ClientActionRegistry): void {
    const existing = this.registrySubscriptions.get(registry);
    if (existing !== undefined) {
      existing.count += 1;
      return;
    }
    const unsubscribe = registry.subscribe(() => {
      if (!this.tornDown && this.hasAnySlice()) {
        this.syncView();
      }
    });
    this.registrySubscriptions.set(registry, { count: 1, unsubscribe });
  }

  private unsubscribeRegistry(registry: ClientActionRegistry): void {
    const existing = this.registrySubscriptions.get(registry);
    if (existing === undefined) {
      return;
    }
    existing.count -= 1;
    if (existing.count <= 0) {
      existing.unsubscribe();
      this.registrySubscriptions.delete(registry);
    }
  }

  private findClientActionRegistry(actionName: string): ClientActionRegistry | null {
    for (const registry of this.getActiveRegistries()) {
      if (registry.has(actionName)) {
        return registry;
      }
    }
    return null;
  }

  private collectClientDiscoveryActions(): readonly TalvyDiscoveryAction[] {
    const seen = new Set<string>();
    const actions: TalvyDiscoveryAction[] = [];
    for (const registry of this.getActiveRegistries()) {
      for (const action of registry.toDiscoveryActions()) {
        if (!seen.has(action.name)) {
          seen.add(action.name);
          actions.push(action);
        }
      }
    }
    return actions;
  }

  private buildMergedManifest(): TalvyDiscoveryManifest {
    const clientActionList = this.collectClientDiscoveryActions();

    if (this.backend !== null) {
      const base = this.backend.manifest;
      const entities: TalvyDiscoveryEntity[] = [...base.entities];
      const entityNames = new Set(entities.map((entity) => entity.name));

      if (this.staticSlice !== null) {
        for (const entity of this.staticSlice.manifest.entities) {
          if (!entityNames.has(entity.name)) {
            entityNames.add(entity.name);
            entities.push(entity);
          }
        }
      }

      const actions: TalvyDiscoveryAction[] = [...(base.actions ?? [])];
      const actionNames = new Set(actions.map((action) => action.name));

      if (this.staticSlice !== null) {
        for (const action of this.staticSlice.manifest.actions ?? []) {
          if (!actionNames.has(action.name)) {
            actionNames.add(action.name);
            actions.push(action);
          }
        }
      }
      for (const action of clientActionList) {
        if (!actionNames.has(action.name)) {
          actionNames.add(action.name);
          actions.push(action);
        }
      }

      return {
        ...base,
        entities,
        ...(actions.length > 0 ? { actions } : base.actions !== undefined ? { actions: [] } : {}),
      };
    }

    if (this.staticSlice !== null) {
      const base = this.staticSlice.manifest;
      if (clientActionList.length === 0) {
        return base;
      }
      const actions: TalvyDiscoveryAction[] = [...(base.actions ?? [])];
      const actionNames = new Set(actions.map((action) => action.name));
      for (const action of clientActionList) {
        if (!actionNames.has(action.name)) {
          actionNames.add(action.name);
          actions.push(action);
        }
      }
      return {
        ...base,
        actions,
      };
    }

    let firstName: string | undefined;
    let firstDescription: string | undefined;
    for (const slice of this.clientActions.values()) {
      if (firstName === undefined && slice.name !== undefined) firstName = slice.name;
      if (firstDescription === undefined && slice.description !== undefined) firstDescription = slice.description;
    }

    const baseManifest = createClientActionDiscoveryManifest(
      this.getActiveRegistries()[0] ?? [],
      {
        ...(firstName !== undefined ? { name: firstName } : {}),
        ...(firstDescription !== undefined ? { description: firstDescription } : {}),
        rpcPrefix: CLIENT_TALVY_RPC_PREFIX,
      },
    );
    return {
      ...baseManifest,
      actions: [...clientActionList],
    };
  }

  private getEffectiveTitle(manifest: TalvyDiscoveryManifest): string {
    if (this.backend?.title !== undefined) return this.backend.title;
    if (this.staticSlice?.title !== undefined) return this.staticSlice.title;
    for (const slice of this.clientActions.values()) {
      if (slice.title !== undefined) return slice.title;
    }
    return manifest.name;
  }

  private getEffectiveIdentity(): string | undefined {
    return this.backend !== null && this.backend.authStatus === "active"
      ? this.backend.configuredIdentity
      : undefined;
  }

  private getEffectiveHumanQueryParam(): string {
    if (this.backend !== null) return this.backend.humanQueryParam;
    if (this.staticSlice !== null) return this.staticSlice.humanQueryParam;
    for (const slice of this.clientActions.values()) {
      return slice.humanQueryParam;
    }
    return "talvy_ui";
  }

  private getPreferredTarget(): HTMLElement | null {
    if (this.backend !== null && this.backend.mode === "surface" && this.backend.target !== null) {
      return this.backend.target;
    }
    if (this.staticSlice !== null && this.staticSlice.mode === "surface" && this.staticSlice.target !== null) {
      return this.staticSlice.target;
    }
    for (const slice of this.clientActions.values()) {
      if (slice.mode === "surface" && slice.target !== null) {
        return slice.target;
      }
    }
    return null;
  }

  private resolveQueryOwner(entityName: string): "backend" | "static" | "backend-revoked" | "none" {
    if (
      this.backend !== null &&
      this.backend.authStatus === "active" &&
      this.backend.manifest.entities.some((e) => e.name === entityName)
    ) {
      return "backend";
    }
    if (this.staticSlice !== null && this.staticSlice.manifest.entities.some((e) => e.name === entityName)) {
      return "static";
    }
    if (this.backend !== null) {
      return this.backend.authStatus === "active" ? "backend" : "backend-revoked";
    }
    if (this.staticSlice !== null) {
      return "static";
    }
    return "none";
  }

  private createApi(): TalvyWindowApi {
    const api: TalvyWindowApi = {
      describe: async (): Promise<TalvyDiscoveryManifest> => {
        if (this.tornDown || this.hostController.signal.aborted) {
          throw new TalvyError("FORBIDDEN", "Talvy agent surface has been disposed");
        }
        return structuredClone(this.currentManifest ?? this.buildMergedManifest());
      },

      query: async (request: Readonly<Record<string, unknown>>): Promise<Record<string, unknown>> => {
        if (this.tornDown || this.hostController.signal.aborted) {
          throw new TalvyError("FORBIDDEN", "Talvy agent surface has been disposed");
        }
        if (!isPlainRecord(request) || !isJsonSafe(request)) {
          throw new TalvyError("INVALID_INPUT", "Query request must be a plain JSON object");
        }
        const normalized = normalizeQueryPayload(request);

        if (Array.isArray(normalized["batch"])) {
          const items = normalized["batch"];
          const backendIndexed: { readonly index: number; readonly item: unknown }[] = [];
          const staticIndexed: { readonly index: number; readonly item: unknown }[] = [];

          for (let i = 0; i < items.length; i += 1) {
            const item = items[i];
            const entityName =
              isPlainRecord(item) && typeof item["entity"] === "string" ? item["entity"] : "";
            const owner = this.resolveQueryOwner(entityName);
            if (owner === "backend") {
              backendIndexed.push({ index: i, item });
            } else if (owner === "static") {
              staticIndexed.push({ index: i, item });
            } else if (owner === "backend-revoked") {
              throw new TalvyError("UNAUTHORIZED", "Talvy backend session is no longer authenticated");
            } else {
              throw new TalvyError(
                "FORBIDDEN",
                "Client-only Talvy pages do not expose queryable entities",
              );
            }
          }

          if (backendIndexed.length > 0 && staticIndexed.length === 0 && this.backend !== null) {
            return postJsonToSlice(this.backend, this.hostController.signal, TALVY_ROUTES.query, normalized);
          }
          if (staticIndexed.length > 0 && backendIndexed.length === 0 && this.staticSlice !== null) {
            return postJsonToSlice(this.staticSlice, this.hostController.signal, TALVY_ROUTES.query, normalized);
          }

          if (this.backend !== null && this.staticSlice !== null) {
            const [backendRes, staticRes] = await Promise.all([
              postJsonToSlice(this.backend, this.hostController.signal, TALVY_ROUTES.query, {
                batch: backendIndexed.map((entry) => entry.item),
              }),
              postJsonToSlice(this.staticSlice, this.hostController.signal, TALVY_ROUTES.query, {
                batch: staticIndexed.map((entry) => entry.item),
              }),
            ]);
            const backendResults = Array.isArray(backendRes["results"]) ? backendRes["results"] : [];
            const staticResults = Array.isArray(staticRes["results"]) ? staticRes["results"] : [];
            const mergedResults: unknown[] = new Array(items.length);
            for (const [idx, entry] of backendIndexed.entries()) {
              mergedResults[entry.index] = backendResults[idx];
            }
            for (const [idx, entry] of staticIndexed.entries()) {
              mergedResults[entry.index] = staticResults[idx];
            }
            return { results: mergedResults };
          }
        }

        const entityName = typeof normalized["entity"] === "string" ? normalized["entity"] : "";
        const owner = this.resolveQueryOwner(entityName);
        if (owner === "backend" && this.backend !== null) {
          return postJsonToSlice(this.backend, this.hostController.signal, TALVY_ROUTES.query, normalized);
        }
        if (owner === "static" && this.staticSlice !== null) {
          return postJsonToSlice(this.staticSlice, this.hostController.signal, TALVY_ROUTES.query, normalized);
        }
        if (owner === "backend-revoked") {
          throw new TalvyError("UNAUTHORIZED", "Talvy backend session is no longer authenticated");
        }
        throw new TalvyError(
          "FORBIDDEN",
          "Client-only Talvy pages do not expose queryable entities",
        );
      },

      act: async (request: Readonly<Record<string, unknown>>): Promise<Record<string, unknown>> => {
        if (this.tornDown || this.hostController.signal.aborted) {
          throw new TalvyError("FORBIDDEN", "Talvy agent surface has been disposed");
        }
        if (!isPlainRecord(request) || !isJsonSafe(request)) {
          throw new TalvyError("INVALID_INPUT", "Action request must be a plain JSON object");
        }
        const manifest = this.currentManifest ?? this.buildMergedManifest();
        const backendRevoked = this.backend !== null && this.backend.authStatus === "revoked";
        const wireBody = resolveActionWirePayload(request, manifest, backendRevoked);

        const isStandalone = wireBody["entity"] === undefined;
        const actionName = typeof wireBody["action"] === "string" ? wireBody["action"] : "";
        const entityName = typeof wireBody["entity"] === "string" ? wireBody["entity"] : "";
        const backend = this.backend;
        const backendActive = backend !== null && backend.authStatus === "active";

        const hasBackendStandaloneAction =
          backendActive &&
          (backend.manifest.actions ?? []).some((action) => action.name === actionName);
        if (isStandalone && actionName.length > 0 && !hasBackendStandaloneAction) {
          const localRegistry = this.findClientActionRegistry(actionName);
          if (localRegistry !== null) {
            const response = await executeClientActionHttpBody(localRegistry, wireBody);
            if (this.tornDown || this.hostController.signal.aborted) {
              throw new TalvyError("FORBIDDEN", "Talvy agent surface has been disposed");
            }
            return { ...response };
          }
        }

        const ownedByActiveBackend =
          backendActive &&
          (isStandalone
            ? hasBackendStandaloneAction
            : backend.manifest.entities.some(
                (entry) =>
                  entry.name === entityName &&
                  entry.actions.some((action) => action.name === actionName),
              ));

        if (ownedByActiveBackend && backend !== null) {
          const rawResponse = await postJsonToSlice(
            backend,
            this.hostController.signal,
            TALVY_ROUTES.action,
            wireBody,
          );
          const parsed = talvyActionResponseSchema.safeParse(rawResponse);
          if (!parsed.success) {
            throw new TalvyError("INTERNAL_ERROR", "Invalid Talvy action response payload", {
              details: parsed.error.issues,
            });
          }
          return reportActionResponse(
            parsed.data,
            backend.rpcEndpoint,
            backend.onConfirmationRequired,
            backend.approvalUrl,
          );
        }

        const staticSlice = this.staticSlice;
        const ownedByStatic =
          staticSlice !== null &&
          (isStandalone
            ? (staticSlice.manifest.actions ?? []).some((action) => action.name === actionName)
            : staticSlice.manifest.entities.some(
                (entry) =>
                  entry.name === entityName &&
                  entry.actions.some((action) => action.name === actionName),
              ));

        if (ownedByStatic && staticSlice !== null) {
          const rawResponse = await postJsonToSlice(
            staticSlice,
            this.hostController.signal,
            TALVY_ROUTES.action,
            wireBody,
          );
          const parsed = talvyActionResponseSchema.safeParse(rawResponse);
          if (!parsed.success) {
            throw new TalvyError("INTERNAL_ERROR", "Invalid Talvy action response payload", {
              details: parsed.error.issues,
            });
          }
          return { ...parsed.data };
        }

        if (backendRevoked) {
          throw new TalvyError("UNAUTHORIZED", "Talvy backend session is no longer authenticated");
        }

        throw new TalvyError("INVALID_INPUT", `Unknown action "${actionName}"`);
      },

      check: async (
        confirmationId: string | { readonly confirmationId: string },
      ): Promise<Record<string, unknown>> => {
        if (this.tornDown || this.hostController.signal.aborted) {
          throw new TalvyError("FORBIDDEN", "Talvy agent surface has been disposed");
        }
        const id =
          typeof confirmationId === "string"
            ? confirmationId.trim()
            : isPlainRecord(confirmationId) && typeof confirmationId["confirmationId"] === "string"
              ? confirmationId["confirmationId"].trim()
              : "";
        if (id.length === 0) {
          throw new TalvyError("INVALID_INPUT", "confirmationId must be a non-empty string");
        }
        if (this.backend !== null) {
          if (this.backend.authStatus === "revoked") {
            throw new TalvyError("UNAUTHORIZED", "Talvy backend session is no longer authenticated");
          }
          return postJsonToSlice(
            this.backend,
            this.hostController.signal,
            TALVY_ROUTES.confirmations,
            { confirmationId: id },
          );
        }
        if (this.staticSlice !== null) {
          return postJsonToSlice(
            this.staticSlice,
            this.hostController.signal,
            TALVY_ROUTES.confirmations,
            { confirmationId: id },
          );
        }
        throw new TalvyError(
          "FORBIDDEN",
          "Client-side Talvy actions do not use server confirmations",
        );
      },
    };

    return Object.freeze(api);
  }

  private restoreDom(): void {
    this.switchButton?.removeEventListener("click", this.switchToStandardUi);
    this.switchButton = null;
    this.headingElement = null;
    this.identityElement = null;
    this.guideElement = null;
    if (this.surfaceElement !== null) {
      this.surfaceElement.remove();
      this.surfaceElement = null;
    }
    if (this.mountedTarget !== null) {
      const targets = getActiveTargets();
      if (targets.get(this.mountedTarget) === this) {
        targets.delete(this.mountedTarget);
      }
      this.mountedTarget = null;
    }
    for (const [element, saved] of this.hiddenSiblings) {
      if (Element.prototype.getAttribute.call(element, "hidden") === "") {
        if (saved.hiddenAttrValue === null) {
          Element.prototype.removeAttribute.call(element, "hidden");
        } else {
          Element.prototype.setAttribute.call(element, "hidden", saved.hiddenAttrValue);
        }
      }
      const { style } = saved;
      if (
        style.getPropertyValue("display") === "none" &&
        style.getPropertyPriority("display") === "important"
      ) {
        style.setProperty("display", saved.inlineDisplay, saved.inlineDisplayPriority);
      }
    }
    this.hiddenSiblings.clear();
  }

  private mountDom(manifest: TalvyDiscoveryManifest, target: HTMLElement, signal?: AbortSignal): boolean {
    const doc = globalThis.document;
    const targets = getActiveTargets();
    const owner = targets.get(target);
    if (owner !== undefined && owner !== this) {
      throw new TalvyError("INVALID_INPUT", "Talvy global or surface target is already registered");
    }

    const surface = doc.createElement("section");
    this.surfaceElement = surface;
    this.mountedTarget = target;
    targets.set(target, this);

    const children: HTMLCollection = Reflect.get(Element.prototype, "children", target);
    for (const child of Array.from(children)) {
      if (!(child instanceof HTMLElement) || SKIP_HIDE_TAGS.has(Reflect.get(Element.prototype, "tagName", child))) {
        continue;
      }
      const style: CSSStyleDeclaration = Reflect.get(HTMLElement.prototype, "style", child);
      this.hiddenSiblings.set(child, {
        style,
        hiddenAttrValue: Element.prototype.getAttribute.call(child, "hidden"),
        inlineDisplay: style.getPropertyValue("display"),
        inlineDisplayPriority: style.getPropertyPriority("display"),
      });
      const isSignalAborted = (): boolean =>
        signal?.aborted === true || this.hostController.signal.aborted;
      Element.prototype.setAttribute.call(child, "hidden", "");
      if (isSignalAborted()) {
        this.restoreDom();
        return false;
      }
      style.setProperty("display", "none", "important");
      if (isSignalAborted()) {
        this.restoreDom();
        return false;
      }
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
    heading.textContent = sanitizeDisplayText(this.getEffectiveTitle(manifest)) || "Talvy";
    this.headingElement = heading;
    headingGroup.appendChild(heading);

    const badge = doc.createElement("span");
    badge.style.cssText = "font-size:12px;color:#4b5563;";
    const identity = this.getEffectiveIdentity();
    const cleanIdentity = typeof identity === "string" ? sanitizeDisplayText(identity) : "";
    badge.textContent = cleanIdentity;
    badge.hidden = cleanIdentity.length === 0;
    this.identityElement = badge;
    headingGroup.appendChild(badge);

    const button = doc.createElement("button");
    button.type = "button";
    button.textContent = "Switch to standard UI";
    button.addEventListener("click", this.switchToStandardUi);
    this.switchButton = button;

    header.appendChild(headingGroup);
    header.appendChild(button);

    const guide = doc.createElement("pre");
    guide.style.cssText = "margin:0;white-space:pre-wrap;font-size:13px;line-height:1.5;";
    guide.textContent = formatAgentSurfaceGuide(manifest, `window.${this.globalName}`);
    this.guideElement = guide;

    surface.appendChild(header);
    surface.appendChild(guide);
    Node.prototype.appendChild.call(target, surface);
    return true;
  }

  private ensureGlobalInstalled(): void {
    if (this.apiInstance !== null) {
      return;
    }
    const existing = Object.getOwnPropertyDescriptor(this.anchor, this.globalName);
    const activeApis = getActiveApis();
    if (existing !== undefined && activeApis.has(existing.value as TalvyWindowApi)) {
      throw new TalvyError("INVALID_INPUT", "Talvy global or surface target is already registered");
    }
    this.previousGlobalDescriptor = existing;
    this.previousDatasetSurface = getDocumentSurfaceDataset();
    this.apiInstance = this.createApi();
    Object.defineProperty(this.anchor, this.globalName, {
      value: this.apiInstance,
      configurable: true,
      enumerable: true,
      writable: false,
    });
    activeApis.add(this.apiInstance);
  }

  private syncView(attachingSignal?: AbortSignal): boolean {
    if (this.tornDown || !this.hasAnySlice()) {
      return false;
    }

    const manifest = this.buildMergedManifest();
    this.currentManifest = manifest;

    if (!this.switchedToHuman) {
      const target = this.getPreferredTarget();
      if (this.surfaceElement !== null && this.mountedTarget !== target) {
        if (target !== null) {
          const owner = getActiveTargets().get(target);
          if (owner !== undefined && owner !== this) {
            throw new TalvyError("INVALID_INPUT", "Talvy global or surface target is already registered");
          }
        }
        this.restoreDom();
      }
      if (this.surfaceElement === null && target !== null) {
        const mounted = this.mountDom(manifest, target, attachingSignal);
        if (!mounted) {
          return false;
        }
      }
    }

    if (this.headingElement !== null) {
      this.headingElement.textContent = sanitizeDisplayText(this.getEffectiveTitle(manifest)) || "Talvy";
    }
    if (this.identityElement !== null) {
      const identity = this.getEffectiveIdentity();
      const cleanIdentity = typeof identity === "string" ? sanitizeDisplayText(identity) : "";
      this.identityElement.textContent = cleanIdentity;
      this.identityElement.hidden = cleanIdentity.length === 0;
    }
    if (this.guideElement !== null) {
      this.guideElement.textContent = formatAgentSurfaceGuide(manifest, `window.${this.globalName}`);
    }

    if (this.switchedToHuman) {
      this.state = Object.freeze({ kind: "switched-to-human", manifest });
      setDocumentSurfaceDataset("human");
    } else if (this.surfaceElement !== null) {
      this.state = Object.freeze({ kind: "surface-active", manifest });
      setDocumentSurfaceDataset("surface");
    } else {
      this.state = Object.freeze({ kind: "api-only", manifest });
      setDocumentSurfaceDataset("api-only");
    }
    return true;
  }

  private teardownIfEmpty(): void {
    if (this.hasAnySlice() || this.tornDown) {
      return;
    }
    this.tornDown = true;
    this.refreshGeneration += 1;
    this.activeRefreshAbort?.abort();
    this.activeRefreshAbort = null;
    this.state = Object.freeze({ kind: "inactive", reason: "disposed" });
    this.hostController.abort();
    this.restoreDom();
    for (const entry of this.registrySubscriptions.values()) {
      entry.unsubscribe();
    }
    this.registrySubscriptions.clear();

    if (this.apiInstance !== null) {
      getActiveApis().delete(this.apiInstance);
      if (Object.getOwnPropertyDescriptor(this.anchor, this.globalName)?.value === this.apiInstance) {
        if (this.previousGlobalDescriptor !== undefined) {
          Object.defineProperty(this.anchor, this.globalName, this.previousGlobalDescriptor);
        } else {
          Reflect.deleteProperty(this.anchor, this.globalName);
        }
      }
      this.apiInstance = null;
    }
    setDocumentSurfaceDataset(this.previousDatasetSurface);

    const byAnchor = getHostsByAnchor().get(this.anchor);
    if (byAnchor?.get(this.globalName) === this) {
      byAnchor.delete(this.globalName);
      if (byAnchor.size === 0) {
        getHostsByAnchor().delete(this.anchor);
      }
    }
  }

  getState(): TalvyAgentSurfaceState {
    return this.state;
  }

  getApi(): TalvyWindowApi | null {
    return this.apiInstance;
  }

  readonly switchToStandardUi = (): void => {
    if (this.state.kind !== "surface-active") {
      return;
    }
    this.switchedToHuman = true;
    this.restoreDom();
    this.state = Object.freeze({ kind: "switched-to-human", manifest: this.state.manifest });
    setDocumentSurfaceDataset("human");
    try {
      const win = globalThis.window;
      if (win?.location?.href && typeof win.history?.replaceState === "function") {
        const nextUrl = new URL(win.location.href);
        nextUrl.searchParams.set(this.getEffectiveHumanQueryParam(), "human");
        win.history.replaceState(win.history.state, "", nextUrl.toString());
      }
    } catch {
      // Ignore restricted history environments.
    }
  };

  async refreshBackend(): Promise<void> {
    if (this.tornDown || this.backend === null) {
      return;
    }
    const slice = this.backend;
    if (slice.refetchManifest !== undefined) {
      const generation = ++this.refreshGeneration;
      this.activeRefreshAbort?.abort();
      const refreshAbort = new AbortController();
      this.activeRefreshAbort = refreshAbort;

      const onSliceAbort = (): void => {
        refreshAbort.abort();
      };
      if (slice.abortController.signal.aborted) {
        refreshAbort.abort();
      } else {
        slice.abortController.signal.addEventListener("abort", onSliceAbort, { once: true });
      }

      let fetched: TalvyDiscoveryManifest | null;
      try {
        fetched = await slice.refetchManifest(refreshAbort.signal);
      } finally {
        slice.abortController.signal.removeEventListener("abort", onSliceAbort);
        if (this.activeRefreshAbort === refreshAbort) {
          this.activeRefreshAbort = null;
        }
      }

      if (
        generation !== this.refreshGeneration ||
        this.tornDown ||
        this.backend !== slice ||
        refreshAbort.signal.aborted
      ) {
        return;
      }

      if (fetched !== null) {
        if (slice.authStatus === "revoked" || slice.rpcAbortController.signal.aborted) {
          slice.rpcAbortController = new AbortController();
        }
        slice.authStatus = "active";
        slice.activeHeaders = slice.configuredHeaders;
        slice.manifest = fetched;
      } else {
        // Fail closed when a refresh indicates the caller lost access (e.g. sign-out).
        slice.authStatus = "revoked";
        slice.activeHeaders = undefined;
        slice.rpcAbortController.abort();
        slice.manifest = {
          ...slice.manifest,
          entities: [],
          ...(slice.manifest.actions !== undefined ? { actions: [] } : {}),
        };
      }
      this.syncView();
      return;
    }
    if (slice.getManifest !== undefined) {
      const parsed = talvyDiscoveryManifestSchema.safeParse(slice.getManifest());
      if (parsed.success && !this.tornDown && this.backend === slice) {
        slice.manifest = parsed.data;
        this.syncView();
      }
    }
  }

  attachBackend(
    input: BackendSurfaceSliceInput,
    signal?: AbortSignal,
  ): () => void {
    if (this.backend !== null) {
      throw new TalvyError("INVALID_INPUT", "Talvy global or surface target is already registered");
    }
    if (input.target !== null) {
      const owner = getActiveTargets().get(input.target);
      if (owner !== undefined && owner !== this) {
        this.teardownIfEmpty();
        throw new TalvyError("INVALID_INPUT", "Talvy global or surface target is already registered");
      }
    }
    try {
      this.ensureGlobalInstalled();
    } catch (error) {
      this.teardownIfEmpty();
      throw error;
    }

    const sliceAbort = new AbortController();
    const slice: InternalBackendSlice = {
      manifest: input.manifest,
      rpcEndpoint: input.rpcEndpoint,
      fetch: input.fetch,
      ...(input.headers !== undefined ? { configuredHeaders: input.headers } : {}),
      activeHeaders: input.headers,
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.identity !== undefined ? { configuredIdentity: input.identity } : {}),
      authStatus: "active",
      mode: input.mode,
      target: input.target,
      humanQueryParam: input.humanQueryParam,
      ...(input.onConfirmationRequired !== undefined
        ? { onConfirmationRequired: input.onConfirmationRequired }
        : {}),
      ...(input.approvalUrl !== undefined ? { approvalUrl: input.approvalUrl } : {}),
      ...(input.getManifest !== undefined ? { getManifest: input.getManifest } : {}),
      ...(input.refetchManifest !== undefined ? { refetchManifest: input.refetchManifest } : {}),
      abortController: sliceAbort,
      rpcAbortController: new AbortController(),
      ...(input.subscribeManifest !== undefined
        ? {
            unsubscribeManifest: input.subscribeManifest(() => {
              if (this.backend !== slice || sliceAbort.signal.aborted || input.getManifest === undefined) {
                return;
              }
              const parsed = talvyDiscoveryManifestSchema.safeParse(input.getManifest());
              if (parsed.success) {
                slice.manifest = parsed.data;
                this.syncView();
              }
            }),
          }
        : {}),
    };

    this.backend = slice;
    try {
      const synced = this.syncView(signal);
      if (!synced || signal?.aborted === true) {
        this.detachBackend(slice);
        return () => {};
      }
    } catch (error) {
      this.detachBackend(slice);
      throw error;
    }

    let detached = false;
    return () => {
      if (detached) return;
      detached = true;
      this.detachBackend(slice);
    };
  }

  private detachBackend(slice: InternalBackendSlice): void {
    if (this.backend !== slice) {
      return;
    }
    this.backend = null;
    this.refreshGeneration += 1;
    this.activeRefreshAbort?.abort();
    this.activeRefreshAbort = null;
    slice.abortController.abort();
    slice.rpcAbortController.abort();
    slice.unsubscribeManifest?.();
    if (this.hasAnySlice()) {
      this.syncView();
    } else {
      this.teardownIfEmpty();
    }
  }

  attachStatic(
    input: StaticSurfaceSliceInput,
    signal?: AbortSignal,
  ): () => void {
    if (this.staticSlice !== null) {
      throw new TalvyError("INVALID_INPUT", "Talvy global or surface target is already registered");
    }
    if (input.target !== null) {
      const owner = getActiveTargets().get(input.target);
      if (owner !== undefined && owner !== this) {
        this.teardownIfEmpty();
        throw new TalvyError("INVALID_INPUT", "Talvy global or surface target is already registered");
      }
    }
    try {
      this.ensureGlobalInstalled();
    } catch (error) {
      this.teardownIfEmpty();
      throw error;
    }

    const sliceAbort = new AbortController();
    const slice: InternalStaticSlice = {
      manifest: input.manifest,
      rpcEndpoint: input.rpcEndpoint,
      fetch: input.fetch,
      ...(input.headers !== undefined ? { headers: input.headers } : {}),
      ...(input.title !== undefined ? { title: input.title } : {}),
      mode: input.mode,
      target: input.target,
      humanQueryParam: input.humanQueryParam,
      ...(input.clientActions !== undefined ? { clientActions: input.clientActions } : {}),
      ...(input.getManifest !== undefined ? { getManifest: input.getManifest } : {}),
      abortController: sliceAbort,
      ...(input.subscribeManifest !== undefined
        ? {
            unsubscribeManifest: input.subscribeManifest(() => {
              if (this.staticSlice !== slice || sliceAbort.signal.aborted || input.getManifest === undefined) {
                return;
              }
              const parsed = talvyDiscoveryManifestSchema.safeParse(input.getManifest());
              if (parsed.success) {
                slice.manifest = parsed.data;
                this.syncView();
              }
            }),
          }
        : {}),
    };

    if (input.clientActions !== undefined) {
      this.subscribeRegistry(input.clientActions);
    }
    this.staticSlice = slice;
    try {
      const synced = this.syncView(signal);
      if (!synced || signal?.aborted === true) {
        this.detachStatic(slice);
        return () => {};
      }
    } catch (error) {
      this.detachStatic(slice);
      throw error;
    }

    let detached = false;
    return () => {
      if (detached) return;
      detached = true;
      this.detachStatic(slice);
    };
  }

  private detachStatic(slice: InternalStaticSlice): void {
    if (this.staticSlice !== slice) {
      return;
    }
    this.staticSlice = null;
    slice.abortController.abort();
    slice.unsubscribeManifest?.();
    if (slice.clientActions !== undefined) {
      this.unsubscribeRegistry(slice.clientActions);
    }
    if (this.hasAnySlice()) {
      this.syncView();
    } else {
      this.teardownIfEmpty();
    }
  }

  attachClientActions(
    input: ClientActionsSurfaceSliceInput,
    signal?: AbortSignal,
  ): () => void {
    if (input.target !== null) {
      const owner = getActiveTargets().get(input.target);
      if (owner !== undefined && owner !== this) {
        this.teardownIfEmpty();
        throw new TalvyError("INVALID_INPUT", "Talvy global or surface target is already registered");
      }
    }
    try {
      this.ensureGlobalInstalled();
    } catch (error) {
      this.teardownIfEmpty();
      throw error;
    }

    const slice: InternalClientActionsSlice = {
      token: input.token,
      registry: input.registry,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.title !== undefined ? { title: input.title } : {}),
      mode: input.mode,
      target: input.target,
      humanQueryParam: input.humanQueryParam,
    };

    this.clientActions.set(input.token, slice);
    this.subscribeRegistry(input.registry);
    try {
      const synced = this.syncView(signal);
      if (!synced || signal?.aborted === true) {
        this.detachClientActions(slice);
        return () => {};
      }
    } catch (error) {
      this.detachClientActions(slice);
      throw error;
    }

    let detached = false;
    return () => {
      if (detached) return;
      detached = true;
      this.detachClientActions(slice);
    };
  }

  private detachClientActions(slice: InternalClientActionsSlice): void {
    if (this.clientActions.get(slice.token) !== slice) {
      return;
    }
    this.clientActions.delete(slice.token);
    this.unsubscribeRegistry(slice.registry);
    if (this.hasAnySlice()) {
      this.syncView();
    } else {
      this.teardownIfEmpty();
    }
  }
}

export function acquireBrowserSurfaceHost(globalName: string): SharedBrowserSurfaceHost {
  const anchor = getHostAnchor();
  const hostsByAnchor = getHostsByAnchor();
  let byGlobal = hostsByAnchor.get(anchor);
  if (byGlobal === undefined) {
    byGlobal = new Map<string, SharedBrowserSurfaceHost>();
    hostsByAnchor.set(anchor, byGlobal);
  }
  let host = byGlobal.get(globalName);
  if (host === undefined) {
    host = new SharedBrowserSurfaceHost(anchor, globalName);
    byGlobal.set(globalName, host);
  }
  return host;
}

export function createSliceRegistrationHandle(
  host: SharedBrowserSurfaceHost,
  detach: () => void,
  onDispose?: () => void,
): TalvyAgentSurfaceRegistration {
  const disposedState: TalvyAgentSurfaceState = Object.freeze({
    kind: "inactive",
    reason: "disposed",
  });
  let disposed = false;

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    onDispose?.();
    detach();
  };

  return {
    get state() {
      return disposed ? disposedState : host.getState();
    },
    get api() {
      return disposed ? null : host.getApi();
    },
    switchToStandardUi() {
      if (!disposed) {
        host.switchToStandardUi();
      }
    },
    async refresh() {
      if (!disposed) {
        await host.refreshBackend();
      }
    },
    dispose,
  };
}
