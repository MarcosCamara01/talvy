import {
  MAX_QUERY_OFFSET,
  TalvyError,
  describeIssues,
  entityIdSchema,
  isTalvyError,
  strictArguments,
  type EntityId,
  type PendingConfirmationView,
} from "@talvy/core/client";
import { z } from "zod";
import { checkedUrl, isReservedKey } from "./input.js";
import {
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
  readonly manifest?: TalvyDiscoveryManifest;
  readonly manifestUrl?: string;
  readonly client?: TalvyClient;
  readonly baseUrl?: string;
  readonly endpoint?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly headers?: Readonly<Record<string, string>>;
  readonly modelContext?: BrowserModelContext | null;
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

function detectBrowserModelContext(
  override: BrowserModelContext | null | undefined,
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

  const manifestUrl = checkedUrl(joinUrl(
    options.baseUrl,
    options.manifestUrl ?? DEFAULT_MANIFEST_URL,
  ));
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
    : (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
      && Object.entries(value).every(([key, item]) => !isReservedKey(key) && isJsonArgument(item, ancestors));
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
    const entityIntro =
      entity.description !== undefined ? `${entity.description}. ` : "";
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
            throw new TalvyError(
              "INVALID_INPUT",
              `Invalid arguments for "${entity.name}_expand"`,
              { details: parsed.error.issues, hint: describeIssues(parsed.error) },
            );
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
  const modelContext = detectBrowserModelContext(options.modelContext);
  if (modelContext === null) {
    return {
      supported: false,
      registeredTools: [],
      dispose() {},
    };
  }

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
    const tools = buildToolsForManifest(manifest, client, registration.signal, options.onConfirmationRequired);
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
