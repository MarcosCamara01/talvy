import {
  actionExecutionResultSchema,
  cardDescriptorSchema,
  entityIdSchema,
} from "@talvy/core/client";
import { z } from "zod";

export {
  talvyDiscoveryActionSchema,
  talvyDiscoveryCapabilitiesSchema,
  talvyDiscoveryEndpointsSchema,
  talvyDiscoveryEntitySchema,
  talvyDiscoveryManifestSchema,
  type TalvyDiscoveryAction,
  type TalvyDiscoveryCapabilities,
  type TalvyDiscoveryEndpoints,
  type TalvyDiscoveryEntity,
  type TalvyDiscoveryManifest,
} from "@talvy/core/client";

export const TALVY_SOURCE_HEADER = "x-talvy-source" as const;
export const TALVY_WEBMCP_SOURCE = "webmcp" as const;

export const TALVY_ROUTES = {
  query: "query",
  expand: "expand",
  action: "action",
  confirm: "confirm",
  state: "state",
} as const;

export type TalvyRouteName = keyof typeof TALVY_ROUTES;
export type TalvyRoutePath = (typeof TALVY_ROUTES)[TalvyRouteName];

export const talvyQueryRequestSchema = z.strictObject({
  entity: z.string().min(1),
  /** Filters plus the reserved options `orderBy`, `limit`, `offset` and `aggregate`. The server validates them. */
  params: z.record(z.string(), z.unknown()).exactOptional(),
});

export const talvyExpandRequestSchema = z.strictObject({
  entity: z.string().min(1),
  ids: z.array(entityIdSchema).min(1).exactOptional(),
  ref: z.string().min(1).exactOptional(),
  relations: z.array(z.string().min(1)).min(1),
  limitPerParent: z.number().int().min(1).max(100).exactOptional(),
});

export const talvyActionRequestSchema = z.strictObject({
  entity: z.string().min(1),
  action: z.string().min(1),
  ids: z.array(entityIdSchema).min(1).exactOptional(),
  ref: z.string().min(1).exactOptional(),
  params: z.record(z.string(), z.unknown()).exactOptional(),
});

export const talvyConfirmRequestSchema = z.strictObject({
  confirmationId: z.string().min(1),
});

export const talvyQueryResponseSchema = z.strictObject({
  card: cardDescriptorSchema,
  sqlQueries: z.number().int().nonnegative(),
  state: z.record(z.string(), z.unknown()).exactOptional(),
});

export const talvyExpandItemSchema = z.strictObject({
  id: entityIdSchema,
  data: z.record(z.string(), z.unknown()),
});

export const talvyTruncationInfoSchema = z.strictObject({
  shownIds: z.number().int().nonnegative(),
  totalIds: z.number().int().nonnegative(),
  hint: z.string(),
});

export const talvyExpandResponseSchema = z.strictObject({
  entity: z.string().min(1),
  relations: z.array(z.string().min(1)),
  items: z.array(talvyExpandItemSchema),
  sqlQueries: z.number().int().nonnegative(),
  truncated: talvyTruncationInfoSchema.exactOptional(),
  card: cardDescriptorSchema.exactOptional(),
  state: z.record(z.string(), z.unknown()).exactOptional(),
});

export const talvyActionResponseSchema = z.strictObject({
  result: actionExecutionResultSchema,
  card: cardDescriptorSchema.exactOptional(),
  sqlQueries: z.number().int().nonnegative().exactOptional(),
  state: z.record(z.string(), z.unknown()).exactOptional(),
});

export const talvyStateResponseSchema = z.strictObject({
  state: z.record(z.string(), z.unknown()),
  ledger: z.record(z.string(), z.unknown()).nullable().exactOptional(),
});

export const talvyErrorEnvelopeSchema = z.strictObject({
  error: z.strictObject({
    code: z.string().min(1),
    message: z.string(),
    hint: z.string().exactOptional(),
  }),
});

export type TalvyQueryRequest = z.infer<typeof talvyQueryRequestSchema>;
export type TalvyExpandRequest = z.infer<typeof talvyExpandRequestSchema>;
export type TalvyActionRequest = z.infer<typeof talvyActionRequestSchema>;
export type TalvyConfirmRequest = z.infer<typeof talvyConfirmRequestSchema>;
export type TalvyQueryResponse = z.infer<typeof talvyQueryResponseSchema>;
export type TalvyExpandItem = z.infer<typeof talvyExpandItemSchema>;
export type TalvyExpandResponse = z.infer<typeof talvyExpandResponseSchema>;
export type TalvyActionResponse = z.infer<typeof talvyActionResponseSchema>;
export type TalvyStateResponse = z.infer<typeof talvyStateResponseSchema>;
export type TalvyErrorEnvelope = z.infer<typeof talvyErrorEnvelopeSchema>;
