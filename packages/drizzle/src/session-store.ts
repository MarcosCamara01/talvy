import { and, asc, desc, eq, gt, isNull, lte, type SQL } from "drizzle-orm";
import { z } from "zod";
import {
  TalvyError,
  entityIdSchema,
  executionActorSchema,
  type AppendUiEventInput,
  type ConfirmationStatus,
  type ConsumeConfirmationResult,
  type CreateConfirmationInput,
  type LedgerEntryInput,
  type LedgerEntryRecord,
  type LedgerMessageEntry,
  type LedgerMutationEntry,
  type LedgerSelectionEntry,
  type LedgerSnapshot,
  type ListLedgerEntriesOptions,
  type PendingConfirmationRecord,
  type SaveRefInput,
  type SelectionRefRecord,
  type SessionKey,
  type SessionRecord,
  type SessionStore,
  type SessionUpdatePatch,
  type UiEventRecord,
} from "@talvy/core";
import type { DrizzleSqliteDb } from "./dialect.js";
import {
  talvyConfirmations,
  talvyLedgerEntries,
  talvyRefs,
  talvySessions,
  talvyUiEvents,
} from "./schema.js";

export interface DrizzleSessionStoreOptions {
  readonly now?: () => number;
}

const recordSchema = z.record(z.string(), z.unknown());
const entityIdsSchema = z.array(entityIdSchema);

const ledgerMessageEntrySchema: z.ZodType<LedgerMessageEntry> = z.strictObject({
  role: z.enum(["user", "assistant", "tool"]),
  content: z.string(),
  toolName: z.string().exactOptional(),
  toolCallId: z.string().exactOptional(),
});

const ledgerSelectionEntrySchema: z.ZodType<LedgerSelectionEntry> = z.strictObject({
  turn: z.number().int(),
  entity: z.string(),
  refId: z.string().exactOptional(),
  filters: recordSchema,
  ids: entityIdsSchema,
  count: z.number().int(),
  total: z.number().nullable(),
  aggregate: z.string(),
  preview: z.array(recordSchema).exactOptional(),
});

const ledgerMutationEntrySchema: z.ZodType<LedgerMutationEntry> = z.strictObject({
  turn: z.number().int(),
  receiptId: z.string(),
  entity: z.string(),
  action: z.string(),
  ids: entityIdsSchema,
  total: z.number().nullable(),
  actor: executionActorSchema,
});

const ledgerSnapshotSchema: z.ZodType<LedgerSnapshot> = z.strictObject({
  epoch: z.number().int(),
  upToTurn: z.number().int(),
  recentSelections: z.array(ledgerSelectionEntrySchema),
  recentMutations: z.array(ledgerMutationEntrySchema),
  recentUiEvents: z.array(recordSchema),
});

const uiEventTypeSchema = z.enum(["query", "action", "confirm"]);
const confirmationStatusSchema = z.enum([
  "pending",
  "consumed",
  "expired",
  "cancelled",
]);

function isSqliteBusyError(error: unknown): boolean {
  const causeText =
    error instanceof Error && error.cause instanceof Error
      ? error.cause.message
      : String(error instanceof Error ? (error.cause ?? "") : "");
  const text = error instanceof Error ? `${error.message} ${causeText}` : String(error);
  return /SQLITE_BUSY|TRANSACTION_ACTIVE|database is locked|cannot start a transaction/i.test(
    text,
  );
}

async function withBusyRetry<T>(fn: () => Promise<T>, maxAttempts = 5): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (error) {
      attempt += 1;
      if (attempt >= maxAttempts || !isSqliteBusyError(error)) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 10 * attempt));
    }
  }
}

function nextId(prefix: string): string {
  return `${prefix}_${globalThis.crypto.randomUUID()}`;
}

function parseJsonColumn<T>(raw: string, schema: z.ZodType<T>, label: string): T {
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch (cause) {
    throw new TalvyError("INTERNAL_ERROR", `Stored ${label} is not valid JSON`, {
      cause,
    });
  }

  const parsed = schema.safeParse(decoded);
  if (!parsed.success) {
    throw new TalvyError("INTERNAL_ERROR", `Stored ${label} failed schema validation`, {
      details: parsed.error.issues,
    });
  }
  return parsed.data;
}

function toSessionRecord(row: typeof talvySessions.$inferSelect): SessionRecord {
  const milestone =
    row.milestoneJson === null
      ? null
      : parseJsonColumn(row.milestoneJson, ledgerSnapshotSchema, "session milestone");
  return {
    tenantId: row.tenantId,
    userId: row.userId,
    sessionId: row.sessionId,
    currentTurn: row.currentTurn,
    currentEpoch: row.currentEpoch,
    epochStartTurn: row.epochStartTurn,
    epochTokensEst: row.epochTokensEst,
    milestone,
    updatedAt: row.updatedAt,
  };
}

function toRefRecord(row: typeof talvyRefs.$inferSelect): SelectionRefRecord {
  return {
    refId: row.refId,
    entity: row.entity,
    ids: parseJsonColumn(row.idsJson, entityIdsSchema, "selection ref ids"),
    query: parseJsonColumn(row.queryJson, recordSchema, "selection ref query"),
    stale: row.stale,
    createdTurn: row.createdTurn,
    expiresAt: row.expiresAt,
  };
}

function toLedgerEntryRecord(
  row: typeof talvyLedgerEntries.$inferSelect,
): LedgerEntryRecord {
  switch (row.kind) {
    case "message":
      return {
        id: row.id,
        epoch: row.epoch,
        turn: row.turn,
        kind: "message",
        payload: parseJsonColumn(
          row.payloadJson,
          ledgerMessageEntrySchema,
          "ledger message payload",
        ),
        createdAt: row.createdAt,
      };
    case "selection":
      return {
        id: row.id,
        epoch: row.epoch,
        turn: row.turn,
        kind: "selection",
        payload: parseJsonColumn(
          row.payloadJson,
          ledgerSelectionEntrySchema,
          "ledger selection payload",
        ),
        createdAt: row.createdAt,
      };
    case "mutation":
      return {
        id: row.id,
        epoch: row.epoch,
        turn: row.turn,
        kind: "mutation",
        payload: parseJsonColumn(
          row.payloadJson,
          ledgerMutationEntrySchema,
          "ledger mutation payload",
        ),
        createdAt: row.createdAt,
      };
    default:
      throw new TalvyError(
        "INTERNAL_ERROR",
        `Unknown stored ledger entry kind "${row.kind}"`,
      );
  }
}

function toUiEventRecord(row: typeof talvyUiEvents.$inferSelect): UiEventRecord {
  const parsedEventType = uiEventTypeSchema.safeParse(row.eventType);
  if (!parsedEventType.success) {
    throw new TalvyError(
      "INTERNAL_ERROR",
      `Unknown stored UI event type "${row.eventType}"`,
    );
  }
  return {
    id: row.id,
    entity: row.entity,
    eventType: parsedEventType.data,
    summary: parseJsonColumn(row.summaryJson, recordSchema, "UI event summary"),
    consumedAtTurn: row.consumedAtTurn,
    createdAt: row.createdAt,
  };
}

function parseStatus(raw: string): ConfirmationStatus {
  const parsed = confirmationStatusSchema.safeParse(raw);
  if (!parsed.success) {
    throw new TalvyError(
      "INTERNAL_ERROR",
      `Unknown stored confirmation status "${raw}"`,
    );
  }
  return parsed.data;
}

function toConfirmationRecord(
  row: typeof talvyConfirmations.$inferSelect,
): PendingConfirmationRecord {
  return {
    confirmationId: row.confirmationId,
    tenantId: row.tenantId,
    userId: row.userId,
    sessionId: row.sessionId,
    entity: row.entity,
    action: row.action,
    ids: parseJsonColumn(row.idsJson, entityIdsSchema, "confirmation ids"),
    params: parseJsonColumn(row.paramsJson, recordSchema, "confirmation params"),
    payloadHash: row.payloadHash,
    summary: row.summary,
    status: parseStatus(row.status),
    expiresAt: row.expiresAt,
    consumedAt: row.consumedAt,
    createdAt: row.createdAt,
  };
}

export function createDrizzleSessionStore(
  db: DrizzleSqliteDb,
  options?: DrizzleSessionStoreOptions,
): SessionStore {
  const now = options?.now ?? Date.now;

  const getOrCreateSession = async (key: SessionKey): Promise<SessionRecord> => {
    const timestamp = now();
    await db
      .insert(talvySessions)
      .values({
        tenantId: key.tenantId,
        userId: key.userId,
        sessionId: key.sessionId,
        currentTurn: 0,
        currentEpoch: 0,
        epochStartTurn: 0,
        epochTokensEst: 0,
        milestoneJson: null,
        updatedAt: timestamp,
      })
      .onConflictDoNothing();

    const rows = await db
      .select()
      .from(talvySessions)
      .where(
        and(
          eq(talvySessions.tenantId, key.tenantId),
          eq(talvySessions.userId, key.userId),
          eq(talvySessions.sessionId, key.sessionId),
        ),
      )
      .limit(1);

    const row = rows[0];
    if (row === undefined) {
      throw new TalvyError("INTERNAL_ERROR", "Failed to load or create Talvy session");
    }
    return toSessionRecord(row);
  };

  return {
    getOrCreateSession,

    async updateSession(key: SessionKey, patch: SessionUpdatePatch) {
      await getOrCreateSession(key);

      const updateValues: {
        currentTurn?: number;
        currentEpoch?: number;
        epochStartTurn?: number;
        epochTokensEst?: number;
        milestoneJson?: string | null;
        updatedAt: number;
      } = {
        updatedAt: now(),
      };

      if (patch.currentTurn !== undefined) {
        updateValues.currentTurn = patch.currentTurn;
      }
      if (patch.currentEpoch !== undefined) {
        updateValues.currentEpoch = patch.currentEpoch;
      }
      if (patch.epochStartTurn !== undefined) {
        updateValues.epochStartTurn = patch.epochStartTurn;
      }
      if (patch.epochTokensEst !== undefined) {
        updateValues.epochTokensEst = patch.epochTokensEst;
      }
      if (patch.milestone !== undefined) {
        updateValues.milestoneJson =
          patch.milestone === null ? null : JSON.stringify(patch.milestone);
      }

      const rows = await db
        .update(talvySessions)
        .set(updateValues)
        .where(
          and(
            eq(talvySessions.tenantId, key.tenantId),
            eq(talvySessions.userId, key.userId),
            eq(talvySessions.sessionId, key.sessionId),
          ),
        )
        .returning();

      const updated = rows[0];
      if (updated === undefined) {
        throw new TalvyError("INTERNAL_ERROR", "Failed to update Talvy session");
      }
      return toSessionRecord(updated);
    },

    async saveRef(key: SessionKey, input: SaveRefInput) {
      const refId = nextId("ref");
      const createdAt = now();
      const expiresAt = createdAt + input.ttlMs;

      await db.insert(talvyRefs).values({
        refId,
        tenantId: key.tenantId,
        userId: key.userId,
        sessionId: key.sessionId,
        entity: input.entity,
        idsJson: JSON.stringify(input.ids),
        queryJson: JSON.stringify(input.query),
        stale: false,
        createdTurn: input.createdTurn,
        expiresAt,
        createdAt,
      });

      return {
        refId,
        entity: input.entity,
        ids: [...input.ids],
        query: { ...input.query },
        stale: false,
        createdTurn: input.createdTurn,
        expiresAt,
      };
    },

    async getRef(key: SessionKey, refId: string) {
      const rows = await db
        .select()
        .from(talvyRefs)
        .where(
          and(
            eq(talvyRefs.refId, refId),
            eq(talvyRefs.tenantId, key.tenantId),
            eq(talvyRefs.userId, key.userId),
            eq(talvyRefs.sessionId, key.sessionId),
          ),
        )
        .limit(1);

      const row = rows[0];
      return row === undefined ? null : toRefRecord(row);
    },

    async invalidateRefs(key: SessionKey, entity?: string) {
      const conditions: SQL[] = [
        eq(talvyRefs.tenantId, key.tenantId),
        eq(talvyRefs.userId, key.userId),
        eq(talvyRefs.sessionId, key.sessionId),
      ];
      if (entity !== undefined) {
        conditions.push(eq(talvyRefs.entity, entity));
      }

      await db
        .update(talvyRefs)
        .set({ stale: true })
        .where(and(...conditions));
    },

    async appendLedgerEntry(key: SessionKey, entry: LedgerEntryInput) {
      const id = nextId("led");
      const createdAt = now();

      await db.insert(talvyLedgerEntries).values({
        id,
        tenantId: key.tenantId,
        userId: key.userId,
        sessionId: key.sessionId,
        epoch: entry.epoch,
        turn: entry.turn,
        kind: entry.kind,
        payloadJson: JSON.stringify(entry.payload),
        createdAt,
      });

      switch (entry.kind) {
        case "message":
          return {
            id,
            epoch: entry.epoch,
            turn: entry.turn,
            kind: "message",
            payload: entry.payload,
            createdAt,
          };
        case "selection":
          return {
            id,
            epoch: entry.epoch,
            turn: entry.turn,
            kind: "selection",
            payload: entry.payload,
            createdAt,
          };
        case "mutation":
          return {
            id,
            epoch: entry.epoch,
            turn: entry.turn,
            kind: "mutation",
            payload: entry.payload,
            createdAt,
          };
        default: {
          const _exhaustive: never = entry;
          return _exhaustive;
        }
      }
    },

    async listLedgerEntries(key: SessionKey, options: ListLedgerEntriesOptions) {
      const conditions: SQL[] = [
        eq(talvyLedgerEntries.tenantId, key.tenantId),
        eq(talvyLedgerEntries.userId, key.userId),
        eq(talvyLedgerEntries.sessionId, key.sessionId),
      ];
      if (options.epoch !== undefined) {
        conditions.push(eq(talvyLedgerEntries.epoch, options.epoch));
      }
      if (options.kind !== undefined) {
        conditions.push(eq(talvyLedgerEntries.kind, options.kind));
      }

      if (options.limit !== undefined) {
        if (options.limit <= 0) {
          return [];
        }
        const rows = await db
          .select()
          .from(talvyLedgerEntries)
          .where(and(...conditions))
          .orderBy(desc(talvyLedgerEntries.seq))
          .limit(options.limit);
        rows.reverse();
        return rows.map(toLedgerEntryRecord);
      }

      const rows = await db
        .select()
        .from(talvyLedgerEntries)
        .where(and(...conditions))
        .orderBy(asc(talvyLedgerEntries.seq));
      return rows.map(toLedgerEntryRecord);
    },

    async appendUiEvent(key: SessionKey, input: AppendUiEventInput) {
      const id = nextId("ui");
      const createdAt = now();

      await db.insert(talvyUiEvents).values({
        id,
        tenantId: key.tenantId,
        userId: key.userId,
        sessionId: key.sessionId,
        entity: input.entity,
        eventType: input.eventType,
        summaryJson: JSON.stringify(input.summary),
        consumedAtTurn: null,
        createdAt,
      });

      return {
        id,
        entity: input.entity,
        eventType: input.eventType,
        summary: { ...input.summary },
        consumedAtTurn: null,
        createdAt,
      };
    },

    async consumePendingUiEvents(key: SessionKey, turn: number) {
      const rows = await db
        .update(talvyUiEvents)
        .set({ consumedAtTurn: turn })
        .where(
          and(
            eq(talvyUiEvents.tenantId, key.tenantId),
            eq(talvyUiEvents.userId, key.userId),
            eq(talvyUiEvents.sessionId, key.sessionId),
            isNull(talvyUiEvents.consumedAtTurn),
          ),
        )
        .returning();

      rows.sort((a, b) => a.seq - b.seq);
      return rows.map(toUiEventRecord);
    },

    async listRecentUiEvents(key: SessionKey, limit: number) {
      if (limit <= 0) {
        return [];
      }
      const rows = await db
        .select()
        .from(talvyUiEvents)
        .where(
          and(
            eq(talvyUiEvents.tenantId, key.tenantId),
            eq(talvyUiEvents.userId, key.userId),
            eq(talvyUiEvents.sessionId, key.sessionId),
          ),
        )
        .orderBy(desc(talvyUiEvents.seq))
        .limit(limit);
      rows.reverse();
      return rows.map(toUiEventRecord);
    },

    async createConfirmation(key: SessionKey, input: CreateConfirmationInput) {
      const confirmationId = nextId("conf");
      const createdAt = now();
      const expiresAt = createdAt + input.ttlMs;

      await db.insert(talvyConfirmations).values({
        confirmationId,
        tenantId: key.tenantId,
        userId: key.userId,
        sessionId: key.sessionId,
        entity: input.entity,
        action: input.action,
        idsJson: JSON.stringify(input.ids),
        paramsJson: JSON.stringify(input.params),
        payloadHash: input.payloadHash,
        summary: input.summary,
        status: "pending",
        expiresAt,
        consumedAt: null,
        createdAt,
      });

      return {
        confirmationId,
        tenantId: key.tenantId,
        userId: key.userId,
        sessionId: key.sessionId,
        entity: input.entity,
        action: input.action,
        ids: [...input.ids],
        params: { ...input.params },
        payloadHash: input.payloadHash,
        summary: input.summary,
        status: "pending",
        expiresAt,
        consumedAt: null,
        createdAt,
      };
    },

    async getConfirmation(key: SessionKey, confirmationId: string) {
      const rows = await db
        .select()
        .from(talvyConfirmations)
        .where(
          and(
            eq(talvyConfirmations.confirmationId, confirmationId),
            eq(talvyConfirmations.tenantId, key.tenantId),
            eq(talvyConfirmations.userId, key.userId),
            eq(talvyConfirmations.sessionId, key.sessionId),
          ),
        )
        .limit(1);

      const row = rows[0];
      return row === undefined ? null : toConfirmationRecord(row);
    },

    async consumeConfirmation(
      key: SessionKey,
      confirmationId: string,
      nowMs?: number,
    ): Promise<ConsumeConfirmationResult> {
      const currentTime = nowMs ?? now();

      const consumedRows = await withBusyRetry(() =>
        db
          .update(talvyConfirmations)
          .set({
            status: "consumed",
            consumedAt: currentTime,
          })
          .where(
            and(
              eq(talvyConfirmations.confirmationId, confirmationId),
              eq(talvyConfirmations.tenantId, key.tenantId),
              eq(talvyConfirmations.userId, key.userId),
              eq(talvyConfirmations.sessionId, key.sessionId),
              eq(talvyConfirmations.status, "pending"),
              gt(talvyConfirmations.expiresAt, currentTime),
            ),
          )
          .returning(),
      );

      const consumedRow = consumedRows[0];
      if (consumedRow !== undefined) {
        return { ok: true, record: toConfirmationRecord(consumedRow) };
      }

      const existingRows = await db
        .select()
        .from(talvyConfirmations)
        .where(
          and(
            eq(talvyConfirmations.confirmationId, confirmationId),
            eq(talvyConfirmations.tenantId, key.tenantId),
            eq(talvyConfirmations.userId, key.userId),
            eq(talvyConfirmations.sessionId, key.sessionId),
          ),
        )
        .limit(1);

      const existing = existingRows[0];
      if (existing === undefined) {
        return { ok: false, reason: "not_found" };
      }

      const status = parseStatus(existing.status);
      switch (status) {
        case "consumed":
          return { ok: false, reason: "already_consumed" };
        case "cancelled":
          return { ok: false, reason: "cancelled" };
        case "expired":
          return { ok: false, reason: "expired" };
        case "pending":
          if (existing.expiresAt <= currentTime) {
            await db
              .update(talvyConfirmations)
              .set({ status: "expired" })
              .where(
                and(
                  eq(talvyConfirmations.confirmationId, confirmationId),
                  eq(talvyConfirmations.tenantId, key.tenantId),
                  eq(talvyConfirmations.userId, key.userId),
                  eq(talvyConfirmations.sessionId, key.sessionId),
                  eq(talvyConfirmations.status, "pending"),
                  lte(talvyConfirmations.expiresAt, currentTime),
                ),
              );
            return { ok: false, reason: "expired" };
          }
          // Pending and unexpired here means another consumer won the atomic update.
          return { ok: false, reason: "already_consumed" };
        default: {
          const _exhaustive: never = status;
          return _exhaustive;
        }
      }
    },
  };
}
