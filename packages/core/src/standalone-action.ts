import { z } from "zod";
import { parseActionParams } from "./action-params.js";
import { assertValidActionAccess } from "./compile-action.js";
import type {
  ActionExecuteInput,
  CompiledExternalAction,
  EntityAccess,
  GuardResult,
  ScopeContextFor,
} from "./entity.js";
import type { ActionRisk, TalvyContext } from "./types.js";

export interface StandaloneActionInput<
  TParams extends z.ZodRawShape,
  TCtx extends TalvyContext | null,
> {
  readonly ctx: TCtx;
  readonly params: z.infer<z.ZodObject<TParams>>;
}

/** An action of the app itself, such as sending a report. It names no entity and receives no rows or ids. */
export interface StandaloneActionDefinition<
  TParams extends z.ZodRawShape = z.ZodRawShape,
  TCtx extends TalvyContext = TalvyContext,
  TAccess extends EntityAccess = "authenticated",
> {
  /** Whether anonymous callers may execute this action. Defaults to `"authenticated"`. */
  readonly access?: TAccess;
  /** `irreversible` waits for a person to confirm. */
  readonly risk: TAccess extends "public" ? "reversible" : ActionRisk;
  /** What the action does. The agent reads it next to the name and the parameters. */
  readonly description?: string;
  /** Whether `/.well-known/talvy.json` lists the action. Defaults to true. */
  readonly discoverable?: boolean;
  readonly params?: TParams;
  readonly authorize: (
    input: StandaloneActionInput<TParams, ScopeContextFor<TCtx, TAccess>>,
  ) => boolean | Promise<boolean>;
  /** Checks a business rule before the action runs, and again when a person confirms it. */
  readonly guard?: (
    input: StandaloneActionInput<TParams, ScopeContextFor<TCtx, TAccess>>,
  ) => GuardResult | Promise<GuardResult>;
  /** The text a person reads before confirming. */
  readonly summarize?: (
    input: StandaloneActionInput<TParams, ScopeContextFor<TCtx, TAccess>>,
  ) => string;
  /**
   * Runs outside of any transaction, like an action of an entity with `execution: "external"`.
   *
   * Throw a `TalvyError` when you know that nothing happened. After any other error, such as a timeout, nobody knows.
   * The result is then `outcome_unknown`, and the ledger says so. Talvy sets no time limit, so give the call one.
   */
  readonly execute: (
    input: StandaloneActionInput<TParams, ScopeContextFor<TCtx, TAccess>> &
      Pick<ActionExecuteInput<never, TParams, ScopeContextFor<TCtx, TAccess>, never>, "idempotencyKey">,
  ) => Promise<unknown>;
}

export type AnyStandaloneActionDefinition<
  TParams extends z.ZodRawShape = z.ZodRawShape,
  TCtx extends TalvyContext = TalvyContext,
> =
  | (StandaloneActionDefinition<TParams, TCtx, "authenticated"> & {
      readonly access?: "authenticated";
    })
  | (StandaloneActionDefinition<TParams, TCtx, "public"> & {
      readonly access: "public";
    });

export type CompiledStandaloneAction<TCtx extends TalvyContext = TalvyContext> =
  CompiledExternalAction<Readonly<Record<string, unknown>>, TCtx>;

/** Types the callbacks of a standalone action from its `params`. Register the result in `createTalvyRuntime({ actions })`. */
export function defineStandaloneAction<
  TParams extends z.ZodRawShape,
  TCtx extends TalvyContext = TalvyContext,
>(
  definition: Omit<StandaloneActionDefinition<TParams, TCtx, "public">, "params"> & {
    readonly access: "public";
    readonly params: TParams;
  },
): StandaloneActionDefinition<z.ZodRawShape, TCtx, "public"> & { readonly access: "public" };
export function defineStandaloneAction<
  TParams extends z.ZodRawShape,
  TCtx extends TalvyContext = TalvyContext,
>(
  definition: Omit<StandaloneActionDefinition<TParams, TCtx, "authenticated">, "params"> & {
    readonly access?: "authenticated";
    readonly params: TParams;
  },
): StandaloneActionDefinition<z.ZodRawShape, TCtx, "authenticated"> & {
  readonly access?: "authenticated";
};
export function defineStandaloneAction<
  TParams extends z.ZodRawShape,
  TCtx extends TalvyContext = TalvyContext,
>(
  definition:
    | (Omit<StandaloneActionDefinition<TParams, TCtx, "public">, "params"> & {
        readonly access: "public";
        readonly params: TParams;
      })
    | (Omit<StandaloneActionDefinition<TParams, TCtx, "authenticated">, "params"> & {
        readonly access?: "authenticated";
        readonly params: TParams;
      }),
): AnyStandaloneActionDefinition<z.ZodRawShape, TCtx> {
  assertValidActionAccess("standalone action", definition.access, definition.risk);
  const paramSchema = z.strictObject(definition.params);
  const parseTyped = (params: Readonly<Record<string, unknown>>): z.infer<z.ZodObject<TParams>> =>
    parseActionParams(paramSchema, params);

  if (definition.access === "public") {
    const withTypedParams =
      <TResult>(callback: (input: StandaloneActionInput<TParams, TCtx | null>) => TResult) =>
      ({ ctx, params }: StandaloneActionInput<z.ZodRawShape, TCtx | null>): TResult =>
        callback({ ctx, params: parseTyped(params) });

    const { authorize, guard, summarize, execute, ...options } = definition;
    return {
      ...options,
      access: "public",
      authorize: withTypedParams(authorize),
      ...(guard !== undefined ? { guard: withTypedParams(guard) } : {}),
      ...(summarize !== undefined ? { summarize: withTypedParams(summarize) } : {}),
      execute: ({ ctx, params, idempotencyKey }) =>
        execute({ ctx, params: parseTyped(params), idempotencyKey }),
    };
  }

  const withTypedParams =
    <TResult>(callback: (input: StandaloneActionInput<TParams, TCtx>) => TResult) =>
    ({ ctx, params }: StandaloneActionInput<z.ZodRawShape, TCtx>): TResult =>
      callback({ ctx, params: parseTyped(params) });

  const { authorize, guard, summarize, execute, ...options } = definition;
  return {
    ...options,
    authorize: withTypedParams(authorize),
    ...(guard !== undefined ? { guard: withTypedParams(guard) } : {}),
    ...(summarize !== undefined ? { summarize: withTypedParams(summarize) } : {}),
    execute: ({ ctx, params, idempotencyKey }) =>
      execute({ ctx, params: parseTyped(params), idempotencyKey }),
  };
}
