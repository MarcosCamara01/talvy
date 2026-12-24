import {
  TalvyError,
  omitCard,
  toPublicError,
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
          if (allowedEntities !== undefined && descriptor.entity === "*") {
            const requestedEntity = typeof args["entity"] === "string" ? args["entity"] : undefined;
            if (requestedEntity !== undefined && !allowedEntities.has(requestedEntity)) {
              throw new TalvyError(
                "FORBIDDEN",
                `Entity "${requestedEntity}" is not enabled for this tool set`,
              );
            }
            if (Array.isArray(args["entities"])) {
              for (const name of args["entities"]) {
                if (typeof name === "string" && !allowedEntities.has(name)) {
                  throw new TalvyError(
                    "FORBIDDEN",
                    `Entity "${name}" is not enabled for this tool set`,
                  );
                }
              }
            }
            if (Array.isArray(args["batch"])) {
              for (const item of args["batch"]) {
                const subEntity =
                  typeof item === "object" && item !== null && "entity" in item && typeof item.entity === "string"
                    ? item.entity
                    : undefined;
                if (subEntity !== undefined && !allowedEntities.has(subEntity)) {
                  throw new TalvyError(
                    "FORBIDDEN",
                    `Entity "${subEntity}" is not enabled for this tool set`,
                  );
                }
              }
            }
            if (Array.isArray(args["entities"])) {
              for (const item of args["entities"]) {
                if (typeof item === "string" && !allowedEntities.has(item)) {
                  throw new TalvyError(
                    "FORBIDDEN",
                    `Entity "${item}" is not enabled for this tool set`,
                  );
                }
              }
            }
          }
          return await runtime.callTool(ctx, descriptor.name, args);
        } catch (error) {
          return { isError: true, ...toPublicError(error).toPublicJson() };
        }
      },
    });
  }

  return tools;
}
