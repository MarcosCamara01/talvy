import { z } from "zod";
import type { GuardResult } from "./entity.js";
import { TalvyError } from "./errors.js";
import type { ActionRisk, TalvyContext } from "./types.js";

export interface StandaloneActionInput<TParams extends z.ZodRawShape, TCtx extends TalvyContext> {
  readonly ctx: TCtx;
  readonly params: z.infer<z.ZodObject<TParams>>;
}

/** An action of the app itself, such as sending a report. It names no entity and receives no rows or ids. */
export interface StandaloneActionDefinition<
  TParams extends z.ZodRawShape = z.ZodRawShape,
  TCtx extends TalvyContext = TalvyContext,
> {
  /** `irreversible` waits for a person to confirm. */
  readonly risk: ActionRisk;
  /** What the action does. The agent reads it next to the name and the parameters. */
  readonly description?: string;
  /** Whether `/.well-known/talvy.json` lists the action. Defaults to true. */
  readonly discoverable?: boolean;
  readonly params?: TParams;
  readonly authorize: (input: StandaloneActionInput<TParams, TCtx>) => boolean | Promise<boolean>;
  /** Checks a business rule before the action runs, and again when a person confirms it. */
  readonly guard?: (input: StandaloneActionInput<TParams, TCtx>) => GuardResult | Promise<GuardResult>;
  /** The text a person reads before confirming. */
  readonly summarize?: (input: StandaloneActionInput<TParams, TCtx>) => string;
  readonly execute: (input: StandaloneActionInput<TParams, TCtx>) => Promise<unknown>;
}

/** Types the callbacks of a standalone action from its `params`. Register the result in `createTalvyRuntime({ actions })`. */
export function defineStandaloneAction<
  TParams extends z.ZodRawShape,
  TCtx extends TalvyContext = TalvyContext,
>(
  definition: Omit<StandaloneActionDefinition<TParams, TCtx>, "params"> & { readonly params: TParams },
): StandaloneActionDefinition<z.ZodRawShape, TCtx> {
  const paramSchema = z.strictObject(definition.params);
  const withTypedParams =
    <TResult>(callback: (input: StandaloneActionInput<TParams, TCtx>) => TResult) =>
    ({ ctx, params }: StandaloneActionInput<z.ZodRawShape, TCtx>): TResult => {
      const parsed = paramSchema.safeParse(params);
      if (!parsed.success) {
        throw new TalvyError("INVALID_INPUT", "Invalid action parameters", { details: parsed.error.issues });
      }
      return callback({ ctx, params: parsed.data });
    };

  const { authorize, guard, summarize, execute, ...options } = definition;
  return {
    ...options,
    authorize: withTypedParams(authorize),
    ...(guard !== undefined ? { guard: withTypedParams(guard) } : {}),
    ...(summarize !== undefined ? { summarize: withTypedParams(summarize) } : {}),
    execute: withTypedParams(execute),
  };
}
