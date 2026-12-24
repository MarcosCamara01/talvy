import { TalvyError, isTalvyError } from "./errors.js";

export type ScopeCheck<TScope> =
  | { readonly ok: true; readonly scope: TScope }
  | { readonly ok: false; readonly reason: string };

/** What a scope callback may return: a condition now, or a promise of one from an authorization service. */
export type ScopeResult<TScope> = TScope | undefined | Promise<TScope | undefined>;

export interface RequireScopeInput<TScope> {
  /** Names the scope in errors, for example `entity "orders"`. */
  readonly owner: string;
  /** The value that allows every row on purpose, quoted in the error hint. */
  readonly allowAll: string;
  readonly evaluate: () => unknown;
  /** Accepts a usable condition. A rejection's `reason` completes the sentence "The scope returned ...". */
  readonly check: (value: unknown) => ScopeCheck<TScope>;
}

/** Works for objects from other realms, where comparing prototypes does not. */
export function isPlainScopeObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return Object.prototype.toString.call(value) === "[object Object]";
}

/**
 * Finds the first field set to `undefined` in a scope object, as a dot path. ORMs and HTTP clients drop such a field,
 * so `{ tenantId: undefined }` would match every tenant.
 */
export function findUndefinedField(value: unknown, path = ""): string | undefined {
  if (value === undefined) {
    return path;
  }
  if (!Array.isArray(value) && !isPlainScopeObject(value)) {
    return undefined;
  }
  for (const [key, entry] of Object.entries(value)) {
    const found = findUndefinedField(entry, path === "" ? key : `${path}.${key}`);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

function checkScope<TScope>(value: unknown, check: RequireScopeInput<TScope>["check"]): ScopeCheck<TScope> {
  if (value === undefined || value === null) {
    return { ok: false, reason: String(value) };
  }
  if (value instanceof Promise) {
    // Nothing awaits this promise, and Node exits on an unhandled rejection.
    value.catch(() => undefined);
    return { ok: false, reason: "a Promise, which only resolveScope can await" };
  }
  return check(value);
}

/**
 * Checks a row-level scope that was evaluated without waiting. Use `resolveScope` for a scope callback, which may be async.
 *
 * A callback that returns nothing did not expect this caller. Reading that as "no filter" would return every
 * tenant's rows, so anything except a valid condition throws `FORBIDDEN` before any query runs.
 */
export function requireScope<TScope>(input: RequireScopeInput<TScope>): TScope {
  let result: ScopeCheck<TScope>;
  try {
    result = checkScope(input.evaluate(), input.check);
  } catch (cause) {
    if (isTalvyError(cause)) {
      throw cause;
    }
    throw new TalvyError("FORBIDDEN", `Row-level scope for ${input.owner} failed, so access is denied`, {
      cause,
      hint: "The scope callback threw an error. Its details are in the server-side cause.",
    });
  }

  if (!result.ok) {
    throw new TalvyError(
      "FORBIDDEN",
      `Row-level scope for ${input.owner} returned ${result.reason}, so access is denied`,
      {
        hint: `Return a condition for every caller. To allow every row on purpose, return ${input.allowAll}.`,
      },
    );
  }
  return result.scope;
}

/**
 * Evaluates a configured row-level scope, sync or async. Adapters await this for every scope callback they were given,
 * before their first query. A rejected promise denies access like a thrown error, by the rules of `requireScope`.
 */
export async function resolveScope<TScope>(input: RequireScopeInput<TScope>): Promise<TScope> {
  let evaluate: () => unknown;
  try {
    const value = await input.evaluate();
    evaluate = () => value;
  } catch (cause) {
    evaluate = () => {
      throw cause;
    };
  }
  return requireScope({ ...input, evaluate });
}
