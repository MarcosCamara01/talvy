import { z } from "zod";
import { talvyDiscoveryActionSchema, type TalvyDiscoveryAction } from "./types.js";

export { talvyDiscoveryActionSchema, type TalvyDiscoveryAction };

export const talvyDiscoveryEndpointsSchema = z
  .strictObject({
    rpc: z.string().min(1).exactOptional(),
    index: z.string().min(1).exactOptional(),
    llms: z.string().min(1).exactOptional(),
    mcp: z.string().min(1).exactOptional(),
    manifest: z.string().min(1).exactOptional(),
  })
  .refine((e) => e.rpc !== undefined || e.index !== undefined, {
    message: 'Discovery endpoints must include "rpc" or "index"',
  });

export const talvyDiscoveryCapabilitiesSchema = z.strictObject({
  zeroInferenceUi: z.boolean(),
  twoTierConfirmation: z.boolean(),
  lazyRelations: z.boolean(),
  webMcp: z.boolean(),
  mcp: z.boolean(),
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
  transport: z.enum(["rpc", "static", "client"]).exactOptional(),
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
export type TalvyDiscoveryEntity = z.infer<typeof talvyDiscoveryEntitySchema>;
export type TalvyDiscoveryManifest = z.infer<typeof talvyDiscoveryManifestSchema>;
