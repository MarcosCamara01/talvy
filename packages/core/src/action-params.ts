import type { z } from "zod";
import { describeIssues } from "./arguments.js";
import { TalvyError } from "./errors.js";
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
 * Accepts the parameters that a confirmation stored, which are converted already. Returns `false` when the action has
 * other parameters by now.
 */
export function acceptStoredParams(schema: z.ZodObject<z.ZodRawShape>, stored: Params): boolean {
  const parsed = schema.safeParse(stored);
  if (!parsed.success || Object.keys(parsed.data).some((name) => !Object.hasOwn(stored, name))) {
    return false;
  }
  convertedBy.set(stored, schema.shape);
  return true;
}
