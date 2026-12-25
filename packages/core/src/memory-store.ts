import { TalvyError } from "./errors.js";
import {
  formatShortRef,
  type LedgerEntryRecord,
  type PendingConfirmationRecord,
  type SelectionRefRecord,
  type SessionRecord,
  type SessionStore,
  type UiEventRecord,
} from "./store.js";
import type { SessionKey } from "./types.js";
import { createUiStateMethods } from "./ui-state.js";

const DEFAULT_MAX_SESSIONS = 1_000;
const DEFAULT_MAX_ENTRIES_PER_SESSION = 1_000;

export interface MemorySessionStoreOptions {
  readonly now?: () => number;
  /** Sessions kept at once (default 1000). A new session beyond it drops the least recently used one. */
  readonly maxSessions?: number;
  /** Refs, each kind of ledger entry, UI events and confirmations kept per session, counted apart (default 1000). */
  readonly maxEntriesPerSession?: number;
}

interface MemorySession {
  record: SessionRecord;
  lastRef: number;
  readonly refs: Map<string, SelectionRefRecord>;
  readonly ledger: LedgerEntryRecord[];
  readonly uiEvents: (Omit<UiEventRecord, "consumedAtTurn"> & { consumedAtTurn: number | null })[];
  readonly confirmations: Map<string, PendingConfirmationRecord>;
  readonly uiState: Map<string, string>;
}

/** Copies through JSON like the SQL stores, so callers never share an object with the store. */
function jsonCopy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

function assertLimit(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new TalvyError("INVALID_INPUT", `Memory session store "${name}" must be a positive integer`);
  }
  return value;
}

function keepNewest(entries: unknown[] | Map<string, unknown>, limit: number): void {
  if (Array.isArray(entries)) {
    entries.splice(0, Math.max(0, entries.length - limit));
    return;
  }
  for (const key of entries.keys()) {
    if (entries.size <= limit) {
      return;
    }
    entries.delete(key);
  }
}

function newId(prefix: string): string {
  return `${prefix}_${globalThis.crypto.randomUUID()}`;
}

/**
 * A session store that needs no database or migration, for development, tests and single-process apps.
 *
 * It follows the same rules as the SQL stores, but the sessions live in this process. A restart loses them, and a
 * second server process does not see them, so use a SQL store in production.
 */
export function createMemorySessionStore(options?: MemorySessionStoreOptions): SessionStore {
  const now = options?.now ?? Date.now;
  const maxSessions = assertLimit(options?.maxSessions ?? DEFAULT_MAX_SESSIONS, "maxSessions");
  const maxEntries = assertLimit(
    options?.maxEntriesPerSession ?? DEFAULT_MAX_ENTRIES_PER_SESSION,
    "maxEntriesPerSession",
  );
  /** Ordered from least to most recently used. */
  const sessions = new Map<string, MemorySession>();
  let highestDroppedRef = 0;

  const find = (key: SessionKey): MemorySession | undefined => {
    const id = JSON.stringify([key.tenantId, key.userId, key.sessionId]);
    const session = sessions.get(id);
    if (session !== undefined) {
      sessions.delete(id);
      sessions.set(id, session);
    }
    return session;
  };

  const open = (key: SessionKey): MemorySession => {
    const existing = find(key);
    if (existing !== undefined) {
      return existing;
    }
    for (const [id, oldest] of sessions) {
      if (sessions.size < maxSessions) {
        break;
      }
      highestDroppedRef = Math.max(highestDroppedRef, oldest.lastRef);
      sessions.delete(id);
    }
    const { tenantId, userId, sessionId } = key;
    const created: MemorySession = {
      record: {
        tenantId,
        userId,
        sessionId,
        currentTurn: 0,
        currentEpoch: 0,
        epochStartTurn: 0,
        epochTokensEst: 0,
        milestone: null,
        updatedAt: now(),
      },
      // A dropped session can come back with "r1" still in the model's context, and that name must not select other rows.
      lastRef: highestDroppedRef,
      refs: new Map(),
      ledger: [],
      uiEvents: [],
      confirmations: new Map(),
      uiState: new Map(),
    };
    sessions.set(JSON.stringify([tenantId, userId, sessionId]), created);
    return created;
  };

  return {
    ...createUiStateMethods({
      async list(key, limit) {
        const rows = [...(find(key)?.uiState ?? [])];
        return rows.slice(0, limit).map(([stateKey, valueJson]) => ({ stateKey, valueJson }));
      },
      async upsert(key, { stateKey, valueJson }) {
        open(key).uiState.set(stateKey, valueJson);
      },
      async remove(key, stateKey) {
        find(key)?.uiState.delete(stateKey);
      },
    }),

    async getOrCreateSession(key) {
      return jsonCopy(open(key).record);
    },

    async updateSession(key, patch) {
      const session = open(key);
      const { record } = session;
      session.record = {
        ...record,
        currentTurn: patch.currentTurn ?? record.currentTurn,
        currentEpoch: patch.currentEpoch ?? record.currentEpoch,
        epochStartTurn: patch.epochStartTurn ?? record.epochStartTurn,
        epochTokensEst: patch.epochTokensEst ?? record.epochTokensEst,
        milestone: patch.milestone === undefined ? record.milestone : jsonCopy(patch.milestone),
        updatedAt: now(),
      };
      return jsonCopy(session.record);
    },

    async saveRef(key, { ttlMs, ...input }) {
      const session = open(key);
      session.lastRef += 1;
      const ref: SelectionRefRecord = {
        ...jsonCopy(input),
        refId: formatShortRef(session.lastRef),
        stale: false,
        expiresAt: now() + ttlMs,
      };
      session.refs.set(ref.refId, ref);
      keepNewest(session.refs, maxEntries);
      return jsonCopy(ref);
    },

    async getRef(key, refId) {
      return jsonCopy(find(key)?.refs.get(refId) ?? null);
    },

    async invalidateRefs(key, entity) {
      const refs = find(key)?.refs;
      for (const [refId, ref] of refs ?? []) {
        if (entity === undefined || ref.entity === entity) {
          refs?.set(refId, { ...ref, stale: true });
        }
      }
    },

    async appendLedgerEntry(key, entry) {
      const { ledger } = open(key);
      const record: LedgerEntryRecord = { ...jsonCopy(entry), id: newId("led"), createdAt: now() };
      ledger.push(record);
      // Only entries of the same kind, or a few searches would drop the receipt of an action that ran.
      if (ledger.filter(({ kind }) => kind === entry.kind).length > maxEntries) {
        ledger.splice(ledger.findIndex(({ kind }) => kind === entry.kind), 1);
      }
      return jsonCopy(record);
    },

    async listLedgerEntries(key, { epoch, kind, limit }) {
      const matching = (find(key)?.ledger ?? []).filter(
        (entry) =>
          (epoch === undefined || entry.epoch === epoch) && (kind === undefined || entry.kind === kind),
      );
      return jsonCopy(limit === undefined ? matching : limit <= 0 ? [] : matching.slice(-limit));
    },

    async appendUiEvent(key, input) {
      const { uiEvents } = open(key);
      const event = { ...jsonCopy(input), id: newId("ui"), consumedAtTurn: null, createdAt: now() };
      uiEvents.push(event);
      keepNewest(uiEvents, maxEntries);
      return jsonCopy(event);
    },

    async consumePendingUiEvents(key, turn) {
      const pending = (find(key)?.uiEvents ?? []).filter((event) => event.consumedAtTurn === null);
      for (const event of pending) {
        event.consumedAtTurn = turn;
      }
      return jsonCopy(pending);
    },

    async listRecentUiEvents(key, limit) {
      return limit <= 0 ? [] : jsonCopy((find(key)?.uiEvents ?? []).slice(-limit));
    },

    async createConfirmation(key, { ttlMs, ...input }) {
      const { confirmations } = open(key);
      const createdAt = now();
      const record: PendingConfirmationRecord = {
        ...jsonCopy(input),
        confirmationId: newId("conf"),
        tenantId: key.tenantId,
        userId: key.userId,
        sessionId: key.sessionId,
        status: "pending",
        expiresAt: createdAt + ttlMs,
        consumedAt: null,
        createdAt,
      };
      confirmations.set(record.confirmationId, record);
      keepNewest(confirmations, maxEntries);
      return jsonCopy(record);
    },

    async getConfirmation(key, confirmationId) {
      return jsonCopy(find(key)?.confirmations.get(confirmationId) ?? null);
    },

    // Nothing in here may await, because one uninterrupted run is what lets a single caller win a race.
    async consumeConfirmation(key, confirmationId, nowMs) {
      const confirmations = find(key)?.confirmations;
      const existing = confirmations?.get(confirmationId);
      if (confirmations === undefined || existing === undefined) {
        return { ok: false, reason: "not_found" };
      }
      switch (existing.status) {
        case "consumed":
          return { ok: false, reason: "already_consumed" };
        case "cancelled":
          return { ok: false, reason: "cancelled" };
        case "expired":
          return { ok: false, reason: "expired" };
        case "pending": {
          const currentTime = nowMs ?? now();
          if (existing.expiresAt <= currentTime) {
            confirmations.set(confirmationId, { ...existing, status: "expired" });
            return { ok: false, reason: "expired" };
          }
          const record: PendingConfirmationRecord = {
            ...existing,
            status: "consumed",
            consumedAt: currentTime,
          };
          confirmations.set(confirmationId, record);
          return { ok: true, record: jsonCopy(record) };
        }
        default: {
          const _exhaustive: never = existing.status;
          return _exhaustive;
        }
      }
    },
  };
}
