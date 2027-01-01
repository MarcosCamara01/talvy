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
  type UiStateRow,
} from "@talvy/core";
import {
  invokeCreate,
  invokeDeleteMany,
  invokeFindFirst,
  invokeFindMany,
  invokeUpdate,
  invokeUpdateMany,
  invokeUpsert,
  isPrismaUniqueError,
} from "./invoke.js";
import type { PrismaSessionStoreClient, PrismaUiStateModelDelegate } from "./types.js";

export interface PrismaSessionStoreOptions {
  readonly now?: () => number;
}

const recordSchema = z.record(z.string(), z.unknown());
const entityIdsSchema = z.array(entityIdSchema);

const numericTimestampSchema = z
  .union([z.number(), z.bigint()])
  .transform((value) => Number(value));

const storedSessionRowSchema = z.object({
  tenantId: z.string(),
  userId: z.string(),
  sessionId: z.string(),
  currentTurn: z.number().int(),
  currentEpoch: z.number().int(),
  epochStartTurn: z.number().int(),
  epochTokensEst: z.number().int(),
  milestoneJson: z.string().nullable(),
  updatedAt: numericTimestampSchema,
});

const storedUiStateRowSchema = z.object({
  stateKey: z.string(),
  valueJson: z.string(),
});

const storedRefRowSchema = z.object({
  refId: z.string(),
  entity: z.string(),
  idsJson: z.string(),
  queryJson: z.string(),
  stale: z.boolean(),
  createdTurn: z.number().int(),
  expiresAt: numericTimestampSchema,
});

const storedLedgerRowSchema = z.object({
  seq: z.number().int().optional(),
  id: z.string(),
  epoch: z.number().int(),
  turn: z.number().int(),
  kind: z.string(),
  payloadJson: z.string(),
  createdAt: numericTimestampSchema,
});

const storedUiEventRowSchema = z.object({
  seq: z.number().int().optional(),
  id: z.string(),
  entity: z.string(),
  eventType: z.string(),
  summaryJson: z.string(),
  consumedAtTurn: z.number().int().nullable(),
  createdAt: numericTimestampSchema,
});

const storedConfirmationRowSchema = z.object({
  confirmationId: z.string(),
  tenantId: z.string(),
  userId: z.string(),
  sessionId: z.string(),
  entity: z.string(),
  action: z.string(),
  idsJson: z.string(),
  paramsJson: z.string(),
  payloadHash: z.string(),
  summary: z.string(),
  status: z.string(),
  expiresAt: numericTimestampSchema,
  consumedAt: numericTimestampSchema.nullable(),
  createdAt: numericTimestampSchema,
});

const uiEventTypeSchema = z.enum(["query", "expand", "action", "confirm"]);
const confirmationStatusSchema = z.enum([
  "pending",
  "consumed",
  "expired",
  "cancelled",
]);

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

function toSessionRecord(raw: unknown): SessionRecord {
  const parsed = storedSessionRowSchema.safeParse(raw);
  if (!parsed.success) {
    throw new TalvyError("INTERNAL_ERROR", "Stored session row failed validation", {
      details: parsed.error.issues,
    });
  }
  const row = parsed.data;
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

const MAX_SHORT_REF_RETRIES = 16;
const MAX_CACHED_REF_SCOPES = 1000;

function toRefRecord(raw: unknown): SelectionRefRecord {
  const parsed = storedRefRowSchema.safeParse(raw);
  if (!parsed.success) {
    throw new TalvyError("INTERNAL_ERROR", "Stored ref row failed validation", {
      details: parsed.error.issues,
    });
  }
  const row = parsed.data;
  return {
    refId: decodeScopedRefId(row.refId),
    entity: row.entity,
    ids: parseJsonColumn(row.idsJson, entityIdsSchema, "selection ref ids"),
    query: parseJsonColumn(row.queryJson, recordSchema, "selection ref query"),
    stale: row.stale,
    createdTurn: row.createdTurn,
    expiresAt: row.expiresAt,
  };
}

function toUiStateRow(raw: unknown): UiStateRow {
  const parsed = storedUiStateRowSchema.safeParse(raw);
  if (!parsed.success) {
    throw new TalvyError("INTERNAL_ERROR", "Stored UI state row failed validation", {
      details: parsed.error.issues,
    });
  }
  return parsed.data;
}

function toLedgerEntryRecord(raw: unknown): LedgerEntryRecord {
  const parsed = storedLedgerRowSchema.safeParse(raw);
  if (!parsed.success) {
    throw new TalvyError("INTERNAL_ERROR", "Stored ledger row failed validation", {
      details: parsed.error.issues,
    });
  }
  const row = parsed.data;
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

function toUiEventRecord(raw: unknown): UiEventRecord {
  const parsed = storedUiEventRowSchema.safeParse(raw);
  if (!parsed.success) {
    throw new TalvyError("INTERNAL_ERROR", "Stored UI event row failed validation", {
      details: parsed.error.issues,
    });
  }
  const row = parsed.data;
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

function toConfirmationRecord(raw: unknown): PendingConfirmationRecord {
  const parsed = storedConfirmationRowSchema.safeParse(raw);
  if (!parsed.success) {
    throw new TalvyError(
      "INTERNAL_ERROR",
      "Stored confirmation row failed validation",
      { details: parsed.error.issues },
    );
  }
  const row = parsed.data;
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

function compositeSessionWhere(key: SessionKey) {
  return {
    tenantId_userId_sessionId: {
      tenantId: key.tenantId,
      userId: key.userId,
      sessionId: key.sessionId,
    },
  };
}

function requireUiStateModel(prisma: PrismaSessionStoreClient): PrismaUiStateModelDelegate {
  // Missing at runtime when the client was generated from a schema older than v0.4.
  const delegate: PrismaUiStateModelDelegate | undefined = prisma.talvyUiState;
  if (delegate === undefined) {
    throw new TalvyError("INTERNAL_ERROR", "The Prisma client has no TalvyUiState model", {
      hint: "Copy the TalvyUiState model from TALVY_PRISMA_SESSION_SCHEMA into schema.prisma, then run prisma migrate and prisma generate.",
    });
  }
  return delegate;
}

export function createPrismaSessionStore(
  prisma: PrismaSessionStoreClient,
  options?: PrismaSessionStoreOptions,
): SessionStore {
  const now = options?.now ?? Date.now;
  const nextSeqByScope = new Map<string, number>();

  const rememberNextSeq = (scopePrefix: string, nextSeq: number): void => {
    const existing = nextSeqByScope.get(scopePrefix);
    const updated = existing !== undefined ? Math.max(existing, nextSeq) : nextSeq;
    nextSeqByScope.delete(scopePrefix);
    nextSeqByScope.set(scopePrefix, updated);
    if (nextSeqByScope.size > MAX_CACHED_REF_SCOPES) {
      const oldest = nextSeqByScope.keys().next().value;
      if (oldest !== undefined) {
        nextSeqByScope.delete(oldest);
      }
    }
  };
  const getOrCreateSession = async (key: SessionKey): Promise<SessionRecord> => {
    const timestamp = now();
    const row = await invokeUpsert(prisma.talvySession, {
      where: compositeSessionWhere(key),
      create: {
        tenantId: key.tenantId,
        userId: key.userId,
        sessionId: key.sessionId,
        currentTurn: 0,
        currentEpoch: 0,
        epochStartTurn: 0,
        epochTokensEst: 0,
        milestoneJson: null,
        updatedAt: timestamp,
      },
      update: {},
    });
    return toSessionRecord(row);
  };

  async function decide(
    key: SessionKey, confirmationId: string, nowMs: number | undefined, decision: "consumed" | "cancelled",
  ): Promise<ConsumeConfirmationResult> {
    const currentTime = nowMs ?? now();

    const updated = await invokeUpdateMany(prisma.talvyConfirmation, {
      where: {
        confirmationId,
        tenantId: key.tenantId,
        userId: key.userId,
        sessionId: key.sessionId,
        status: "pending",
        expiresAt: { gt: currentTime },
      },
      data: {
        status: decision,
        consumedAt: decision === "consumed" ? currentTime : null,
      },
    });

    if (updated.count === 1) {
      const consumedRow = await invokeFindFirst(prisma.talvyConfirmation, {
        where: {
          confirmationId,
          tenantId: key.tenantId,
          userId: key.userId,
          sessionId: key.sessionId,
        },
      });
      if (consumedRow === null) {
        throw new TalvyError(
          "INTERNAL_ERROR",
          "Confirmation was consumed but could not be reloaded",
        );
      }
      return { ok: true, record: toConfirmationRecord(consumedRow) };
    }

    const existingRaw = await invokeFindFirst(prisma.talvyConfirmation, {
      where: {
        confirmationId,
        tenantId: key.tenantId,
        userId: key.userId,
        sessionId: key.sessionId,
      },
    });
    if (existingRaw === null) {
      return { ok: false, reason: "not_found" };
    }

    const existing = toConfirmationRecord(existingRaw);
    switch (existing.status) {
      case "consumed":
        return { ok: false, reason: "already_consumed" };
      case "cancelled":
        return { ok: false, reason: "cancelled" };
      case "expired":
        return { ok: false, reason: "expired" };
      case "pending":
        if (existing.expiresAt <= currentTime) {
          await invokeUpdateMany(prisma.talvyConfirmation, {
            where: {
              confirmationId,
              tenantId: key.tenantId,
              userId: key.userId,
              sessionId: key.sessionId,
              status: "pending",
              expiresAt: { lte: currentTime },
            },
            data: { status: "expired" },
          });
          return { ok: false, reason: "expired" };
        }
        return { ok: false, reason: "already_consumed" };
      default: {
        const _exhaustive: never = existing.status;
        return _exhaustive;
      }
    }
  }

  const PRUNE_BATCH_SIZE = 500;

  return {
    async pruneExpired({ olderThanMs }) {
      const cutoff = pruneCutoff(now(), olderThanMs);
      const old = { lt: cutoff };
      const recent = { gte: cutoff };
      const select = { tenantId: true, userId: true, sessionId: true } as const;
      const keys = async (model: object, where: Record<string, unknown>, take?: number) =>
        z.array(storedSessionRowSchema.pick(select)).parse(
          await invokeFindMany(model, take !== undefined ? { select, where, take } : { select, where }),
        );
      await invokeDeleteMany(prisma.talvyConfirmation, { where: { expiresAt: { lte: cutoff } } });
      while (true) {
        const refs = await invokeFindMany(prisma.talvyRef, {
          where: { expiresAt: { lte: cutoff } },
          select: { refId: true },
          take: PRUNE_BATCH_SIZE,
        });
        if (refs.length === 0) break;
        await pruneStoredRefs(
          refs.map((row) => z.string().parse(row["refId"])),
          (ids) => invokeUpdateMany(prisma.talvyRef, {
            where: { refId: { in: ids } }, data: { stale: true, entity: "", idsJson: "[]", queryJson: "{}" },
          }),
          (ids) => invokeDeleteMany(prisma.talvyRef, { where: { refId: { in: ids } } }),
        );
        if (refs.length < PRUNE_BATCH_SIZE) break;
      }
      const uiStateModel: PrismaUiStateModelDelegate | undefined = prisma.talvyUiState;
      const liveExpiry = { gt: cutoff };
      const seenActiveKeys = new Set<string>();
      while (true) {
        const batch = await keys(prisma.talvySession, { updatedAt: old }, PRUNE_BATCH_SIZE);
        const candidates = batch.filter(
          (k) => !seenActiveKeys.has(`${k.tenantId}\0${k.userId}\0${k.sessionId}`),
        );
        if (candidates.length === 0) break;
        const scopeFilter = { OR: candidates };
        const active = [
          ...await keys(prisma.talvyConfirmation, { AND: [scopeFilter, { expiresAt: liveExpiry }] }),
          ...await keys(prisma.talvyRef, { AND: [scopeFilter, { expiresAt: liveExpiry }] }),
          ...await keys(prisma.talvyLedgerEntry, { AND: [scopeFilter, { createdAt: recent }] }),
          ...await keys(prisma.talvyUiEvent, { AND: [scopeFilter, { createdAt: recent }] }),
          ...(uiStateModel !== undefined
            ? await keys(uiStateModel, { AND: [scopeFilter, { updatedAt: recent }] })
            : []),
        ];
        const toDelete = idleSessions(candidates, active);
        for (const k of active) {
          seenActiveKeys.add(`${k.tenantId}\0${k.userId}\0${k.sessionId}`);
        }
        for (const key of toDelete) {
          await invokeDeleteMany(prisma.talvyLedgerEntry, { where: { ...key, createdAt: old } });
          await invokeDeleteMany(prisma.talvyUiEvent, { where: { ...key, createdAt: old } });
          if (uiStateModel !== undefined) {
            await invokeDeleteMany(uiStateModel, { where: { ...key, updatedAt: old } });
          }
          await invokeDeleteMany(prisma.talvySession, { where: { ...key, updatedAt: old } });
        }
        if (batch.length < PRUNE_BATCH_SIZE || toDelete.length === 0) break;
      }
    },
    ...createUiStateMethods({
      async list(key, limit) {
        const rows = await invokeFindMany(requireUiStateModel(prisma), {
          where: { tenantId: key.tenantId, userId: key.userId, sessionId: key.sessionId },
          select: { stateKey: true, valueJson: true },
          take: limit,
        });
        return rows.map(toUiStateRow);
      },
      async upsert(key, { stateKey, valueJson }) {
        const id = {
          tenantId: key.tenantId,
          userId: key.userId,
          sessionId: key.sessionId,
          stateKey,
        };
        const updatedAt = now();
        await invokeUpsert(requireUiStateModel(prisma), {
          where: { tenantId_userId_sessionId_stateKey: id },
          create: { ...id, valueJson, updatedAt },
          update: { valueJson, updatedAt },
        });
      },
      async remove(key, stateKey) {
        await invokeDeleteMany(requireUiStateModel(prisma), {
          where: {
            tenantId: key.tenantId,
            userId: key.userId,
            sessionId: key.sessionId,
            stateKey,
          },
        });
      },
    }),

    getOrCreateSession,

    async updateSession(key: SessionKey, patch: SessionUpdatePatch) {
      await getOrCreateSession(key);

      const data: Record<string, unknown> = {
        updatedAt: now(),
      };
      if (patch.currentTurn !== undefined) {
        data["currentTurn"] = patch.currentTurn;
      }
      if (patch.currentEpoch !== undefined) {
        data["currentEpoch"] = patch.currentEpoch;
      }
      if (patch.epochStartTurn !== undefined) {
        data["epochStartTurn"] = patch.epochStartTurn;
      }
      if (patch.epochTokensEst !== undefined) {
        data["epochTokensEst"] = patch.epochTokensEst;
      }
      if (patch.milestone !== undefined) {
        data["milestoneJson"] =
          patch.milestone === null ? null : JSON.stringify(patch.milestone);
      }

      const updated = await invokeUpdate(prisma.talvySession, {
        where: compositeSessionWhere(key),
        data,
      });
      return toSessionRecord(updated);
    },

    async saveRef(key: SessionKey, input: SaveRefInput) {
      const createdAt = now();
      const expiresAt = createdAt + input.ttlMs;
      const scopePrefix = await sessionRefScopePrefix(key);
      const readNextSeqFromDb = async (): Promise<number> => {
        const existingRows = await invokeFindMany(prisma.talvyRef, {
          where: {
            tenantId: key.tenantId,
            userId: key.userId,
            sessionId: key.sessionId,
          },
          select: { refId: true },
        });
        const existingIds = existingRows
          .map((r) => (typeof r["refId"] === "string" ? r["refId"] : ""))
          .filter((id) => id.length > 0);
        return nextShortRefSequence(existingIds);
      };
      const cachedSeq = nextSeqByScope.get(scopePrefix);
      let seq = cachedSeq ?? (await readNextSeqFromDb());

      for (let attempt = 0; attempt < MAX_SHORT_REF_RETRIES; attempt += 1) {
        const shortRef = formatShortRef(seq);
        const storedRefId = `${scopePrefix}${shortRef}`;
        try {
          await invokeCreate(prisma.talvyRef, {
            data: {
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
            },
          });
          rememberNextSeq(scopePrefix, seq + 1);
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
          if (isPrismaUniqueError(error) && attempt + 1 < MAX_SHORT_REF_RETRIES) {
            const refreshed = await readNextSeqFromDb();
            seq = Math.max(seq + 1, refreshed);
            rememberNextSeq(scopePrefix, seq);
            continue;
          }
          throw error;
        }
      }

      throw new TalvyError("INTERNAL_ERROR", "Failed to allocate unique session reference");
    },

    async getRef(key: SessionKey, refId: string) {
      const scopedId = await encodeScopedRefId(key, refId);
      const row = await invokeFindFirst(prisma.talvyRef, {
        where: {
          refId: { in: [scopedId, refId] },
          tenantId: key.tenantId,
          userId: key.userId,
          sessionId: key.sessionId,
        },
      });
      return row === null || row["entity"] === "" ? null : toRefRecord(row);
    },

    async invalidateRefs(key: SessionKey, entity?: string) {
      const where: Record<string, unknown> = {
        tenantId: key.tenantId,
        userId: key.userId,
        sessionId: key.sessionId,
      };
      if (entity !== undefined) {
        where["entity"] = entity;
      }
      await invokeUpdateMany(prisma.talvyRef, {
        where,
        data: { stale: true },
      });
    },

    async appendLedgerEntry(key: SessionKey, entry: LedgerEntryInput) {
      const id = nextId("led");
      const createdAt = now();

      await invokeCreate(prisma.talvyLedgerEntry, {
        data: {
          id,
          tenantId: key.tenantId,
          userId: key.userId,
          sessionId: key.sessionId,
          epoch: entry.epoch,
          turn: entry.turn,
          kind: entry.kind,
          payloadJson: JSON.stringify(entry.payload),
          createdAt,
        },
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
      const where: Record<string, unknown> = {
        tenantId: key.tenantId,
        userId: key.userId,
        sessionId: key.sessionId,
      };
      if (options.epoch !== undefined) {
        where["epoch"] = options.epoch;
      }
      if (options.kind !== undefined) {
        where["kind"] = options.kind;
      }

      if (options.limit !== undefined) {
        if (options.limit <= 0) {
          return [];
        }
        const rows = await invokeFindMany(prisma.talvyLedgerEntry, {
          where,
          orderBy: { seq: "desc" },
          take: options.limit,
        });
        return [...rows].reverse().map(toLedgerEntryRecord);
      }

      const rows = await invokeFindMany(prisma.talvyLedgerEntry, {
        where,
        orderBy: { seq: "asc" },
      });
      return rows.map(toLedgerEntryRecord);
    },

    async appendUiEvent(key: SessionKey, input: AppendUiEventInput) {
      const id = nextId("ui");
      const createdAt = now();

      await invokeCreate(prisma.talvyUiEvent, {
        data: {
          id,
          tenantId: key.tenantId,
          userId: key.userId,
          sessionId: key.sessionId,
          entity: input.entity,
          eventType: input.eventType,
          summaryJson: JSON.stringify(input.summary),
          consumedAtTurn: null,
          createdAt,
        },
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
      // Every query inside $transaction must run on tx (not outer prisma) to avoid SQLite
      // write-lock deadlocks and guarantee atomic single-consumer event claiming.
      return prisma.$transaction(async (tx) => {
        const pendingRows = await invokeFindMany(tx.talvyUiEvent, {
          where: {
            tenantId: key.tenantId,
            userId: key.userId,
            sessionId: key.sessionId,
            consumedAtTurn: null,
          },
          orderBy: { seq: "asc" },
        });

        if (pendingRows.length === 0) {
          return [];
        }

        const parsedPending = pendingRows.map(toUiEventRecord);
        const claimed: UiEventRecord[] = [];
        for (const row of parsedPending) {
          const updated = await invokeUpdateMany(tx.talvyUiEvent, {
            where: {
              id: row.id,
              tenantId: key.tenantId,
              userId: key.userId,
              sessionId: key.sessionId,
              consumedAtTurn: null,
            },
            data: { consumedAtTurn: turn },
          });
          if (updated.count === 1) {
            claimed.push({ ...row, consumedAtTurn: turn });
          }
        }

        return claimed;
      });
    },

    async listRecentUiEvents(key: SessionKey, limit: number) {
      if (limit <= 0) {
        return [];
      }
      const rows = await invokeFindMany(prisma.talvyUiEvent, {
        where: {
          tenantId: key.tenantId,
          userId: key.userId,
          sessionId: key.sessionId,
        },
        orderBy: { seq: "desc" },
        take: limit,
      });
      return [...rows].reverse().map(toUiEventRecord);
    },

    async createConfirmation(key: SessionKey, input: CreateConfirmationInput) {
      const confirmationId = nextId("conf");
      const createdAt = now();
      const expiresAt = createdAt + input.ttlMs;

      await invokeCreate(prisma.talvyConfirmation, {
        data: {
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
        },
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
      const row = await invokeFindFirst(prisma.talvyConfirmation, {
        where: {
          confirmationId,
          tenantId: key.tenantId,
          userId: key.userId,
          sessionId: key.sessionId,
        },
      });
      return row === null ? null : toConfirmationRecord(row);
    },

    consumeConfirmation: (key, id, time) => decide(key, id, time, "consumed"),
    cancelPendingConfirmation: (key, id, time) => decide(key, id, time, "cancelled"),
  };
}
