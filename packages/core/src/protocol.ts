import { z } from "zod";
import {
  STANDALONE_ENTITY,
  actionExecutionResultSchema,
  cardDescriptorSchema,
  entityIdSchema,
  requestIdsSchema,
  requestNamesSchema,
} from "./types.js";

/** Marks a request that WebMCP made, so the server records an agent and not a person. */
export const TALVY_SOURCE_HEADER = "x-talvy-source" as const;
export const TALVY_WEBMCP_SOURCE = "webmcp" as const;

export const TALVY_ROUTES = {
  query: "query",
  expand: "expand",
  action: "action",
  confirm: "confirm",
  confirmations: "confirmations",
  state: "state",
  uiState: "ui-state",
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
  ids: requestIdsSchema.exactOptional(),
  ref: z.string().min(1).exactOptional(),
  relations: requestNamesSchema,
  limitPerParent: z.number().int().min(1).max(100).exactOptional(),
});

/** Body of `POST /action`. Without `entity` it runs a standalone action, which takes only `params`. */
export const talvyActionRequestSchema = z.strictObject({
  entity: z.string().min(1).default(STANDALONE_ENTITY),
  action: z.string().min(1),
  ids: requestIdsSchema.exactOptional(),
  ref: z.string().min(1).exactOptional(),
  where: z.record(z.string(), z.unknown()).exactOptional(),
  expect: z.literal("unique").exactOptional(),
  params: z.record(z.string(), z.unknown()).exactOptional(),
});

export const talvyConfirmRequestSchema = z.strictObject({
  confirmationId: z.string().min(1),
});

/** Body of `POST /ui-state`. It stores `value`, any JSON, under `key`. Without `value` it deletes the key. */
export const talvyUiStateRequestSchema = z.strictObject({
  key: z.string().min(1),
  value: z.unknown().exactOptional(),
});

/**
 * Card rows are the entity's exposed fields. A row may also carry `_actions`, the names of the actions that apply
 * to it. See `ROW_ACTIONS_KEY`, and read the field with `isActionAvailable`.
 */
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
  approvalUrl: z.string().min(1).exactOptional(),
  card: cardDescriptorSchema.exactOptional(),
  sqlQueries: z.number().int().nonnegative().exactOptional(),
  state: z.record(z.string(), z.unknown()).exactOptional(),
});

export const talvyStateResponseSchema = z.strictObject({
  state: z.record(z.string(), z.unknown()),
  ledger: z.record(z.string(), z.unknown()).nullable().exactOptional(),
});

/** Answer to `GET /ui-state` and `POST /ui-state`: every key of the session, after the write if there was one. */
export const talvyUiStateResponseSchema = z.strictObject({
  uiState: z.record(z.string(), z.unknown()),
});

const publicErrorSchema = z.strictObject({
  code: z.string().min(1),
  message: z.string(),
  hint: z.string().exactOptional(),
});

export const talvyErrorEnvelopeSchema = z.strictObject({
  error: z.union([
    publicErrorSchema,
    publicErrorSchema.extend({
      code: z.literal("INTERNAL_ERROR"),
      committed: z.literal(true),
      receiptId: z.string().min(1),
    }),
  ]),
});

export type TalvyQueryRequest = z.infer<typeof talvyQueryRequestSchema>;
export type TalvyExpandRequest = z.infer<typeof talvyExpandRequestSchema>;
export type TalvyActionRequest = z.infer<typeof talvyActionRequestSchema>;
export type TalvyConfirmRequest = z.infer<typeof talvyConfirmRequestSchema>;
export type TalvyUiStateRequest = z.infer<typeof talvyUiStateRequestSchema>;
export type TalvyQueryResponse = z.infer<typeof talvyQueryResponseSchema>;
export type TalvyExpandItem = z.infer<typeof talvyExpandItemSchema>;
export type TalvyExpandResponse = z.infer<typeof talvyExpandResponseSchema>;
export type TalvyActionResponse = z.infer<typeof talvyActionResponseSchema>;
export type TalvyStateResponse = z.infer<typeof talvyStateResponseSchema>;
export type TalvyUiStateResponse = z.infer<typeof talvyUiStateResponseSchema>;
export type TalvyErrorEnvelope = z.infer<typeof talvyErrorEnvelopeSchema>;
