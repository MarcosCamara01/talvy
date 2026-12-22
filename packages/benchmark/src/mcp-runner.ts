import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { jsonSchema, tool, type JSONSchema7, type ToolSet } from "ai";
import type {
  BenchmarkMcpTarget,
  BenchmarkToolCallLog,
  BenchmarkToolkit,
} from "./types.js";

type SchemaDefinition = JSONSchema7 | boolean;
type SchemaType =
  | string
  | number
  | boolean
  | null
  | { readonly [key: string]: SchemaType }
  | SchemaType[];
type SchemaTypeName =
  | "string"
  | "number"
  | "integer"
  | "boolean"
  | "object"
  | "array"
  | "null";

const MAX_RESULT_PREVIEW_CHARS = 300;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonSchemaTypeName(value: unknown): value is SchemaTypeName {
  return (
    value === "string" ||
    value === "number" ||
    value === "integer" ||
    value === "boolean" ||
    value === "object" ||
    value === "array" ||
    value === "null"
  );
}

function toJsonSchemaType(value: unknown): SchemaType | undefined {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    const items: SchemaType[] = [];
    for (const item of value) {
      const converted = toJsonSchemaType(item);
      if (converted !== undefined) {
        items.push(converted);
      }
    }
    return items;
  }
  if (isRecord(value)) {
    const record: Record<string, SchemaType> = {};
    for (const [key, entry] of Object.entries(value)) {
      const converted = toJsonSchemaType(entry);
      if (converted !== undefined) {
        record[key] = converted;
      }
    }
    return record;
  }
  return undefined;
}

function normalizeSchemaNode(raw: unknown): JSONSchema7 {
  if (!isRecord(raw)) {
    return { type: "object", properties: {} };
  }

  const out: JSONSchema7 = {};

  const rawType = raw["type"];
  if (isJsonSchemaTypeName(rawType)) {
    out.type = rawType;
  } else if (Array.isArray(rawType)) {
    const types: SchemaTypeName[] = [];
    for (const item of rawType) {
      if (isJsonSchemaTypeName(item)) {
        types.push(item);
      }
    }
    if (types.length > 0) {
      out.type = types;
    }
  }

  if (typeof raw["description"] === "string") {
    out.description = raw["description"];
  }
  if (typeof raw["title"] === "string") {
    out.title = raw["title"];
  }
  if (typeof raw["format"] === "string") {
    out.format = raw["format"];
  }
  if (typeof raw["pattern"] === "string") {
    out.pattern = raw["pattern"];
  }
  if (typeof raw["minimum"] === "number") {
    out.minimum = raw["minimum"];
  }
  if (typeof raw["maximum"] === "number") {
    out.maximum = raw["maximum"];
  }
  if (typeof raw["minLength"] === "number") {
    out.minLength = raw["minLength"];
  }
  if (typeof raw["maxLength"] === "number") {
    out.maxLength = raw["maxLength"];
  }
  if (typeof raw["minItems"] === "number") {
    out.minItems = raw["minItems"];
  }
  if (typeof raw["maxItems"] === "number") {
    out.maxItems = raw["maxItems"];
  }

  if (Array.isArray(raw["enum"])) {
    const enumValues: SchemaType[] = [];
    for (const item of raw["enum"]) {
      const converted = toJsonSchemaType(item);
      if (converted !== undefined) {
        enumValues.push(converted);
      }
    }
    if (enumValues.length > 0) {
      out.enum = enumValues;
    }
  }

  if ("const" in raw) {
    const converted = toJsonSchemaType(raw["const"]);
    if (converted !== undefined) {
      out.const = converted;
    }
  }

  if ("default" in raw) {
    const converted = toJsonSchemaType(raw["default"]);
    if (converted !== undefined) {
      out.default = converted;
    }
  }

  if (isRecord(raw["properties"])) {
    const properties: Record<string, SchemaDefinition> = {};
    for (const [key, propSchema] of Object.entries(raw["properties"])) {
      if (typeof propSchema === "boolean") {
        properties[key] = propSchema;
      } else {
        properties[key] = normalizeSchemaNode(propSchema);
      }
    }
    out.properties = properties;
  }

  if (Array.isArray(raw["required"])) {
    out.required = raw["required"].filter(
      (item): item is string => typeof item === "string",
    );
  }

  if (typeof raw["additionalProperties"] === "boolean") {
    out.additionalProperties = raw["additionalProperties"];
  } else if (isRecord(raw["additionalProperties"])) {
    out.additionalProperties = normalizeSchemaNode(raw["additionalProperties"]);
  }

  if (typeof raw["items"] === "boolean") {
    out.items = raw["items"];
  } else if (Array.isArray(raw["items"])) {
    out.items = raw["items"].map((item) =>
      typeof item === "boolean" ? item : normalizeSchemaNode(item),
    );
  } else if (isRecord(raw["items"])) {
    out.items = normalizeSchemaNode(raw["items"]);
  }

  if (Array.isArray(raw["anyOf"])) {
    out.anyOf = raw["anyOf"].map((item) =>
      typeof item === "boolean" ? item : normalizeSchemaNode(item),
    );
  }
  if (Array.isArray(raw["oneOf"])) {
    out.oneOf = raw["oneOf"].map((item) =>
      typeof item === "boolean" ? item : normalizeSchemaNode(item),
    );
  }
  if (Array.isArray(raw["allOf"])) {
    out.allOf = raw["allOf"].map((item) =>
      typeof item === "boolean" ? item : normalizeSchemaNode(item),
    );
  }

  return out;
}

function normalizeRootInputSchema(raw: unknown): JSONSchema7 {
  const normalized = normalizeSchemaNode(raw);
  if (normalized.type === undefined) {
    normalized.type = "object";
  }
  if (normalized.type === "object" && normalized.properties === undefined) {
    normalized.properties = {};
  }
  return normalized;
}

function formatPreview(value: unknown): string {
  try {
    const raw = typeof value === "string" ? value : JSON.stringify(value);
    if (raw === undefined) {
      return "";
    }
    return raw.length > MAX_RESULT_PREVIEW_CHARS
      ? `${raw.slice(0, MAX_RESULT_PREVIEW_CHARS)}...`
      : raw;
  } catch {
    return "[unserializable]";
  }
}

function unwrapMcpToolResult(raw: unknown): {
  readonly value: unknown;
  readonly isError: boolean;
} {
  if (!isRecord(raw)) {
    return { value: raw, isError: false };
  }

  const isError = raw["isError"] === true;

  if (raw["structuredContent"] !== undefined) {
    return { value: raw["structuredContent"], isError };
  }

  const content = raw["content"];
  if (Array.isArray(content)) {
    const textParts: string[] = [];
    for (const part of content) {
      if (isRecord(part) && part["type"] === "text" && typeof part["text"] === "string") {
        textParts.push(part["text"]);
      }
    }
    if (textParts.length === 1 && textParts[0] !== undefined) {
      const single = textParts[0];
      try {
        return { value: JSON.parse(single), isError };
      } catch {
        return { value: single, isError };
      }
    }
    if (textParts.length > 1) {
      return { value: textParts.join("\n"), isError };
    }
  }

  return { value: raw, isError };
}

function createTransport(
  target: BenchmarkMcpTarget,
): StreamableHTTPClientTransport | StdioClientTransport {
  switch (target.transport) {
    case "http": {
      const url = new URL(target.url);
      if (target.headers !== undefined) {
        return new StreamableHTTPClientTransport(url, {
          requestInit: {
            headers: { ...target.headers },
          },
        });
      }
      return new StreamableHTTPClientTransport(url);
    }
    case "stdio": {
      return new StdioClientTransport({
        command: target.command,
        ...(target.args !== undefined ? { args: [...target.args] } : {}),
        ...(target.env !== undefined ? { env: { ...target.env } } : {}),
      });
    }
    default: {
      const _exhaustive: never = target;
      return _exhaustive;
    }
  }
}

export async function createMcpToolkit(
  target: BenchmarkMcpTarget,
): Promise<BenchmarkToolkit> {
  const client = new Client(
    { name: "@talvy/benchmark", version: "0.2.0" },
    { capabilities: {} },
  );
  const transport = createTransport(target);

  let listed: Awaited<ReturnType<Client["listTools"]>>;
  try {
    await client.connect(transport);
    listed = await client.listTools();
  } catch (error) {
    await client.close().catch(() => undefined);
    await transport.close().catch(() => undefined);
    throw error;
  }
  const toolCalls: BenchmarkToolCallLog[] = [];
  const knownTools = new Set<string>(listed.tools.map((item) => item.name));

  const callTracked = async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<unknown> => {
    if (!knownTools.has(name)) {
      throw new Error(`Unknown MCP tool: ${name}`);
    }
    const startedAt = performance.now();
    try {
      const rawResult = await client.callTool({
        name,
        arguments: args,
      });
      const durationMs = performance.now() - startedAt;
      const unwrapped = unwrapMcpToolResult(rawResult);
      toolCalls.push({
        name,
        args: { ...args },
        durationMs,
        isError: unwrapped.isError,
        resultPreview: formatPreview(unwrapped.value),
      });
      return unwrapped.value;
    } catch (error) {
      const durationMs = performance.now() - startedAt;
      const message = error instanceof Error ? error.message : String(error);
      toolCalls.push({
        name,
        args: { ...args },
        durationMs,
        isError: true,
        resultPreview: formatPreview(message),
      });
      throw error;
    }
  };

  const tools: ToolSet = {};
  for (const mcpTool of listed.tools) {
    const normalizedSchema = normalizeRootInputSchema(mcpTool.inputSchema);
    tools[mcpTool.name] = tool({
      description: mcpTool.description ?? mcpTool.name,
      inputSchema: jsonSchema<Record<string, unknown>>(normalizedSchema),
      execute: async (args) => callTracked(mcpTool.name, args),
    });
  }

  return {
    tools,
    callTool: callTracked,
    getToolCalls: () => [...toolCalls],
    clearToolCalls: () => {
      toolCalls.length = 0;
    },
    close: async () => {
      await client.close().catch(() => undefined);
      await transport.close().catch(() => undefined);
    },
  };
}
