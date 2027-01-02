import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNull,
  lt,
  lte,
  sql,
  type Column,
  type SQL,
  type Table,
} from "drizzle-orm";
import type { PgSchema } from "drizzle-orm/pg-core";
import { z } from "zod";
import {
  TalvyError,
  createUiStateMethods,
  decodeScopedRefId,
  encodeScopedRefId,
  entityIdSchema,
  formatShortRef,
  idleSessions,
  pruneCutoff,
  pruneStoredRefs,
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
  isMysqlDb,
  isPgDb,
  isSqliteDb,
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
  createTalvyPgSessionTables,
  type TalvyPgSessionTables,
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

export interface DrizzlePgSessionStoreOptions extends DrizzleSessionStoreOptions {
  /**
   * Optional PostgreSQL schema (`pgSchema("app_private")` or schema name string) containing the Talvy session tables.
   * Ignored when `tables` is provided explicitly.
   */
  readonly schema?: PgSchema | string;
  /** Pre-built PostgreSQL session tables from `createTalvyPgSessionTables({ schema })`. */
  readonly tables?: TalvyPgSessionTables;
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

interface SessionUpdateValues {
  currentTurn?: number;
  currentEpoch?: number;
  epochStartTurn?: number;
  epochTokensEst?: number;
  milestoneJson?: string | null;
  updatedAt: number;
}

interface UiStateRow {
  readonly tenantId: string;
  readonly userId: string;
  readonly sessionId: string;
  readonly stateKey: string;
  readonly valueJson: string;
  readonly updatedAt: number;
}

interface SessionScopedTable extends Table {
  readonly tenantId: Column;
  readonly userId: Column;
  readonly sessionId: Column;
}

interface SessionTableRef extends SessionScopedTable {
  readonly currentTurn: Column;
  readonly currentEpoch: Column;
  readonly epochStartTurn: Column;
  readonly epochTokensEst: Column;
  readonly milestoneJson: Column;
  readonly updatedAt: Column;
}

interface RefsTableRef extends SessionScopedTable {
  readonly refId: Column;
  readonly entity: Column;
  readonly idsJson: Column;
  readonly queryJson: Column;
  readonly stale: Column;
  readonly createdTurn: Column;
  readonly expiresAt: Column;
  readonly createdAt: Column;
}

interface LedgerEntriesTableRef extends SessionScopedTable {
  readonly seq: Column;
  readonly id: Column;
  readonly epoch: Column;
  readonly turn: Column;
  readonly kind: Column;
  readonly payloadJson: Column;
  readonly createdAt: Column;
}

interface UiEventsTableRef extends SessionScopedTable {
  readonly seq: Column;
  readonly id: Column;
  readonly entity: Column;
  readonly eventType: Column;
  readonly summaryJson: Column;
  readonly consumedAtTurn: Column;
  readonly createdAt: Column;
}

interface ConfirmationsTableRef extends SessionScopedTable {
  readonly confirmationId: Column;
  readonly entity: Column;
  readonly action: Column;
  readonly idsJson: Column;
  readonly paramsJson: Column;
  readonly payloadHash: Column;
  readonly summary: Column;
  readonly status: Column;
  readonly expiresAt: Column;
  readonly consumedAt: Column;
  readonly createdAt: Column;
}

interface UiStateTableRef extends SessionScopedTable {
  readonly stateKey: Column;
  readonly valueJson: Column;
  readonly updatedAt: Column;
}

interface DialectSessionTables {
  readonly sessions: SessionTableRef;
  readonly refs: RefsTableRef;
  readonly ledgerEntries: LedgerEntriesTableRef;
  readonly uiEvents: UiEventsTableRef;
  readonly confirmations: ConfirmationsTableRef;
  readonly uiState: UiStateTableRef;
}

interface DialectSelectQuery<TRow> extends PromiseLike<TRow[]> {
  where(condition: SQL | undefined): DialectSelectQuery<TRow>;
  groupBy(...columns: Column[]): DialectSelectQuery<TRow>;
  orderBy(...clauses: (Column | SQL)[]): DialectSelectQuery<TRow>;
  limit(n: number): DialectSelectQuery<TRow>;
}

interface DialectSessionExecutor {
  select<TRow = Record<string, unknown>>(fields?: Record<string, Column>): {
    from(table: Table): DialectSelectQuery<TRow>;
  };
  insert(table: Table): {
    values(values: Record<string, unknown>): PromiseLike<unknown>;
  };
  update(table: Table): {
    set(values: Record<string, unknown>): {
      where(condition: SQL | undefined): PromiseLike<unknown>;
    };
  };
  delete(table: Table): {
    where(condition: SQL | undefined): PromiseLike<unknown>;
  };
}

interface DialectSessionHooks {
  readonly db: DialectSessionExecutor;
  readonly tables: DialectSessionTables;
  readonly now: () => number;
  readonly withWriteRetry: <T>(fn: () => Promise<T>) => Promise<T>;
  insertSessionIgnore(row: StoredSessionRow): Promise<void>;
  upsertUiState(row: UiStateRow): Promise<void>;
  updateSessionReturning(
    where: SQL | undefined,
    values: SessionUpdateValues,
  ): Promise<StoredSessionRow | undefined>;
  decideConfirmationAtomic(
    where: SQL | undefined,
    values: { readonly status: "consumed" | "cancelled"; readonly consumedAt: number | null },
    reloadWhere: SQL | undefined,
  ): Promise<StoredConfirmationRow | undefined>;
  claimPendingUiEvents(key: SessionKey, turn: number): Promise<readonly StoredUiEventRow[]>;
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

const noRetry = <T>(fn: () => Promise<T>): Promise<T> => fn();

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
): SessionUpdateValues {
  const updateValues: SessionUpdateValues = { updatedAt };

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

function ownSessionConditions(table: SessionScopedTable, key: SessionKey): [SQL, SQL, SQL] {
  return [
    eq(table.tenantId, key.tenantId),
    eq(table.userId, key.userId),
    eq(table.sessionId, key.sessionId),
  ];
}

function createDialectSessionStore(hooks: DialectSessionHooks): SessionStore {
  const { db, tables, now, withWriteRetry } = hooks;
  const { sessions, refs, ledgerEntries, uiEvents, confirmations, uiState } = tables;

  const getOrCreateSession = async (key: SessionKey): Promise<SessionRecord> => {
    await hooks.insertSessionIgnore({
      tenantId: key.tenantId,
      userId: key.userId,
      sessionId: key.sessionId,
      currentTurn: 0,
      currentEpoch: 0,
      epochStartTurn: 0,
      epochTokensEst: 0,
      milestoneJson: null,
      updatedAt: now(),
    });

    const rows = await db
      .select<StoredSessionRow>()
      .from(sessions)
      .where(and(...ownSessionConditions(sessions, key)))
      .limit(1);

    const row = rows[0];
    if (row === undefined) {
      throw new TalvyError("INTERNAL_ERROR", "Failed to load or create Talvy session");
    }
    return toSessionRecord(row);
  };

  async function decide(
    key: SessionKey,
    confirmationId: string,
    nowMs: number | undefined,
    decision: "consumed" | "cancelled",
  ): Promise<ConsumeConfirmationResult> {
    const currentTime = nowMs ?? now();
    const reloadWhere = and(
      eq(confirmations.confirmationId, confirmationId),
      ...ownSessionConditions(confirmations, key),
    );
    const pendingWhere = and(
      eq(confirmations.confirmationId, confirmationId),
      ...ownSessionConditions(confirmations, key),
      eq(confirmations.status, "pending"),
      gt(confirmations.expiresAt, currentTime),
    );

    const consumedRow = await hooks.decideConfirmationAtomic(
      pendingWhere,
      {
        status: decision,
        consumedAt: decision === "consumed" ? currentTime : null,
      },
      reloadWhere,
    );
    if (consumedRow !== undefined) {
      return { ok: true, record: toConfirmationRecord(consumedRow) };
    }

    const existingRows = await db
      .select<StoredConfirmationRow>()
      .from(confirmations)
      .where(reloadWhere)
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
            .update(confirmations)
            .set({ status: "expired" })
            .where(
              and(
                eq(confirmations.confirmationId, confirmationId),
                ...ownSessionConditions(confirmations, key),
                eq(confirmations.status, "pending"),
                lte(confirmations.expiresAt, currentTime),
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
  }

  const activeSessionKeys = (table: SessionScopedTable, condition: SQL) =>
    db
      .select<SessionKey>({
        tenantId: table.tenantId,
        userId: table.userId,
        sessionId: table.sessionId,
      })
      .from(table)
      .where(condition)
      .groupBy(table.tenantId, table.userId, table.sessionId);

  return {
    async pruneExpired({ olderThanMs }) {
      const cutoff = pruneCutoff(now(), olderThanMs);
      await db.delete(confirmations).where(lte(confirmations.expiresAt, cutoff));
      const expired = await db
        .select<{ refId: string }>({ refId: refs.refId })
        .from(refs)
        .where(lte(refs.expiresAt, cutoff));
      await pruneStoredRefs(
        expired.map(({ refId }) => refId),
        async (ids) =>
          db
            .update(refs)
            .set({ stale: true, entity: "", idsJson: "[]", queryJson: "{}" })
            .where(inArray(refs.refId, ids)),
        async (ids) => db.delete(refs).where(inArray(refs.refId, ids)),
      );
      const staleSessions = await db
        .select<SessionKey>({
          tenantId: sessions.tenantId,
          userId: sessions.userId,
          sessionId: sessions.sessionId,
        })
        .from(sessions)
        .where(lt(sessions.updatedAt, cutoff));
      if (!staleSessions.length) return;
      const active = [
        ...(await activeSessionKeys(refs, gt(refs.expiresAt, cutoff))),
        ...(await activeSessionKeys(confirmations, gt(confirmations.expiresAt, cutoff))),
        ...(await activeSessionKeys(ledgerEntries, gte(ledgerEntries.createdAt, cutoff))),
        ...(await activeSessionKeys(uiEvents, gte(uiEvents.createdAt, cutoff))),
        ...(await activeSessionKeys(uiState, gte(uiState.updatedAt, cutoff))),
      ];
      for (const key of idleSessions(staleSessions, active)) {
        await db
          .delete(ledgerEntries)
          .where(and(...ownSessionConditions(ledgerEntries, key), lt(ledgerEntries.createdAt, cutoff)));
        await db
          .delete(uiEvents)
          .where(and(...ownSessionConditions(uiEvents, key), lt(uiEvents.createdAt, cutoff)));
        await db
          .delete(uiState)
          .where(and(...ownSessionConditions(uiState, key), lt(uiState.updatedAt, cutoff)));
        await db
          .delete(sessions)
          .where(and(...ownSessionConditions(sessions, key), lt(sessions.updatedAt, cutoff)));
      }
    },

    ...createUiStateMethods({
      list: async (key, limit) =>
        db
          .select<{ stateKey: string; valueJson: string }>({
            stateKey: uiState.stateKey,
            valueJson: uiState.valueJson,
          })
          .from(uiState)
          .where(and(...ownSessionConditions(uiState, key)))
          .limit(limit),
      async upsert(key, { stateKey, valueJson }) {
        await hooks.upsertUiState({
          tenantId: key.tenantId,
          userId: key.userId,
          sessionId: key.sessionId,
          stateKey,
          valueJson,
          updatedAt: now(),
        });
      },
      async remove(key, stateKey) {
        await withWriteRetry(async () => {
          await db
            .delete(uiState)
            .where(and(...ownSessionConditions(uiState, key), eq(uiState.stateKey, stateKey)));
        });
      },
    }),

    getOrCreateSession,

    async updateSession(key: SessionKey, patch: SessionUpdatePatch) {
      await getOrCreateSession(key);
      const updateValues = buildSessionUpdateValues(patch, now());
      const updated = await hooks.updateSessionReturning(
        and(...ownSessionConditions(sessions, key)),
        updateValues,
      );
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
          .select<{ refId: string }>({ refId: refs.refId })
          .from(refs)
          .where(
            and(
              ...ownSessionConditions(refs, key),
              gte(refs.refId, `${scopePrefix}r`),
              lt(refs.refId, `${scopePrefix}s`),
            ),
          )
          .orderBy(desc(sql`length(${refs.refId})`), desc(refs.refId))
          .limit(1);
        return nextShortRefSequence(existing.map((r) => r.refId));
      };
      let seq = await readNextSeq();

      for (let attempt = 0; attempt < MAX_SHORT_REF_RETRIES; attempt += 1) {
        const shortRef = formatShortRef(seq);
        const storedRefId = `${scopePrefix}${shortRef}`;
        try {
          await withWriteRetry(async () => {
            await db.insert(refs).values({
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
        .select<StoredRefRow>()
        .from(refs)
        .where(and(inArray(refs.refId, [scopedId, refId]), ...ownSessionConditions(refs, key)))
        .limit(1);

      const row = rows[0];
      return row === undefined || row.entity === "" ? null : toRefRecord(row);
    },

    async invalidateRefs(key: SessionKey, entity?: string) {
      const conditions: SQL[] = [...ownSessionConditions(refs, key)];
      if (entity !== undefined) {
        conditions.push(eq(refs.entity, entity));
      }

      await db.update(refs).set({ stale: true }).where(and(...conditions));
    },

    async appendLedgerEntry(key: SessionKey, entry: LedgerEntryInput) {
      const id = nextId("led");
      const createdAt = now();

      await db.insert(ledgerEntries).values({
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
      const conditions: SQL[] = [...ownSessionConditions(ledgerEntries, key)];
      if (options.epoch !== undefined) {
        conditions.push(eq(ledgerEntries.epoch, options.epoch));
      }
      if (options.kind !== undefined) {
        conditions.push(eq(ledgerEntries.kind, options.kind));
      }

      if (options.limit !== undefined) {
        if (options.limit <= 0) {
          return [];
        }
        const rows = await db
          .select<StoredLedgerRow>()
          .from(ledgerEntries)
          .where(and(...conditions))
          .orderBy(desc(ledgerEntries.seq))
          .limit(options.limit);
        rows.reverse();
        return rows.map(toLedgerEntryRecord);
      }

      const rows = await db
        .select<StoredLedgerRow>()
        .from(ledgerEntries)
        .where(and(...conditions))
        .orderBy(asc(ledgerEntries.seq));
      return rows.map(toLedgerEntryRecord);
    },

    async appendUiEvent(key: SessionKey, input: AppendUiEventInput) {
      const id = nextId("ui");
      const createdAt = now();

      await db.insert(uiEvents).values({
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
      const rows = await hooks.claimPendingUiEvents(key, turn);
      return rows.map(toUiEventRecord);
    },

    async listRecentUiEvents(key: SessionKey, limit: number) {
      if (limit <= 0) {
        return [];
      }
      const rows = await db
        .select<StoredUiEventRow>()
        .from(uiEvents)
        .where(and(...ownSessionConditions(uiEvents, key)))
        .orderBy(desc(uiEvents.seq))
        .limit(limit);
      rows.reverse();
      return rows.map(toUiEventRecord);
    },

    async createConfirmation(key: SessionKey, input: CreateConfirmationInput) {
      const confirmationId = nextId("conf");
      const createdAt = now();
      const expiresAt = createdAt + input.ttlMs;

      await db.insert(confirmations).values({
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
        .select<StoredConfirmationRow>()
        .from(confirmations)
        .where(
          and(
            eq(confirmations.confirmationId, confirmationId),
            ...ownSessionConditions(confirmations, key),
          ),
        )
        .limit(1);

      const row = rows[0];
      return row === undefined ? null : toConfirmationRecord(row);
    },

    consumeConfirmation: (key, id, time) => decide(key, id, time, "consumed"),
    cancelPendingConfirmation: (key, id, time) => decide(key, id, time, "cancelled"),
  };
}

interface ReturningDialectExecutor extends DialectSessionExecutor {
  insert(table: Table): {
    values(values: Record<string, unknown>): PromiseLike<unknown> & {
      onConflictDoNothing(): PromiseLike<unknown>;
      onConflictDoUpdate(config: {
        target: Column[];
        set: Record<string, unknown>;
      }): PromiseLike<unknown>;
    };
  };
  update(table: Table): {
    set(values: Record<string, unknown>): {
      where(condition: SQL | undefined): PromiseLike<unknown> & {
        returning<TRow = Record<string, unknown>>(): PromiseLike<TRow[]>;
      };
    };
  };
}

function createReturningSessionStore(
  rawDb: DrizzleSqliteDb | DrizzlePgDb,
  tables: DialectSessionTables,
  now: () => number,
  withWriteRetry: <T>(fn: () => Promise<T>) => Promise<T>,
): SessionStore {
  // Dialect-erasure boundary: Drizzle's SQLite and PostgreSQL builders expose identical
  // runtime insert/update/returning methods under separate dialect-branded classes.
  const db = rawDb as unknown as ReturningDialectExecutor;
  const { sessions, uiState, confirmations, uiEvents } = tables;
  return createDialectSessionStore({
    db,
    tables,
    now,
    withWriteRetry,
    async insertSessionIgnore(row) {
      await db.insert(sessions).values({ ...row }).onConflictDoNothing();
    },
    async upsertUiState(row) {
      await withWriteRetry(async () => {
        await db
          .insert(uiState)
          .values({ ...row })
          .onConflictDoUpdate({
            target: [uiState.tenantId, uiState.userId, uiState.sessionId, uiState.stateKey],
            set: { valueJson: row.valueJson, updatedAt: row.updatedAt },
          });
      });
    },
    async updateSessionReturning(where, values) {
      const rows = await db
        .update(sessions)
        .set({ ...values })
        .where(where)
        .returning<StoredSessionRow>();
      return rows[0];
    },
    async decideConfirmationAtomic(where, values) {
      const rows = await withWriteRetry(async () =>
        db.update(confirmations).set({ ...values }).where(where).returning<StoredConfirmationRow>(),
      );
      return rows[0];
    },
    async claimPendingUiEvents(key, turn) {
      const rows = await db
        .update(uiEvents)
        .set({ consumedAtTurn: turn })
        .where(and(...ownSessionConditions(uiEvents, key), isNull(uiEvents.consumedAtTurn)))
        .returning<StoredUiEventRow>();
      rows.sort((a, b) => a.seq - b.seq);
      return rows;
    },
  });
}

function createDrizzleSqliteSessionStore(
  db: DrizzleSqliteDb,
  options?: DrizzleSessionStoreOptions,
): SessionStore {
  return createReturningSessionStore(
    db,
    {
      sessions: talvySessions,
      refs: talvyRefs,
      ledgerEntries: talvyLedgerEntries,
      uiEvents: talvyUiEvents,
      confirmations: talvyConfirmations,
      uiState: talvyUiState,
    },
    options?.now ?? Date.now,
    withBusyRetry,
  );
}

export function createDrizzlePgSessionStore(
  db: DrizzlePgDb,
  options?: DrizzlePgSessionStoreOptions,
): SessionStore {
  const tables =
    options?.tables ??
    createTalvyPgSessionTables(
      options?.schema !== undefined ? { schema: options.schema } : undefined,
    );
  return createReturningSessionStore(db, tables, options?.now ?? Date.now, noRetry);
}

export function createDrizzleMysqlSessionStore(
  db: DrizzleMysqlDb,
  options?: DrizzleSessionStoreOptions,
): SessionStore {
  return createDialectSessionStore({
    // Dialect-erasure boundary: shares query logic across Drizzle's dialect-specific builders.
    db: db as unknown as DialectSessionExecutor,
    tables: {
      sessions: talvyMysqlSessions,
      refs: talvyMysqlRefs,
      ledgerEntries: talvyMysqlLedgerEntries,
      uiEvents: talvyMysqlUiEvents,
      confirmations: talvyMysqlConfirmations,
      uiState: talvyMysqlUiState,
    },
    now: options?.now ?? Date.now,
    withWriteRetry: noRetry,
    async insertSessionIgnore(row) {
      await db.insert(talvyMysqlSessions).ignore().values(row);
    },
    async upsertUiState(row) {
      await db
        .insert(talvyMysqlUiState)
        .values(row)
        .onDuplicateKeyUpdate({ set: { valueJson: row.valueJson, updatedAt: row.updatedAt } });
    },
    async updateSessionReturning(where, values) {
      await db.update(talvyMysqlSessions).set(values).where(where);
      const rows = await db.select().from(talvyMysqlSessions).where(where).limit(1);
      return rows[0];
    },
    async decideConfirmationAtomic(where, values, reloadWhere) {
      // MySQL lacks RETURNING on UPDATE, so check affectedRows from the conditional atomic UPDATE.
      const updateResult: unknown = await db
        .update(talvyMysqlConfirmations)
        .set(values)
        .where(where);
      if (extractAffectedRows(updateResult) !== 1) {
        return undefined;
      }
      const consumedRows = await db
        .select()
        .from(talvyMysqlConfirmations)
        .where(reloadWhere)
        .limit(1);
      const consumedRow = consumedRows[0];
      if (consumedRow === undefined) {
        throw new TalvyError(
          "INTERNAL_ERROR",
          "Confirmation was consumed but could not be reloaded",
        );
      }
      return consumedRow;
    },
    async claimPendingUiEvents(key, turn) {
      return db.transaction(async (tx) => {
        const pendingRows = await tx
          .select()
          .from(talvyMysqlUiEvents)
          .where(
            and(
              ...ownSessionConditions(talvyMysqlUiEvents, key),
              isNull(talvyMysqlUiEvents.consumedAtTurn),
            ),
          )
          .orderBy(asc(talvyMysqlUiEvents.seq));

        if (pendingRows.length === 0) {
          return [];
        }

        // Claim each pending row conditionally so concurrent consumers cannot receive duplicates.
        const claimed: StoredUiEventRow[] = [];
        for (const row of pendingRows) {
          const updateResult: unknown = await tx
            .update(talvyMysqlUiEvents)
            .set({ consumedAtTurn: turn })
            .where(
              and(
                eq(talvyMysqlUiEvents.id, row.id),
                ...ownSessionConditions(talvyMysqlUiEvents, key),
                isNull(talvyMysqlUiEvents.consumedAtTurn),
              ),
            );
          if (extractAffectedRows(updateResult) === 1) {
            claimed.push({ ...row, consumedAtTurn: turn });
          }
        }
        return claimed;
      });
    },
  });
}

export function createDrizzleSessionStore(
  db: DrizzleSqliteDb,
  options?: DrizzleSessionStoreOptions,
): SessionStore;
export function createDrizzleSessionStore(
  db: DrizzlePgDb,
  options?: DrizzlePgSessionStoreOptions,
): SessionStore;
export function createDrizzleSessionStore(
  db: DrizzleMysqlDb,
  options?: DrizzleSessionStoreOptions,
): SessionStore;
export function createDrizzleSessionStore(
  db: DrizzleDb,
  options?: DrizzlePgSessionStoreOptions,
): SessionStore {
  const dialect = options?.dialect ?? detectDbDialect(db);
  switch (dialect) {
    case "sqlite":
      if (!isSqliteDb(db)) {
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
