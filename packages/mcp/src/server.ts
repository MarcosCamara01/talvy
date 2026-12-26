import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  ErrorCode,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  McpError,
  ReadResourceRequestSchema,
  type CallToolResult,
  type ToolAnnotations,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  STANDALONE_ENTITY,
  extractCard,
  omitCard,
  strictArguments,
  toPublicError,
  toSerializableResult,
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

export const MCP_APPS_EXTENSION_ID = "io.modelcontextprotocol/ui" as const;

/** Tells an agent what became of an action that waited for a person. Only servers with irreversible actions have it. */
export const TALVY_CHECK_TOOL = "talvy_check" as const;

const checkInputSchema = strictArguments({ confirmationId: z.string().min(1) });
const elicitationDecisionSchema = z.strictObject({ approve: z.boolean() });

export type McpAppsMode = "auto" | "always" | "never";

export interface TalvyMcpServerConfig<TCtx extends TalvyContext = TalvyContext> {
  readonly name: string;
  readonly version: string;
  readonly runtime: TalvyRuntime<TCtx>;
  readonly resolveContext: () => Promise<TCtx> | TCtx;
  readonly appEndpoint?: string;
  /** Enable forms only for clients trusted to present the decision to a person. */
  readonly elicitation?: boolean;
  /** Your page where a person approves an irreversible action. The agent gets the link, so it can pass it on. */
  readonly approvalUrl?: (confirmationId: string) => string;
  /**
   * Controls whether UI cards are attached under `CallToolResult._meta.talvyCard`.
   * - `"auto"` (default): includes `_meta.talvyCard` only when the client declared MCP Apps UI support during
   *   `initialize`, or when client capabilities are unknown (e.g. a stateless worker that did not handle `initialize`).
   * - `"always"`: always includes `_meta.talvyCard` (still omitted from `content` and `structuredContent`).
   * - `"never"`: never includes `_meta.talvyCard`.
   */
  readonly mcpApps?: McpAppsMode;
  /** Optional session lookup for stateless transports to pass capabilities observed during an earlier `initialize`. */
  readonly resolveMcpAppsSupport?: (ctx: TCtx) => boolean | undefined;
}

function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Checks whether an MCP client advertised MCP Apps UI support in its `initialize` capabilities. */
export function clientSupportsMcpApps(capabilities: unknown): boolean {
  if (!isPlainObject(capabilities)) {
    return false;
  }
  const extensions = capabilities["extensions"];
  if (isPlainObject(extensions) && extensions[MCP_APPS_EXTENSION_ID] !== undefined) {
    return true;
  }
  const experimental = capabilities["experimental"];
  if (isPlainObject(experimental) && experimental[MCP_APPS_EXTENSION_ID] !== undefined) {
    return true;
  }
  const ui = capabilities["ui"];
  return ui !== undefined && ui !== null && ui !== false;
}

function toRecordPayload(value: unknown): Record<string, unknown> {
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.entries(value));
  }
  return { value };
}

function toToolResult(
  output: ToolCallOutput,
  approvalUrl: ((confirmationId: string) => string) | undefined,
  includeUiCard: boolean,
  toolMeta: Readonly<Record<string, unknown>>,
): CallToolResult {
  const card = includeUiCard ? extractCard(output) : undefined;
  const approval =
    "status" in output && output.status === "awaiting_human_confirmation"
      ? {
          ...(approvalUrl !== undefined ? { approvalUrl: approvalUrl(output.confirmation.confirmationId) } : {}),
          next: `Once the person has answered, ${TALVY_CHECK_TOOL} tells what happened.`,
        }
      : {};
  const cleanPayload = { ...toRecordPayload(omitCard(output)), ...approval };
  const meta: Record<string, unknown> = {
    ...(includeUiCard ? toolMeta : {}),
    ...(card !== undefined ? { talvyCard: card } : {}),
  };
  return {
    content: [{ type: "text", text: JSON.stringify(cleanPayload) }],
    structuredContent: cleanPayload,
    ...(Object.keys(meta).length > 0 ? { _meta: meta } : {}),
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
    case "query":
    case "describe":
    case "select":
    case "expand":
      return { readOnlyHint: true, openWorldHint: false };
    case "act":
    case "commit":
    case "apply_selection": {
      const isGlobal = entity === "*";
      const actions = [...runtime.entities.values()]
        .filter(({ name }) => isGlobal || name === entity)
        .flatMap((item) => Object.values(item.actions));
      if (isGlobal || entity === STANDALONE_ENTITY) {
        actions.push(...runtime.actions.values());
      }
      const destructiveHint = actions.some((action) => action.risk === "irreversible");
      return { readOnlyHint: false, destructiveHint };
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
  const approvalUrl = config.approvalUrl ?? (config.elicitation
    ? (id: string) => "/approvals/" + encodeURIComponent(id)
    : undefined);
  const mcpAppsMode: McpAppsMode = config.mcpApps ?? "auto";
  const server = new McpServer({
    name: config.name,
    version: config.version,
  });

  const shouldIncludeUiCard = (ctx: TCtx): boolean => {
    if (mcpAppsMode === "always") {
      return true;
    }
    if (mcpAppsMode === "never") {
      return false;
    }
    const liveCaps = server.server.getClientCapabilities();
    if (liveCaps !== undefined) {
      return clientSupportsMcpApps(liveCaps);
    }
    const remembered = config.resolveMcpAppsSupport?.(ctx);
    return remembered ?? true;
  };

  // The SDK's registerResource resolves dot segments before dispatch. Match the original wire URI instead.
  if (config.runtime.entities.size > 0) {
    async function readableEntities(requestedUri?: string) {
      try {
        const ctx = await config.resolveContext();
        const visible = [];
        for (const entity of config.runtime.entities.values()) {
          if (requestedUri !== undefined && requestedUri !== entityResourceUri(entity.name)) continue;
          if (!entity.authorizeRead || (await entity.authorizeRead(ctx)) === true) visible.push(entity);
        }
        return visible;
      } catch (error) {
        throw new McpError(ErrorCode.InternalError, toPublicError(error).message);
      }
    }

    server.server.registerCapabilities({ resources: {} });
    server.server.setRequestHandler(ListResourceTemplatesRequestSchema, () => ({ resourceTemplates: [] }));
    server.server.setRequestHandler(ListResourcesRequestSchema, async () => ({
      resources: (await readableEntities()).map((entity) => ({
        uri: entityResourceUri(entity.name),
        name: `talvy_entity_${entity.name}`,
        title: entity.name,
        description: entity.description !== undefined
          ? `${entity.description} interactive UI`
          : `Interactive UI card for "${entity.name}"`,
        mimeType: MCP_APP_MIME_TYPE,
      })),
    }));
    server.server.setRequestHandler(ReadResourceRequestSchema, async ({ params: { uri } }) => {
      const [entity] = await readableEntities(uri);
      if (!entity) throw new McpError(ErrorCode.InvalidParams, "Resource not found");
      return {
        contents: [{
          uri,
          mimeType: MCP_APP_MIME_TYPE,
          text: renderMcpAppHtml({
            entityName: entity.name,
            ...(config.appEndpoint !== undefined ? { endpoint: config.appEndpoint } : {}),
          }),
        }],
      };
    });
  }

  for (const descriptor of config.runtime.getToolDescriptors()) {
    const isEntityScoped = config.runtime.getEntity(descriptor.entity) !== undefined;
    const staticToolMeta: Record<string, unknown> = isEntityScoped
      ? { ui: { resourceUri: entityResourceUri(descriptor.entity) } }
      : {};

    server.registerTool(
      descriptor.name,
      {
        description: descriptor.description,
        // The schema itself, not its shape. From a shape the SDK builds a schema that silently drops unknown arguments.
        inputSchema: descriptor.inputSchema,
        annotations: describeEffects(config.runtime, descriptor),
        ...(isEntityScoped ? { _meta: staticToolMeta } : {}),
      },
      async (args, { signal }): Promise<CallToolResult> => {
        try {
          const ctx = await config.resolveContext();
          const result = await config.runtime.callTool(
            ctx,
            descriptor.name,
            args,
          );
          if (config.elicitation && "status" in result && result.status === "awaiting_human_confirmation") {
            const capabilities = server.server.getClientCapabilities()?.elicitation;
            if (capabilities && ("form" in capabilities || !("url" in capabilities))) {
              const { confirmationId, summary, entity, action } = result.confirmation;
              const answer = await server.server.elicitInput({
                mode: "form",
                message: [entity + "." + action, summary].join("\n"),
                requestedSchema: {
                  type: "object",
                  properties: { approve: { type: "boolean", title: "Approve this action?", default: false } },
                  required: ["approve"],
                },
              }, { signal }).catch(() => undefined);
              if (signal.aborted) {
                return toToolResult(result, approvalUrl, false, {});
              }
              const decision = elicitationDecisionSchema.safeParse(answer?.content);
              if (answer?.action === "accept" && decision.data?.approve === true) {
                const approved = await config.runtime.confirmAction(ctx, confirmationId);
                return toToolResult(toSerializableResult(approved), approvalUrl, false, {});
              }
              if (answer?.action === "decline" || answer?.action === "cancel" ||
                  (answer?.action === "accept" && decision.data?.approve === false)) {
                const refused = await config.runtime.cancelConfirmation(ctx, confirmationId);
                return { content: [{ type: "text", text: JSON.stringify(refused) }], structuredContent: { ...refused } };
              }
            }
          }
          const includeUiCard = shouldIncludeUiCard(ctx);
          const card = includeUiCard ? extractCard(result) : undefined;
          const callMeta: Record<string, unknown> =
            includeUiCard && !isEntityScoped && card !== undefined
              ? { ui: { resourceUri: entityResourceUri(card.entity) } }
              : staticToolMeta;
          return toToolResult(
            result,
            approvalUrl,
            includeUiCard,
            callMeta,
          );
        } catch (error) {
          return toToolErrorResult(error);
        }
      },
    );
  }

  const actions = [
    ...[...config.runtime.entities.values()].flatMap((entity) => Object.values(entity.actions)),
    ...config.runtime.actions.values(),
  ];
  // In a chat, the ledger tells the model what the person approved. An MCP client never sees the ledger.
  if (actions.some((action) => action.risk === "irreversible")) {
    server.registerTool(
      TALVY_CHECK_TOOL,
      {
        description: "Tell what became of a [confirm] action, by its confirmationId. It never approves anything.",
        inputSchema: checkInputSchema,
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      async ({ confirmationId }): Promise<CallToolResult> => {
        try {
          const report = toRecordPayload(await config.runtime.checkApproval(await config.resolveContext(), confirmationId));
          return { content: [{ type: "text", text: JSON.stringify(report) }], structuredContent: report };
        } catch (error) {
          return toToolErrorResult(error);
        }
      },
    );
  }

  return server;
}
