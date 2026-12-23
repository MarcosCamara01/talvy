import {
  MAX_QUERY_OFFSET,
  TalvyError,
  entityIdSchema,
  type EntityId,
  type PendingConfirmationView,
} from "@talvy/core/client";
import { z } from "zod";
import {
  TALVY_SOURCE_HEADER,
  TALVY_WEBMCP_SOURCE,
  talvyDiscoveryManifestSchema,
  type TalvyDiscoveryAction,
  type TalvyDiscoveryEntity,
  type TalvyDiscoveryManifest,
} from "./protocol.js";
import {
  createTalvyClient,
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
}

export interface TalvyWebMcpRegistration {
  readonly supported: boolean;
  readonly registeredTools: readonly string[];
  dispose(): void;
}

const DEFAULT_MANIFEST_URL = "/.well-known/talvy.json";

const WEBMCP_REQUEST_OPTIONS: TalvyRequestOptions = {
  headers: {
    [TALVY_SOURCE_HEADER]: TALVY_WEBMCP_SOURCE,
  },
};

const expandToolInputSchema = z.strictObject({
  ids: z.array(entityIdSchema).min(1).exactOptional(),
  ref: z.string().min(1).exactOptional(),
  relations: z.array(z.string().min(1)).min(1),
  limitPerParent: z.number().int().min(1).max(100).exactOptional(),
});

const actionToolInputSchema = z.strictObject({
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

function unregisterTools(
  modelContext: BrowserModelContext,
  names: readonly string[],
  controller: AbortController,
): void {
  for (const name of names) {
    try {
      modelContext.unregisterTool?.(name);
    } catch {
      // The tool is already gone, and the other tools still have to go.
    }
  }
  controller.abort();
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

  const manifestUrl = joinUrl(
    options.baseUrl,
    options.manifestUrl ?? DEFAULT_MANIFEST_URL,
  );
  const response = await fetchFn(manifestUrl, {
    method: "GET",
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

  return parsed.data;
}

function buildSelectInputSchema(entity: TalvyDiscoveryEntity): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  for (const filterName of entity.filters) {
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

function buildToolsForManifest(
  manifest: TalvyDiscoveryManifest,
  client: TalvyClient,
  onConfirmationRequired: ((confirmation: PendingConfirmationView) => void) | undefined,
): readonly WebMcpToolDefinition[] {
  const tools: WebMcpToolDefinition[] = [];

  for (const entity of manifest.entities) {
    const entityIntro =
      entity.description !== undefined ? `${entity.description}. ` : "";
    tools.push({
      name: `${entity.name}_select`,
      description: `${entityIntro}Query "${entity.name}" records. Exposed fields: ${entity.exposedFields.join(", ")}. Page with offset while hasMore is true.`,
      inputSchema: buildSelectInputSchema(entity),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
      },
      async execute(input) {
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
              { details: parsed.error.issues },
            );
          }
          const { ids, ref, relations, limitPerParent } = parsed.data;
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
      const actionDesc =
        action.description !== undefined
          ? action.description
          : `Execute "${action.name}" on "${entity.name}" records`;
      const riskNote =
        action.risk === "irreversible"
          ? " Irreversible action: stages a server confirmation for human approval."
          : "";

      tools.push({
        name: `${entity.name}_${action.name}`,
        description: `${actionDesc}.${riskNote}`,
        inputSchema: buildActionInputSchema(action),
        annotations: {
          readOnlyHint: false,
          destructiveHint: action.risk === "irreversible",
        },
        async execute(input) {
          const parsed = actionToolInputSchema.safeParse(input);
          if (!parsed.success) {
            throw new TalvyError(
              "INVALID_INPUT",
              `Invalid arguments for "${entity.name}_${action.name}"`,
              { details: parsed.error.issues },
            );
          }
          const { ids, ref, params } = parsed.data;
          const response = await client.act(
            {
              entity: entity.name,
              action: action.name,
              ...(ids !== undefined ? { ids: ids as readonly EntityId[] } : {}),
              ...(ref !== undefined ? { ref } : {}),
              ...(params !== undefined ? { params } : {}),
            },
            WEBMCP_REQUEST_OPTIONS,
          );
          if (response.result.status === "awaiting_human_confirmation") {
            emitConfirmationRequired(
              response.result.confirmation,
              onConfirmationRequired,
            );
          }
          return response;
        },
      });
    }
  }

  return tools;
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

  const manifest = await resolveManifest(options);
  const rpcEndpoint = joinUrl(
    options.baseUrl,
    options.endpoint ?? manifest.endpoints.rpc,
  );
  const client =
    options.client ??
    createTalvyClient({
      endpoint: rpcEndpoint,
      ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
      headers: {
        ...options.headers,
        [TALVY_SOURCE_HEADER]: TALVY_WEBMCP_SOURCE,
      },
    });

  const tools = buildToolsForManifest(
    manifest,
    client,
    options.onConfirmationRequired,
  );
  const registeredNames = tools.map((tool) => tool.name);

  if (typeof modelContext.registerTool === "function") {
    const controller = new AbortController();
    const actuallyRegistered: string[] = [];
    try {
      for (const tool of tools) {
        await modelContext.registerTool(tool, { signal: controller.signal });
        actuallyRegistered.push(tool.name);
      }
    } catch (error) {
      unregisterTools(modelContext, actuallyRegistered.reverse(), controller);
      throw error;
    }

    let disposed = false;
    return {
      supported: true,
      registeredTools: registeredNames,
      dispose() {
        if (disposed) {
          return;
        }
        disposed = true;
        unregisterTools(modelContext, registeredNames, controller);
      },
    };
  }

  if (typeof modelContext.provideContext === "function") {
    const usedProvideContext = true;
    modelContext.provideContext({ tools });

    let disposed = false;
    return {
      supported: true,
      registeredTools: registeredNames,
      dispose() {
        if (disposed) {
          return;
        }
        disposed = true;
        // Prefer per-tool unregisterTool when available; otherwise clear our provided context
        // via provideContext({ tools: [] }) without calling clearContext().
        if (typeof modelContext.unregisterTool === "function") {
          for (const name of registeredNames) {
            modelContext.unregisterTool(name);
          }
        } else if (usedProvideContext && typeof modelContext.provideContext === "function") {
          modelContext.provideContext({ tools: [] });
        }
      },
    };
  }

  return {
    supported: false,
    registeredTools: [],
    dispose() {},
  };
}
