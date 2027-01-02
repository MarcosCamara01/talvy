import type { EntityAccess } from "./entity.js";
import { hasSession } from "./http-security.js";
import type { AnyCompiledEntity, RuntimeAction } from "./runtime.js";
import { ROW_ACTIONS_KEY, type TalvyContext } from "./types.js";

type Row = Readonly<Record<string, unknown>>;

/** The action names to list on a row, or `undefined` when every action applies and the row needs no list. */
export type RowActions = readonly string[] | undefined;

/** Entities opt in by declaring `available` on at least one action. The others pay nothing for this feature. */
export function reportsRowActions(
  entity: {
    readonly actions: Readonly<
      Record<string, { readonly access?: EntityAccess; readonly available?: unknown }>
    >;
  },
  publicOnly = false,
): boolean {
  return Object.values(entity.actions).some(
    (action) => (!publicOnly || action.access === "public") && action.available !== undefined,
  );
}

async function applies<TCtx extends TalvyContext>(
  action: RuntimeAction<TCtx>,
  ctx: TCtx | null,
  row: Row,
  asksAuthorize: boolean,
): Promise<boolean> {
  try {
    if (action.available !== undefined && !(await action.available({ ctx, row }))) {
      return false;
    }
    return !asksAuthorize || (await action.authorize({ ctx, rows: [row], params: {} }));
  } catch {
    // The list is only a hint, so a failing predicate hides its action instead of failing the read.
    return false;
  }
}

export async function resolveRowActions<TCtx extends TalvyContext>(
  entity: AnyCompiledEntity<TCtx>,
  ctx: TCtx | null,
  rows: readonly Row[],
): Promise<readonly RowActions[]> {
  const authenticated = hasSession(ctx);
  const candidateActions = authenticated
    ? Object.values(entity.actions)
    : Object.values(entity.actions).filter((action) => action.access === "public");

  if (
    candidateActions.length === 0 ||
    !candidateActions.some((action) => action.available !== undefined)
  ) {
    return [];
  }

  const effectiveCtx = authenticated ? ctx : null;
  const checks = candidateActions.map((action) => ({
    action,
    // authorize() receives parsed parameters, and a read has none to give to an action that requires them.
    asksAuthorize: action.paramSchema.safeParse({}).success,
  }));
  return Promise.all(
    rows.map(async (row) => {
      const results = await Promise.all(
        checks.map(({ action, asksAuthorize }) => applies(action, effectiveCtx, row, asksAuthorize)),
      );
      const names = checks.filter((_, index) => results[index]).map(({ action }) => action.name);
      return names.length === checks.length ? undefined : names;
    }),
  );
}

export function attachRowActions(
  rows: readonly Row[],
  rowActions: readonly RowActions[],
): readonly Row[] {
  return rows.map((row, index) => {
    const names = rowActions[index];
    return names === undefined ? row : { ...row, [ROW_ACTIONS_KEY]: names };
  });
}
