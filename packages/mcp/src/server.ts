import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import {
  omitCard,
  toPublicError,
  type TalvyContext,
  type TalvyRuntime,
  type TalvyToolDescriptor,
  type ToolCallOutput,
} from "@talvy/core";
import {
  entityResourceUri,
  MCP_APP_MIME_TYPE,
  renderMcpAppHtml,
} from "./app-resource.js";

export interface TalvyMcpServerConfig<TCtx extends TalvyContext = TalvyContext> {
  readonly name: string;
  readonly version: string;
  readonly runtime: TalvyRuntime<TCtx>;
  readonly resolveContext: () => Promise<TCtx> | TCtx;
  readonly appEndpoint?: string;
  /** Your page where a person approves an irreversible action. The agent gets the link, so it can pass it on. */
  readonly approvalUrl?: (confirmationId: string) => string;
}

function toToolResult(
  output: ToolCallOutput,
  approvalUrl: ((confirmationId: string) => string) | undefined,
): Pick<CallToolResult, "content" | "structuredContent"> {
  const link =
    approvalUrl !== undefined && "status" in output && output.status === "awaiting_human_confirmation"
      ? { approvalUrl: approvalUrl(output.confirmation.confirmationId) }
      : {};
  const structuredContent = { ...output, ...link };
  return {
    content: [{ type: "text", text: JSON.stringify(omitCard(structuredContent)) }],
    structuredContent,
  };
}

function toToolErrorResult(error: unknown): CallToolResult {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify(toPublicError(error).toPublicJson()),
      },
    ],
  };
}

/** Clients such as ChatGPT ask the person before they run a tool, unless it says that it only reads. */
function describeEffects<TCtx extends TalvyContext>(
  runtime: TalvyRuntime<TCtx>,
  { entity, kind }: TalvyToolDescriptor,
): ToolAnnotations {
  switch (kind) {
    case "select":
    case "expand":
      return { readOnlyHint: true, openWorldHint: false };
    case "commit":
    case "apply_selection": {
      const actions = Object.values(runtime.getEntity(entity)?.actions ?? {});
      return { readOnlyHint: false, destructiveHint: actions.some((action) => action.risk === "irreversible") };
    }
    default: {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }
}

export function createTalvyMcpServer<TCtx extends TalvyContext = TalvyContext>(
  config: TalvyMcpServerConfig<TCtx>,
): McpServer {
  const server = new McpServer({
    name: config.name,
    version: config.version,
  });

  for (const entity of config.runtime.entities.values()) {
    const uri = entityResourceUri(entity.name);
    const description =
      entity.description !== undefined
        ? `${entity.description} interactive UI`
        : `Interactive UI card for "${entity.name}"`;

    server.registerResource(
      `talvy_entity_${entity.name}`,
      uri,
      {
        title: entity.name,
        description,
        mimeType: MCP_APP_MIME_TYPE,
      },
      () => ({
        contents: [
          {
            uri,
            mimeType: MCP_APP_MIME_TYPE,
            text: renderMcpAppHtml({
              entityName: entity.name,
              ...(config.appEndpoint !== undefined
                ? { endpoint: config.appEndpoint }
                : {}),
            }),
          },
        ],
      }),
    );
  }

  for (const descriptor of config.runtime.getToolDescriptors()) {
    const resourceUri = entityResourceUri(descriptor.entity);
    const toolMeta: Record<string, unknown> = {
      ui: {
        resourceUri,
      },
    };

    server.registerTool(
      descriptor.name,
      {
        description: descriptor.description,
        // The schema itself, not its shape. From a shape the SDK builds a schema that silently drops unknown arguments.
        inputSchema: descriptor.inputSchema,
        annotations: describeEffects(config.runtime, descriptor),
        _meta: toolMeta,
      },
      async (args): Promise<CallToolResult> => {
        try {
          const ctx = await config.resolveContext();
          const result = await config.runtime.callTool(
            ctx,
            descriptor.name,
            args,
          );
          return { ...toToolResult(result, config.approvalUrl), _meta: toolMeta };
        } catch (error) {
          return toToolErrorResult(error);
        }
      },
    );
  }

  return server;
}
