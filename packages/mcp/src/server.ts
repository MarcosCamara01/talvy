import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  ErrorCode,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
  type CallToolResult,
  type Tool,
  type ToolAnnotations,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  STANDALONE_ENTITY,
  TalvyError,
  describeIssues,
  extractCard,
  omitCard,
  strictArguments,
  toPublicError,
  type TalvyContext,
  type TalvyRuntime,
  type TalvyToolDescriptor,
  type ToolCallOutput,
} from "@talvy/core";
import { hasSession } from "@talvy/core/http";
import {
  entityResourceUri,
  MCP_APP_MIME_TYPE,
  renderMcpAppHtml,
} from "./app-resource.js";

export const MCP_APPS_EXTENSION_ID = "io.modelcontextprotocol/ui" as const;

/** Tells an agent what became of an action that waited for a person. Only servers with irreversible actions have it. */
export const TALVY_CHECK_TOOL = "talvy_check" as const;

const checkInputSchema = strictArguments({ confirmationId: z.string().min(1) });

export type McpAppsMode = "auto" | "always" | "never";

export interface TalvyMcpServerConfig<TCtx extends TalvyContext = TalvyContext> {
  readonly name: string;
  readonly version: string;
  readonly runtime: TalvyRuntime<TCtx>;
  readonly resolveContext: () => Promise<TCtx | null> | TCtx | null;
  readonly appEndpoint?: string;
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

const mcpInputSchemaValidator = z.looseObject({
  type: z.literal("object"),
  properties: z
    .record(z.string(), z.custom<object>((value) => typeof value === "object" && value !== null))
    .exactOptional(),
  required: z.array(z.string()).exactOptional(),
});

function toMcpInputSchema(schema: z.ZodObject<z.ZodRawShape>): Tool["inputSchema"] {
  return mcpInputSchemaValidator.parse(z.toJSONSchema(schema, { target: "draft-7", io: "input" }));
}

interface AuthorizedToolScope {
  readonly readableEntityNames: readonly string[];
  readonly readableEntitySet: ReadonlySet<string>;
  readonly descriptors: readonly TalvyToolDescriptor[];
  readonly hasIrreversibleAction: boolean;
}

async function resolveAuthorizedToolScope<TCtx extends TalvyContext>(
  runtime: TalvyRuntime<TCtx>,
  ctx: TCtx | null,
): Promise<AuthorizedToolScope> {
  const authenticated = hasSession(ctx);
  const publicOnly = !authenticated;
  const readableEntityNames: string[] = [];
  for (const entity of runtime.entities.values()) {
    if (!authenticated) {
      if (entity.access === "public" && entity.authorizeRead === undefined) {
        readableEntityNames.push(entity.name);
      }
      continue;
    }
    if (entity.authorizeRead === undefined) {
      readableEntityNames.push(entity.name);
      continue;
    }
    try {
      if ((await entity.authorizeRead(ctx)) === true) {
        readableEntityNames.push(entity.name);
      }
    } catch {
      // Fail closed when authorizeRead throws.
    }
  }
  const readableEntitySet = new Set(readableEntityNames);
  const descriptorEntityNames = [...readableEntityNames];
  const descriptorEntitySet = new Set(descriptorEntityNames);
  // Evaluate unregistered many-to-many targets so relation filtering honors target.authorizeRead and public access.
  for (const entityName of readableEntityNames) {
    const entity = runtime.getEntity(entityName);
    if (entity === undefined) {
      continue;
    }
    for (const rel of Object.values(entity.relationMeta)) {
      if (
        rel.manyToMany !== true ||
        rel.targetEntity === undefined ||
        runtime.entities.has(rel.targetEntity) ||
        descriptorEntitySet.has(rel.targetEntity)
      ) {
        continue;
      }
      if (!authenticated) {
        if (
          rel.access === "public" &&
          rel.targetAccess === "public" &&
          rel.targetAuthorizeRead === undefined
        ) {
          descriptorEntitySet.add(rel.targetEntity);
          descriptorEntityNames.push(rel.targetEntity);
        }
        continue;
      }
      if (rel.targetAuthorizeRead === undefined) {
        descriptorEntitySet.add(rel.targetEntity);
        descriptorEntityNames.push(rel.targetEntity);
        continue;
      }
      try {
        if ((await rel.targetAuthorizeRead(ctx)) === true) {
          descriptorEntitySet.add(rel.targetEntity);
          descriptorEntityNames.push(rel.targetEntity);
        }
      } catch {
        // Fail closed when target authorizeRead throws.
      }
    }
  }
  const hasVisibleStandalone = [...runtime.actions.values()].some(
    (action) => authenticated || action.access === "public",
  );
  const descriptorEntities = hasVisibleStandalone
    ? [...descriptorEntityNames, STANDALONE_ENTITY]
    : descriptorEntityNames;
  const descriptors = runtime.getToolDescriptors({
    entities: descriptorEntities,
    ...(publicOnly ? { publicOnly: true } : {}),
  });

  let hasIrreversibleAction = false;
  if (authenticated) {
    for (const entityName of readableEntityNames) {
      const entity = runtime.getEntity(entityName);
      if (
        entity !== undefined &&
        Object.values(entity.actions).some((action) => action.risk === "irreversible")
      ) {
        hasIrreversibleAction = true;
        break;
      }
    }
    if (!hasIrreversibleAction) {
      for (const action of runtime.actions.values()) {
        if (action.risk === "irreversible") {
          hasIrreversibleAction = true;
          break;
        }
      }
    }
  }

  return {
    readableEntityNames,
    readableEntitySet,
    descriptors,
    hasIrreversibleAction,
  };
}

/** Clients such as ChatGPT ask the person before they run a tool, unless it says that it only reads. */
function describeEffects<TCtx extends TalvyContext>(
  runtime: TalvyRuntime<TCtx>,
  { entity, kind }: TalvyToolDescriptor,
  readableEntitySet?: ReadonlySet<string>,
  publicOnly = false,
): ToolAnnotations {
  switch (kind) {
    case "query":
    case "describe":
    case "select":
      return { readOnlyHint: true, openWorldHint: false };
    case "act": {
      if (publicOnly) {
        return { readOnlyHint: false, destructiveHint: false };
      }
      const isGlobal = entity === "*";
      const actions = [...runtime.entities.values()]
        .filter(({ name }) =>
          isGlobal
            ? readableEntitySet === undefined || readableEntitySet.has(name)
            : name === entity,
        )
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
  const approvalUrl = config.approvalUrl;
  const mcpAppsMode: McpAppsMode = config.mcpApps ?? "auto";
  const server = new McpServer(
    {
      name: config.name,
      version: config.version,
    },
    {
      capabilities: {
        tools: { listChanged: true },
      },
    },
  );

  const shouldIncludeUiCard = (ctx: TCtx | null): boolean => {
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
    const remembered = hasSession(ctx) ? config.resolveMcpAppsSupport?.(ctx) : undefined;
    return remembered ?? true;
  };

  // The SDK's registerResource resolves dot segments before dispatch. Match the original wire URI instead.
  if (config.runtime.entities.size > 0) {
    async function readableEntities(requestedUri?: string) {
      try {
        const ctx = await config.resolveContext();
        const authenticated = hasSession(ctx);
        const visible = [];
        for (const entity of config.runtime.entities.values()) {
          if (requestedUri !== undefined && requestedUri !== entityResourceUri(entity.name)) continue;
          if (!authenticated) {
            if (entity.access === "public" && entity.authorizeRead === undefined) visible.push(entity);
            continue;
          }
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
        // Validate against the caller's authorized descriptor inside the handler so validation errors cannot leak restricted entity schemas.
        inputSchema: z.looseObject({}),
        annotations: describeEffects(config.runtime, descriptor),
        ...(isEntityScoped ? { _meta: staticToolMeta } : {}),
      },
      async (args): Promise<CallToolResult> => {
        try {
          const ctx = await config.resolveContext();
          const scope = await resolveAuthorizedToolScope(config.runtime, ctx);
          const authorizedDescriptor = scope.descriptors.find((item) => item.name === descriptor.name);
          if (authorizedDescriptor === undefined) {
            throw hasSession(ctx)
              ? new TalvyError("FORBIDDEN", "Not authorized to access this tool")
              : new TalvyError("UNAUTHORIZED", "Authentication required");
          }

          const authorizedParse = authorizedDescriptor.inputSchema.safeParse(args);
          if (!authorizedParse.success) {
            if (
              !hasSession(ctx) &&
              authorizedParse.error.issues.some(
                (issue) =>
                  issue.path[0] === "entity" ||
                  issue.path[0] === "entities" ||
                  (descriptor.kind === "act" && issue.path[0] === "action"),
              )
            ) {
              throw new TalvyError("UNAUTHORIZED", "Authentication required");
            }
            throw new TalvyError("INVALID_INPUT", describeIssues(authorizedParse.error));
          }
          const validatedArgs = authorizedParse.data;

          if (descriptor.kind === "describe") {
            const requested = validatedArgs["entities"];
            if (Array.isArray(requested)) {
              const denied = requested.find(
                (name): name is string => typeof name === "string" && !scope.readableEntitySet.has(name),
              );
              if (denied !== undefined) {
                throw hasSession(ctx)
                  ? new TalvyError("FORBIDDEN", `Not authorized to read entity "${denied}"`)
                  : new TalvyError("UNAUTHORIZED", "Authentication required");
              }
            }
          }

          const result = await config.runtime.callTool(
            ctx,
            descriptor.name,
            validatedArgs,
          );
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
        // Validate inside the handler after authentication so anonymous probes cannot distinguish talvy_check via schema errors.
        inputSchema: z.looseObject({}),
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      async (args): Promise<CallToolResult> => {
        try {
          const ctx = await config.resolveContext();
          if (!hasSession(ctx)) {
            throw new TalvyError("UNAUTHORIZED", "Authentication required");
          }
          const parsed = checkInputSchema.safeParse(args);
          if (!parsed.success) {
            throw new TalvyError("INVALID_INPUT", describeIssues(parsed.error));
          }
          const report = toRecordPayload(
            await config.runtime.checkApproval(ctx, parsed.data.confirmationId),
          );
          return { content: [{ type: "text", text: JSON.stringify(report) }], structuredContent: report };
        } catch (error) {
          return toToolErrorResult(error);
        }
      },
    );
  }

  // Filter tools/list per caller via authorizeRead(ctx) / public access so restricted entity metadata never leaks.
  server.server.setRequestHandler(ListToolsRequestSchema, async () => {
    let ctx: TCtx | null;
    try {
      ctx = await config.resolveContext();
    } catch (error) {
      throw new McpError(ErrorCode.InternalError, toPublicError(error).message);
    }

    const publicOnly = !hasSession(ctx);
    const scope = await resolveAuthorizedToolScope(config.runtime, ctx);
    const tools: Tool[] = scope.descriptors.map((descriptor) => {
      const isEntityScoped = config.runtime.getEntity(descriptor.entity) !== undefined;
      return {
        name: descriptor.name,
        description: descriptor.description,
        inputSchema: toMcpInputSchema(descriptor.inputSchema),
        annotations: describeEffects(config.runtime, descriptor, scope.readableEntitySet, publicOnly),
        ...(isEntityScoped ? { _meta: { ui: { resourceUri: entityResourceUri(descriptor.entity) } } } : {}),
      };
    });

    if (scope.hasIrreversibleAction) {
      tools.push({
        name: TALVY_CHECK_TOOL,
        description: "Tell what became of a [confirm] action, by its confirmationId. It never approves anything.",
        inputSchema: toMcpInputSchema(checkInputSchema),
        annotations: { readOnlyHint: true, openWorldHint: false },
      });
    }

    return { tools };
  });

  return server;
}
