import type { z } from "zod";
import { describeIssues } from "./arguments.js";
import { TalvyError } from "./errors.js";
import { canonicalizeJson } from "./json.js";
import { normalizeActionParamsInput } from "./normalize-input.js";

type Params = Readonly<Record<string, unknown>>;

/** Parameters that a schema already converted, with the fields of that schema. */
const convertedBy = new WeakMap<object, z.ZodRawShape>();

function isConvertedBy(params: Params, shape: z.ZodRawShape): boolean {
  const source = convertedBy.get(params);
  if (source === undefined) return false;
  const names = Object.keys(shape);
  return names.length === Object.keys(source).length && names.every((name) => source[name] === shape[name]);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  );
}

/**
 * Checks the parameters of an action. The runtime does it, and so does every `define` helper, for whoever calls the
 * action without the runtime. A schema can also convert, such as euros to cents with `z.preprocess`, and a second pass
 * would convert again. So parameters that came out of the same fields come back as they are.
 */
export function parseActionParams<TShape extends z.ZodRawShape>(
  schema: z.ZodObject<TShape>,
  params: Params,
  message = "Invalid action parameters",
): z.infer<z.ZodObject<TShape>> {
  if (isConvertedBy(params, schema.shape)) {
    return params as z.infer<z.ZodObject<TShape>>;
  }
  const normalized = normalizeActionParamsInput(schema, params);
  const parsed = schema.safeParse(normalized);
  if (!parsed.success) {
    throw new TalvyError("INVALID_INPUT", message, {
      details: parsed.error.issues,
      hint: describeIssues(parsed.error),
    });
  }
  convertedBy.set(parsed.data, schema.shape);
  return parsed.data;
}

/**
 * Returns a normalized pre-transform copy of raw caller params for confirmation storage, or `null` if the caller
 * handed in parameters that were already converted by the same schema.
 */
export function extractConfirmationRawParams(
  schema: z.ZodObject<z.ZodRawShape>,
  rawParams: Params = {},
): Readonly<Record<string, unknown>> | null {
  if (isConvertedBy(rawParams, schema.shape)) {
    return null;
  }
  const normalized = normalizeActionParamsInput(schema, rawParams);
  if (!isPlainRecord(normalized)) {
    return null;
  }
  return { ...normalized };
}

/**
 * Re-parses stored pre-transform confirmation parameters so Zod transforms and Date outputs are restored cleanly
 * on confirmation. Returns `null` when the stored input no longer satisfies the action schema.
 */
export function restoreStoredRawParams(
  schema: z.ZodObject<z.ZodRawShape>,
  rawParams: Params,
): Record<string, unknown> | null {
  const normalized = normalizeActionParamsInput(schema, rawParams);
  const parsed = schema.safeParse(normalized);
  if (!parsed.success) {
    return null;
  }
  convertedBy.set(parsed.data, schema.shape);
  return parsed.data;
}

/**
 * Accepts legacy confirmation parameters stored after conversion. Revives parsed output (such as `Date` values) when
 * its JSON canonical form matches the stored payload, without double-converting transforms like `z.preprocess`.
 */
export function acceptStoredParams(
  schema: z.ZodObject<z.ZodRawShape>,
  stored: Params,
): Readonly<Record<string, unknown>> | null {
  const parsed = schema.safeParse(stored);
  if (!parsed.success || Object.keys(parsed.data).some((name) => !Object.hasOwn(stored, name))) {
    return null;
  }
  if (canonicalizeJson(parsed.data) === canonicalizeJson(stored)) {
    convertedBy.set(parsed.data, schema.shape);
    return parsed.data;
  }
  convertedBy.set(stored, schema.shape);
  return stored;
}
