import {
  STANDALONE_ENTITY,
  TALVY_ROUTES,
  TalvyError,
  assertSafeStaticSitePath,
  describeIssues,
  isTalvyError,
  talvyActionRequestSchema,
  type TalvyActionResponse,
  type TalvyDiscoveryAction,
  type TalvyDiscoveryManifest,
} from "@talvy/core/client";
import { z } from "zod";
import { checkedUrl, isReservedKey } from "./input.js";

export const CLIENT_TALVY_RPC_PREFIX = "/__talvy_client__" as const;

const VALID_CLIENT_ACTION_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,127}$/;
const FORBIDDEN_CLIENT_ACTION_NAMES = new Set([
  "confirm",
  "talvy_query",
  "talvy_act",
  "talvy_check",
]);

export type ClientActionMetadata =
  | { readonly readOnly: true; readonly destructive?: false }
  | { readonly readOnly?: false; readonly destructive?: boolean };

export type DefineClientActionConfig<
  TSchema extends z.ZodObject<z.ZodRawShape>,
  TOutput = unknown,
> = ClientActionMetadata & {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: TSchema;
  readonly execute: (input: z.output<TSchema>) => TOutput | Promise<TOutput>;
};

export interface ClientActionDefinition<
  TSchema extends z.ZodObject<z.ZodRawShape> = z.ZodObject<z.ZodRawShape>,
  TOutput = unknown,
> {
  readonly kind: "talvy_client_action";
  readonly name: string;
  readonly description: string;
  readonly readOnly: boolean;
  readonly destructive: boolean;
  readonly inputSchema: TSchema;
  readonly paramsSchema: Readonly<Record<string, unknown>>;
  readonly execute: (input: z.output<TSchema>) => TOutput | Promise<TOutput>;
}

export interface AnyClientActionDefinition {
  readonly kind: "talvy_client_action";
  readonly name: string;
  readonly description: string;
  readonly readOnly: boolean;
  readonly destructive: boolean;
  readonly inputSchema: z.ZodObject<z.ZodRawShape>;
  readonly paramsSchema: Readonly<Record<string, unknown>>;
  readonly execute: (input: never) => unknown;
}

export interface ClientActionRegistry {
  readonly size: number;
  register(action: AnyClientActionDefinition): void;
  unregister(name: string): boolean;
  get(name: string): AnyClientActionDefinition | undefined;
  has(name: string): boolean;
  list(): readonly AnyClientActionDefinition[];
  clear(): void;
  subscribe(listener: () => void): () => void;
  toDiscoveryActions(): readonly TalvyDiscoveryAction[];
  execute(name: string, rawInput: unknown): Promise<unknown>;
}

export interface CreateClientActionDiscoveryManifestOptions {
  readonly name?: string;
  readonly description?: string;
  readonly rpcPrefix?: string;
}

export interface CreateClientActionsFetchOptions {
  readonly registry?: ClientActionRegistry;
  readonly actions?: ClientActionRegistry | readonly AnyClientActionDefinition[];
  readonly rpcPrefix?: string;
  readonly baseUrl?: string;
  readonly fetch?: typeof globalThis.fetch;
}

interface CompiledClientAction {
  readonly definition: AnyClientActionDefinition;
  readonly strictSchema: z.ZodObject<z.ZodRawShape>;
  readonly execute: (input: unknown) => unknown;
}

const compiledStrictSchemas = new WeakMap<
  AnyClientActionDefinition,
  z.ZodObject<z.ZodRawShape>
>();

let receiptCounter = 0;

export function createClientReceiptId(): string {
  if (
    typeof globalThis.crypto === "object" &&
    globalThis.crypto !== null &&
    typeof globalThis.crypto.randomUUID === "function"
  ) {
    return `client_${globalThis.crypto.randomUUID()}`;
  }
  receiptCounter += 1;
  return `client_${Date.now().toString(36)}_${receiptCounter}`;
}

export function sanitizeClientActionText(value: string): string {
  return value
    .replace(/\p{Bidi_Control}/gu, "")
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasForbiddenOwnKeys(obj: object): boolean {
  if (Object.getOwnPropertySymbols(obj).length > 0) {
    return true;
  }
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (isReservedKey(key)) {
      return true;
    }
  }
  return false;
}

const MAX_JSON_DEPTH = 64;

function cloneJsonSafeInput(
  value: unknown,
  ancestors: Set<object>,
  depth: number,
  message: string,
): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TalvyError("INVALID_INPUT", message);
    }
    return value;
  }
  if (typeof value !== "object" || depth >= MAX_JSON_DEPTH || ancestors.has(value)) {
    throw new TalvyError("INVALID_INPUT", message);
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      if (hasForbiddenOwnKeys(value)) {
        throw new TalvyError("INVALID_INPUT", message);
      }
      const cloned: unknown[] = new Array(value.length);
      for (let i = 0; i < value.length; i += 1) {
        if (!(i in value)) {
          throw new TalvyError("INVALID_INPUT", message);
        }
        cloned[i] = cloneJsonSafeInput(value[i], ancestors, depth + 1, message);
      }
      return cloned;
    }
    if (!isPlainObject(value) || hasForbiddenOwnKeys(value)) {
      throw new TalvyError("INVALID_INPUT", message);
    }
    const cloned: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      cloned[key] = cloneJsonSafeInput(value[key], ancestors, depth + 1, message);
    }
    return cloned;
  } finally {
    ancestors.delete(value);
  }
}

export function assertJsonSafePlainObject(
  value: unknown,
  message: string,
): Readonly<Record<string, unknown>> {
  if (!isPlainObject(value)) {
    throw new TalvyError("INVALID_INPUT", message);
  }
  try {
    const cloned = cloneJsonSafeInput(value, new Set<object>(), 0, message);
    if (!isPlainObject(cloned)) {
      throw new TalvyError("INVALID_INPUT", message);
    }
    return cloned;
  } catch (error) {
    if (isTalvyError(error)) {
      throw error;
    }
    throw new TalvyError("INVALID_INPUT", message);
  }
}

function cloneAndValidatePureJson(
  value: unknown,
  ancestors: Set<object>,
  actionName: string,
  depth = 0,
): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TalvyError(
        "INTERNAL_ERROR",
        `Client action "${actionName}" returned non-JSON output`,
      );
    }
    return value;
  }
  if (typeof value !== "object" || depth >= MAX_JSON_DEPTH || ancestors.has(value)) {
    throw new TalvyError(
      "INTERNAL_ERROR",
      `Client action "${actionName}" returned non-JSON output`,
    );
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      if (hasForbiddenOwnKeys(value)) {
        throw new TalvyError(
          "INTERNAL_ERROR",
          `Client action "${actionName}" returned non-JSON output`,
        );
      }
      const cloned: unknown[] = new Array(value.length);
      for (let i = 0; i < value.length; i += 1) {
        if (!(i in value) || value[i] === undefined) {
          throw new TalvyError(
            "INTERNAL_ERROR",
            `Client action "${actionName}" returned non-JSON output`,
          );
        }
        cloned[i] = cloneAndValidatePureJson(value[i], ancestors, actionName, depth + 1);
      }
      return cloned;
    }

    if (!isPlainObject(value) || hasForbiddenOwnKeys(value)) {
      throw new TalvyError(
        "INTERNAL_ERROR",
        `Client action "${actionName}" returned non-JSON output`,
      );
    }

    const cloned: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      const entry = value[key];
      if (entry === undefined) {
        continue;
      }
      cloned[key] = cloneAndValidatePureJson(entry, ancestors, actionName, depth + 1);
    }
    return cloned;
  } finally {
    ancestors.delete(value);
  }
}

export function sanitizePureJsonOutput(rawOutput: unknown, actionName: string): unknown {
  if (rawOutput === undefined) {
    throw new TalvyError(
      "INTERNAL_ERROR",
      `Client action "${actionName}" returned non-JSON output`,
    );
  }
  try {
    return cloneAndValidatePureJson(rawOutput, new Set<object>(), actionName);
  } catch (error) {
    if (isTalvyError(error)) {
      throw error;
    }
    throw new TalvyError(
      "INTERNAL_ERROR",
      `Client action "${actionName}" returned non-JSON output`,
    );
  }
}

function preserveDescription<T extends z.ZodType>(original: z.ZodType, cloned: T): T {
  return original.description !== undefined ? (cloned.describe(original.description) as T) : cloned;
}

function strictifyZodSchema(
  schema: z.core.$ZodType,
  actionName: string,
  visited = new WeakMap<z.core.$ZodType, z.core.$ZodType>(),
): z.core.$ZodType {
  const cached = visited.get(schema);
  if (cached !== undefined) {
    return cached;
  }

  if (schema instanceof z.ZodLazy) {
    let resolvedInner: z.core.$ZodType | undefined;
    const cloned = schema.clone({
      ...schema.def,
      getter: () => {
        if (resolvedInner === undefined) {
          resolvedInner = strictifyZodSchema(schema.def.getter(), actionName, visited);
        }
        return resolvedInner;
      },
    });
    const result = preserveDescription(schema, cloned);
    visited.set(schema, result);
    return result;
  }

  let result: z.core.$ZodType = schema;

  if (schema instanceof z.ZodObject) {
    const rawShape = schema.shape as Record<string, z.core.$ZodType>;
    if (Object.getOwnPropertySymbols(rawShape).length > 0) {
      throw new TalvyError(
        "INVALID_INPUT",
        `Client action "${actionName}" inputSchema cannot contain symbol keys`,
      );
    }
    const strictShape: Record<string, z.core.$ZodType> = {};
    for (const key of Object.getOwnPropertyNames(rawShape)) {
      if (isReservedKey(key)) {
        throw new TalvyError(
          "INVALID_INPUT",
          `Client action "${actionName}" inputSchema cannot use reserved key "${key}"`,
        );
      }
      const fieldSchema = rawShape[key];
      if (fieldSchema !== undefined) {
        strictShape[key] = strictifyZodSchema(fieldSchema, actionName, visited);
      }
    }
    const cloned = schema.clone({
      ...schema.def,
      shape: strictShape,
      catchall: z.never(),
    });
    result = preserveDescription(schema, cloned);
  } else if (schema instanceof z.ZodOptional) {
    const cloned = schema.clone({
      ...schema.def,
      innerType: strictifyZodSchema(schema.def.innerType, actionName, visited),
    });
    result = preserveDescription(schema, cloned);
  } else if (schema instanceof z.ZodNullable) {
    const cloned = schema.clone({
      ...schema.def,
      innerType: strictifyZodSchema(schema.def.innerType, actionName, visited),
    });
    result = preserveDescription(schema, cloned);
  } else if (schema instanceof z.ZodDefault) {
    const cloned = schema.clone({
      ...schema.def,
      innerType: strictifyZodSchema(schema.def.innerType, actionName, visited),
    });
    result = preserveDescription(schema, cloned);
  } else if (schema instanceof z.ZodPrefault) {
    const cloned = schema.clone({
      ...schema.def,
      innerType: strictifyZodSchema(schema.def.innerType, actionName, visited),
    });
    result = preserveDescription(schema, cloned);
  } else if (schema instanceof z.ZodCatch) {
    const cloned = schema.clone({
      ...schema.def,
      innerType: strictifyZodSchema(schema.def.innerType, actionName, visited),
    });
    result = preserveDescription(schema, cloned);
  } else if (schema instanceof z.ZodReadonly) {
    const cloned = schema.clone({
      ...schema.def,
      innerType: strictifyZodSchema(schema.def.innerType, actionName, visited),
    });
    result = preserveDescription(schema, cloned);
  } else if (schema instanceof z.ZodNonOptional) {
    const cloned = schema.clone({
      ...schema.def,
      innerType: strictifyZodSchema(schema.def.innerType, actionName, visited),
    });
    result = preserveDescription(schema, cloned);
  } else if (schema instanceof z.ZodArray) {
    const cloned = schema.clone({
      ...schema.def,
      element: strictifyZodSchema(schema.def.element, actionName, visited),
    });
    result = preserveDescription(schema, cloned);
  } else if (schema instanceof z.ZodDiscriminatedUnion) {
    const strictOptions = schema.def.options.map((option) =>
      strictifyZodSchema(option, actionName, visited),
    );
    const cloned = schema.clone({
      ...schema.def,
      options: strictOptions,
    });
    result = preserveDescription(schema, cloned);
  } else if (schema instanceof z.ZodUnion) {
    const strictOptions = schema.def.options.map((option) =>
      strictifyZodSchema(option, actionName, visited),
    );
    const cloned = schema.clone({
      ...schema.def,
      options: strictOptions,
    });
    result = preserveDescription(schema, cloned);
  } else if (schema instanceof z.ZodTuple) {
    const strictItems = schema.def.items.map((item) =>
      strictifyZodSchema(item, actionName, visited),
    );
    const strictRest =
      schema.def.rest !== null ? strictifyZodSchema(schema.def.rest, actionName, visited) : null;
    const cloned = schema.clone({
      ...schema.def,
      items: strictItems,
      rest: strictRest,
    });
    result = preserveDescription(schema, cloned);
  } else if (schema instanceof z.ZodRecord) {
    const cloned = schema.clone({
      ...schema.def,
      valueType: strictifyZodSchema(schema.def.valueType, actionName, visited),
    });
    result = preserveDescription(schema, cloned);
  } else if (schema instanceof z.ZodIntersection) {
    const cloned = schema.clone({
      ...schema.def,
      left: strictifyZodSchema(schema.def.left, actionName, visited),
      right: strictifyZodSchema(schema.def.right, actionName, visited),
    });
    result = preserveDescription(schema, cloned);
  } else if (schema instanceof z.ZodPipe) {
    const cloned = schema.clone({
      ...schema.def,
      in: strictifyZodSchema(schema.def.in, actionName, visited),
      out: strictifyZodSchema(schema.def.out, actionName, visited),
    });
    result = preserveDescription(schema, cloned);
  }

  visited.set(schema, result);
  return result;
}

function validateClientActionName(name: unknown): string {
  if (
    typeof name !== "string" ||
    name.trim() !== name ||
    name.length === 0 ||
    isReservedKey(name) ||
    FORBIDDEN_CLIENT_ACTION_NAMES.has(name) ||
    !VALID_CLIENT_ACTION_NAME.test(name)
  ) {
    throw new TalvyError("INVALID_INPUT", `Invalid client action name "${String(name)}"`);
  }
  return name;
}

function validateClientActionDescription(description: unknown, name: string): string {
  if (typeof description !== "string") {
    throw new TalvyError(
      "INVALID_INPUT",
      `Client action "${name}" requires a non-empty string description`,
    );
  }
  const sanitized = sanitizeClientActionText(description);
  if (sanitized.length === 0) {
    throw new TalvyError(
      "INVALID_INPUT",
      `Client action "${name}" requires a non-empty string description`,
    );
  }
  return sanitized;
}

function compileClientActionInputSchema(
  inputSchema: unknown,
  name: string,
): {
  readonly strictSchema: z.ZodObject<z.ZodRawShape>;
  readonly paramsSchema: Readonly<Record<string, unknown>>;
} {
  if (!(inputSchema instanceof z.ZodObject)) {
    throw new TalvyError(
      "INVALID_INPUT",
      `Client action "${name}" inputSchema must be a Zod object schema`,
    );
  }

  const strictSchema = strictifyZodSchema(inputSchema, name) as z.ZodObject<z.ZodRawShape>;
  let rawJsonSchema: unknown;
  try {
    rawJsonSchema = z.toJSONSchema(strictSchema, { io: "input" });
  } catch (cause) {
    throw new TalvyError(
      "INVALID_INPUT",
      `Client action "${name}" inputSchema could not be converted to JSON Schema`,
      { cause },
    );
  }

  const paramsSchema = assertJsonSafePlainObject(
    rawJsonSchema,
    `Client action "${name}" paramsSchema must be a plain JSON object`,
  );

  return {
    strictSchema,
    paramsSchema,
  };
}

export function defineClientAction<
  TSchema extends z.ZodObject<z.ZodRawShape>,
  TOutput = unknown,
>(
  config: DefineClientActionConfig<TSchema, TOutput>,
): ClientActionDefinition<TSchema, TOutput> {
  if (typeof config !== "object" || config === null) {
    throw new TalvyError("INVALID_INPUT", "Client action config must be an object");
  }

  const name = validateClientActionName(config.name);
  const description = validateClientActionDescription(config.description, name);

  const rawReadOnly: unknown = config.readOnly;
  const rawDestructive: unknown = config.destructive;

  if (rawReadOnly !== undefined && typeof rawReadOnly !== "boolean") {
    throw new TalvyError("INVALID_INPUT", `Client action "${name}" readOnly must be a boolean`);
  }
  if (rawDestructive !== undefined && typeof rawDestructive !== "boolean") {
    throw new TalvyError("INVALID_INPUT", `Client action "${name}" destructive must be a boolean`);
  }
  if (rawReadOnly === true && rawDestructive === true) {
    throw new TalvyError(
      "INVALID_INPUT",
      'Client action cannot be both "readOnly" and "destructive"',
    );
  }

  const readOnly = rawReadOnly === true;
  const destructive = readOnly ? false : rawDestructive === true;

  if (typeof config.execute !== "function") {
    throw new TalvyError("INVALID_INPUT", `Client action "${name}" execute must be a function`);
  }

  const { strictSchema, paramsSchema } = compileClientActionInputSchema(config.inputSchema, name);

  const definition: ClientActionDefinition<TSchema, TOutput> = Object.freeze({
    kind: "talvy_client_action",
    name,
    description,
    readOnly,
    destructive,
    inputSchema: config.inputSchema,
    paramsSchema: Object.freeze(paramsSchema),
    execute: config.execute,
  });

  compiledStrictSchemas.set(definition as AnyClientActionDefinition, strictSchema);
  return definition;
}

export function validateClientActionDefinition(
  action: unknown,
): CompiledClientAction {
  if (typeof action !== "object" || action === null) {
    throw new TalvyError("INVALID_INPUT", "Client action must be a valid ClientActionDefinition");
  }

  const candidate = action as Partial<AnyClientActionDefinition>;
  if (candidate.kind !== "talvy_client_action") {
    throw new TalvyError("INVALID_INPUT", "Client action must be created with defineClientAction");
  }

  const name = validateClientActionName(candidate.name);
  const description = validateClientActionDescription(candidate.description, name);
  if (typeof candidate.readOnly !== "boolean" || typeof candidate.destructive !== "boolean") {
    throw new TalvyError(
      "INVALID_INPUT",
      `Client action "${name}" must specify boolean readOnly and destructive metadata`,
    );
  }
  if (candidate.readOnly && candidate.destructive) {
    throw new TalvyError(
      "INVALID_INPUT",
      'Client action cannot be both "readOnly" and "destructive"',
    );
  }
  if (typeof candidate.execute !== "function") {
    throw new TalvyError("INVALID_INPUT", `Client action "${name}" execute must be a function`);
  }

  const cachedStrict = compiledStrictSchemas.get(candidate as AnyClientActionDefinition);
  if (cachedStrict !== undefined) {
    return {
      definition: candidate as AnyClientActionDefinition,
      strictSchema: cachedStrict,
      execute: candidate.execute as (input: unknown) => unknown,
    };
  }

  const { strictSchema, paramsSchema } = compileClientActionInputSchema(
    candidate.inputSchema,
    name,
  );
  const normalized: AnyClientActionDefinition = Object.freeze({
    kind: "talvy_client_action",
    name,
    description,
    readOnly: candidate.readOnly,
    destructive: candidate.destructive,
    inputSchema: candidate.inputSchema as z.ZodObject<z.ZodRawShape>,
    paramsSchema: Object.freeze(paramsSchema),
    execute: candidate.execute as (input: never) => unknown,
  });
  compiledStrictSchemas.set(normalized, strictSchema);

  return {
    definition: normalized,
    strictSchema,
    execute: candidate.execute as (input: unknown) => unknown,
  };
}

export function createClientActionRegistry(
  initialActions: readonly AnyClientActionDefinition[] = [],
): ClientActionRegistry {
  const entries = new Map<string, CompiledClientAction>();
  const listeners = new Set<() => void>();

  const notify = (): void => {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // Subscriber errors must not prevent other listeners or registry operations from completing.
      }
    }
  };

  const registry: ClientActionRegistry = {
    get size(): number {
      return entries.size;
    },

    register(action: AnyClientActionDefinition): void {
      const compiled = validateClientActionDefinition(action);
      if (entries.has(compiled.definition.name)) {
        throw new TalvyError(
          "CONFLICT",
          `Client action "${compiled.definition.name}" is already registered`,
        );
      }
      entries.set(compiled.definition.name, compiled);
      notify();
    },

    unregister(name: string): boolean {
      if (typeof name !== "string") {
        return false;
      }
      const deleted = entries.delete(name);
      if (deleted) {
        notify();
      }
      return deleted;
    },

    get(name: string): AnyClientActionDefinition | undefined {
      if (typeof name !== "string") {
        return undefined;
      }
      return entries.get(name)?.definition;
    },

    has(name: string): boolean {
      return typeof name === "string" && entries.has(name);
    },

    list(): readonly AnyClientActionDefinition[] {
      return [...entries.values()].map((entry) => entry.definition);
    },

    clear(): void {
      if (entries.size === 0) {
        return;
      }
      entries.clear();
      notify();
    },

    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    toDiscoveryActions(): readonly TalvyDiscoveryAction[] {
      return [...entries.values()].map(({ definition }) => ({
        name: definition.name,
        description: definition.description,
        risk: "reversible",
        readOnly: definition.readOnly,
        destructive: definition.destructive,
        paramsSchema: structuredClone(definition.paramsSchema) as Record<string, unknown>,
      }));
    },

    async execute(name: string, rawInput: unknown): Promise<unknown> {
      if (typeof name !== "string") {
        throw new TalvyError("NOT_FOUND", `Unknown client action "${String(name)}"`);
      }
      const compiled = entries.get(name);
      if (compiled === undefined) {
        throw new TalvyError("NOT_FOUND", `Unknown client action "${name}"`);
      }

      const validInput = assertJsonSafePlainObject(
        rawInput,
        `Invalid parameters for "${name}": expected a plain JSON object`,
      );

      const parsed = compiled.strictSchema.safeParse(validInput);
      if (!parsed.success) {
        throw new TalvyError("INVALID_INPUT", `Invalid parameters for "${name}"`, {
          details: parsed.error.issues,
          hint: describeIssues(parsed.error),
        });
      }

      let rawOutput: unknown;
      try {
        rawOutput = await compiled.execute(parsed.data);
      } catch (error) {
        if (isTalvyError(error) && error.code !== "INTERNAL_ERROR" && error.httpStatus < 500) {
          throw error;
        }
        throw new TalvyError("INTERNAL_ERROR", `Client action "${name}" failed`);
      }

      return sanitizePureJsonOutput(rawOutput, name);
    },
  };

  for (const action of initialActions) {
    registry.register(action);
  }

  return registry;
}

export function isClientActionRegistry(value: unknown): value is ClientActionRegistry {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Partial<ClientActionRegistry>).register === "function" &&
    typeof (value as Partial<ClientActionRegistry>).execute === "function" &&
    typeof (value as Partial<ClientActionRegistry>).toDiscoveryActions === "function"
  );
}

export function resolveClientActionRegistry(
  source: ClientActionRegistry | readonly AnyClientActionDefinition[],
): ClientActionRegistry {
  return isClientActionRegistry(source) ? source : createClientActionRegistry(source);
}

let defaultClientActionRegistry: ClientActionRegistry | null = null;

export function getDefaultClientActionRegistry(): ClientActionRegistry {
  if (defaultClientActionRegistry === null) {
    defaultClientActionRegistry = createClientActionRegistry();
  }
  return defaultClientActionRegistry;
}

export function createClientActionDiscoveryManifest(
  source: ClientActionRegistry | readonly AnyClientActionDefinition[],
  options: CreateClientActionDiscoveryManifestOptions = {},
): TalvyDiscoveryManifest {
  const registry = resolveClientActionRegistry(source);
  const rawPrefix = (options.rpcPrefix ?? CLIENT_TALVY_RPC_PREFIX).replace(/\/+$/, "");
  const rpcPrefix = assertSafeStaticSitePath("rpcPrefix", rawPrefix);
  const documentTitle =
    typeof globalThis.document === "object" &&
    globalThis.document !== null &&
    typeof globalThis.document.title === "string"
      ? sanitizeClientActionText(globalThis.document.title)
      : "";
  const resolvedName =
    (options.name !== undefined ? sanitizeClientActionText(options.name) : "") ||
    documentTitle ||
    "Client Actions";
  const resolvedDescription =
    options.description !== undefined ? sanitizeClientActionText(options.description) : "";

  return {
    schemaVersion: "1.0",
    transport: "client",
    name: resolvedName,
    ...(resolvedDescription.length > 0 ? { description: resolvedDescription } : {}),
    endpoints: {
      rpc: rpcPrefix,
    },
    capabilities: {
      zeroInferenceUi: false,
      twoTierConfirmation: false,
      lazyRelations: false,
      webMcp: true,
      mcp: false,
    },
    entities: [],
    actions: [...registry.toDiscoveryActions()],
  };
}

export async function executeClientActionHttpBody(
  registry: ClientActionRegistry,
  rawBody: unknown,
): Promise<TalvyActionResponse> {
  const body = assertJsonSafePlainObject(
    rawBody,
    "Client action request body must be a plain JSON object",
  );
  const parsed = talvyActionRequestSchema.safeParse(body);
  if (!parsed.success) {
    throw new TalvyError("INVALID_INPUT", "Invalid client action request", {
      details: parsed.error.issues,
      hint: describeIssues(parsed.error),
    });
  }
  const { entity, action, ids, ref, where, expect, params } = parsed.data;
  if (
    entity !== STANDALONE_ENTITY ||
    ids !== undefined ||
    ref !== undefined ||
    where !== undefined ||
    expect !== undefined
  ) {
    throw new TalvyError("INVALID_INPUT", "Client actions do not accept entity targets");
  }

  const data = await registry.execute(action, params ?? {});
  return {
    result: {
      status: "executed",
      done: true,
      receiptId: createClientReceiptId(),
      entity: STANDALONE_ENTITY,
      action,
      ids: [],
      data,
    },
  };
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function createAbortError(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) {
    return signal.reason;
  }
  return new DOMException("The operation was aborted.", "AbortError");
}

function extractRequestInfo(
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

async function readClientJsonBody(
  input: Parameters<typeof globalThis.fetch>[0],
  init: Parameters<typeof globalThis.fetch>[1],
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
    throw new TalvyError("INVALID_INPUT", "Client action request requires a JSON object body");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (cause) {
    throw new TalvyError("INVALID_INPUT", "Invalid JSON in client action request body", { cause });
  }
  return assertJsonSafePlainObject(
    parsed,
    "Client action request body must be a plain JSON object",
  );
}

export function createClientActionsFetch(
  options: CreateClientActionsFetchOptions = {},
): typeof globalThis.fetch {
  const registry =
    options.registry !== undefined
      ? options.registry
      : options.actions !== undefined
        ? resolveClientActionRegistry(options.actions)
        : getDefaultClientActionRegistry();

  const rawPrefix = (options.rpcPrefix ?? CLIENT_TALVY_RPC_PREFIX).replace(/\/+$/, "");
  const rpcPrefix = assertSafeStaticSitePath("rpcPrefix", rawPrefix);
  const actionPath = `${rpcPrefix}/${TALVY_ROUTES.action}`;
  const queryPath = `${rpcPrefix}/${TALVY_ROUTES.query}`;
  const confirmationsPath = `${rpcPrefix}/${TALVY_ROUTES.confirmations}`;
  const confirmPath = `${rpcPrefix}/${TALVY_ROUTES.confirm}`;

  const configuredBaseUrl =
    options.baseUrl !== undefined && options.baseUrl.trim() !== ""
      ? checkedUrl(options.baseUrl)
      : undefined;
  if (configuredBaseUrl !== undefined) {
    // Eagerly validate baseUrl syntax at creation time.
    new URL(configuredBaseUrl, globalThis.location?.href ?? "https://talvy.invalid/");
  }

  const getBaseFetch = (): typeof globalThis.fetch => {
    const fn = options.fetch ?? globalThis.fetch;
    if (typeof fn !== "function") {
      throw new TalvyError(
        "INTERNAL_ERROR",
        "Global fetch is unavailable; pass a custom fetch to createClientActionsFetch",
      );
    }
    return fn;
  };

  return (async (
    input: Parameters<typeof globalThis.fetch>[0],
    init?: Parameters<typeof globalThis.fetch>[1],
  ): Promise<Response> => {
    const { rawUrl, method, signal } = extractRequestInfo(input, init);
    const runtimeBase = globalThis.location?.href ?? "https://talvy.invalid/";
    const resolvedBase =
      configuredBaseUrl !== undefined
        ? new URL(configuredBaseUrl, runtimeBase)
        : new URL(runtimeBase);
    const currentOrigin = resolvedBase.origin;
    const resolveBase = resolvedBase.href;
    const basePath =
      configuredBaseUrl !== undefined ? resolvedBase.pathname.replace(/\/+$/, "") : "";

    let requestUrl: URL;
    try {
      requestUrl = new URL(rawUrl, resolveBase);
    } catch {
      return getBaseFetch()(input, init);
    }

    if (method !== "POST" || requestUrl.origin !== currentOrigin) {
      return getBaseFetch()(input, init);
    }

    const matchesRoute = (routePath: string): boolean =>
      requestUrl.pathname === routePath ||
      (basePath !== "" && requestUrl.pathname === `${basePath}${routePath}`);

    if (matchesRoute(queryPath)) {
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
      return jsonResponse(
        {
          error: {
            code: "FORBIDDEN",
            message: "Client-only Talvy pages do not expose queryable entities",
          },
        },
        403,
      );
    }

    if (matchesRoute(confirmationsPath) || matchesRoute(confirmPath)) {
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
      return jsonResponse(
        {
          error: {
            code: "FORBIDDEN",
            message: "Client-side Talvy actions do not use server confirmations",
          },
        },
        403,
      );
    }

    if (!matchesRoute(actionPath)) {
      return getBaseFetch()(input, init);
    }

    if (signal?.aborted) {
      throw createAbortError(signal);
    }

    try {
      const body = await readClientJsonBody(input, init);
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
      const response = await executeClientActionHttpBody(registry, body);
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
      return jsonResponse(response, 200);
    } catch (error) {
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
      if (isTalvyError(error)) {
        return jsonResponse(error.toPublicJson(), error.httpStatus);
      }
      return jsonResponse(
        { error: { code: "INTERNAL_ERROR", message: "Internal server error" } },
        500,
      );
    }
  }) as typeof globalThis.fetch;
}

export interface RegistrySurfaceHost<TSurfaceRegistration = unknown> {
  kind: "client-standalone" | "static-combined";
  surfacePromise: Promise<TSurfaceRegistration>;
  readonly activeTokens: Set<symbol>;
  currentRegistration: TSurfaceRegistration | null;
  readonly handle: TSurfaceRegistration;
  name?: string;
  description?: string;
  disposeSurface(): void;
}

const surfaceHostsByRegistry = new WeakMap<
  ClientActionRegistry,
  Map<string, RegistrySurfaceHost>
>();

export function getRegistrySurfaceHost<TSurfaceRegistration = unknown>(
  registry: ClientActionRegistry,
  globalName: string,
): RegistrySurfaceHost<TSurfaceRegistration> | undefined {
  return surfaceHostsByRegistry.get(registry)?.get(globalName) as
    | RegistrySurfaceHost<TSurfaceRegistration>
    | undefined;
}

export function setRegistrySurfaceHost<TSurfaceRegistration = unknown>(
  registry: ClientActionRegistry,
  globalName: string,
  host: RegistrySurfaceHost<TSurfaceRegistration>,
): void {
  let byGlobal = surfaceHostsByRegistry.get(registry);
  if (byGlobal === undefined) {
    byGlobal = new Map<string, RegistrySurfaceHost>();
    surfaceHostsByRegistry.set(registry, byGlobal);
  }
  byGlobal.set(globalName, host as RegistrySurfaceHost);
}

export function deleteRegistrySurfaceHost(
  registry: ClientActionRegistry,
  globalName: string,
  expected?: RegistrySurfaceHost,
): void {
  const byGlobal = surfaceHostsByRegistry.get(registry);
  if (byGlobal === undefined) {
    return;
  }
  if (expected !== undefined && byGlobal.get(globalName) !== expected) {
    return;
  }
  byGlobal.delete(globalName);
}

const mountedRegistryActionsByContext = new WeakMap<
  object,
  WeakMap<ClientActionRegistry, Set<string>>
>();

export function getMountedRegistryActionNames(
  modelContext: object,
  registry: ClientActionRegistry,
): ReadonlySet<string> {
  return mountedRegistryActionsByContext.get(modelContext)?.get(registry) ?? new Set<string>();
}

export function markRegistryActionsMounted(
  modelContext: object,
  registry: ClientActionRegistry,
  names: readonly string[],
): void {
  if (names.length === 0) return;
  let byRegistry = mountedRegistryActionsByContext.get(modelContext);
  if (byRegistry === undefined) {
    byRegistry = new WeakMap<ClientActionRegistry, Set<string>>();
    mountedRegistryActionsByContext.set(modelContext, byRegistry);
  }
  let set = byRegistry.get(registry);
  if (set === undefined) {
    set = new Set<string>();
    byRegistry.set(registry, set);
  }
  for (const name of names) {
    set.add(name);
  }
}

export function unmarkRegistryActionsMounted(
  modelContext: object,
  registry: ClientActionRegistry,
  names: readonly string[],
): void {
  const set = mountedRegistryActionsByContext.get(modelContext)?.get(registry);
  if (set === undefined) return;
  for (const name of names) {
    set.delete(name);
  }
}
