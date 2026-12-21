import {
  actionExecutionResultSchema,
  cardDescriptorSchema,
  entityIdSchema,
} from "@talvy/core/client";
import { z } from "zod";

export const TALVY_ROUTES = {
  query: "query",
  action: "action",
  confirm: "confirm",
  state: "state",
} as const;

export type TalvyRouteName = keyof typeof TALVY_ROUTES;
export type TalvyRoutePath = (typeof TALVY_ROUTES)[TalvyRouteName];

export const talvyQueryRequestSchema = z.strictObject({
  entity: z.string().min(1),
  params: z.record(z.string(), z.unknown()).exactOptional(),
});

export const talvyActionRequestSchema = z.strictObject({
  entity: z.string().min(1),
  action: z.string().min(1),
  ids: z.array(entityIdSchema).min(1).exactOptional(),
  ref: z.string().min(1).exactOptional(),
  params: z.record(z.string(), z.unknown()).exactOptional(),
  confirmed: z.boolean().exactOptional(),
});

export const talvyConfirmRequestSchema = z.strictObject({
  confirmationId: z.string().min(1),
});

export const talvyQueryResponseSchema = z.strictObject({
  card: cardDescriptorSchema,
  sqlQueries: z.number().int().nonnegative(),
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
  }),
});

export type TalvyQueryRequest = z.infer<typeof talvyQueryRequestSchema>;
export type TalvyActionRequest = z.infer<typeof talvyActionRequestSchema>;
export type TalvyConfirmRequest = z.infer<typeof talvyConfirmRequestSchema>;
export type TalvyQueryResponse = z.infer<typeof talvyQueryResponseSchema>;
export type TalvyActionResponse = z.infer<typeof talvyActionResponseSchema>;
export type TalvyStateResponse = z.infer<typeof talvyStateResponseSchema>;
export type TalvyErrorEnvelope = z.infer<typeof talvyErrorEnvelopeSchema>;
