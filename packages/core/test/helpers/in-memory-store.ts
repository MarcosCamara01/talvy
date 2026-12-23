import {
  createUiStateMethods,
  type AppendUiEventInput,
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
} from "../../src/index.js";

interface SessionBucket {
  session: SessionRecord;
  refs: Map<string, SelectionRefRecord>;
  refSeq: number;
  ledger: LedgerEntryRecord[];
  uiEvents: UiEventRecord[];
  confirmations: Map<string, PendingConfirmationRecord>;
  uiState: Map<string, string>;
}

export interface InMemoryTestStoreOptions {
  readonly now?: () => number;
}

export interface InMemoryTestStore extends SessionStore {
  tamperConfirmationHash(key: SessionKey, confirmationId: string, payloadHash: string): void;
  cancelConfirmation(key: SessionKey, confirmationId: string): void;
}

function serializeKey(key: SessionKey): string {
  return JSON.stringify([key.tenantId, key.userId, key.sessionId]);
}

export function createInMemoryTestStore(
  options?: InMemoryTestStoreOptions,
): InMemoryTestStore {
  const now = options?.now ?? Date.now;
  const buckets = new Map<string, SessionBucket>();
  let sequence = 0;

  const nextId = (prefix: string): string => {
    sequence += 1;
    return `${prefix}_${sequence}`;
  };

  const getOrCreateBucket = (key: SessionKey): SessionBucket => {
    const id = serializeKey(key);
    const existing = buckets.get(id);
    if (existing !== undefined) {
      return existing;
    }
    const created: SessionBucket = {
      session: {
        tenantId: key.tenantId,
        userId: key.userId,
        sessionId: key.sessionId,
        currentTurn: 0,
        currentEpoch: 0,
        epochStartTurn: 0,
        epochTokensEst: 0,
        milestone: null,
        updatedAt: now(),
      },
      refs: new Map(),
      refSeq: 0,
      ledger: [],
      uiEvents: [],
      confirmations: new Map(),
      uiState: new Map(),
    };
    buckets.set(id, created);
    return created;
  };

  return {
    ...createUiStateMethods({
      async list(key, limit) {
        const entries = [...(buckets.get(serializeKey(key))?.uiState ?? [])];
        return entries.slice(0, limit).map(([stateKey, valueJson]) => ({ stateKey, valueJson }));
      },
      async upsert(key, { stateKey, valueJson }) {
        getOrCreateBucket(key).uiState.set(stateKey, valueJson);
      },
      async remove(key, stateKey) {
        buckets.get(serializeKey(key))?.uiState.delete(stateKey);
      },
    }),

    async getOrCreateSession(key) {
      return getOrCreateBucket(key).session;
    },

    async updateSession(key, patch: SessionUpdatePatch) {
      const bucket = getOrCreateBucket(key);
      const prev = bucket.session;
      const updated: SessionRecord = {
        tenantId: prev.tenantId,
        userId: prev.userId,
        sessionId: prev.sessionId,
        currentTurn: patch.currentTurn ?? prev.currentTurn,
        currentEpoch: patch.currentEpoch ?? prev.currentEpoch,
        epochStartTurn: patch.epochStartTurn ?? prev.epochStartTurn,
        epochTokensEst: patch.epochTokensEst ?? prev.epochTokensEst,
        milestone: patch.milestone !== undefined ? patch.milestone : prev.milestone,
        updatedAt: now(),
      };
      bucket.session = updated;
      return updated;
    },

    async saveRef(key, input: SaveRefInput) {
      const bucket = getOrCreateBucket(key);
      bucket.refSeq += 1;
      const record: SelectionRefRecord = {
        refId: `r${bucket.refSeq}`,
        entity: input.entity,
        ids: [...input.ids],
        query: { ...input.query },
        stale: false,
        createdTurn: input.createdTurn,
        expiresAt: now() + input.ttlMs,
      };
      bucket.refs.set(record.refId, record);
      return record;
    },

    async getRef(key, refId) {
      const bucket = buckets.get(serializeKey(key));
      if (bucket === undefined) {
        return null;
      }
      return bucket.refs.get(refId) ?? null;
    },

    async invalidateRefs(key, entity) {
      const bucket = buckets.get(serializeKey(key));
      if (bucket === undefined) {
        return;
      }
      for (const [refId, record] of bucket.refs.entries()) {
        if (entity === undefined || record.entity === entity) {
          bucket.refs.set(refId, { ...record, stale: true });
        }
      }
    },

    async appendLedgerEntry(key, entry: LedgerEntryInput) {
      const bucket = getOrCreateBucket(key);
      const id = nextId("led");
      const createdAt = now();
      let record: LedgerEntryRecord;
      switch (entry.kind) {
        case "message":
          record = {
            id,
            epoch: entry.epoch,
            turn: entry.turn,
            kind: "message",
            payload: entry.payload,
            createdAt,
          };
          break;
        case "selection":
          record = {
            id,
            epoch: entry.epoch,
            turn: entry.turn,
            kind: "selection",
            payload: entry.payload,
            createdAt,
          };
          break;
        case "mutation":
          record = {
            id,
            epoch: entry.epoch,
            turn: entry.turn,
            kind: "mutation",
            payload: entry.payload,
            createdAt,
          };
          break;
        default: {
          const _exhaustive: never = entry;
          return _exhaustive;
        }
      }
      bucket.ledger.push(record);
      return record;
    },

    async listLedgerEntries(key, options: ListLedgerEntriesOptions) {
      const bucket = buckets.get(serializeKey(key));
      if (bucket === undefined) {
        return [];
      }
      const filtered = bucket.ledger.filter((entry) => {
        if (options.epoch !== undefined && entry.epoch !== options.epoch) {
          return false;
        }
        if (options.kind !== undefined && entry.kind !== options.kind) {
          return false;
        }
        return true;
      });
      if (options.limit !== undefined && filtered.length > options.limit) {
        return filtered.slice(filtered.length - options.limit);
      }
      return filtered;
    },

    async appendUiEvent(key, input: AppendUiEventInput) {
      const bucket = getOrCreateBucket(key);
      const record: UiEventRecord = {
        id: nextId("ui"),
        entity: input.entity,
        eventType: input.eventType,
        summary: { ...input.summary },
        consumedAtTurn: null,
        createdAt: now(),
      };
      bucket.uiEvents.push(record);
      return record;
    },

    async consumePendingUiEvents(key, turn) {
      const bucket = buckets.get(serializeKey(key));
      if (bucket === undefined) {
        return [];
      }
      const consumed: UiEventRecord[] = [];
      bucket.uiEvents = bucket.uiEvents.map((event) => {
        if (event.consumedAtTurn !== null) {
          return event;
        }
        const updated: UiEventRecord = { ...event, consumedAtTurn: turn };
        consumed.push(updated);
        return updated;
      });
      return consumed;
    },

    async listRecentUiEvents(key, limit) {
      const bucket = buckets.get(serializeKey(key));
      if (bucket === undefined) {
        return [];
      }
      if (bucket.uiEvents.length <= limit) {
        return [...bucket.uiEvents];
      }
      return bucket.uiEvents.slice(bucket.uiEvents.length - limit);
    },

    async createConfirmation(key, input: CreateConfirmationInput) {
      const bucket = getOrCreateBucket(key);
      const createdAt = now();
      const record: PendingConfirmationRecord = {
        confirmationId: nextId("conf"),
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
        expiresAt: createdAt + input.ttlMs,
        consumedAt: null,
        createdAt,
      };
      bucket.confirmations.set(record.confirmationId, record);
      return record;
    },

    async getConfirmation(key, confirmationId) {
      const bucket = buckets.get(serializeKey(key));
      if (bucket === undefined) {
        return null;
      }
      return bucket.confirmations.get(confirmationId) ?? null;
    },

    async consumeConfirmation(key, confirmationId, nowMs): Promise<ConsumeConfirmationResult> {
      const bucket = buckets.get(serializeKey(key));
      if (bucket === undefined) {
        return { ok: false, reason: "not_found" };
      }
      const existing = bucket.confirmations.get(confirmationId);
      if (existing === undefined) {
        return { ok: false, reason: "not_found" };
      }
      if (existing.status === "consumed") {
        return { ok: false, reason: "already_consumed" };
      }
      if (existing.status === "cancelled") {
        return { ok: false, reason: "cancelled" };
      }
      const currentTime = nowMs ?? now();
      if (existing.status === "expired" || existing.expiresAt <= currentTime) {
        bucket.confirmations.set(confirmationId, { ...existing, status: "expired" });
        return { ok: false, reason: "expired" };
      }
      const consumed: PendingConfirmationRecord = {
        ...existing,
        status: "consumed",
        consumedAt: currentTime,
      };
      bucket.confirmations.set(confirmationId, consumed);
      return { ok: true, record: consumed };
    },

    tamperConfirmationHash(key, confirmationId, payloadHash) {
      const bucket = buckets.get(serializeKey(key));
      const existing = bucket?.confirmations.get(confirmationId);
      if (bucket !== undefined && existing !== undefined) {
        bucket.confirmations.set(confirmationId, { ...existing, payloadHash });
      }
    },

    cancelConfirmation(key, confirmationId) {
      const bucket = buckets.get(serializeKey(key));
      const existing = bucket?.confirmations.get(confirmationId);
      if (bucket !== undefined && existing !== undefined) {
        bucket.confirmations.set(confirmationId, { ...existing, status: "cancelled" });
      }
    },
  };
}
