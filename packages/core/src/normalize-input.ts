import { z } from "zod";
import { TalvyError } from "./errors.js";
import { DEFAULT_MAX_BODY_BYTES } from "./http-body.js";
import type { FieldKind, FilterOperator } from "./types.js";

const NUMERIC_STRING_PATTERN = /^-?\d+(?:\.\d+)?$/;
const BARE_FIELD_PATH_PATTERN = /^[A-Za-z_][A-Za-z0-9_.]*$/;

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_INPUT_DEPTH = 64;

// Direct calls and decoded JSON fields can bypass the HTTP body limit.
function checkInput(input: unknown): void {
  let remaining = DEFAULT_MAX_BODY_BYTES;
  function visit(value: unknown, depth: number): void {
    remaining -= typeof value === "string" ? value.length + 1 : 1;
    if (depth > MAX_INPUT_DEPTH || remaining < 0) {
      throw new TalvyError("INVALID_INPUT", "Input is too large or deeply nested");
    }
    if (typeof value === "number" && !Number.isFinite(value)) {
      throw new TalvyError("INVALID_INPUT", "Expected a finite number");
    }
    if (Array.isArray(value)) {
      if (value.length > remaining) throw new TalvyError("INVALID_INPUT", "Input array is too large");
      for (const item of value) visit(item, depth + 1);
    } else if (isPlainRecord(value)) {
      for (const key of Object.keys(value)) {
        if (RESERVED_KEYS.has(key)) throw new TalvyError("INVALID_INPUT", "Reserved input key");
        remaining -= key.length;
        visit(value[key], depth + 1);
      }
    }
  }
  visit(input, 0);
}

/** Parses JSON-encoded objects or arrays that models occasionally pass as strings. */
export function parseJsonString(value: unknown): unknown {
  checkInput(value);
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return value;
    }
    checkInput(parsed);
    return parsed;
  }
  return value;
}

export function normalizeBooleanInput(value: unknown): unknown {
  if (typeof value !== "string") {
    return value;
  }
  const lowered = value.trim().toLowerCase();
  if (lowered === "true") {
    return true;
  }
  if (lowered === "false") {
    return false;
  }
  return value;
}

export function normalizeNumberInput(
  value: unknown,
  options?: { readonly integer?: boolean },
): unknown {
  if (typeof value !== "string") {
    return value;
  }
  const trimmed = value.trim();
  if (!NUMERIC_STRING_PATTERN.test(trimmed)) {
    return value;
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || Math.abs(parsed) > Number.MAX_SAFE_INTEGER) {
    return value;
  }
  if (options?.integer === true && !Number.isInteger(parsed)) {
    return value;
  }
  return parsed;
}

export function normalizeStringArrayInput(value: unknown): unknown {
  const parsed = parseJsonString(value);
  if (typeof parsed === "string") {
    const trimmed = parsed.trim();
    return trimmed.length > 0 ? [trimmed] : parsed;
  }
  return parsed;
}

function normalizeDirection(raw: unknown): "asc" | "desc" | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const lowered = raw.trim().toLowerCase();
  if (lowered === "asc" || lowered === "ascending") {
    return "asc";
  }
  if (lowered === "desc" || lowered === "descending") {
    return "desc";
  }
  return undefined;
}

/**
 * Normalizes common LLM orderBy shapes (`"field"`, `"field DESC"`, `"-field"`,
 * `{ field: "x", direction: "desc" }`, `{ x: "desc" }`, `["x:desc"]`) into `"field:asc|desc"`.
 * Leaves unrecognized values untouched so downstream schema validation reports a clear error.
 */
export function normalizeOrderByInput(value: unknown): unknown {
  if (value === null || value === undefined) {
    return undefined;
  }
  const parsed = parseJsonString(value);
  if (Array.isArray(parsed)) {
    return parsed.length === 1 && typeof parsed[0] === "string" && !parsed[0].includes("[") ? normalizeOrderByInput(parsed[0]) : value;
  }
  if (typeof parsed === "string") {
    const trimmed = parsed.trim().replace(/^(["'])(.*)\1$/, "$2").trim();
    if (trimmed.length === 0) {
      return value;
    }
    const colonIdx = trimmed.lastIndexOf(":");
    if (colonIdx > 0) {
      const field = trimmed.slice(0, colonIdx).trim();
      const dir = normalizeDirection(trimmed.slice(colonIdx + 1));
      if (dir !== undefined && BARE_FIELD_PATH_PATTERN.test(field)) {
        return `${field}:${dir}`;
      }
      return value;
    }
    if ((trimmed.startsWith("-") || trimmed.startsWith("+")) && trimmed.length > 1) {
      const field = trimmed.slice(1).trim();
      if (BARE_FIELD_PATH_PATTERN.test(field)) {
        return `${field}:${trimmed.startsWith("-") ? "desc" : "asc"}`;
      }
      return value;
    }
    const spaceParts = trimmed.split(/\s+/);
    if (spaceParts.length === 2) {
      const [field, rawDir] = spaceParts;
      const dir = normalizeDirection(rawDir);
      if (field !== undefined && dir !== undefined && BARE_FIELD_PATH_PATTERN.test(field)) {
        return `${field}:${dir}`;
      }
      return value;
    }
    if (BARE_FIELD_PATH_PATTERN.test(trimmed)) {
      return `${trimmed}:asc`;
    }
    return value;
  }
  if (isPlainRecord(parsed)) {
    if (Object.keys(parsed).every((key) => ["field", "direction", "dir", "order"].includes(key)) && Object.keys(parsed).length <= 2 && typeof parsed["field"] === "string" && BARE_FIELD_PATH_PATTERN.test(parsed["field"].trim())) {
      const field = parsed["field"].trim();
      const rawDir = parsed["direction"] ?? parsed["dir"] ?? parsed["order"];
      if (rawDir === undefined || rawDir === null) {
        return `${field}:asc`;
      }
      const dir = normalizeDirection(rawDir);
      return dir !== undefined ? `${field}:${dir}` : value;
    }
    const entries = Object.entries(parsed).filter(([, entryVal]) => entryVal !== undefined);
    if (entries.length === 1 && entries[0] !== undefined) {
      const [key, entryVal] = entries[0];
      const directDir = normalizeDirection(entryVal);
      if (directDir !== undefined && BARE_FIELD_PATH_PATTERN.test(key)) {
        return `${key}:${directDir}`;
      }
      if (isPlainRecord(entryVal)) {
        const subEntries = Object.entries(entryVal).filter(([, v]) => v !== undefined);
        if (subEntries.length === 1 && subEntries[0] !== undefined) {
          const [subKey, subVal] = subEntries[0];
          const subDir = normalizeDirection(subVal);
          const fullField = `${key}.${subKey}`;
          if (subDir !== undefined && BARE_FIELD_PATH_PATTERN.test(fullField)) {
            return `${fullField}:${subDir}`;
          }
        }
      }
    }
    return value;
  }
  return value;
}

/** Flatten only declared filterable relations. Never let a second spelling replace a predicate. */
export function normalizeWhereInput(
  value: unknown,
  relations: ReadonlyMap<string, string | undefined>,
): Readonly<Record<string, unknown>> {
  checkInput(value);
  if (!isPlainRecord(value)) throw new TalvyError("INVALID_INPUT", '"where" must be an object');
  const result: Record<string, unknown> = Object.create(null);
  const add = (path: string, spec: unknown) => {
    if (Object.hasOwn(result, path)) throw new TalvyError("INVALID_INPUT", "Duplicate filter for " + path);
    result[path] = spec;
  };
  for (const [key, spec] of Object.entries(value)) {
    if (!relations.has(key) || !isPlainRecord(spec)) {
      add(key, spec);
      continue;
    }
    const fields = Object.entries(spec);
    if (!fields.length) throw new TalvyError("INVALID_INPUT", "Empty relation filter for " + key);
    for (const [field, condition] of fields) {
      const alias = field === "id" ? relations.get(key) : undefined;
      add(alias ?? key + "." + field, condition);
    }
  }
  return result;
}

export function normalizeScalarForFieldKind(value: unknown, kind: FieldKind): unknown {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      return value;
    }
    if (kind === "string") {
      return value.toISOString();
    }
    if (kind === "number" || kind === "integer") {
      return value.getTime();
    }
    return value;
  }
  switch (kind) {
    case "boolean":
      return normalizeBooleanInput(value);
    case "integer":
      return normalizeNumberInput(value, { integer: true });
    case "number":
      return normalizeNumberInput(value);
    case "string":
      return value;
    default: {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }
}

export function normalizeFilterValueForField(
  fieldKind: FieldKind,
  operator: FilterOperator,
  rawValue: unknown,
): unknown {
  if (operator === "isNull") {
    return normalizeBooleanInput(rawValue);
  }
  if (operator === "eq" && rawValue === null) {
    return null;
  }
  if (operator === "in") {
    const items = parseJsonString(rawValue);
    if (!Array.isArray(items)) {
      return items;
    }
    return items.map((item) => normalizeScalarForFieldKind(item, fieldKind));
  }
  return normalizeScalarForFieldKind(rawValue, fieldKind);
}

interface UnwrappedParamSchema {
  readonly inner: z.core.$ZodType;
  readonly isOptional: boolean;
  readonly isNullable: boolean;
}

function unwrapParamSchema(schema: z.core.$ZodType): UnwrappedParamSchema {
  let current: z.core.$ZodType = schema;
  let isOptional = false;
  let isNullable = false;
  while (true) {
    if (current instanceof z.ZodOptional) {
      isOptional = true;
      current = current.unwrap();
    } else if (current instanceof z.ZodNullable) {
      isNullable = true;
      current = current.unwrap();
    } else if (current instanceof z.ZodDefault) {
      isOptional = true;
      current = current.unwrap();
    } else if (current instanceof z.ZodReadonly) {
      current = current.unwrap();
    } else if (current instanceof z.ZodCatch) {
      current = current.unwrap();
    } else {
      break;
    }
  }
  return { inner: current, isOptional, isNullable };
}

function normalizeValueForZodSchema(schema: z.core.$ZodType, value: unknown): unknown {
  if (schema instanceof z.ZodBoolean) {
    return normalizeBooleanInput(value);
  }
  if (schema instanceof z.ZodNumber) {
    return normalizeNumberInput(value, { integer: schema.isInt });
  }
  if (schema instanceof z.ZodString) {
    if (value instanceof Date && !Number.isNaN(value.getTime())) {
      return value.toISOString();
    }
    return value;
  }
  if (schema instanceof z.ZodArray) {
    return parseJsonString(value);
  }
  if (schema instanceof z.ZodObject || schema instanceof z.ZodRecord) {
    return parseJsonString(value);
  }
  return value;
}

/**
 * Normalizes action `params` against the action's declared Zod object schema.
 * Unknown keys are preserved verbatim so strict schemas still reject them.
 */
export function normalizeActionParamsInput(
  schema: z.ZodObject<z.ZodRawShape>,
  rawParams: unknown,
): unknown {
  const parsed = parseJsonString(rawParams);
  if (!isPlainRecord(parsed)) {
    return parsed;
  }

  const out: Record<string, unknown> = Object.create(null);
  for (const [key, value] of Object.entries(parsed)) {
    if (value === undefined) {
      out[key] = value;
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(schema.shape, key)) {
      out[key] = value;
      continue;
    }
    const fieldSchema = schema.shape[key];
    if (fieldSchema === undefined) {
      out[key] = value;
      continue;
    }
    const { inner, isOptional, isNullable } = unwrapParamSchema(fieldSchema);
    if (value === null && isOptional && !isNullable) {
      continue;
    }
    out[key] = normalizeValueForZodSchema(inner, value);
  }
  return out;
}

const OPTIONAL_QUERY_KEYS = new Set([
  "where",
  "fields",
  "include",
  "groupBy",
  "limitPerParent",
  "orderBy",
  "limit",
  "offset",
  "aggregate",
  "batch",
  "ref",
]);

/**
 * Normalizes top-level query options for direct `parseFilter` / `runtime.query` calls.
 * Strips `null` on optional query options and coerces numeric strings, stringified JSON,
 * single-string arrays, and common `orderBy` formats.
 */
export function normalizeQueryInput(rawInput: unknown): unknown {
  const parsed = parseJsonString(rawInput);
  if (!isPlainRecord(parsed)) {
    return parsed;
  }

  const out: Record<string, unknown> = Object.create(null);
  for (const [key, value] of Object.entries(parsed)) {
    if ((value === undefined || value === null) && OPTIONAL_QUERY_KEYS.has(key)) {
      continue;
    }
    switch (key) {
      case "where":
        out[key] = parseJsonString(value);
        break;
      case "fields":
      case "include":
      case "groupBy":
        out[key] = normalizeStringArrayInput(value);
        break;
      case "orderBy": {
        const normalized = normalizeOrderByInput(value);
        if (normalized !== undefined) {
          out[key] = normalized;
        }
        break;
      }
      case "limit":
      case "offset":
      case "limitPerParent":
        out[key] = normalizeNumberInput(value, { integer: true });
        break;
      case "batch":
        out[key] = parseJsonString(value);
        break;
      default:
        out[key] = value;
        break;
    }
  }
  return out;
}

/**
 * Wraps an optional Zod schema with boundary normalization that strips `null` to `undefined`
 * and applies `normalize` while keeping `z.toJSONSchema()` clean and unaltered.
 */
export function optionalNormalized<T extends z.ZodType>(
  normalize: (value: unknown) => unknown,
  schema: T,
) {
  return z.preprocess(
    (value) => (value === null || value === undefined ? undefined : normalize(value)),
    schema.optional(),
  );
}
