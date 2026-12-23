import {
  isTalvyError,
  omitCard,
  type TalvyContext,
  type TalvyPublicErrorJson,
  type TalvyRuntime,
  type ToolCallOutput,
} from "@talvy/core";
import { tool, type Tool } from "ai";

export interface TalvyToAiToolsInput<TCtx extends TalvyContext = TalvyContext> {
  readonly runtime: TalvyRuntime<TCtx>;
  readonly ctx: TCtx;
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

export function talvyToAiTools<TCtx extends TalvyContext = TalvyContext>(
  input: TalvyToAiToolsInput<TCtx>,
): TalvyAiToolSet {
  const { runtime, ctx } = input;
  const allowedEntities =
    input.entities !== undefined ? new Set(input.entities) : undefined;
  const tools: TalvyAiToolSet = {};

  for (const descriptor of runtime.getToolDescriptors()) {
    if (allowedEntities !== undefined && !allowedEntities.has(descriptor.entity)) {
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
          return await runtime.callTool(ctx, descriptor.name, args);
        } catch (error: unknown) {
          if (isTalvyError(error)) {
            return {
              isError: true,
              ...error.toPublicJson(),
            };
          }
          throw error;
        }
      },
    });
  }

  return tools;
}
