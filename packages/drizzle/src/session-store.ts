import { and, asc, desc, eq, gt, gte, inArray, isNull, lt, lte, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import {
  TalvyError,
  createUiStateMethods,
  decodeScopedRefId,
  encodeScopedRefId,
  entityIdSchema,
  formatShortRef,
  ledgerMessageEntrySchema,
  ledgerMutationEntrySchema,
  ledgerSelectionEntrySchema,
  ledgerSnapshotSchema,
  nextShortRefSequence,
  sessionRefScopePrefix,
  type AppendUiEventInput,
  type ConfirmationStatus,
  type ConsumeConfirmationResult,
  type CreateConfirmationInput,
  type LedgerEntryInput,
  type LedgerEntryRecord,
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
import {
  detectDbDialect,
  type DrizzleDb,
  type DrizzleMysqlDb,
  type DrizzlePgDb,
  type DrizzleSqliteDb,
  type TalvySqlDialect,
} from "./dialect.js";
import {
  talvyConfirmations,
  talvyLedgerEntries,
  talvyRefs,
  talvySessions,
  talvyUiEvents,
  talvyUiState,
} from "./schema.js";
import {
  talvyPgConfirmations,
  talvyPgLedgerEntries,
  talvyPgRefs,
  talvyPgSessions,
  talvyPgUiEvents,
  talvyPgUiState,
} from "./schema-pg.js";
import {
  talvyMysqlConfirmations,
  talvyMysqlLedgerEntries,
  talvyMysqlRefs,
  talvyMysqlSessions,
  talvyMysqlUiEvents,
  talvyMysqlUiState,
} from "./schema-mysql.js";

export interface DrizzleSessionStoreOptions {
  readonly now?: () => number;
  readonly dialect?: TalvySqlDialect;
}

const recordSchema = z.record(z.string(), z.unknown());
const entityIdsSchema = z.array(entityIdSchema);

const uiEventTypeSchema = z.enum(["query", "expand", "action", "confirm"]);
const confirmationStatusSchema = z.enum([
  "pending",
  "consumed",
  "expired",
  "cancelled",
]);

interface StoredSessionRow {
  readonly tenantId: string;
  readonly userId: string;
  readonly sessionId: string;
  readonly currentTurn: number;
  readonly currentEpoch: number;
  readonly epochStartTurn: number;
  readonly epochTokensEst: number;
  readonly milestoneJson: string | null;
  readonly updatedAt: number;
}

interface StoredRefRow {
  readonly refId: string;
  readonly entity: string;
  readonly idsJson: string;
  readonly queryJson: string;
  readonly stale: boolean;
  readonly createdTurn: number;
  readonly expiresAt: number;
}

interface StoredLedgerRow {
  readonly seq: number;
  readonly id: string;
  readonly epoch: number;
  readonly turn: number;
  readonly kind: string;
  readonly payloadJson: string;
  readonly createdAt: number;
}

interface StoredUiEventRow {
  readonly seq: number;
  readonly id: string;
  readonly entity: string;
  readonly eventType: string;
  readonly summaryJson: string;
  readonly consumedAtTurn: number | null;
  readonly createdAt: number;
}

interface StoredConfirmationRow {
  readonly confirmationId: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly sessionId: string;
  readonly entity: string;
  readonly action: string;
  readonly idsJson: string;
  readonly paramsJson: string;
  readonly payloadHash: string;
  readonly summary: string;
  readonly status: string;
  readonly expiresAt: number;
  readonly consumedAt: number | null;
  readonly createdAt: number;
}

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

function toSessionRecord(row: StoredSessionRow): SessionRecord {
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

function isUniqueConstraintError(error: unknown): boolean {
  const causeText =
    error instanceof Error && error.cause instanceof Error
      ? error.cause.message
      : String(error instanceof Error ? (error.cause ?? "") : "");
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String(error.code)
      : typeof error === "object" &&
          error !== null &&
          "cause" in error &&
          typeof error.cause === "object" &&
          error.cause !== null &&
          "code" in error.cause
        ? String(error.cause.code)
        : "";
  const text = error instanceof Error ? `${error.message} ${causeText} ${code}` : String(error);
  return /UNIQUE constraint failed|SQLITE_CONSTRAINT|duplicate key|23505|Duplicate entry|ER_DUP_ENTRY/i.test(
    text,
  );
}

const MAX_SHORT_REF_RETRIES = 16;

function toRefRecord(row: StoredRefRow): SelectionRefRecord {
  return {
    refId: decodeScopedRefId(row.refId),
    entity: row.entity,
    ids: parseJsonColumn(row.idsJson, entityIdsSchema, "selection ref ids"),
    query: parseJsonColumn(row.queryJson, recordSchema, "selection ref query"),
    stale: Boolean(row.stale),
    createdTurn: row.createdTurn,
    expiresAt: row.expiresAt,
  };
}

function toLedgerEntryRecord(row: StoredLedgerRow): LedgerEntryRecord {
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

function toUiEventRecord(row: StoredUiEventRow): UiEventRecord {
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

function toConfirmationRecord(row: StoredConfirmationRow): PendingConfirmationRecord {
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

function buildLedgerEntryRecord(
  id: string,
  entry: LedgerEntryInput,
  createdAt: number,
): LedgerEntryRecord {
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
}

function buildSessionUpdateValues(
  patch: SessionUpdatePatch,
  updatedAt: number,
): {
  currentTurn?: number;
  currentEpoch?: number;
  epochStartTurn?: number;
  epochTokensEst?: number;
  milestoneJson?: string | null;
  updatedAt: number;
} {
  const updateValues: {
    currentTurn?: number;
    currentEpoch?: number;
    epochStartTurn?: number;
    epochTokensEst?: number;
    milestoneJson?: string | null;
    updatedAt: number;
  } = { updatedAt };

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
  return updateValues;
}

function extractAffectedRows(result: unknown): number {
  const candidate: unknown = Array.isArray(result) ? result[0] : result;
  if (typeof candidate !== "object" || candidate === null) {
    return 0;
  }
  if (
    "affectedRows" in candidate &&
    typeof candidate.affectedRows === "number" &&
    Number.isFinite(candidate.affectedRows)
  ) {
    return candidate.affectedRows;
  }
  if (
    "rowsAffected" in candidate &&
    typeof candidate.rowsAffected === "number" &&
    Number.isFinite(candidate.rowsAffected)
  ) {
    return candidate.rowsAffected;
  }
  return 0;
}

function createDrizzleSqliteSessionStore(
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

  const ownUiState = (key: SessionKey) =>
    and(
      eq(talvyUiState.tenantId, key.tenantId),
      eq(talvyUiState.userId, key.userId),
      eq(talvyUiState.sessionId, key.sessionId),
    );

  return {
    ...createUiStateMethods({
      list: (key, limit) =>
        db
          .select({ stateKey: talvyUiState.stateKey, valueJson: talvyUiState.valueJson })
          .from(talvyUiState)
          .where(ownUiState(key))
          .limit(limit),
      async upsert(key, { stateKey, valueJson }) {
        const updatedAt = now();
        await withBusyRetry(() =>
          db
            .insert(talvyUiState)
            .values({
              tenantId: key.tenantId,
              userId: key.userId,
              sessionId: key.sessionId,
              stateKey,
              valueJson,
              updatedAt,
            })
            .onConflictDoUpdate({
              target: [
                talvyUiState.tenantId,
                talvyUiState.userId,
                talvyUiState.sessionId,
                talvyUiState.stateKey,
              ],
              set: { valueJson, updatedAt },
            }),
        );
      },
      async remove(key, stateKey) {
        await withBusyRetry(() =>
          db.delete(talvyUiState).where(and(ownUiState(key), eq(talvyUiState.stateKey, stateKey))),
        );
      },
    }),

    getOrCreateSession,

    async updateSession(key: SessionKey, patch: SessionUpdatePatch) {
      await getOrCreateSession(key);
      const updateValues = buildSessionUpdateValues(patch, now());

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
      const createdAt = now();
      const expiresAt = createdAt + input.ttlMs;
      const scopePrefix = await sessionRefScopePrefix(key);
      const readNextSeq = async (): Promise<number> => {
        const existing = await db
          .select({ refId: talvyRefs.refId })
          .from(talvyRefs)
          .where(
            and(
              eq(talvyRefs.tenantId, key.tenantId),
              eq(talvyRefs.userId, key.userId),
              eq(talvyRefs.sessionId, key.sessionId),
              gte(talvyRefs.refId, `${scopePrefix}r`),
              lt(talvyRefs.refId, `${scopePrefix}s`),
            ),
          )
          .orderBy(desc(sql`length(${talvyRefs.refId})`), desc(talvyRefs.refId))
          .limit(1);
        return nextShortRefSequence(existing.map((r) => r.refId));
      };
      let seq = await readNextSeq();

      for (let attempt = 0; attempt < MAX_SHORT_REF_RETRIES; attempt += 1) {
        const shortRef = formatShortRef(seq);
        const storedRefId = `${scopePrefix}${shortRef}`;
        try {
          await withBusyRetry(() =>
            db.insert(talvyRefs).values({
              refId: storedRefId,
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
            }),
          );
          return {
            refId: shortRef,
            entity: input.entity,
            ids: [...input.ids],
            query: { ...input.query },
            stale: false,
            createdTurn: input.createdTurn,
            expiresAt,
          };
        } catch (error) {
          if (isUniqueConstraintError(error) && attempt + 1 < MAX_SHORT_REF_RETRIES) {
            seq = Math.max(seq + 1, await readNextSeq());
            continue;
          }
          throw error;
        }
      }

      throw new TalvyError("INTERNAL_ERROR", "Failed to allocate unique session reference");
    },

    async getRef(key: SessionKey, refId: string) {
      const scopedId = await encodeScopedRefId(key, refId);
      const rows = await db
        .select()
        .from(talvyRefs)
        .where(
          and(
            inArray(talvyRefs.refId, [scopedId, refId]),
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

      return buildLedgerEntryRecord(id, entry, createdAt);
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
          return { ok: false, reason: "already_consumed" };
        default: {
          const _exhaustive: never = status;
          return _exhaustive;
        }
      }
    },
  };
}

export function createDrizzlePgSessionStore(
  db: DrizzlePgDb,
  options?: DrizzleSessionStoreOptions,
): SessionStore {
  const now = options?.now ?? Date.now;

  const getOrCreateSession = async (key: SessionKey): Promise<SessionRecord> => {
    const timestamp = now();
    await db
      .insert(talvyPgSessions)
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
      .from(talvyPgSessions)
      .where(
        and(
          eq(talvyPgSessions.tenantId, key.tenantId),
          eq(talvyPgSessions.userId, key.userId),
          eq(talvyPgSessions.sessionId, key.sessionId),
        ),
      )
      .limit(1);

    const row = rows[0];
    if (row === undefined) {
      throw new TalvyError("INTERNAL_ERROR", "Failed to load or create Talvy session");
    }
    return toSessionRecord(row);
  };

  const ownUiState = (key: SessionKey) =>
    and(
      eq(talvyPgUiState.tenantId, key.tenantId),
      eq(talvyPgUiState.userId, key.userId),
      eq(talvyPgUiState.sessionId, key.sessionId),
    );

  return {
    ...createUiStateMethods({
      list: (key, limit) =>
        db
          .select({ stateKey: talvyPgUiState.stateKey, valueJson: talvyPgUiState.valueJson })
          .from(talvyPgUiState)
          .where(ownUiState(key))
          .limit(limit),
      async upsert(key, { stateKey, valueJson }) {
        const updatedAt = now();
        await db
          .insert(talvyPgUiState)
          .values({
            tenantId: key.tenantId,
            userId: key.userId,
            sessionId: key.sessionId,
            stateKey,
            valueJson,
            updatedAt,
          })
          .onConflictDoUpdate({
            target: [
              talvyPgUiState.tenantId,
              talvyPgUiState.userId,
              talvyPgUiState.sessionId,
              talvyPgUiState.stateKey,
            ],
            set: { valueJson, updatedAt },
          });
      },
      async remove(key, stateKey) {
        await db
          .delete(talvyPgUiState)
          .where(and(ownUiState(key), eq(talvyPgUiState.stateKey, stateKey)));
      },
    }),

    getOrCreateSession,

    async updateSession(key: SessionKey, patch: SessionUpdatePatch) {
      await getOrCreateSession(key);
      const updateValues = buildSessionUpdateValues(patch, now());

      const rows = await db
        .update(talvyPgSessions)
        .set(updateValues)
        .where(
          and(
            eq(talvyPgSessions.tenantId, key.tenantId),
            eq(talvyPgSessions.userId, key.userId),
            eq(talvyPgSessions.sessionId, key.sessionId),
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
      const createdAt = now();
      const expiresAt = createdAt + input.ttlMs;
      const scopePrefix = await sessionRefScopePrefix(key);
      const readNextSeq = async (): Promise<number> => {
        const existing = await db
          .select({ refId: talvyPgRefs.refId })
          .from(talvyPgRefs)
          .where(
            and(
              eq(talvyPgRefs.tenantId, key.tenantId),
              eq(talvyPgRefs.userId, key.userId),
              eq(talvyPgRefs.sessionId, key.sessionId),
              gte(talvyPgRefs.refId, `${scopePrefix}r`),
              lt(talvyPgRefs.refId, `${scopePrefix}s`),
            ),
          )
          .orderBy(desc(sql`length(${talvyPgRefs.refId})`), desc(talvyPgRefs.refId))
          .limit(1);
        return nextShortRefSequence(existing.map((r) => r.refId));
      };
      let seq = await readNextSeq();

      for (let attempt = 0; attempt < MAX_SHORT_REF_RETRIES; attempt += 1) {
        const shortRef = formatShortRef(seq);
        const storedRefId = `${scopePrefix}${shortRef}`;
        try {
          await db.insert(talvyPgRefs).values({
            refId: storedRefId,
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
            refId: shortRef,
            entity: input.entity,
            ids: [...input.ids],
            query: { ...input.query },
            stale: false,
            createdTurn: input.createdTurn,
            expiresAt,
          };
        } catch (error) {
          if (isUniqueConstraintError(error) && attempt + 1 < MAX_SHORT_REF_RETRIES) {
            seq = Math.max(seq + 1, await readNextSeq());
            continue;
          }
          throw error;
        }
      }

      throw new TalvyError("INTERNAL_ERROR", "Failed to allocate unique session reference");
    },

    async getRef(key: SessionKey, refId: string) {
      const scopedId = await encodeScopedRefId(key, refId);
      const rows = await db
        .select()
        .from(talvyPgRefs)
        .where(
          and(
            inArray(talvyPgRefs.refId, [scopedId, refId]),
            eq(talvyPgRefs.tenantId, key.tenantId),
            eq(talvyPgRefs.userId, key.userId),
            eq(talvyPgRefs.sessionId, key.sessionId),
          ),
        )
        .limit(1);

      const row = rows[0];
      return row === undefined ? null : toRefRecord(row);
    },

    async invalidateRefs(key: SessionKey, entity?: string) {
      const conditions: SQL[] = [
        eq(talvyPgRefs.tenantId, key.tenantId),
        eq(talvyPgRefs.userId, key.userId),
        eq(talvyPgRefs.sessionId, key.sessionId),
      ];
      if (entity !== undefined) {
        conditions.push(eq(talvyPgRefs.entity, entity));
      }

      await db
        .update(talvyPgRefs)
        .set({ stale: true })
        .where(and(...conditions));
    },

    async appendLedgerEntry(key: SessionKey, entry: LedgerEntryInput) {
      const id = nextId("led");
      const createdAt = now();

      await db.insert(talvyPgLedgerEntries).values({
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

      return buildLedgerEntryRecord(id, entry, createdAt);
    },

    async listLedgerEntries(key: SessionKey, options: ListLedgerEntriesOptions) {
      const conditions: SQL[] = [
        eq(talvyPgLedgerEntries.tenantId, key.tenantId),
        eq(talvyPgLedgerEntries.userId, key.userId),
        eq(talvyPgLedgerEntries.sessionId, key.sessionId),
      ];
      if (options.epoch !== undefined) {
        conditions.push(eq(talvyPgLedgerEntries.epoch, options.epoch));
      }
      if (options.kind !== undefined) {
        conditions.push(eq(talvyPgLedgerEntries.kind, options.kind));
      }

      if (options.limit !== undefined) {
        if (options.limit <= 0) {
          return [];
        }
        const rows = await db
          .select()
          .from(talvyPgLedgerEntries)
          .where(and(...conditions))
          .orderBy(desc(talvyPgLedgerEntries.seq))
          .limit(options.limit);
        rows.reverse();
        return rows.map(toLedgerEntryRecord);
      }

      const rows = await db
        .select()
        .from(talvyPgLedgerEntries)
        .where(and(...conditions))
        .orderBy(asc(talvyPgLedgerEntries.seq));
      return rows.map(toLedgerEntryRecord);
    },

    async appendUiEvent(key: SessionKey, input: AppendUiEventInput) {
      const id = nextId("ui");
      const createdAt = now();

      await db.insert(talvyPgUiEvents).values({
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
        .update(talvyPgUiEvents)
        .set({ consumedAtTurn: turn })
        .where(
          and(
            eq(talvyPgUiEvents.tenantId, key.tenantId),
            eq(talvyPgUiEvents.userId, key.userId),
            eq(talvyPgUiEvents.sessionId, key.sessionId),
            isNull(talvyPgUiEvents.consumedAtTurn),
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
        .from(talvyPgUiEvents)
        .where(
          and(
            eq(talvyPgUiEvents.tenantId, key.tenantId),
            eq(talvyPgUiEvents.userId, key.userId),
            eq(talvyPgUiEvents.sessionId, key.sessionId),
          ),
        )
        .orderBy(desc(talvyPgUiEvents.seq))
        .limit(limit);
      rows.reverse();
      return rows.map(toUiEventRecord);
    },

    async createConfirmation(key: SessionKey, input: CreateConfirmationInput) {
      const confirmationId = nextId("conf");
      const createdAt = now();
      const expiresAt = createdAt + input.ttlMs;

      await db.insert(talvyPgConfirmations).values({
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
        .from(talvyPgConfirmations)
        .where(
          and(
            eq(talvyPgConfirmations.confirmationId, confirmationId),
            eq(talvyPgConfirmations.tenantId, key.tenantId),
            eq(talvyPgConfirmations.userId, key.userId),
            eq(talvyPgConfirmations.sessionId, key.sessionId),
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

      const consumedRows = await db
        .update(talvyPgConfirmations)
        .set({
          status: "consumed",
          consumedAt: currentTime,
        })
        .where(
          and(
            eq(talvyPgConfirmations.confirmationId, confirmationId),
            eq(talvyPgConfirmations.tenantId, key.tenantId),
            eq(talvyPgConfirmations.userId, key.userId),
            eq(talvyPgConfirmations.sessionId, key.sessionId),
            eq(talvyPgConfirmations.status, "pending"),
            gt(talvyPgConfirmations.expiresAt, currentTime),
          ),
        )
        .returning();

      const consumedRow = consumedRows[0];
      if (consumedRow !== undefined) {
        return { ok: true, record: toConfirmationRecord(consumedRow) };
      }

      const existingRows = await db
        .select()
        .from(talvyPgConfirmations)
        .where(
          and(
            eq(talvyPgConfirmations.confirmationId, confirmationId),
            eq(talvyPgConfirmations.tenantId, key.tenantId),
            eq(talvyPgConfirmations.userId, key.userId),
            eq(talvyPgConfirmations.sessionId, key.sessionId),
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
              .update(talvyPgConfirmations)
              .set({ status: "expired" })
              .where(
                and(
                  eq(talvyPgConfirmations.confirmationId, confirmationId),
                  eq(talvyPgConfirmations.tenantId, key.tenantId),
                  eq(talvyPgConfirmations.userId, key.userId),
                  eq(talvyPgConfirmations.sessionId, key.sessionId),
                  eq(talvyPgConfirmations.status, "pending"),
                  lte(talvyPgConfirmations.expiresAt, currentTime),
                ),
              );
            return { ok: false, reason: "expired" };
          }
          return { ok: false, reason: "already_consumed" };
        default: {
          const _exhaustive: never = status;
          return _exhaustive;
        }
      }
    },
  };
}

export function createDrizzleMysqlSessionStore(
  db: DrizzleMysqlDb,
  options?: DrizzleSessionStoreOptions,
): SessionStore {
  const now = options?.now ?? Date.now;

  const getOrCreateSession = async (key: SessionKey): Promise<SessionRecord> => {
    const timestamp = now();
    await db
      .insert(talvyMysqlSessions)
      .ignore()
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
      });

    const rows = await db
      .select()
      .from(talvyMysqlSessions)
      .where(
        and(
          eq(talvyMysqlSessions.tenantId, key.tenantId),
          eq(talvyMysqlSessions.userId, key.userId),
          eq(talvyMysqlSessions.sessionId, key.sessionId),
        ),
      )
      .limit(1);

    const row = rows[0];
    if (row === undefined) {
      throw new TalvyError("INTERNAL_ERROR", "Failed to load or create Talvy session");
    }
    return toSessionRecord(row);
  };

  const ownUiState = (key: SessionKey) =>
    and(
      eq(talvyMysqlUiState.tenantId, key.tenantId),
      eq(talvyMysqlUiState.userId, key.userId),
      eq(talvyMysqlUiState.sessionId, key.sessionId),
    );

  return {
    ...createUiStateMethods({
      list: (key, limit) =>
        db
          .select({ stateKey: talvyMysqlUiState.stateKey, valueJson: talvyMysqlUiState.valueJson })
          .from(talvyMysqlUiState)
          .where(ownUiState(key))
          .limit(limit),
      async upsert(key, { stateKey, valueJson }) {
        const updatedAt = now();
        await db
          .insert(talvyMysqlUiState)
          .values({
            tenantId: key.tenantId,
            userId: key.userId,
            sessionId: key.sessionId,
            stateKey,
            valueJson,
            updatedAt,
          })
          .onDuplicateKeyUpdate({ set: { valueJson, updatedAt } });
      },
      async remove(key, stateKey) {
        await db
          .delete(talvyMysqlUiState)
          .where(and(ownUiState(key), eq(talvyMysqlUiState.stateKey, stateKey)));
      },
    }),

    getOrCreateSession,

    async updateSession(key: SessionKey, patch: SessionUpdatePatch) {
      await getOrCreateSession(key);
      const updateValues = buildSessionUpdateValues(patch, now());

      await db
        .update(talvyMysqlSessions)
        .set(updateValues)
        .where(
          and(
            eq(talvyMysqlSessions.tenantId, key.tenantId),
            eq(talvyMysqlSessions.userId, key.userId),
            eq(talvyMysqlSessions.sessionId, key.sessionId),
          ),
        );

      const rows = await db
        .select()
        .from(talvyMysqlSessions)
        .where(
          and(
            eq(talvyMysqlSessions.tenantId, key.tenantId),
            eq(talvyMysqlSessions.userId, key.userId),
            eq(talvyMysqlSessions.sessionId, key.sessionId),
          ),
        )
        .limit(1);

      const updated = rows[0];
      if (updated === undefined) {
        throw new TalvyError("INTERNAL_ERROR", "Failed to update Talvy session");
      }
      return toSessionRecord(updated);
    },

    async saveRef(key: SessionKey, input: SaveRefInput) {
      const createdAt = now();
      const expiresAt = createdAt + input.ttlMs;
      const scopePrefix = await sessionRefScopePrefix(key);
      const readNextSeq = async (): Promise<number> => {
        const existing = await db
          .select({ refId: talvyMysqlRefs.refId })
          .from(talvyMysqlRefs)
          .where(
            and(
              eq(talvyMysqlRefs.tenantId, key.tenantId),
              eq(talvyMysqlRefs.userId, key.userId),
              eq(talvyMysqlRefs.sessionId, key.sessionId),
              gte(talvyMysqlRefs.refId, `${scopePrefix}r`),
              lt(talvyMysqlRefs.refId, `${scopePrefix}s`),
            ),
          )
          .orderBy(desc(sql`length(${talvyMysqlRefs.refId})`), desc(talvyMysqlRefs.refId))
          .limit(1);
        return nextShortRefSequence(existing.map((r) => r.refId));
      };
      let seq = await readNextSeq();

      for (let attempt = 0; attempt < MAX_SHORT_REF_RETRIES; attempt += 1) {
        const shortRef = formatShortRef(seq);
        const storedRefId = `${scopePrefix}${shortRef}`;
        try {
          await db.insert(talvyMysqlRefs).values({
            refId: storedRefId,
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
            refId: shortRef,
            entity: input.entity,
            ids: [...input.ids],
            query: { ...input.query },
            stale: false,
            createdTurn: input.createdTurn,
            expiresAt,
          };
        } catch (error) {
          if (isUniqueConstraintError(error) && attempt + 1 < MAX_SHORT_REF_RETRIES) {
            seq = Math.max(seq + 1, await readNextSeq());
            continue;
          }
          throw error;
        }
      }

      throw new TalvyError("INTERNAL_ERROR", "Failed to allocate unique session reference");
    },

    async getRef(key: SessionKey, refId: string) {
      const scopedId = await encodeScopedRefId(key, refId);
      const rows = await db
        .select()
        .from(talvyMysqlRefs)
        .where(
          and(
            inArray(talvyMysqlRefs.refId, [scopedId, refId]),
            eq(talvyMysqlRefs.tenantId, key.tenantId),
            eq(talvyMysqlRefs.userId, key.userId),
            eq(talvyMysqlRefs.sessionId, key.sessionId),
          ),
        )
        .limit(1);

      const row = rows[0];
      return row === undefined ? null : toRefRecord(row);
    },

    async invalidateRefs(key: SessionKey, entity?: string) {
      const conditions: SQL[] = [
        eq(talvyMysqlRefs.tenantId, key.tenantId),
        eq(talvyMysqlRefs.userId, key.userId),
        eq(talvyMysqlRefs.sessionId, key.sessionId),
      ];
      if (entity !== undefined) {
        conditions.push(eq(talvyMysqlRefs.entity, entity));
      }

      await db
        .update(talvyMysqlRefs)
        .set({ stale: true })
        .where(and(...conditions));
    },

    async appendLedgerEntry(key: SessionKey, entry: LedgerEntryInput) {
      const id = nextId("led");
      const createdAt = now();

      await db.insert(talvyMysqlLedgerEntries).values({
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

      return buildLedgerEntryRecord(id, entry, createdAt);
    },

    async listLedgerEntries(key: SessionKey, options: ListLedgerEntriesOptions) {
      const conditions: SQL[] = [
        eq(talvyMysqlLedgerEntries.tenantId, key.tenantId),
        eq(talvyMysqlLedgerEntries.userId, key.userId),
        eq(talvyMysqlLedgerEntries.sessionId, key.sessionId),
      ];
      if (options.epoch !== undefined) {
        conditions.push(eq(talvyMysqlLedgerEntries.epoch, options.epoch));
      }
      if (options.kind !== undefined) {
        conditions.push(eq(talvyMysqlLedgerEntries.kind, options.kind));
      }

      if (options.limit !== undefined) {
        if (options.limit <= 0) {
          return [];
        }
        const rows = await db
          .select()
          .from(talvyMysqlLedgerEntries)
          .where(and(...conditions))
          .orderBy(desc(talvyMysqlLedgerEntries.seq))
          .limit(options.limit);
        rows.reverse();
        return rows.map(toLedgerEntryRecord);
      }

      const rows = await db
        .select()
        .from(talvyMysqlLedgerEntries)
        .where(and(...conditions))
        .orderBy(asc(talvyMysqlLedgerEntries.seq));
      return rows.map(toLedgerEntryRecord);
    },

    async appendUiEvent(key: SessionKey, input: AppendUiEventInput) {
      const id = nextId("ui");
      const createdAt = now();

      await db.insert(talvyMysqlUiEvents).values({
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
      return db.transaction(async (tx) => {
        const pendingRows = await tx
          .select()
          .from(talvyMysqlUiEvents)
          .where(
            and(
              eq(talvyMysqlUiEvents.tenantId, key.tenantId),
              eq(talvyMysqlUiEvents.userId, key.userId),
              eq(talvyMysqlUiEvents.sessionId, key.sessionId),
              isNull(talvyMysqlUiEvents.consumedAtTurn),
            ),
          )
          .orderBy(asc(talvyMysqlUiEvents.seq));

        if (pendingRows.length === 0) {
          return [];
        }

        // Claim each pending row conditionally so concurrent consumers cannot receive duplicates.
        const claimed: UiEventRecord[] = [];
        for (const row of pendingRows) {
          const updateResult: unknown = await tx
            .update(talvyMysqlUiEvents)
            .set({ consumedAtTurn: turn })
            .where(
              and(
                eq(talvyMysqlUiEvents.id, row.id),
                eq(talvyMysqlUiEvents.tenantId, key.tenantId),
                eq(talvyMysqlUiEvents.userId, key.userId),
                eq(talvyMysqlUiEvents.sessionId, key.sessionId),
                isNull(talvyMysqlUiEvents.consumedAtTurn),
              ),
            );
          if (extractAffectedRows(updateResult) === 1) {
            claimed.push(toUiEventRecord({ ...row, consumedAtTurn: turn }));
          }
        }

        return claimed;
      });
    },

    async listRecentUiEvents(key: SessionKey, limit: number) {
      if (limit <= 0) {
        return [];
      }
      const rows = await db
        .select()
        .from(talvyMysqlUiEvents)
        .where(
          and(
            eq(talvyMysqlUiEvents.tenantId, key.tenantId),
            eq(talvyMysqlUiEvents.userId, key.userId),
            eq(talvyMysqlUiEvents.sessionId, key.sessionId),
          ),
        )
        .orderBy(desc(talvyMysqlUiEvents.seq))
        .limit(limit);
      rows.reverse();
      return rows.map(toUiEventRecord);
    },

    async createConfirmation(key: SessionKey, input: CreateConfirmationInput) {
      const confirmationId = nextId("conf");
      const createdAt = now();
      const expiresAt = createdAt + input.ttlMs;

      await db.insert(talvyMysqlConfirmations).values({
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
        .from(talvyMysqlConfirmations)
        .where(
          and(
            eq(talvyMysqlConfirmations.confirmationId, confirmationId),
            eq(talvyMysqlConfirmations.tenantId, key.tenantId),
            eq(talvyMysqlConfirmations.userId, key.userId),
            eq(talvyMysqlConfirmations.sessionId, key.sessionId),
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

      // MySQL lacks RETURNING on UPDATE, so check affectedRows from the conditional atomic UPDATE.
      const updateResult: unknown = await db
        .update(talvyMysqlConfirmations)
        .set({
          status: "consumed",
          consumedAt: currentTime,
        })
        .where(
          and(
            eq(talvyMysqlConfirmations.confirmationId, confirmationId),
            eq(talvyMysqlConfirmations.tenantId, key.tenantId),
            eq(talvyMysqlConfirmations.userId, key.userId),
            eq(talvyMysqlConfirmations.sessionId, key.sessionId),
            eq(talvyMysqlConfirmations.status, "pending"),
            gt(talvyMysqlConfirmations.expiresAt, currentTime),
          ),
        );

      const affectedRows = extractAffectedRows(updateResult);
      if (affectedRows === 1) {
        const consumedRows = await db
          .select()
          .from(talvyMysqlConfirmations)
          .where(
            and(
              eq(talvyMysqlConfirmations.confirmationId, confirmationId),
              eq(talvyMysqlConfirmations.tenantId, key.tenantId),
              eq(talvyMysqlConfirmations.userId, key.userId),
              eq(talvyMysqlConfirmations.sessionId, key.sessionId),
            ),
          )
          .limit(1);

        const consumedRow = consumedRows[0];
        if (consumedRow === undefined) {
          throw new TalvyError(
            "INTERNAL_ERROR",
            "Confirmation was consumed but could not be reloaded",
          );
        }
        return { ok: true, record: toConfirmationRecord(consumedRow) };
      }

      const existingRows = await db
        .select()
        .from(talvyMysqlConfirmations)
        .where(
          and(
            eq(talvyMysqlConfirmations.confirmationId, confirmationId),
            eq(talvyMysqlConfirmations.tenantId, key.tenantId),
            eq(talvyMysqlConfirmations.userId, key.userId),
            eq(talvyMysqlConfirmations.sessionId, key.sessionId),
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
              .update(talvyMysqlConfirmations)
              .set({ status: "expired" })
              .where(
                and(
                  eq(talvyMysqlConfirmations.confirmationId, confirmationId),
                  eq(talvyMysqlConfirmations.tenantId, key.tenantId),
                  eq(talvyMysqlConfirmations.userId, key.userId),
                  eq(talvyMysqlConfirmations.sessionId, key.sessionId),
                  eq(talvyMysqlConfirmations.status, "pending"),
                  lte(talvyMysqlConfirmations.expiresAt, currentTime),
                ),
              );
            return { ok: false, reason: "expired" };
          }
          return { ok: false, reason: "already_consumed" };
        default: {
          const _exhaustive: never = status;
          return _exhaustive;
        }
      }
    },
  };
}

function isPgDb(db: DrizzleDb): db is DrizzlePgDb {
  return "execute" in db && typeof db.execute === "function";
}

function isMysqlDb(db: DrizzleDb): db is DrizzleMysqlDb {
  return "execute" in db && typeof db.execute === "function";
}

export function createDrizzleSessionStore(
  db: DrizzleSqliteDb,
  options?: DrizzleSessionStoreOptions,
): SessionStore;
export function createDrizzleSessionStore(
  db: DrizzlePgDb,
  options?: DrizzleSessionStoreOptions,
): SessionStore;
export function createDrizzleSessionStore(
  db: DrizzleMysqlDb,
  options?: DrizzleSessionStoreOptions,
): SessionStore;
export function createDrizzleSessionStore(
  db: DrizzleDb,
  options?: DrizzleSessionStoreOptions,
): SessionStore {
  const dialect = options?.dialect ?? detectDbDialect(db);
  switch (dialect) {
    case "sqlite":
      if (!("run" in db)) {
        throw new TalvyError(
          "INVALID_INPUT",
          "SQLite session store requires a Drizzle SQLite database instance",
        );
      }
      return createDrizzleSqliteSessionStore(db, options);
    case "postgresql":
      if (!isPgDb(db)) {
        throw new TalvyError(
          "INVALID_INPUT",
          "PostgreSQL session store requires a Drizzle PostgreSQL database instance",
        );
      }
      return createDrizzlePgSessionStore(db, options);
    case "mysql":
      if (!isMysqlDb(db)) {
        throw new TalvyError(
          "INVALID_INPUT",
          "MySQL session store requires a Drizzle MySQL database instance",
        );
      }
      return createDrizzleMysqlSessionStore(db, options);
    default: {
      const _exhaustive: never = dialect;
      return _exhaustive;
    }
  }
}
