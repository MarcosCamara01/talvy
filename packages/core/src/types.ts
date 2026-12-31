import { z } from "zod";

export type EntityId = string | number;

export const entityIdSchema = z.union([z.string(), z.number()]);

/** The ids of a request. An entity allows fewer. Without a limit, zod describes every bad element of a list of a million. */
export const requestIdsSchema = z.array(entityIdSchema).min(1).max(10_000);
/** The fields or relations of a request. */
export const requestNamesSchema = z.array(z.string().min(1)).min(1).max(1_000);

export interface SessionKey {
  readonly tenantId: string;
  readonly userId: string;
  readonly sessionId: string;
}

export const sessionKeySchema = z.strictObject({
  tenantId: z.string().min(1),
  userId: z.string().min(1),
  sessionId: z.string().min(1),
});

export interface TalvyContext extends SessionKey {
  readonly roles: readonly string[];
  readonly claims?: Readonly<Record<string, unknown>>;
}

export type ActionRisk = "reversible" | "irreversible";

export const actionRiskSchema = z.enum(["reversible", "irreversible"]);

export type ExecutionActor = "agent" | "human";

export const executionActorSchema = z.enum(["agent", "human"]);

export type FilterOperator = "eq" | "gt" | "gte" | "lt" | "lte" | "contains" | "in" | "isNull";

export const filterOperatorSchema = z.enum([
  "eq",
  "gt",
  "gte",
  "lt",
  "lte",
  "contains",
  "in",
  "isNull",
]);

export type FieldKind = "string" | "number" | "integer" | "boolean";

export const fieldKindSchema = z.enum(["string", "number", "integer", "boolean"]);

export type AggregateSpec =
  | { readonly kind: "count" }
  | { readonly kind: "sum" | "avg" | "min" | "max"; readonly field: string };

export const aggregateSpecSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("count"),
  }),
  z.strictObject({
    kind: z.literal("sum"),
    field: z.string().min(1),
  }),
  z.strictObject({
    kind: z.literal("avg"),
    field: z.string().min(1),
  }),
  z.strictObject({
    kind: z.literal("min"),
    field: z.string().min(1),
  }),
  z.strictObject({
    kind: z.literal("max"),
    field: z.string().min(1),
  }),
]);

/**
 * Field that tells which actions apply to a card row or a preview row.
 *
 * - Missing: every action of the entity applies, or the entity declares no `available` predicate.
 * - `[]`: no action applies.
 * - `["addToCart"]`: only the listed actions apply.
 *
 * It exists to hide buttons and to save the model a call that would fail. The server checks
 * `authorize` and `guard` on every execution, whatever this list says.
 */
export const ROW_ACTIONS_KEY = "_actions";

/**
 * Stands where requests, results, confirmations and the ledger name an entity, when the action belongs to none.
 * No entity can have this name.
 */
export const STANDALONE_ENTITY = "$app";

/** Whether a row accepts an action, according to its `_actions` list. */
export function isActionAvailable(row: object, action: string): boolean {
  const listed: unknown = ROW_ACTIONS_KEY in row ? row[ROW_ACTIONS_KEY] : undefined;
  return !Array.isArray(listed) || listed.includes(action);
}

export interface PendingConfirmationView {
  readonly confirmationId: string;
  readonly entity: string;
  readonly action: string;
  readonly summary: string;
  readonly ids: readonly EntityId[];
  readonly total: number | null;
  readonly expiresAt: string;
  readonly approvalUrl?: string;
}

export const pendingConfirmationViewSchema = z.strictObject({
  confirmationId: z.string().min(1),
  entity: z.string().min(1),
  action: z.string().min(1),
  summary: z.string(),
  ids: z.array(entityIdSchema),
  total: z.number().nullable(),
  expiresAt: z.string().min(1),
  approvalUrl: z.string().min(1).exactOptional(),
});

export const talvyDiscoveryActionSchema = z.strictObject({
  name: z.string().min(1),
  description: z.string().exactOptional(),
  risk: actionRiskSchema,
  readOnly: z.boolean().exactOptional(),
  destructive: z.boolean().exactOptional(),
  paramsSchema: z.record(z.string(), z.unknown()),
});

export type TalvyDiscoveryAction = z.infer<typeof talvyDiscoveryActionSchema>;

export interface CardDescriptor<TRow = Record<string, unknown>> {
  readonly kind: "talvy_card";
  readonly entity: string;
  readonly query: Readonly<Record<string, unknown>>;
  readonly rows: readonly TRow[];
  readonly ids: readonly EntityId[];
  readonly total: number | null;
  readonly aggregate: AggregateSpec;
  readonly count: number;
  /** Matching rows before this page. Absent, like the next two, when the entity adapter does not paginate. */
  readonly offset?: number;
  /** Rows that match the filters and scope, whatever the page size is. `total` only covers this page. */
  readonly totalCount?: number;
  readonly hasMore?: boolean;
  readonly ref?: string;
  readonly pendingConfirmation?: PendingConfirmationView;
  readonly actions?: readonly TalvyDiscoveryAction[];
}

export const cardDescriptorSchema = z.strictObject({
  kind: z.literal("talvy_card"),
  entity: z.string().min(1),
  query: z.record(z.string(), z.unknown()),
  rows: z.array(z.record(z.string(), z.unknown())),
  ids: z.array(entityIdSchema),
  total: z.number().nullable(),
  aggregate: aggregateSpecSchema,
  count: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative().exactOptional(),
  totalCount: z.number().int().nonnegative().exactOptional(),
  hasMore: z.boolean().exactOptional(),
  ref: z.string().min(1).exactOptional(),
  pendingConfirmation: pendingConfirmationViewSchema.exactOptional(),
  actions: z.array(talvyDiscoveryActionSchema).exactOptional(),
});

export interface ColumnarTable {
  readonly cols: readonly string[];
  readonly rows: readonly (readonly unknown[])[];
}

export const columnarTableSchema = z.strictObject({
  cols: z.array(z.string()),
  rows: z.array(z.array(z.unknown())),
});

export type ActionExecutionResult =
  | {
      readonly status: "executed";
      readonly done: true;
      readonly receiptId: string;
      readonly entity: string;
      readonly action: string;
      readonly ids: readonly EntityId[];
      readonly total?: number | null;
      readonly data?: unknown;
      readonly card?: CardDescriptor;
    }
  | {
      /** Another service was asked, and nobody knows whether it did all of it. The ledger holds the same receipt. */
      readonly status: "outcome_unknown";
      readonly done: false;
      readonly receiptId: string;
      readonly entity: string;
      readonly action: string;
      readonly ids: readonly EntityId[];
      readonly reason: string;
    }
  | {
      readonly status: "awaiting_human_confirmation";
      readonly done: false;
      readonly confirmation: PendingConfirmationView;
      readonly card?: CardDescriptor;
    }
  | {
      readonly status: "guard_rejected";
      readonly done: false;
      readonly reason: string;
      readonly total?: number | null;
    }
  | {
      readonly status: "no_match";
      readonly done: false;
      readonly entity: string;
      readonly action: string;
      readonly reason: string;
    }
  | {
      readonly status: "ambiguous_match";
      readonly done: false;
      readonly entity: string;
      readonly action: string;
      readonly matchCount: number;
      readonly reason: string;
      readonly candidates?: ColumnarTable;
    };

export const actionExecutionResultSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("executed"),
    done: z.literal(true),
    receiptId: z.string().min(1),
    entity: z.string().min(1),
    action: z.string().min(1),
    ids: z.array(entityIdSchema),
    total: z.number().nullable().exactOptional(),
    data: z.unknown().exactOptional(),
    card: cardDescriptorSchema.exactOptional(),
  }),
  z.strictObject({
    status: z.literal("outcome_unknown"),
    done: z.literal(false),
    receiptId: z.string().min(1),
    entity: z.string().min(1),
    action: z.string().min(1),
    ids: z.array(entityIdSchema),
    reason: z.string().min(1),
  }),
  z.strictObject({
    status: z.literal("awaiting_human_confirmation"),
    done: z.literal(false),
    confirmation: pendingConfirmationViewSchema,
    card: cardDescriptorSchema.exactOptional(),
  }),
  z.strictObject({
    status: z.literal("guard_rejected"),
    done: z.literal(false),
    reason: z.string().min(1),
    total: z.number().nullable().exactOptional(),
  }),
  z.strictObject({
    status: z.literal("no_match"),
    done: z.literal(false),
    entity: z.string().min(1),
    action: z.string().min(1),
    reason: z.string().min(1),
  }),
  z.strictObject({
    status: z.literal("ambiguous_match"),
    done: z.literal(false),
    entity: z.string().min(1),
    action: z.string().min(1),
    matchCount: z.number().int().min(2),
    reason: z.string().min(1),
    candidates: columnarTableSchema.exactOptional(),
  }),
]);

export interface TalvyTelemetry {
  readonly llmInferences: number;
  readonly llmTokens: number;
  readonly zeroInferenceActions: number;
  readonly sqlQueries: number;
  readonly lastEventAt: string | null;
}

export const talvyTelemetrySchema = z.strictObject({
  llmInferences: z.number().int().nonnegative(),
  llmTokens: z.number().int().nonnegative(),
  zeroInferenceActions: z.number().int().nonnegative(),
  sqlQueries: z.number().int().nonnegative(),
  lastEventAt: z.string().nullable(),
});
