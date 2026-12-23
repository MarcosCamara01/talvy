import { z } from "zod";
import {
  talvyDiscoveryManifestSchema,
  type TalvyDiscoveryAction,
  type TalvyDiscoveryCapabilities,
  type TalvyDiscoveryEndpoints,
  type TalvyDiscoveryEntity,
  type TalvyDiscoveryManifest,
} from "./discovery-schema.js";
import type { RuntimeAction, TalvyRuntime } from "./runtime.js";
import type { TalvyContext } from "./types.js";

export interface CreateDiscoveryManifestOptions<
  TCtx extends TalvyContext = TalvyContext,
> {
  readonly name: string;
  readonly description?: string;
  readonly endpoints?: Partial<TalvyDiscoveryEndpoints>;
  readonly capabilities?: Partial<TalvyDiscoveryCapabilities>;
  readonly viewsByEntity?: Readonly<Record<string, readonly string[]>>;
  readonly includeAction?: (
    entityName: string,
    actionName: string,
    action: RuntimeAction<TCtx>,
  ) => boolean;
}

export function createDiscoveryManifest<TCtx extends TalvyContext>(
  runtime: TalvyRuntime<TCtx>,
  options: CreateDiscoveryManifestOptions<TCtx>,
): TalvyDiscoveryManifest {
  const entities: TalvyDiscoveryEntity[] = [];
  let hasLazyRelations = false;
  let hasIrreversibleAction = false;

  // Resolve tool descriptors to ensure manifest entities align with public runtime contracts.
  const descriptors = runtime.getToolDescriptors();
  const entitiesWithTools = new Set(descriptors.map((descriptor) => descriptor.entity));
  const hasGlobalTools = entitiesWithTools.has("*");

  for (const entity of runtime.entities.values()) {
    if (!hasGlobalTools && !entitiesWithTools.has(entity.name)) {
      continue;
    }

    const lazyRelations = [...entity.lazyRelationNames];
    if (lazyRelations.length > 0) {
      hasLazyRelations = true;
    }

    const actions: TalvyDiscoveryAction[] = [];
    for (const actionName of entity.actionNames) {
      const action = entity.actions[actionName];
      if (action === undefined) {
        continue;
      }
      if (!action.discoverable) {
        continue;
      }
      if (
        options.includeAction !== undefined &&
        !options.includeAction(entity.name, actionName, action)
      ) {
        continue;
      }
      if (action.risk === "irreversible") {
        hasIrreversibleAction = true;
      }
      actions.push({
        name: actionName,
        ...(action.description !== undefined ? { description: action.description } : {}),
        risk: action.risk,
        paramsSchema: z.toJSONSchema(action.paramSchema),
      });
    }

    const views =
      options.viewsByEntity !== undefined &&
      Object.prototype.hasOwnProperty.call(options.viewsByEntity, entity.name)
        ? options.viewsByEntity[entity.name]
        : undefined;

    entities.push({
      name: entity.name,
      ...(entity.description !== undefined ? { description: entity.description } : {}),
      key: entity.key,
      exposedFields: entity.fieldList.map((field) => field.path),
      filters: Object.keys(entity.filterRules),
      orderBy: entity.fieldList.flatMap((field) => [
        `${field.path}:asc`,
        `${field.path}:desc`,
      ]),
      aggregates: [...entity.aggregateNames],
      lazyRelations,
      actions,
      ...(views !== undefined && views.length > 0 ? { views: [...views] } : {}),
    });
  }

  const rpcEndpoint = options.endpoints?.rpc ?? "/api/talvy";
  const mcpEndpoint = options.endpoints?.mcp;
  const manifestEndpoint = options.endpoints?.manifest ?? "/.well-known/talvy.json";

  const candidate: TalvyDiscoveryManifest = {
    schemaVersion: "1.0",
    name: options.name,
    ...(options.description !== undefined ? { description: options.description } : {}),
    endpoints: {
      rpc: rpcEndpoint,
      ...(mcpEndpoint !== undefined ? { mcp: mcpEndpoint } : {}),
      manifest: manifestEndpoint,
    },
    capabilities: {
      zeroInferenceUi: options.capabilities?.zeroInferenceUi ?? true,
      twoTierConfirmation:
        options.capabilities?.twoTierConfirmation ?? hasIrreversibleAction,
      lazyRelations: options.capabilities?.lazyRelations ?? hasLazyRelations,
      webMcp: options.capabilities?.webMcp ?? true,
      mcp: options.capabilities?.mcp ?? mcpEndpoint !== undefined,
    },
    entities,
  };

  return talvyDiscoveryManifestSchema.parse(candidate);
}
