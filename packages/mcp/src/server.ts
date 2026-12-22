import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  isTalvyError,
  TalvyError,
  type TalvyContext,
  type TalvyRuntime,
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
}

function toCompactModelJson(output: ToolCallOutput): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(output)) {
    // Strip UI-only card payloads from model text so maxResponseTokens bounds MCP model context.
    if (key === "_talvyCard" || key === "card") {
      continue;
    }
    out[key] = value;
  }
  return out;
}

function toStructuredContent(output: ToolCallOutput): Record<string, unknown> {
  return Object.fromEntries(Object.entries(output));
}

function toToolErrorResult(error: unknown): CallToolResult {
  const publicError = isTalvyError(error)
    ? error.toPublicJson()
    : new TalvyError("INTERNAL_ERROR", "Internal server error").toPublicJson();

  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify(publicError),
      },
    ],
  };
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
        inputSchema: descriptor.inputSchema.shape,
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
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(toCompactModelJson(result)),
              },
            ],
            structuredContent: toStructuredContent(result),
            _meta: toolMeta,
          };
        } catch (error) {
          return toToolErrorResult(error);
        }
      },
    );
  }

  return server;
}
