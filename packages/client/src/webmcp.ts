import {
  MAX_QUERY_OFFSET,
  STANDALONE_ENTITY,
  TalvyError,
  describeIssues,
  entityIdSchema,
  isTalvyError,
  pendingConfirmationViewSchema,
  strictArguments,
  type EntityId,
  type PendingConfirmationView,
} from "@talvy/core/client";
import { z } from "zod";
import { checkedUrl, isReservedKey } from "./input.js";
import {
  TALVY_ROUTES,
  TALVY_SOURCE_HEADER,
  TALVY_WEBMCP_SOURCE,
  talvyDiscoveryManifestSchema,
  type TalvyActionResponse,
  type TalvyDiscoveryAction,
  type TalvyDiscoveryEntity,
  type TalvyDiscoveryManifest,
} from "./protocol.js";
import {
  createTalvyClient,
  type TalvyActionInput,
  type TalvyClient,
  type TalvyRequestOptions,
} from "./rpc.js";

export const TALVY_CONFIRMATION_REQUIRED_EVENT =
  "talvy:confirmation-required" as const;

export type WebMcpRegistrationMode = "compact" | "entity";

export interface WebMcpToolAnnotations {
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
}

export interface WebMcpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly annotations?: WebMcpToolAnnotations;
  execute(input: Readonly<Record<string, unknown>>): Promise<unknown>;
}

/**
 * The WebMCP members that browsers have shipped. Chrome 147 removed `provideContext` and `clearContext`, and
 * Chrome 148 replaced `unregisterTool` with the abort signal. Older browsers and polyfills still have them.
 */
export interface BrowserModelContext {
  registerTool?(
    tool: WebMcpToolDefinition,
    options?: { readonly signal?: AbortSignal },
  ): void | Promise<void>;
  unregisterTool?(name: string): void;
  provideContext?(context: { readonly tools: readonly WebMcpToolDefinition[] }): void;
  clearContext?(): void;
}

export interface RegisterTalvyWebMcpOptions {
  /**
   * Tool registration layout.
   * - `"entity"` (default): registers per-entity `{entity}_select`, `{entity}_expand`, and `{entity}_{action}` tools.
   * - `"compact"` (recommended for paginated and multi-entity apps): registers exactly 3 tools
   *   (`talvy_query`, `talvy_act`, `talvy_check`) wired to `/query`, `/action`, and `/confirmations`.
   */
  readonly mode?: WebMcpRegistrationMode;
  readonly manifest?: TalvyDiscoveryManifest;
  readonly manifestUrl?: string;
  readonly client?: TalvyClient;
  readonly baseUrl?: string;
  readonly endpoint?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly headers?: Readonly<Record<string, string>>;
  readonly modelContext?: BrowserModelContext | null;
  /** Optional origin-safe approval URL builder used in compact mode when the server omits `approvalUrl`. */
  readonly approvalUrl?: (confirmationId: string) => string;
  readonly onConfirmationRequired?: (confirmation: PendingConfirmationView) => void;
  /**
   * Takes the tools back when it aborts, also while the registration still runs. Abort it in the cleanup of an effect
   * that registers. `dispose` comes too late there, because React strict mode runs the effect again right away and the
   * browser refuses a second tool with the same name.
   */
  readonly signal?: AbortSignal;
}

export interface TalvyWebMcpRegistration {
  readonly supported: boolean;
  /** Empty when `signal` aborted before the registration ended. */
  readonly registeredTools: readonly string[];
  dispose(): void;
}

const DEFAULT_MANIFEST_URL = "/.well-known/talvy.json";
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const COMPACT_QUERY_OPERATOR_NOTE =
  "IDs/enums support eq/in only (never contains); in:[...] values must match field type (string for string IDs).";

const WEBMCP_REQUEST_OPTIONS: TalvyRequestOptions = {
  headers: {
    [TALVY_SOURCE_HEADER]: TALVY_WEBMCP_SOURCE,
  },
};

const expandToolInputSchema = strictArguments({
  ids: z.array(entityIdSchema).min(1).exactOptional(),
  ref: z.string().min(1).exactOptional(),
  relations: z.array(z.string().min(1)).min(1),
  limitPerParent: z.number().int().min(1).max(100).exactOptional(),
});

const actionToolInputSchema = strictArguments({
  ids: z.array(entityIdSchema).min(1).exactOptional(),
  ref: z.string().min(1).exactOptional(),
  params: z.record(z.string(), z.unknown()).exactOptional(),
});

const compactQueryToolInputSchema = strictArguments({
  entity: z.string().min(1).exactOptional(),
  where: z.record(z.string(), z.unknown()).exactOptional(),
  fields: z.array(z.string().min(1)).min(1).max(1000).exactOptional(),
  include: z.array(z.string().min(1)).min(1).max(1000).exactOptional(),
  limitPerParent: z.number().int().min(1).max(100).exactOptional(),
  ref: z.string().min(1).exactOptional(),
  orderBy: z.string().min(1).exactOptional(),
  limit: z.number().int().min(1).exactOptional(),
  offset: z.number().int().min(0).max(MAX_QUERY_OFFSET).exactOptional(),
  aggregate: z.string().min(1).exactOptional(),
  groupBy: z.array(z.string().min(1)).min(1).max(5).exactOptional(),
  batch: z.array(z.record(z.string(), z.unknown())).min(1).max(10).exactOptional(),
});

const compactActToolInputSchema = strictArguments({
  entity: z.string().min(1).exactOptional(),
  action: z.string().min(1),
  where: z.record(z.string(), z.unknown()).exactOptional(),
  expect: z.literal("unique").exactOptional(),
  ids: z.array(entityIdSchema).min(1).max(10_000).exactOptional(),
  ref: z.string().min(1).exactOptional(),
  params: z.record(z.string(), z.unknown()).exactOptional(),
});

const compactCheckToolInputSchema = strictArguments({
  confirmationId: z.string().min(1),
});

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBrowserModelContext(candidate: unknown): candidate is BrowserModelContext {
  if (typeof candidate !== "object" || candidate === null) {
    return false;
  }
  const hasRegister =
    "registerTool" in candidate && typeof candidate.registerTool === "function";
  const hasProvide =
    "provideContext" in candidate && typeof candidate.provideContext === "function";
  return hasRegister || hasProvide;
}

/**
 * Resolves the browser's WebMCP host using the W3C draft `document.modelContext`
 * with automatic fallback to `navigator.modelContext`.
 */
export function getModelContext(
  override?: BrowserModelContext | null,
): BrowserModelContext | null {
  if (override !== undefined) {
    return override !== null && isBrowserModelContext(override) ? override : null;
  }
  // Chrome 150 moved `modelContext` from navigator to document, and Chrome 152 removed the old name.
  for (const host of [globalThis.document, globalThis.navigator]) {
    const candidate: unknown =
      typeof host === "object" && host !== null ? Reflect.get(host, "modelContext") : undefined;
    if (isBrowserModelContext(candidate)) {
      return candidate;
    }
  }
  return null;
}

const activeNames = new WeakMap<BrowserModelContext, Set<string>>();
async function addTools(
  modelContext: BrowserModelContext,
  tools: readonly WebMcpToolDefinition[],
  names: string[],
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  if (typeof modelContext.registerTool !== "function") {
    modelContext.provideContext?.({ tools });
    names.push(...tools.map((tool) => tool.name));
    return;
  }
  for (const tool of tools) {
    const answer = modelContext.registerTool(tool, { signal });
    if (answer !== undefined) await answer;
    if (signal.aborted) {
      if (!activeNames.get(modelContext)?.has(tool.name)) removeTools(modelContext, [tool.name]);
      signal.throwIfAborted();
    }
    names.push(tool.name);
  }
}

function removeTools(modelContext: BrowserModelContext, names: readonly string[]): void {
  if (typeof modelContext.unregisterTool === "function") {
    for (const name of names) {
      try {
        modelContext.unregisterTool(name);
      } catch {
        // The tool is already gone, and the other tools still have to go.
      }
    }
  } else if (typeof modelContext.registerTool !== "function" && names.length > 0) {
    // clearContext() would also drop what other scripts provided.
    modelContext.provideContext?.({ tools: [] });
  }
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
  if (trimmed === "" || CONTROL_CHAR_PATTERN.test(trimmed) || trimmed.includes("\\")) {
    return undefined;
  }
  if (trimmed.startsWith("/")) {
    return trimmed.startsWith("//") ? undefined : trimmed;
  }
  try {
    const base = globalThis.location?.href ?? "https://talvy.invalid/";
    const rpcOrigin = new URL(rpcEndpoint, base).origin;
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.username !== "" ||
      parsed.password !== "" ||
      parsed.origin !== rpcOrigin
    ) {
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

async function resolveManifest(
  options: RegisterTalvyWebMcpOptions,
): Promise<TalvyDiscoveryManifest> {
  if (options.manifest !== undefined) {
    const parsed = talvyDiscoveryManifestSchema.safeParse(options.manifest);
    if (!parsed.success) {
      throw new TalvyError("INVALID_INPUT", "Invalid Talvy discovery manifest", {
        details: parsed.error.issues,
      });
    }
    return parsed.data;
  }

  const fetchFn = options.fetch ?? globalThis.fetch;
  if (typeof fetchFn !== "function") {
    throw new TalvyError(
      "INTERNAL_ERROR",
      "Global fetch is unavailable; pass manifest or a custom fetch to registerTalvyWebMcp",
    );
  }

  const manifestUrl = checkedUrl(
    joinUrl(options.baseUrl, options.manifestUrl ?? DEFAULT_MANIFEST_URL),
  );
  const response = await fetchFn(manifestUrl, {
    method: "GET",
    ...(options.signal ? { signal: options.signal } : {}),
    headers: {
      Accept: "application/json",
      ...options.headers,
    },
  });

  if (!response.ok) {
    throw new TalvyError(
      "INTERNAL_ERROR",
      `Failed to fetch Talvy discovery manifest from "${manifestUrl}" (HTTP ${response.status})`,
      { httpStatus: response.status },
    );
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch (cause) {
    throw new TalvyError(
      "INTERNAL_ERROR",
      `Failed to decode Talvy discovery manifest JSON from "${manifestUrl}"`,
      { cause },
    );
  }

  const parsed = talvyDiscoveryManifestSchema.safeParse(payload);
  if (!parsed.success) {
    throw new TalvyError(
      "INVALID_INPUT",
      `Discovery manifest at "${manifestUrl}" failed schema validation`,
      { details: parsed.error.issues },
    );
  }

  if (!options.client && options.endpoint === undefined) {
    const base = globalThis.location?.href ?? "https://talvy.invalid/";
    const source = new URL(manifestUrl, base);
    const rpc = new URL(checkedUrl(joinUrl(options.baseUrl, parsed.data.endpoints.rpc)), base);
    if (rpc.origin !== source.origin) {
      throw new TalvyError("INVALID_INPUT", "Discovery cannot change the RPC origin");
    }
  }
  return parsed.data;
}

function buildSelectInputSchema(entity: TalvyDiscoveryEntity): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  for (const filterName of entity.filters) {
    if (isReservedKey(filterName)) throw new TalvyError("INVALID_INPUT", "Reserved filter name");
    properties[filterName] = {
      description: `Filter "${entity.name}" by ${filterName}`,
    };
  }
  if (entity.orderBy.length > 0) {
    properties["orderBy"] = {
      type: "string",
      enum: [...entity.orderBy],
    };
  }
  properties["limit"] = {
    type: "integer",
    minimum: 1,
  };
  properties["offset"] = {
    type: "integer",
    minimum: 0,
    maximum: MAX_QUERY_OFFSET,
  };
  if (entity.aggregates.length > 0) {
    properties["aggregate"] = {
      type: "string",
      enum: [...entity.aggregates],
    };
  }
  return {
    type: "object",
    properties,
    additionalProperties: false,
  };
}

function buildExpandInputSchema(entity: TalvyDiscoveryEntity): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      ids: {
        type: "array",
        minItems: 1,
        items: { anyOf: [{ type: "string" }, { type: "number" }] },
      },
      ref: {
        type: "string",
        minLength: 1,
      },
      relations: {
        type: "array",
        minItems: 1,
        items: {
          type: "string",
          enum: [...entity.lazyRelations],
        },
      },
      limitPerParent: {
        type: "integer",
        minimum: 1,
        maximum: 100,
      },
    },
    required: ["relations"],
    additionalProperties: false,
  };
}

function buildActionInputSchema(action: TalvyDiscoveryAction): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      ids: {
        type: "array",
        minItems: 1,
        items: { anyOf: [{ type: "string" }, { type: "number" }] },
      },
      ref: {
        type: "string",
        minLength: 1,
      },
      params: action.paramsSchema,
    },
    additionalProperties: false,
  };
}

function describeActionTool(
  { description, risk }: TalvyDiscoveryAction,
  fallback: string,
): Pick<WebMcpToolDefinition, "description" | "annotations"> {
  const isIrreversible = risk === "irreversible";
  const riskNote = isIrreversible
    ? " Irreversible action: stages a server confirmation for human approval."
    : "";
  return {
    description: `${description ?? fallback}.${riskNote}`,
    annotations: { readOnlyHint: false, destructiveHint: isIrreversible },
  };
}

function isJsonArgument(value: unknown, ancestors = new Set<object>()): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value !== "object") return Number.isFinite(value);
  if (ancestors.has(value)) return false;
  ancestors.add(value);
  const valid = Array.isArray(value)
    ? value.every((item: unknown) => isJsonArgument(item, ancestors))
    : (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null) &&
      Object.entries(value).every(
        ([key, item]) => !isReservedKey(key) && isJsonArgument(item, ancestors),
      );
  ancestors.delete(value);
  return valid;
}

/** Browsers report a tool that throws as failed and drop the reason, so an agent could not correct its call. */
function answerErrors(tool: WebMcpToolDefinition, signal: AbortSignal): WebMcpToolDefinition {
  return {
    ...tool,
    async execute(input) {
      try {
        if (signal.aborted) throw new TalvyError("FORBIDDEN", "Tool registration ended");
        if (!input || typeof input !== "object" || Array.isArray(input) || !isJsonArgument(input)) {
          throw new TalvyError("INVALID_INPUT", "Expected an object with valid argument names");
        }
        const result = await tool.execute(input);
        if (signal.aborted) throw new TalvyError("FORBIDDEN", "Tool registration ended");
        return result;
      } catch (error) {
        if (isTalvyError(error) && error.code !== "INTERNAL_ERROR" && error.httpStatus < 500) {
          return { isError: true, ...error.toPublicJson() };
        }
        return { isError: true, error: { code: "INTERNAL_ERROR", message: "Internal server error" } };
      }
    },
  };
}

function formatCompactActionSummary(action: TalvyDiscoveryAction): string {
  const props = isPlainRecord(action.paramsSchema["properties"])
    ? action.paramsSchema["properties"]
    : {};
  const required = new Set(
    Array.isArray(action.paramsSchema["required"])
      ? action.paramsSchema["required"].filter((entry): entry is string => typeof entry === "string")
      : [],
  );
  const keys = Object.keys(props);
  const paramsPart =
    keys.length > 0
      ? `(${keys
          .map((key) => {
            const raw = props[key];
            const type =
              isPlainRecord(raw) && typeof raw["type"] === "string"
                ? raw["type"] === "string"
                  ? "str"
                  : raw["type"] === "integer"
                    ? "int"
                    : raw["type"] === "number"
                      ? "num"
                      : raw["type"] === "boolean"
                        ? "bool"
                        : raw["type"]
                : "any";
            return `${key}${required.has(key) ? "" : "?"}:${type}`;
          })
          .join(",")})`
      : "";
  const riskTag = action.risk === "irreversible" ? "[confirm]" : "";
  const desc = action.description !== undefined ? `: ${action.description}` : "";
  return `${action.name}${paramsPart}${riskTag}${desc}`;
}

function extractCompactConfirmation(payload: unknown): PendingConfirmationView | null {
  if (!isPlainRecord(payload)) {
    return null;
  }
  const candidate =
    payload["status"] === "awaiting_human_confirmation"
      ? payload["confirmation"]
      : isPlainRecord(payload["result"]) &&
          payload["result"]["status"] === "awaiting_human_confirmation"
        ? payload["result"]["confirmation"]
        : undefined;
  const parsed = pendingConfirmationViewSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

function attachSafeApprovalUrl(
  payload: unknown,
  confirmation: PendingConfirmationView,
  rpcEndpoint: string,
  approvalUrlBuilder: ((confirmationId: string) => string) | undefined,
): unknown {
  if (!isPlainRecord(payload)) {
    return payload;
  }
  const rawServerUrl = payload["approvalUrl"] ?? confirmation.approvalUrl;
  const safeServerUrl = sanitizeOriginSafeApprovalUrl(rawServerUrl, rpcEndpoint);
  const fallbackUrl =
    safeServerUrl === undefined && approvalUrlBuilder !== undefined
      ? sanitizeOriginSafeApprovalUrl(approvalUrlBuilder(confirmation.confirmationId), rpcEndpoint)
      : undefined;
  const resolvedUrl = safeServerUrl ?? fallbackUrl;

  const cleaned: Record<string, unknown> = { ...payload };
  if (resolvedUrl !== undefined) {
    cleaned["approvalUrl"] = resolvedUrl;
  } else {
    delete cleaned["approvalUrl"];
  }
  return cleaned;
}

async function postCompactEndpoint(
  url: string,
  body: Readonly<Record<string, unknown>>,
  fetchFn: typeof globalThis.fetch,
  headers: Readonly<Record<string, string>> | undefined,
  signal: AbortSignal,
): Promise<unknown> {
  const response = await fetchFn(url, {
    method: "POST",
    signal,
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      ...headers,
      [TALVY_SOURCE_HEADER]: TALVY_WEBMCP_SOURCE,
    },
    body: JSON.stringify(body),
  });

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    payload = { error: { code: "INTERNAL_ERROR", message: `HTTP ${response.status}` } };
  }

  if (!response.ok) {
    if (isPlainRecord(payload)) {
      return { isError: true, ...payload };
    }
    return {
      isError: true,
      error: { code: "INTERNAL_ERROR", message: `HTTP ${response.status}` },
    };
  }
  return payload;
}

function buildCompactToolsForManifest(
  manifest: TalvyDiscoveryManifest,
  rpcEndpoint: string,
  fetchFn: typeof globalThis.fetch,
  headers: Readonly<Record<string, string>> | undefined,
  signal: AbortSignal,
  onConfirmationRequired: ((confirmation: PendingConfirmationView) => void) | undefined,
  approvalUrlBuilder: ((confirmationId: string) => string) | undefined,
): readonly WebMcpToolDefinition[] {
  const normalizedRpc = rpcEndpoint.replace(/\/+$/, "");
  const entityNames = manifest.entities.map((entity) => entity.name);
  const entityByName = new Map(manifest.entities.map((entity) => [entity.name, entity]));
  const hasAnyLazy = manifest.entities.some((entity) => entity.lazyRelations.length > 0);

  const entityCatalogLines = manifest.entities.map((entity) => {
    const lazySuffix =
      entity.lazyRelations.length > 0 ? `; include: ${entity.lazyRelations.join(",")}` : "";
    const aggSuffix =
      entity.aggregates.length > 0 ? `; agg: ${entity.aggregates.join("|")}` : "";
    return `- ${entity.name}: ${entity.exposedFields.join(",")}${lazySuffix}${aggSuffix}`;
  });

  const queryDescription = [
    `Query 1 entity or batch:[{entity,...}]. Combine where, orderBy, limit, fields${hasAnyLazy ? ", include" : ""} in 1 call. Page with offset if hasMore.`,
    "where:{f:v|null|{eq,gt,gte,lt,lte,contains,in,isNull}} aggregate:count|sum_f|avg_f|min_f|max_f (single string, never array; use groupBy:[f,...] for all matches).",
    COMPACT_QUERY_OPERATOR_NOTE,
    ...entityCatalogLines,
  ].join("\n");

  const queryProperties: Record<string, unknown> = {
    entity: entityNames.length > 0 ? { type: "string", enum: entityNames } : { type: "string" },
    where: { type: "object", additionalProperties: true },
    fields: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
    ...(hasAnyLazy
      ? {
          include: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
          limitPerParent: { type: "integer", minimum: 1, maximum: 100 },
          ref: { type: "string", minLength: 1 },
        }
      : {}),
    orderBy: { type: "string" },
    limit: { type: "integer", minimum: 1 },
    offset: { type: "integer", minimum: 0, maximum: MAX_QUERY_OFFSET },
    aggregate: { type: "string" },
    groupBy: { type: "array", minItems: 1, maxItems: 5, items: { type: "string", minLength: 1 } },
    batch: {
      type: "array",
      minItems: 1,
      maxItems: 10,
      items: { type: "object", additionalProperties: true },
    },
  };

  const entitiesWithActions = manifest.entities.filter((entity) => entity.actions.length > 0);
  const standaloneActions = manifest.actions ?? [];
  const hasStandalone = standaloneActions.length > 0;
  const actEntityNames = entitiesWithActions.map((entity) => entity.name);
  const hasIrreversible =
    entitiesWithActions.some((entity) =>
      entity.actions.some((action) => action.risk === "irreversible"),
    ) || standaloneActions.some((action) => action.risk === "irreversible");

  const actionLines = [
    ...entitiesWithActions.map(
      (entity) =>
        `- ${entity.name}: ${entity.actions.map((action) => formatCompactActionSummary(action)).join("; ")}`,
    ),
    ...standaloneActions.map((action) => `- ${formatCompactActionSummary(action)}`),
  ];

  const actDescription = [
    'Run or stage an action. Prefer where+expect:"unique" for 1 match, or pass ids or ref. [confirm] stages human approval.',
    ...actionLines,
  ].join("\n");

  const actEntityEnum = hasStandalone ? [...actEntityNames, STANDALONE_ENTITY] : actEntityNames;
  const actInputSchema: Record<string, unknown> = {
    type: "object",
    properties: {
      entity:
        actEntityEnum.length > 0
          ? { type: "string", enum: actEntityEnum }
          : { type: "string", minLength: 1 },
      action: { type: "string", minLength: 1 },
      where: { type: "object", additionalProperties: true },
      expect: { type: "string", const: "unique" },
      ids: {
        type: "array",
        minItems: 1,
        maxItems: 10_000,
        items: { anyOf: [{ type: "string" }, { type: "number" }] },
      },
      ref: { type: "string", minLength: 1 },
      params: { type: "object", additionalProperties: true },
    },
    required: hasStandalone || actEntityNames.length === 0 ? ["action"] : ["entity", "action"],
    additionalProperties: false,
  };

  const checkInputSchema: Record<string, unknown> = {
    type: "object",
    properties: {
      confirmationId: { type: "string", minLength: 1 },
    },
    required: ["confirmationId"],
    additionalProperties: false,
  };

  const tools: WebMcpToolDefinition[] = [
    {
      name: "talvy_query",
      description: queryDescription,
      inputSchema: {
        type: "object",
        properties: queryProperties,
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
      async execute(input) {
        const parsed = compactQueryToolInputSchema.safeParse(input);
        if (!parsed.success) {
          throw new TalvyError("INVALID_INPUT", 'Invalid arguments for "talvy_query"', {
            details: parsed.error.issues,
            hint: describeIssues(parsed.error),
          });
        }
        const data = parsed.data;
        if (data.entity === undefined && data.batch === undefined) {
          throw new TalvyError("INVALID_INPUT", 'Specify either "entity" or "batch" for "talvy_query"');
        }
        if (data.entity !== undefined && !entityByName.has(data.entity)) {
          throw new TalvyError("INVALID_INPUT", `Unknown entity "${data.entity}"`);
        }
        return postCompactEndpoint(
          `${normalizedRpc}/${TALVY_ROUTES.query}`,
          data,
          fetchFn,
          headers,
          signal,
        );
      },
    },
    {
      name: "talvy_act",
      description: actDescription,
      inputSchema: actInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: hasIrreversible },
      async execute(input) {
        const parsed = compactActToolInputSchema.safeParse(input);
        if (!parsed.success) {
          throw new TalvyError("INVALID_INPUT", 'Invalid arguments for "talvy_act"', {
            details: parsed.error.issues,
            hint: describeIssues(parsed.error),
          });
        }
        const data = parsed.data;
        const targetEntity = data.entity ?? STANDALONE_ENTITY;
        const actionDef =
          targetEntity === STANDALONE_ENTITY
            ? standaloneActions.find((action) => action.name === data.action)
            : entityByName.get(targetEntity)?.actions.find((action) => action.name === data.action);
        if (actionDef === undefined) {
          throw new TalvyError("INVALID_INPUT", `Unknown action "${data.action}"`);
        }
        const paramValidator = z.fromJSONSchema(actionDef.paramsSchema);
        if (!paramValidator.safeParse(data.params ?? {}).success) {
          throw new TalvyError("INVALID_INPUT", `Invalid parameters for "${data.action}"`);
        }

        const responsePayload = await postCompactEndpoint(
          `${normalizedRpc}/${TALVY_ROUTES.action}`,
          data,
          fetchFn,
          headers,
          signal,
        );
        const confirmation = extractCompactConfirmation(responsePayload);
        if (confirmation !== null) {
          const safePayload = attachSafeApprovalUrl(
            responsePayload,
            confirmation,
            normalizedRpc,
            approvalUrlBuilder,
          );
          if (!signal.aborted) {
            const safeUrl =
              isPlainRecord(safePayload) && typeof safePayload["approvalUrl"] === "string"
                ? safePayload["approvalUrl"]
                : undefined;
            emitConfirmationRequired(
              safeUrl !== undefined ? { ...confirmation, approvalUrl: safeUrl } : confirmation,
              onConfirmationRequired,
            );
          }
          return safePayload;
        }
        return responsePayload;
      },
    },
    {
      name: "talvy_check",
      description:
        "Check the approval status of a staged [confirm] action by confirmationId. Read-only; never approves anything.",
      inputSchema: checkInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false },
      async execute(input) {
        const parsed = compactCheckToolInputSchema.safeParse(input);
        if (!parsed.success) {
          throw new TalvyError("INVALID_INPUT", 'Invalid arguments for "talvy_check"', {
            details: parsed.error.issues,
            hint: describeIssues(parsed.error),
          });
        }
        return postCompactEndpoint(
          `${normalizedRpc}/${TALVY_ROUTES.confirmations}`,
          parsed.data,
          fetchFn,
          headers,
          signal,
        );
      },
    },
  ];

  return tools.map((tool) => answerErrors(tool, signal));
}

function buildToolsForManifest(
  manifest: TalvyDiscoveryManifest,
  client: TalvyClient,
  signal: AbortSignal,
  onConfirmationRequired: ((confirmation: PendingConfirmationView) => void) | undefined,
): readonly WebMcpToolDefinition[] {
  const tools: WebMcpToolDefinition[] = [];

  const act = async (input: TalvyActionInput): Promise<TalvyActionResponse> => {
    const response = await client.act(input, WEBMCP_REQUEST_OPTIONS);
    if (!signal.aborted && response.result.status === "awaiting_human_confirmation") {
      emitConfirmationRequired(response.result.confirmation, onConfirmationRequired);
    }
    return response;
  };

  for (const entity of manifest.entities) {
    const entityIntro = entity.description !== undefined ? `${entity.description}. ` : "";
    const selectSchema = buildSelectInputSchema(entity);
    const select = z.fromJSONSchema(selectSchema);
    tools.push({
      name: `${entity.name}_select`,
      description: `${entityIntro}Query "${entity.name}" records. Exposed fields: ${entity.exposedFields.join(", ")}. Page with offset while hasMore is true.`,
      inputSchema: selectSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
      },
      async execute(input) {
        if (!select.safeParse(input).success) {
          throw new TalvyError("INVALID_INPUT", `Invalid arguments for "${entity.name}_select"`);
        }
        return client.query(entity.name, input, WEBMCP_REQUEST_OPTIONS);
      },
    });

    if (entity.lazyRelations.length > 0) {
      tools.push({
        name: `${entity.name}_expand`,
        description: `Expand lazy relations (${entity.lazyRelations.join(", ")}) for "${entity.name}" records.`,
        inputSchema: buildExpandInputSchema(entity),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
        },
        async execute(input) {
          const parsed = expandToolInputSchema.safeParse(input);
          if (!parsed.success) {
            throw new TalvyError("INVALID_INPUT", `Invalid arguments for "${entity.name}_expand"`, {
              details: parsed.error.issues,
              hint: describeIssues(parsed.error),
            });
          }
          const { ids, ref, relations, limitPerParent } = parsed.data;
          if (relations.some((name) => !entity.lazyRelations.includes(name))) {
            throw new TalvyError("INVALID_INPUT", "Unknown relation");
          }
          return client.expand(
            {
              entity: entity.name,
              ...(ids !== undefined ? { ids: ids as readonly EntityId[] } : {}),
              ...(ref !== undefined ? { ref } : {}),
              relations,
              ...(limitPerParent !== undefined ? { limitPerParent } : {}),
            },
            WEBMCP_REQUEST_OPTIONS,
          );
        },
      });
    }

    for (const action of entity.actions) {
      const schema = z.fromJSONSchema(action.paramsSchema);
      tools.push({
        ...describeActionTool(action, `Execute "${action.name}" on "${entity.name}" records`),
        name: `${entity.name}_${action.name}`,
        inputSchema: buildActionInputSchema(action),
        async execute(input) {
          const parsed = actionToolInputSchema.safeParse(input);
          if (!parsed.success) {
            throw new TalvyError(
              "INVALID_INPUT",
              `Invalid arguments for "${entity.name}_${action.name}"`,
              { details: parsed.error.issues, hint: describeIssues(parsed.error) },
            );
          }
          const { ids, ref, params } = parsed.data;
          if (!schema.safeParse(params ?? {}).success) {
            throw new TalvyError("INVALID_INPUT", `Invalid parameters for "${action.name}"`);
          }
          return act({
            entity: entity.name,
            action: action.name,
            ...(ids !== undefined ? { ids: ids as readonly EntityId[] } : {}),
            ...(ref !== undefined ? { ref } : {}),
            ...(params !== undefined ? { params } : {}),
          });
        },
      });
    }
  }

  for (const action of manifest.actions ?? []) {
    const schema = z.fromJSONSchema(action.paramsSchema);
    tools.push({
      ...describeActionTool(action, `Execute "${action.name}"`),
      name: action.name,
      inputSchema: action.paramsSchema,
      async execute(params) {
        if (!schema.safeParse(params).success) {
          throw new TalvyError("INVALID_INPUT", `Invalid parameters for "${action.name}"`);
        }
        return act({ action: action.name, params });
      },
    });
  }

  return tools.map((tool) => answerErrors(tool, signal));
}

export async function registerTalvyWebMcp(
  options: RegisterTalvyWebMcpOptions = {},
): Promise<TalvyWebMcpRegistration> {
  const modelContext = getModelContext(options.modelContext);
  if (modelContext === null) {
    return {
      supported: false,
      registeredTools: [],
      dispose() {},
    };
  }

  const mode: WebMcpRegistrationMode = options.mode ?? "entity";
  const active = activeNames.get(modelContext) ?? new Set<string>();
  activeNames.set(modelContext, active);
  const reserved = new Set<string>();
  const names: string[] = [];
  const registration = new AbortController();
  const dispose = (): void => {
    if (!registration.signal.aborted) {
      options.signal?.removeEventListener("abort", dispose);
      registration.abort();
      for (const name of reserved) active.delete(name);
      removeTools(modelContext, names);
    }
  };

  if (options.signal?.aborted === true) {
    dispose();
  } else {
    options.signal?.addEventListener("abort", dispose, { once: true });
  }

  try {
    registration.signal.throwIfAborted();
    const manifest = await resolveManifest(options);
    registration.signal.throwIfAborted();

    let tools: readonly WebMcpToolDefinition[];
    if (mode === "compact") {
      const fetchFn = options.fetch ?? globalThis.fetch;
      if (typeof fetchFn !== "function") {
        throw new TalvyError(
          "INTERNAL_ERROR",
          "Global fetch is unavailable; pass fetch to registerTalvyWebMcp in compact mode",
        );
      }
      const rpcEndpoint = checkedUrl(
        joinUrl(
          options.baseUrl,
          options.endpoint ?? options.client?.endpoint ?? manifest.endpoints.rpc,
        ),
      );
      tools = buildCompactToolsForManifest(
        manifest,
        rpcEndpoint,
        fetchFn,
        options.headers,
        registration.signal,
        options.onConfirmationRequired,
        options.approvalUrl,
      );
    } else {
      const client =
        options.client ??
        createTalvyClient({
          endpoint: joinUrl(options.baseUrl, options.endpoint ?? manifest.endpoints.rpc),
          ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
          headers: {
            ...options.headers,
            [TALVY_SOURCE_HEADER]: TALVY_WEBMCP_SOURCE,
          },
        });
      tools = buildToolsForManifest(
        manifest,
        client,
        registration.signal,
        options.onConfirmationRequired,
      );
    }

    if (!modelContext.registerTool && active.size > 0) {
      throw new TalvyError("INVALID_INPUT", "This model context already provides tools");
    }
    for (const { name } of tools) {
      if (active.has(name)) throw new TalvyError("INVALID_INPUT", `Duplicate tool "${name}"`);
      active.add(name);
      reserved.add(name);
    }
    await addTools(modelContext, tools, names, registration.signal);
    registration.signal.throwIfAborted();
    return { supported: true, registeredTools: [...names], dispose };
  } catch (error) {
    const wasCancelled = registration.signal.aborted;
    names.reverse();
    dispose();
    if (wasCancelled) {
      return { supported: true, registeredTools: [], dispose };
    }
    throw error;
  }
}
