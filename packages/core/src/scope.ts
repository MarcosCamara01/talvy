import { TalvyError, isTalvyError } from "./errors.js";
import type { TalvyContext } from "./types.js";

export type ScopeCheck<TScope> =
  | { readonly ok: true; readonly scope: TScope }
  | { readonly ok: false; readonly reason: string };

/** What a scope callback may return: a condition now, or a promise of one from an authorization service. */
export type ScopeResult<TScope> = TScope | undefined | Promise<TScope | undefined>;

/** What a scope callback receives besides the caller. It lives as long as one tool call, query, action or approval. */
export interface ScopeRequest<TCtx extends TalvyContext | null = TalvyContext> {
  readonly ctx: TCtx;
  /**
   * Asks a question once in this request, and gives its answer to every scope that asks it again. The entities of one
   * `batch` can share a lookup this way. A function is the same question when it is the same function, so declare it
   * outside of the scope.
   *
   * ```ts
   * const listVisibleCases = async (ctx: TalvyContext) => permissions.lookup(ctx.userId, "case");
   * scope: async (ctx, table, request) => inArray(table.caseId, await request.once(listVisibleCases)),
   * ```
   */
  readonly once: <T>(question: ScopeQuestion<T, TCtx>) => Promise<T>;
}

export type ScopeQuestion<T, TCtx extends TalvyContext | null = TalvyContext> = (
  ctx: TCtx,
  request: ScopeRequest<TCtx>,
) => T | Promise<T>;

const scopeRequestAnswers = new WeakMap<
  ScopeRequest<TalvyContext | null>,
  Map<unknown, Promise<unknown>>
>();

function createScopeRequestWithAnswers<TCtx extends TalvyContext | null>(
  ctx: TCtx,
  answers: Map<unknown, Promise<unknown>>,
): ScopeRequest<TCtx> {
  const request: ScopeRequest<TCtx> = {
    ctx,
    once: <T>(question: ScopeQuestion<T, TCtx>): Promise<T> => {
      const known = answers.get(question);
      if (known !== undefined) {
        // The key is the function that gave this answer, so the answer has its type.
        return known as Promise<T>;
      }
      const answer = (async () => question(ctx, request))();
      answers.set(question, answer);
      return answer;
    },
  };
  scopeRequestAnswers.set(request, answers);
  return request;
}

/**
 * Starts a request. The runtime starts one for every call it receives, and hands it to the adapters.
 *
 * An approval is a call of its own, so it asks again who can access what, however long the person took. The read inside
 * its transaction then reuses that answer. Asking there once more would hold a database connection during a network call
 * and still leave a gap before the commit, because a permission service takes no part in the transaction. The condition
 * itself does run again there, on the rows as they are by then.
 *
 * It keeps what the callback returned and not a verdict, so a denial denies every time it is read. It keeps a failure
 * too, so one outage does not make every scope of the request wait for it.
 */
export function createScopeRequest<TCtx extends TalvyContext | null>(ctx: TCtx): ScopeRequest<TCtx> {
  return createScopeRequestWithAnswers(ctx, new Map<unknown, Promise<unknown>>());
}

/**
 * Narrows a nullable `ScopeRequest` to a verified non-null `ctx` while preserving its `once()` cache.
 */
export function narrowScopeRequest<TCtx extends TalvyContext>(
  request: ScopeRequest<TCtx | null> | undefined,
  ctx: TCtx,
): ScopeRequest<TCtx> {
  if (request !== undefined && request.ctx === ctx) {
    const sharedAnswers = scopeRequestAnswers.get(request);
    if (sharedAnswers !== undefined) {
      return createScopeRequestWithAnswers(ctx, sharedAnswers);
    }
  }
  return createScopeRequest(ctx);
}

/**
 * The request that an adapter read belongs to. A read without one is a request of its own, and so is a read whose
 * context was swapped on the way, so no caller gets the answers of another.
 */
export function getScopeRequest<TCtx extends TalvyContext | null>(input: {
  readonly ctx: TCtx;
  readonly request?: ScopeRequest<TCtx>;
}): ScopeRequest<TCtx> {
  return input.request?.ctx === input.ctx ? input.request : createScopeRequest(input.ctx);
}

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
    const denial = new TalvyError("FORBIDDEN", `Row-level scope for ${input.owner} failed, so access is denied`, {
      cause,
      hint: "The scope callback threw an error. Its details are in the server log.",
    });
    // Handlers don't print a 403, so a permission service that is down would look like missing permissions.
    console.error(denial);
    throw denial;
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
