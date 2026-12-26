import {
  STANDALONE_ENTITY,
  TalvyError,
  TalvyPostCommitError,
  describeIssues,
  toPublicError,
  type TalvyContext,
  type TalvyPublicErrorJson,
  type TalvyRuntime,
  type TalvyToolDescriptor,
  type ToolCallOutput,
} from "@talvy/core";
import { tool, type Tool } from "ai";
import { internalError, modelValue } from "./output.js";

export interface TalvyToAiToolsInput<TCtx extends TalvyContext = TalvyContext> {
  readonly runtime: TalvyRuntime<TCtx>;
  readonly ctx: TCtx;
  /** Only the tools of these entities. Standalone actions need `STANDALONE_ENTITY` in the list. */
  readonly entities?: readonly string[];
}

export interface TalvyToolErrorOutput extends TalvyPublicErrorJson {
  readonly isError: true;
}

export type TalvyAiToolOutput = ToolCallOutput | TalvyToolErrorOutput;

export type TalvyAiToolSet = Record<
  string,
  Tool<Record<string, unknown>, TalvyAiToolOutput>
>;

/** Every entity that a call reaches. The runtime knows all entities, so a filtered tool set has to check them itself. */
function listRequestedEntities(
  { entity, kind }: TalvyToolDescriptor,
  args: Readonly<Record<string, unknown>>,
): readonly string[] {
  if (entity !== "*") {
    return [entity];
  }
  const listed: unknown = args["entities"];
  const batch: unknown = args["batch"];
  const candidates: readonly unknown[] = [
    args["entity"] ?? (kind === "act" ? STANDALONE_ENTITY : undefined),
    ...(Array.isArray(listed) ? listed : []),
    ...(Array.isArray(batch)
      ? batch.map((item: unknown) => (typeof item === "object" && item !== null && "entity" in item ? item.entity : undefined))
      : []),
  ];
  return candidates.filter((name) => typeof name === "string");
}

function aborted(): DOMException {
  return new DOMException("Tool call cancelled", "AbortError");
}

/** Cancellation stops waiting. A write already accepted by the runtime may still finish. */
async function waitForCall(call: Promise<ToolCallOutput>, signal: AbortSignal): Promise<ToolCallOutput> {
  let onAbort = () => {};
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(aborted());
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  try {
    return await Promise.race([call, cancelled]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export function talvyToAiTools<TCtx extends TalvyContext = TalvyContext>(
  input: TalvyToAiToolsInput<TCtx>,
): TalvyAiToolSet {
  const { runtime, ctx } = input;
  const allowedEntities =
    input.entities !== undefined ? new Set(input.entities) : undefined;
  const tools: TalvyAiToolSet = {};

  for (const descriptor of runtime.getToolDescriptors(
    input.entities !== undefined ? { entities: input.entities } : undefined,
  )) {
    if (
      allowedEntities !== undefined &&
      descriptor.entity !== "*" &&
      !allowedEntities.has(descriptor.entity)
    ) {
      continue;
    }

    tools[descriptor.name] = tool({
      description: descriptor.description,
      inputSchema: descriptor.inputSchema,
      toModelOutput: ({ output }) => ({
        type: "json",
        value: modelValue(output),
      }),
      execute: async (args, { abortSignal }): Promise<TalvyAiToolOutput> => {
        if (abortSignal?.aborted) throw aborted();
        try {
          if (!args || typeof args !== "object" || Array.isArray(args)) {
            throw new TalvyError("INVALID_INPUT", "Tool arguments must be an object");
          }
          const parsed = descriptor.inputSchema.safeParse(args);
          if (allowedEntities !== undefined) {
            const forbidden = listRequestedEntities(descriptor, parsed.success ? parsed.data : args).find(
              (name) => !allowedEntities.has(name),
            );
            if (forbidden !== undefined) {
              throw new TalvyError("FORBIDDEN", `Entity "${forbidden}" is not enabled for this tool set`);
            }
          }
          if (!parsed.success) {
            throw new TalvyError("INVALID_INPUT", `Invalid arguments for tool "${descriptor.name}"`, {
              hint: describeIssues(parsed.error),
            });
          }
          const call = runtime.callTool(ctx, descriptor.name, parsed.data);
          return await (abortSignal ? waitForCall(call, abortSignal) : call);
        } catch (error) {
          if (abortSignal?.aborted) throw aborted();
          const failure = toPublicError(error);
          if (failure instanceof TalvyPostCommitError) {
            return { isError: true, ...failure.toPublicJson() };
          }
          if (failure.code === "INTERNAL_ERROR" || failure.httpStatus >= 500) return internalError();
          return { isError: true, ...failure.toPublicJson() };
        }
      },
    });
  }

  return tools;
}
