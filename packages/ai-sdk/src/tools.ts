import {
  STANDALONE_ENTITY,
  TalvyError,
  omitCard,
  toPublicError,
  type TalvyContext,
  type TalvyPublicErrorJson,
  type TalvyRuntime,
  type TalvyToolDescriptor,
  type ToolCallOutput,
} from "@talvy/core";
import { tool, type Tool } from "ai";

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
        value: JSON.parse(JSON.stringify(omitCard(output))),
      }),
      execute: async (args): Promise<TalvyAiToolOutput> => {
        try {
          if (!allowedEntities) return await runtime.callTool(ctx, descriptor.name, args);

          const parsed = descriptor.inputSchema.safeParse(args);
          const forbidden = listRequestedEntities(descriptor, parsed.success ? parsed.data : args).find(
            (name) => !allowedEntities.has(name),
          );
          if (forbidden !== undefined) {
            throw new TalvyError("FORBIDDEN", `Entity "${forbidden}" is not enabled for this tool set`);
          }
          if (!parsed.success) throw new TalvyError("INVALID_INPUT", "Invalid arguments for this tool set");
          return await runtime.callTool(ctx, descriptor.name, parsed.data);
        } catch (error) {
          return { isError: true, ...toPublicError(error).toPublicJson() };
        }
      },
    });
  }

  return tools;
}
