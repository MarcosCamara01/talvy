import { TalvyError, isTalvyError } from "./errors.js";

export type ScopeCheck<TScope> =
  | { readonly ok: true; readonly scope: TScope }
  | { readonly ok: false; readonly reason: string };

export interface RequireScopeInput<TScope> {
  /** Names the scope in errors, for example `entity "orders"`. */
  readonly owner: string;
  /** The value that allows every row on purpose, quoted in the error hint. */
  readonly allowAll: string;
  readonly evaluate: () => unknown;
  /** Accepts a usable condition. A rejection's `reason` completes the sentence "The scope returned ...". */
  readonly check: (value: unknown) => ScopeCheck<TScope>;
}

function checkScope<TScope>(value: unknown, check: RequireScopeInput<TScope>["check"]): ScopeCheck<TScope> {
  if (value === undefined || value === null) {
    return { ok: false, reason: String(value) };
  }
  if (value instanceof Promise) {
    // Nothing awaits this promise, and Node exits on an unhandled rejection.
    value.catch(() => undefined);
    return { ok: false, reason: "a Promise, and scopes are synchronous" };
  }
  return check(value);
}

/**
 * Evaluates a configured row-level scope. Adapters call this for every scope callback they were given.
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
