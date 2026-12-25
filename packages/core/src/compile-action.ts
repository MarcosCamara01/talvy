import type { z } from "zod";
import { strictArguments } from "./arguments.js";
import type {
  ActionDefinition,
  CompiledAction,
  CompiledActionRules,
  CompiledExternalAction,
  ExternalActionDefinition,
} from "./entity.js";
import { TalvyError } from "./errors.js";
import type { StandaloneActionDefinition } from "./standalone-action.js";
import type { TalvyContext } from "./types.js";

export const IDENTIFIER_PATTERN = /^[a-zA-Z][a-zA-Z0-9_]*$/;

export function compileAction<TRow, TCtx extends TalvyContext>(
  actionName: string,
  action: ExternalActionDefinition<TRow, z.ZodRawShape, TCtx>,
): CompiledExternalAction<TRow, TCtx>;
export function compileAction<TRow, TCtx extends TalvyContext, TTx>(
  actionName: string,
  action: ActionDefinition<TRow, z.ZodRawShape, TCtx, TTx>,
): CompiledAction<TRow, TCtx, TTx>;
export function compileAction<TRow, TCtx extends TalvyContext, TTx>(
  actionName: string,
  action: ActionDefinition<TRow, z.ZodRawShape, TCtx, TTx>,
): CompiledAction<TRow, TCtx, TTx> {
  if (!IDENTIFIER_PATTERN.test(actionName)) {
    throw new TalvyError(
      "INVALID_ENTITY",
      `Action name "${actionName}" must match ${IDENTIFIER_PATTERN.source}`,
    );
  }

  const paramSchema = strictArguments(action.params ?? {});
  const parseParams = (
    rawParams: Readonly<Record<string, unknown>>,
  ): Record<string, unknown> => {
    const parsed = paramSchema.safeParse(rawParams);
    if (!parsed.success) {
      throw new TalvyError(
        "INVALID_INPUT",
        `Invalid parameters for action "${actionName}"`,
        { details: parsed.error.issues },
      );
    }
    return parsed.data;
  };

  const guardFn = action.guard;
  const summarizeFn = action.summarize;

  const rules: CompiledActionRules<TRow, TCtx> = {
    name: actionName,
    risk: action.risk,
    ...(action.description !== undefined ? { description: action.description } : {}),
    discoverable: action.discoverable ?? true,
    paramSchema,
    ...(action.available !== undefined ? { available: action.available } : {}),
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

export function compileStandaloneAction<TCtx extends TalvyContext>(
  actionName: string,
  definition: StandaloneActionDefinition<z.ZodRawShape, TCtx>,
): CompiledExternalAction<Readonly<Record<string, unknown>>, TCtx> {
  return compileAction(actionName, { ...definition, execution: "external" });
}
