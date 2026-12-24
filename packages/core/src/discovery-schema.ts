import { z } from "zod";
import { actionRiskSchema } from "./types.js";

export const talvyDiscoveryEndpointsSchema = z.strictObject({
  rpc: z.string().min(1),
  mcp: z.string().min(1).exactOptional(),
  manifest: z.string().min(1).exactOptional(),
});

export const talvyDiscoveryCapabilitiesSchema = z.strictObject({
  zeroInferenceUi: z.boolean(),
  twoTierConfirmation: z.boolean(),
  lazyRelations: z.boolean(),
  webMcp: z.boolean(),
  mcp: z.boolean(),
});

export const talvyDiscoveryActionSchema = z.strictObject({
  name: z.string().min(1),
  description: z.string().exactOptional(),
  risk: actionRiskSchema,
  paramsSchema: z.record(z.string(), z.unknown()),
});

export const talvyDiscoveryEntitySchema = z.strictObject({
  name: z.string().min(1),
  description: z.string().exactOptional(),
  key: z.string().min(1),
  exposedFields: z.array(z.string().min(1)),
  filters: z.array(z.string().min(1)),
  orderBy: z.array(z.string().min(1)),
  aggregates: z.array(z.string().min(1)),
  lazyRelations: z.array(z.string().min(1)),
  actions: z.array(talvyDiscoveryActionSchema),
  views: z.array(z.string().min(1)).exactOptional(),
});

export const talvyDiscoveryManifestSchema = z.strictObject({
  schemaVersion: z.literal("1.0"),
  name: z.string().min(1),
  description: z.string().exactOptional(),
  endpoints: talvyDiscoveryEndpointsSchema,
  capabilities: talvyDiscoveryCapabilitiesSchema,
  entities: z.array(talvyDiscoveryEntitySchema),
  /** Actions that belong to no entity. Absent when the app has none. */
  actions: z.array(talvyDiscoveryActionSchema).exactOptional(),
});

export type TalvyDiscoveryEndpoints = z.infer<typeof talvyDiscoveryEndpointsSchema>;
export type TalvyDiscoveryCapabilities = z.infer<typeof talvyDiscoveryCapabilitiesSchema>;
export type TalvyDiscoveryAction = z.infer<typeof talvyDiscoveryActionSchema>;
export type TalvyDiscoveryEntity = z.infer<typeof talvyDiscoveryEntitySchema>;
export type TalvyDiscoveryManifest = z.infer<typeof talvyDiscoveryManifestSchema>;
