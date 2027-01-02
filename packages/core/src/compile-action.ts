import type { z } from "zod";
import { parseActionParams } from "./action-params.js";
import { strictArguments } from "./arguments.js";
import type {
  AnyActionDefinition,
  CompiledAction,
  CompiledActionRules,
  CompiledExternalAction,
  EntityAccess,
  ExternalActionDefinition,
} from "./entity.js";
import { TalvyError } from "./errors.js";
import { hasSession } from "./http-security.js";
import type {
  AnyStandaloneActionDefinition,
  CompiledStandaloneAction,
} from "./standalone-action.js";
import type { TalvyContext } from "./types.js";

export const IDENTIFIER_PATTERN = /^[a-zA-Z][a-zA-Z0-9_]*$/;

type AnyExternalActionDefinition<TRow, TParams extends z.ZodRawShape, TCtx extends TalvyContext> =
  | (ExternalActionDefinition<TRow, TParams, TCtx, "authenticated"> & {
      readonly access?: "authenticated";
    })
  | (ExternalActionDefinition<TRow, TParams, TCtx, "public"> & {
      readonly access: "public";
    });

export function assertValidActionAccess(
  actionName: string,
  access: unknown,
  risk: unknown,
): EntityAccess {
  const resolved: unknown = access ?? "authenticated";
  if (resolved !== "authenticated" && resolved !== "public") {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Action "${actionName}" access must be "authenticated" or "public"`,
    );
  }
  if (resolved === "public" && risk === "irreversible") {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Action "${actionName}" cannot combine access: "public" with risk: "irreversible"`,
      {
        hint: 'Single-use server-bound approvals require an authenticated session identity. Set access: "authenticated" or risk: "reversible".',
      },
    );
  }
  return resolved;
}

function requireAuthenticatedContext<TCtx extends TalvyContext>(ctx: TCtx | null): TCtx {
  if (!hasSession(ctx)) {
    throw new TalvyError("UNAUTHORIZED", "Authentication required");
  }
  return ctx;
}

export function compileAction<TRow, TCtx extends TalvyContext>(
  actionName: string,
  action: AnyExternalActionDefinition<TRow, z.ZodRawShape, TCtx>,
): CompiledExternalAction<TRow, TCtx>;
export function compileAction<TRow, TCtx extends TalvyContext, TTx>(
  actionName: string,
  action: AnyActionDefinition<TRow, z.ZodRawShape, TCtx, TTx>,
): CompiledAction<TRow, TCtx, TTx>;
export function compileAction<TRow, TCtx extends TalvyContext, TTx>(
  actionName: string,
  action: AnyActionDefinition<TRow, z.ZodRawShape, TCtx, TTx>,
): CompiledAction<TRow, TCtx, TTx> {
  if (!IDENTIFIER_PATTERN.test(actionName)) {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Action name "${actionName}" must match ${IDENTIFIER_PATTERN.source}`,
    );
  }

  const access = assertValidActionAccess(actionName, action.access, action.risk);
  const paramSchema = strictArguments(action.params ?? {});
  const parseParams = (rawParams: Readonly<Record<string, unknown>>): Record<string, unknown> =>
    parseActionParams(paramSchema, rawParams, `Invalid parameters for action "${actionName}"`);

  if (action.access === "public") {
    const guardFn = action.guard;
    const summarizeFn = action.summarize;
    const availableFn = action.available;

    const rules: CompiledActionRules<TRow, TCtx> = {
      name: actionName,
      access,
      risk: action.risk,
      ...(action.description !== undefined ? { description: action.description } : {}),
      discoverable: action.discoverable ?? true,
      paramSchema,
      ...(availableFn !== undefined ? { available: availableFn } : {}),
      authorize: (input) =>
        action.authorize({
          ctx: input.ctx,
          rows: input.rows,
          params: parseParams(input.params),
        }),
      ...(guardFn !== undefined
        ? {
            guard: (input) =>
              guardFn({
                ctx: input.ctx,
                rows: input.rows,
                params: parseParams(input.params),
              }),
          }
        : {}),
      ...(summarizeFn !== undefined
        ? {
            summarize: (input) =>
              summarizeFn({
                ctx: input.ctx,
                rows: input.rows,
                params: parseParams(input.params),
              }),
          }
        : {}),
    };

    return action.execution === "external"
      ? {
          ...rules,
          execution: "external",
          ...(action.allOrNothing !== undefined ? { allOrNothing: action.allOrNothing } : {}),
          execute: (input) => action.execute({ ...input, params: parseParams(input.params) }),
        }
      : {
          ...rules,
          execution: "transaction",
          execute: (input) => action.execute({ ...input, params: parseParams(input.params) }),
        };
  }

  const guardFn = action.guard;
  const summarizeFn = action.summarize;
  const availableFn = action.available;

  const rules: CompiledActionRules<TRow, TCtx> = {
    name: actionName,
    access,
    risk: action.risk,
    ...(action.description !== undefined ? { description: action.description } : {}),
    discoverable: action.discoverable ?? true,
    paramSchema,
    ...(availableFn !== undefined
      ? {
          available: (input) =>
            hasSession(input.ctx) ? availableFn({ ctx: input.ctx, row: input.row }) : false,
        }
      : {}),
    authorize: (input) =>
      action.authorize({
        ctx: requireAuthenticatedContext(input.ctx),
        rows: input.rows,
        params: parseParams(input.params),
      }),
    ...(guardFn !== undefined
      ? {
          guard: (input) =>
            guardFn({
              ctx: requireAuthenticatedContext(input.ctx),
              rows: input.rows,
              params: parseParams(input.params),
            }),
        }
      : {}),
    ...(summarizeFn !== undefined
      ? {
          summarize: (input) =>
            summarizeFn({
              ctx: requireAuthenticatedContext(input.ctx),
              rows: input.rows,
              params: parseParams(input.params),
            }),
        }
      : {}),
  };

  return action.execution === "external"
    ? {
        ...rules,
        execution: "external",
        ...(action.allOrNothing !== undefined ? { allOrNothing: action.allOrNothing } : {}),
        execute: (input) =>
          action.execute({
            ...input,
            ctx: requireAuthenticatedContext(input.ctx),
            params: parseParams(input.params),
          }),
      }
    : {
        ...rules,
        execution: "transaction",
        execute: (input) =>
          action.execute({
            ...input,
            ctx: requireAuthenticatedContext(input.ctx),
            params: parseParams(input.params),
          }),
      };
}

export function compileStandaloneAction<TCtx extends TalvyContext>(
  actionName: string,
  definition: AnyStandaloneActionDefinition<z.ZodRawShape, TCtx>,
): CompiledStandaloneAction<TCtx> {
  if (definition.access === "public") {
    return compileAction(actionName, { ...definition, access: "public", execution: "external" });
  }
  return compileAction(actionName, { ...definition, execution: "external" });
}
