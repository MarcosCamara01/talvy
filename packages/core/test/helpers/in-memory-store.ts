import {
  createMemorySessionStore,
  type MemorySessionStoreOptions,
  type PendingConfirmationRecord,
  type SessionKey,
  type SessionStore,
} from "../../src/index.js";

export interface InMemoryTestStore extends SessionStore {
  tamperConfirmationHash(key: SessionKey, confirmationId: string, payloadHash: string): void;
  cancelConfirmation(key: SessionKey, confirmationId: string): void;
}

/** The memory store, plus two edits that only someone with access to the database could make. */
export function createInMemoryTestStore(options?: MemorySessionStoreOptions): InMemoryTestStore {
  const store = createMemorySessionStore(options);
  const edits = new Map<string, Partial<PendingConfirmationRecord>>();
  const edit = (id: string, patch: Partial<PendingConfirmationRecord>) => {
    edits.set(id, { ...edits.get(id), ...patch });
  };

  return {
    ...store,
    async getConfirmation(key, confirmationId) {
      const record = await store.getConfirmation(key, confirmationId);
      return record === null ? null : { ...record, ...edits.get(confirmationId) };
    },
    async consumeConfirmation(key, confirmationId, nowMs) {
      if (edits.get(confirmationId)?.status === "cancelled") {
        return { ok: false, reason: "cancelled" };
      }
      const result = await store.consumeConfirmation(key, confirmationId, nowMs);
      return result.ok ? { ok: true, record: { ...result.record, ...edits.get(confirmationId) } } : result;
    },
    tamperConfirmationHash(_key, confirmationId, payloadHash) {
      edit(confirmationId, { payloadHash });
    },
    cancelConfirmation(_key, confirmationId) {
      edit(confirmationId, { status: "cancelled" });
    },
  };
}
