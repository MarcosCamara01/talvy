import {
  STANDALONE_ENTITY,
  TALVY_ROUTES,
  TALVY_SOURCE_HEADER,
  TALVY_WEBMCP_SOURCE,
  TalvyError,
  talvyActionResponseSchema,
  talvyDiscoveryManifestSchema,
  type EntityId,
  type PendingConfirmationView,
  type TalvyActionResponse,
  type TalvyDiscoveryAction,
  type TalvyDiscoveryEntity,
  type TalvyDiscoveryManifest,
} from "@talvy/core/client";
import { checkedUrl, isReservedKey } from "./input.js";
import { parseErrorResponse } from "./rpc.js";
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
  readonly hadHiddenAttr: boolean;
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

function isJsonSafe(value: unknown, ancestors = new Set<object>()): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return true;
  }
  if (typeof value !== "object") {
    return typeof value === "number" && Number.isFinite(value);
  }
  if (ancestors.has(value)) {
    return false;
  }
  ancestors.add(value);
  const valid = Array.isArray(value)
    ? value.every((item: unknown) => isJsonSafe(item, ancestors))
    : isPlainRecord(value) &&
      Object.entries(value).every(
        ([key, item]) => !isReservedKey(key) && isJsonSafe(item, ancestors),
      );
  ancestors.delete(value);
  return valid;
}

function sanitizeInlineText(value: string): string {
  return value
    .replace(/\p{Bidi_Control}/gu, "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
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

function sanitizeOriginSafeApprovalUrl(
  candidate: unknown,
  rpcEndpoint: string,
): string | undefined {
  if (typeof candidate !== "string") {
    return undefined;
  }
  const trimmed = candidate.trim();
  if (trimmed === "" || /\u007f/.test(trimmed)) {
    return undefined;
  }
  let safePath: string;
  try {
    safePath = checkedUrl(trimmed);
  } catch {
    return undefined;
  }
  if (safePath.startsWith("/")) {
    return safePath;
  }
  try {
    const base = globalThis.location?.href ?? "https://talvy.invalid/";
    const rpcOrigin = new URL(rpcEndpoint, base).origin;
    const parsed = new URL(safePath);
    if (parsed.username !== "" || parsed.password !== "" || parsed.origin !== rpcOrigin) {
      return undefined;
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

function hasHumanOverride(paramName: string, target?: HTMLElement | null): boolean {
  const search =
    target?.ownerDocument.defaultView?.location?.search ?? globalThis.location?.search;
  if (typeof search !== "string" || search === "") {
    return false;
  }
  try {
    return new URLSearchParams(search).get(paramName) === "human";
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

function sanitizeJsonExampleToken(value: string): string {
  return sanitizeInlineText(value).replace(/\|/g, "");
}

export function formatAgentSurfaceGuide(
  manifest: TalvyDiscoveryManifest,
  globalName = "window.talvy",
): string {
  const apiName = sanitizeInlineText(globalName) || "window.talvy";
  const entities = manifest.entities;
  const actions = collectManifestActions(manifest);

  let line1: string;
  let line2: string;

  const primary =
    entities.find((entity) => entity.aggregates.some((agg) => agg !== "count")) ?? entities[0];

  if (primary === undefined) {
    line1 = `${apiName} | Entities: none`;
    line2 = `await ${apiName}.query(${JSON.stringify({
      entity: "...",
      where: {},
      aggregate: "count",
    })})`;
  } else {
    const entityNames = entities.map((entity) => sanitizeInlineText(entity.name)).join(",");
    const primaryName = sanitizeJsonExampleToken(primary.name) || "entity";
    const sampleFilterRaw =
      primary.filters.find((field) => !field.includes("_") && field !== "id" && !field.endsWith("Id")) ??
      primary.filters[0] ??
      primary.key;
    const sampleFilterField = sanitizeJsonExampleToken(sampleFilterRaw) || "id";
    const sampleFilterValue = pickSampleFilterValue(primary, sampleFilterField);

    const aggregates = primary.aggregates
      .map((agg) => sanitizeJsonExampleToken(agg))
      .filter((agg) => agg.length > 0);
    const primarySumAgg =
      aggregates.find((agg) => agg.startsWith("sum_")) ??
      aggregates.find((agg) => agg !== "count");
    const sampleAgg = primarySumAgg ?? aggregates[0];

    const sampleGroupRaw =
      primary.exposedFields.find((field) => field.includes(".") && !field.endsWith(".id")) ??
      primary.exposedFields.find((field) => field !== primary.key) ??
      primary.key;
    const sampleGroupField = sanitizeJsonExampleToken(sampleGroupRaw) || "id";

    const primaryNumericField =
      primarySumAgg !== undefined && primarySumAgg.startsWith("sum_")
        ? primarySumAgg.slice(4)
        : undefined;

    const summaryFields: string[] = [];
    for (const candidate of [
      primary.key,
      sampleFilterField,
      primaryNumericField,
      sampleGroupField,
      ...primary.exposedFields,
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
            const shown =
              primarySumAgg !== undefined && aggregates.includes("count")
                ? ["count", primarySumAgg]
                : aggregates.slice(0, 3);
            return ` | aggregates: ${shown.join(",")} (sum_* returns total+count; groupBy optional)`;
          })();

    line1 = `${apiName} | Entities: ${entityNames} | ${primaryName}: ${summaryFields.join(",")}${aggDisplay}`;

    const queryPayload: Record<string, unknown> =
      sampleAgg !== undefined
        ? {
            entity: primaryName,
            where: { [sampleFilterField]: sampleFilterValue },
            aggregate: sampleAgg,
            groupBy: [sampleGroupField],
          }
        : {
            entity: primaryName,
            where: { [sampleFilterField]: sampleFilterValue },
            limit: 10,
          };
    line2 = `await ${apiName}.query(${JSON.stringify(queryPayload)})`;
  }

  const line3Parts: string[] = [];
  const firstAction = actions[0];
  if (firstAction !== undefined) {
    const props = isPlainRecord(firstAction.action.paramsSchema["properties"])
      ? firstAction.action.paramsSchema["properties"]
      : {};
    const sampleParams: Record<string, string> = {};
    for (const key of Object.keys(props).slice(0, 3)) {
      if (!isReservedKey(key)) {
        const cleanKey = sanitizeJsonExampleToken(key);
        if (cleanKey.length > 0) {
          sampleParams[cleanKey] = "...";
        }
      }
    }
    const actionName = sanitizeJsonExampleToken(firstAction.action.name) || "action";
    const actionPayload: Record<string, unknown> =
      firstAction.entity === null
        ? {
            action: actionName,
            ...(Object.keys(sampleParams).length > 0 ? { params: sampleParams } : {}),
          }
        : {
            entity: sanitizeJsonExampleToken(firstAction.entity) || "entity",
            action: actionName,
            ids: ["..."],
            ...(Object.keys(sampleParams).length > 0 ? { params: sampleParams } : {}),
          };
    line3Parts.push(`await ${apiName}.act(${JSON.stringify(actionPayload)})`);
  }
  line3Parts.push(`await ${apiName}.check(id)`);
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
  const body: Record<string, unknown> = { ...request };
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

function appendEntityIds(target: EntityId[], raw: unknown): void {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.length > 0) {
      target.push(trimmed);
    }
  } else if (typeof raw === "number" && Number.isFinite(raw)) {
    target.push(raw);
  } else if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string") {
        const trimmed = item.trim();
        if (trimmed.length > 0) {
          target.push(trimmed);
        }
      } else if (typeof item === "number" && Number.isFinite(item)) {
        target.push(item);
      }
    }
  }
}

function resolveActionWirePayload(
  request: Readonly<Record<string, unknown>>,
  manifest: TalvyDiscoveryManifest,
): Record<string, unknown> {
  const rawAction = typeof request["action"] === "string" ? request["action"].trim() : "";
  let entityName = typeof request["entity"] === "string" ? request["entity"].trim() : "";
  let actionName = rawAction;

  if (rawAction.includes(".")) {
    const dotIndex = rawAction.indexOf(".");
    if (entityName.length === 0) {
      entityName = rawAction.slice(0, dotIndex).trim();
    }
    actionName = rawAction.slice(dotIndex + 1).trim();
  }

  if (actionName.length === 0) {
    throw new TalvyError("INVALID_INPUT", 'Action request must include a non-empty "action"');
  }

  const standaloneActions = manifest.actions ?? [];
  if (entityName.length === 0) {
    if (standaloneActions.some((action) => action.name === actionName)) {
      entityName = STANDALONE_ENTITY;
    } else {
      const entityMatches = manifest.entities.filter((entity) =>
        entity.actions.some((action) => action.name === actionName),
      );
      if (entityMatches.length === 1 && entityMatches[0] !== undefined) {
        entityName = entityMatches[0].name;
      } else {
        throw new TalvyError(
          "INVALID_INPUT",
          'Action request must specify "entity" and "action" (or "entity.action")',
        );
      }
    }
  }

  const isStandalone = entityName === STANDALONE_ENTITY;
  const inputObj = isPlainRecord(request["input"]) ? request["input"] : null;
  const paramsObj = isPlainRecord(request["params"]) ? request["params"] : null;

  const ids: EntityId[] = [];
  if (!isStandalone) {
    appendEntityIds(ids, request["ids"]);
    appendEntityIds(ids, request["id"]);
    if (inputObj !== null) {
      appendEntityIds(ids, inputObj["ids"]);
      appendEntityIds(ids, inputObj["id"]);
    }
  }
  const uniqueIds = Array.from(new Set(ids));

  const ref =
    typeof request["ref"] === "string"
      ? request["ref"]
      : inputObj !== null && typeof inputObj["ref"] === "string"
        ? inputObj["ref"]
        : undefined;

  const where = isPlainRecord(request["where"])
    ? request["where"]
    : inputObj !== null && isPlainRecord(inputObj["where"])
      ? inputObj["where"]
      : undefined;

  const expect =
    request["expect"] === "unique" || inputObj?.["expect"] === "unique" ? "unique" : undefined;

  const mergedParams: Record<string, unknown> = {};
  const inputMetaKeys = isStandalone ? new Set<string>() : new Set(["id", "ids", "ref", "where", "expect"]);
  if (inputObj !== null) {
    for (const [key, value] of Object.entries(inputObj)) {
      if (!inputMetaKeys.has(key) && !isReservedKey(key) && value !== undefined) {
        mergedParams[key] = value;
      }
    }
  }
  if (paramsObj !== null) {
    for (const [key, value] of Object.entries(paramsObj)) {
      if (!isReservedKey(key) && value !== undefined) {
        mergedParams[key] = value;
      }
    }
  }

  return {
    ...(isStandalone ? {} : { entity: entityName }),
    action: actionName,
    ...(uniqueIds.length > 0 ? { ids: uniqueIds } : {}),
    ...(ref !== undefined ? { ref } : {}),
    ...(where !== undefined ? { where } : {}),
    ...(expect !== undefined ? { expect } : {}),
    ...(Object.keys(mergedParams).length > 0 ? { params: mergedParams } : {}),
  };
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
  | { readonly ok: true; readonly manifest: TalvyDiscoveryManifest }
  | { readonly ok: false; readonly reason: "unauthenticated" | "disposed" }
> {
  if (signal.aborted) {
    return { ok: false, reason: "disposed" };
  }

  if (options.manifest !== undefined) {
    const parsed = talvyDiscoveryManifestSchema.safeParse(options.manifest);
    if (!parsed.success) {
      return { ok: false, reason: "unauthenticated" };
    }
    return { ok: true, manifest: parsed.data };
  }

  const fetchFn = options.fetch ?? globalThis.fetch;
  if (typeof fetchFn !== "function") {
    return { ok: false, reason: "unauthenticated" };
  }

  let manifestUrl: string;
  try {
    manifestUrl = checkedUrl(
      joinUrl(options.baseUrl, options.manifestUrl ?? DEFAULT_MANIFEST_URL),
    );
  } catch {
    return { ok: false, reason: "unauthenticated" };
  }

  let response: Response;
  try {
    response = await fetchFn(manifestUrl, {
      method: "GET",
      credentials: "same-origin",
      signal,
      headers: {
        Accept: "application/json",
        ...options.headers,
      },
    });
  } catch {
    return { ok: false, reason: signal.aborted ? "disposed" : "unauthenticated" };
  }

  if (signal.aborted) {
    return { ok: false, reason: "disposed" };
  }
  if (!response.ok) {
    return { ok: false, reason: "unauthenticated" };
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return { ok: false, reason: signal.aborted ? "disposed" : "unauthenticated" };
  }

  if (signal.aborted) {
    return { ok: false, reason: "disposed" };
  }

  const parsed = talvyDiscoveryManifestSchema.safeParse(payload);
  if (!parsed.success) {
    return { ok: false, reason: "unauthenticated" };
  }

  if (options.endpoint === undefined) {
    try {
      const base = globalThis.location?.href ?? "https://talvy.invalid/";
      const sourceOrigin = new URL(manifestUrl, base).origin;
      const rpcUrl = checkedUrl(joinUrl(options.baseUrl, parsed.data.endpoints.rpc));
      if (new URL(rpcUrl, base).origin !== sourceOrigin) {
        return { ok: false, reason: "unauthenticated" };
      }
    } catch {
      return { ok: false, reason: "unauthenticated" };
    }
  }

  return { ok: true, manifest: parsed.data };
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

function isHideableHtmlElement(node: Element): node is HTMLElement {
  return (
    !SKIP_HIDE_TAGS.has(node.tagName.toUpperCase()) &&
    "style" in node &&
    "hidden" in node
  );
}

function createWindowApi(
  manifest: TalvyDiscoveryManifest,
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
      return structuredClone(manifest);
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
      const wireBody = resolveActionWirePayload(request, manifest);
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

  if (hasHumanOverride(humanQueryParam, options.target)) {
    return createInactiveRegistration("human-override");
  }

  if ((options.skipWhenWebMcpSupported ?? true) && getModelContext() !== null) {
    return createInactiveRegistration("webmcp-present");
  }

  const controller = new AbortController();
  let state: TalvyAgentSurfaceState = { kind: "inactive", reason: "unauthenticated" };
  let surfaceElement: HTMLElement | null = null;
  const hiddenSiblings = new Map<HTMLElement, SavedElementState>();
  let attachedHost: object | null = null;
  let previousGlobalDescriptor: PropertyDescriptor | undefined;
  let apiInstance: TalvyWindowApi | null = null;

  const restoreDom = (): void => {
    if (surfaceElement !== null) {
      surfaceElement.remove();
      surfaceElement = null;
    }
    for (const [element, saved] of hiddenSiblings) {
      if (saved.hadHiddenAttr) {
        element.setAttribute("hidden", saved.hiddenAttrValue ?? "");
      } else {
        element.removeAttribute("hidden");
      }
      if (saved.inlineDisplay !== "") {
        element.style.setProperty("display", saved.inlineDisplay, saved.inlineDisplayPriority);
      } else {
        element.style.removeProperty("display");
      }
    }
    hiddenSiblings.clear();
  };

  const detachGlobal = (): void => {
    if (attachedHost === null || apiInstance === null) {
      return;
    }
    if (Reflect.get(attachedHost, globalName) === apiInstance) {
      if (previousGlobalDescriptor !== undefined) {
        Object.defineProperty(attachedHost, globalName, previousGlobalDescriptor);
      } else {
        Reflect.deleteProperty(attachedHost, globalName);
      }
    }
    attachedHost = null;
    previousGlobalDescriptor = undefined;
  };

  const dispose = (): void => {
    if (state.kind === "inactive" && state.reason === "disposed") {
      return;
    }
    options.signal?.removeEventListener("abort", dispose);
    controller.abort();
    restoreDom();
    detachGlobal();
    apiInstance = null;
    state = Object.freeze({ kind: "inactive", reason: "disposed" });
  };

  options.signal?.addEventListener("abort", dispose, { once: true });

  const manifestResult = await resolveManifestFailClosed(options, controller.signal);
  if (!manifestResult.ok) {
    options.signal?.removeEventListener("abort", dispose);
    return createInactiveRegistration(manifestResult.reason);
  }
  if (controller.signal.aborted) {
    options.signal?.removeEventListener("abort", dispose);
    return createInactiveRegistration("disposed");
  }

  const { manifest } = manifestResult;
  const rpcEndpoint = checkedUrl(
    joinUrl(options.baseUrl, options.endpoint ?? manifest.endpoints.rpc),
  ).replace(/\/+$/, "");

  const fetchFn = options.fetch ?? globalThis.fetch;
  if (typeof fetchFn !== "function") {
    options.signal?.removeEventListener("abort", dispose);
    return createInactiveRegistration("unauthenticated");
  }

  const api = createWindowApi(
    manifest,
    rpcEndpoint,
    fetchFn,
    options.headers,
    controller.signal,
    options.onConfirmationRequired,
    options.approvalUrl,
  );
  apiInstance = api;

  const host: object =
    typeof globalThis.window === "object" && globalThis.window !== null
      ? globalThis.window
      : globalThis;
  attachedHost = host;
  previousGlobalDescriptor = Object.getOwnPropertyDescriptor(host, globalName);
  Object.defineProperty(host, globalName, {
    value: api,
    configurable: true,
    enumerable: true,
    writable: false,
  });

  let mountedDocument: Document | null = null;

  const switchToStandardUi = (): void => {
    if (state.kind !== "surface-active") {
      return;
    }
    restoreDom();
    state = Object.freeze({ kind: "switched-to-human", manifest });
    try {
      const win = mountedDocument?.defaultView ?? globalThis.window;
      if (win?.location?.href && typeof win.history?.replaceState === "function") {
        const nextUrl = new URL(win.location.href);
        nextUrl.searchParams.set(humanQueryParam, "human");
        win.history.replaceState(null, "", nextUrl.toString());
      }
    } catch {
      // Ignore restricted history environments.
    }
  };

  const target =
    mode === "surface"
      ? options.target !== undefined
        ? options.target
        : typeof globalThis.document === "object" && globalThis.document !== null
          ? globalThis.document.body
          : null
      : null;

  if (mode === "surface" && target !== null) {
    const doc = target.ownerDocument;
    mountedDocument = doc;

    for (const child of Array.from(target.children)) {
      if (!isHideableHtmlElement(child)) {
        continue;
      }
      hiddenSiblings.set(child, {
        hadHiddenAttr: child.hasAttribute("hidden"),
        hiddenAttrValue: child.getAttribute("hidden"),
        inlineDisplay: child.style.getPropertyValue("display"),
        inlineDisplayPriority: child.style.getPropertyPriority("display"),
      });
      child.hidden = true;
      child.style.setProperty("display", "none");
    }

    const surface = doc.createElement("section");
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

    const switchButton = doc.createElement("button");
    switchButton.type = "button";
    switchButton.textContent = "Switch to standard UI";
    switchButton.addEventListener("click", switchToStandardUi);

    header.appendChild(headingGroup);
    header.appendChild(switchButton);

    const guide = doc.createElement("pre");
    guide.style.cssText = "margin:0;white-space:pre-wrap;font-size:13px;line-height:1.5;";
    guide.textContent = formatAgentSurfaceGuide(manifest, `window.${globalName}`);

    surface.appendChild(header);
    surface.appendChild(guide);
    target.appendChild(surface);

    surfaceElement = surface;
    state = Object.freeze({ kind: "surface-active", manifest });
  } else {
    state = Object.freeze({ kind: "api-only", manifest });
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
