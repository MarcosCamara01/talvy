import { beforeEach, describe, expect, it } from "vitest";
import { openShop } from "./shop.js";
import type { CreateConfirmationInput, SessionKey, SessionStore } from "../../src/index.js";

const START = 1_700_000_000_000;

const REF = { entity: "orders", ids: [1, 2], query: { status: "draft" }, createdTurn: 0, ttlMs: 1_000 };
const CONFIRMATION: CreateConfirmationInput = {
  entity: "orders",
  action: "cancel",
  ids: [1],
  params: { reason: "duplicate" },
  payloadHash: "hash",
  summary: "Cancel order 1",
  ttlMs: 1_000,
};

let sessionCount = 0;

/** The rules every session store keeps. Runs against the memory store and against each SQL store. */
export function describeSessionStore(
  name: string,
  openStore: (options: { readonly now: () => number }) => SessionStore | Promise<SessionStore>,
): void {
  describe(`session store contract: ${name}`, () => {
    let time = START;
    let store: SessionStore;
    let key: SessionKey;
    let strangers: readonly SessionKey[];

    beforeEach(async () => {
      time = START;
      store = await openStore({ now: () => time });
      sessionCount += 1;
      key = { tenantId: "acme", userId: "alice", sessionId: `contract-${sessionCount}` };
      strangers = [
        { ...key, tenantId: "globex" },
        { ...key, userId: "mallory" },
        { ...key, sessionId: `${key.sessionId}-other` },
      ];
    });

    it("creates a session once and patches only the given fields", async () => {
      expect(await store.getOrCreateSession(key)).toEqual({
        ...key,
        currentTurn: 0,
        currentEpoch: 0,
        epochStartTurn: 0,
        epochTokensEst: 0,
        milestone: null,
        updatedAt: START,
      });

      const milestone = { epoch: 1, upToTurn: 3, recentSelections: [], recentMutations: [], recentUiEvents: [] };
      time += 5;
      await store.updateSession(key, { currentTurn: 3, milestone });
      await store.updateSession(key, { epochTokensEst: 40 });
      expect(await store.getOrCreateSession(key)).toMatchObject({
        currentTurn: 3,
        currentEpoch: 0,
        epochTokensEst: 40,
        milestone,
        updatedAt: START + 5,
      });

      await store.updateSession(key, { milestone: null });
      expect(await store.getOrCreateSession(key)).toMatchObject({ currentTurn: 3, milestone: null });
      for (const stranger of strangers) {
        expect(await store.getOrCreateSession(stranger)).toMatchObject({ currentTurn: 0 });
      }
    });

    it("numbers refs per session, hides them from other sessions, and keeps expiry and staleness on the record", async () => {
      expect(await store.saveRef(key, REF)).toEqual({
        refId: "r1",
        entity: "orders",
        ids: [1, 2],
        query: { status: "draft" },
        createdTurn: 0,
        stale: false,
        expiresAt: START + 1_000,
      });
      const more = await Promise.all([
        store.saveRef(key, { ...REF, entity: "customers", ids: ["c1"] }),
        store.saveRef(key, REF),
      ]);
      expect(more.map((ref) => ref.refId).sort()).toEqual(["r2", "r3"]);

      for (const stranger of strangers) {
        expect(await store.getRef(stranger, "r1")).toBeNull();
        await store.invalidateRefs(stranger);
      }
      expect(await store.getRef(key, "r9")).toBeNull();

      time += 5_000;
      expect(await store.getRef(key, "r1")).toMatchObject({ stale: false, expiresAt: START + 1_000 });

      await store.invalidateRefs(key, "customers");
      const stale = async () =>
        Object.fromEntries(
          await Promise.all(
            more.map(async ({ refId, entity }) => [entity, (await store.getRef(key, refId))?.stale] as const),
          ),
        );
      expect(await stale()).toEqual({ customers: true, orders: false });
      await store.invalidateRefs(key);
      expect(await stale()).toEqual({ customers: true, orders: true });
      expect((await store.saveRef(key, REF)).refId).toBe("r4");
    });

    it("lists ledger entries oldest first, filtered by epoch and kind, with limit keeping the newest", async () => {
      const say = (epoch: number, content: string) =>
        store.appendLedgerEntry(key, { epoch, turn: 1, kind: "message", payload: { role: "user", content } });
      const first = await say(0, "a");
      await say(1, "b");
      await store.appendLedgerEntry(key, {
        epoch: 1,
        turn: 2,
        kind: "mutation",
        payload: {
          turn: 2,
          receiptId: "rcpt_1",
          entity: "orders",
          action: "cancel",
          ids: [1],
          total: null,
          actor: "agent",
          outcome: "unknown",
        },
      });
      const last = await say(1, "c");
      expect(first).toMatchObject({ kind: "message", payload: { content: "a" }, createdAt: START });
      expect(first.id).not.toBe(last.id);

      const texts = async (options: Parameters<SessionStore["listLedgerEntries"]>[1]) =>
        (await store.listLedgerEntries(key, options)).map((entry) =>
          entry.kind === "message" ? entry.payload.content : entry.kind,
        );
      expect(await texts({})).toEqual(["a", "b", "mutation", "c"]);
      expect(await texts({ epoch: 1, kind: "message" })).toEqual(["b", "c"]);
      expect(await texts({ limit: 2 })).toEqual(["mutation", "c"]);
      expect(await texts({ limit: 0 })).toEqual([]);
      expect((await store.listLedgerEntries(key, { kind: "mutation" }))[0]?.payload).toMatchObject({ outcome: "unknown" });
      for (const stranger of strangers) {
        expect(await store.listLedgerEntries(stranger, {})).toEqual([]);
      }
    });

    it("hands each UI event to one turn and still lists it as recent", async () => {
      for (const page of [1, 2, 3]) {
        await store.appendUiEvent(key, { entity: "orders", eventType: "query", summary: { page } });
      }
      for (const stranger of strangers) {
        expect(await store.consumePendingUiEvents(stranger, 1)).toEqual([]);
        expect(await store.listRecentUiEvents(stranger, 10)).toEqual([]);
      }

      const batches = await Promise.all([
        store.consumePendingUiEvents(key, 4),
        store.consumePendingUiEvents(key, 4),
      ]);
      expect(batches.flat().map((event) => [event.summary["page"], event.consumedAtTurn])).toEqual([
        [1, 4],
        [2, 4],
        [3, 4],
      ]);
      expect((await store.listRecentUiEvents(key, 2)).map((event) => event.summary["page"])).toEqual([2, 3]);
      expect(await store.listRecentUiEvents(key, 0)).toEqual([]);
    });

    it("lets only one decision win and scopes refusals to the caller", async () => {
      const { confirmationId: id } = await store.createConfirmation(key, CONFIRMATION);
      for (const other of strangers) {
        expect(await store.cancelPendingConfirmation(other, id)).toEqual({ ok: false, reason: "not_found" });
      }
      const decisions = await Promise.all([store.cancelPendingConfirmation(key, id), store.consumeConfirmation(key, id)]);
      expect(decisions.filter((decision) => decision.ok)).toHaveLength(1);
      expect(await store.cancelPendingConfirmation(key, id)).toMatchObject({ ok: false });
      const second = await store.createConfirmation(key, CONFIRMATION);
      expect(await store.cancelPendingConfirmation(key, second.confirmationId)).toMatchObject({ ok: true, record: { status: "cancelled" } });
      expect(await store.consumeConfirmation(key, second.confirmationId)).toEqual({ ok: false, reason: "cancelled" });
    });

    it("allows exactly one runtime decision and never changes the winning outcome", async () => {
      const { runtime, refunds } = openShop({ store, now: () => time });
      const ctx = { ...key, roles: [] };
      const staged = await runtime.executeAction(ctx, "orders", "refund", { ids: ["o1"], params: { cents: 5 } });
      if (staged.status !== "awaiting_human_confirmation") throw new Error("Missing confirmation");
      const { confirmationId } = staged.confirmation;
      const before = await store.getConfirmation(key, confirmationId);
      for (const stranger of strangers) {
        await expect(runtime.cancelConfirmation({ ...stranger, roles: [] }, confirmationId, "No"))
          .rejects.toMatchObject({ code: "NOT_FOUND" });
        expect(await store.getConfirmation(key, confirmationId)).toEqual(before);
      }
      expect(await store.listRecentUiEvents(key, 1)).toEqual([]);
      const approve = () => runtime.confirmAction(ctx, confirmationId);
      const refuse = () => runtime.cancelConfirmation(ctx, confirmationId);
      const results = await Promise.allSettled([approve(), refuse(), approve()]);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      const refused = results[1]?.status === "fulfilled";
      const outcome = refused ? "refused" : "executed";
      expect(await runtime.checkApproval(ctx, confirmationId)).toMatchObject({ status: outcome });
      await expect(approve()).rejects.toMatchObject({ code: refused ? "CONFIRMATION_INVALID" : "CONFIRMATION_CONSUMED" });
      await expect(refuse()).rejects.toThrow();
      expect(await runtime.checkApproval(ctx, confirmationId)).toMatchObject({ status: outcome });
      expect(refunds).toEqual(refused ? [] : [5]);
    });

    it("rejects invalid retention periods and prunes through the exact expiry at zero", async () => {
      const expired = await store.createConfirmation(key, CONFIRMATION);
      const live = await store.createConfirmation(key, { ...CONFIRMATION, ttlMs: 1001 });
      for (let i = 0; i < 10; i++) await store.saveRef(key, REF);
      time += 1000;
      for (const olderThanMs of [-1, NaN, Infinity, -Infinity, 0.1, Number.MAX_SAFE_INTEGER + 1]) {
        await expect(store.pruneExpired({ olderThanMs })).rejects.toMatchObject({ code: "INVALID_INPUT" });
      }
      expect(await store.getConfirmation(key, expired.confirmationId)).not.toBeNull();
      await store.pruneExpired({ olderThanMs: 0 });
      expect(await store.getConfirmation(key, expired.confirmationId)).toBeNull();
      expect(await store.getConfirmation(key, live.confirmationId)).toMatchObject({ status: "pending" });
      time += 2;
      await store.pruneExpired({ olderThanMs: 0 });
      const reopened = name === "memory" ? store : await openStore({ now: () => time });
      expect((await reopened.saveRef(key, REF)).refId).toBe("r11");
      for (const ref of ["r1", "r9", "r10"]) expect(await reopened.getRef(key, ref)).toBeNull();
    });

    it("prunes old data without recycling refs or dropping live confirmations", async () => {
      await store.getOrCreateSession(key);
      await store.updateSession(key, { currentTurn: 7 });
      const ref = await store.saveRef(key, REF);
      const old = await store.createConfirmation(key, CONFIRMATION);
      const live = await store.createConfirmation(key, { ...CONFIRMATION, ttlMs: 5000 });
      time += 2000;
      await expect(store.pruneExpired({ olderThanMs: -1 })).rejects.toThrow();
      await store.pruneExpired({ olderThanMs: 500 });
      await store.pruneExpired({ olderThanMs: 500 });
      expect(await store.getRef(key, ref.refId)).toBeNull();
      expect(await store.getConfirmation(key, old.confirmationId)).toBeNull();
      expect(await store.getConfirmation(key, live.confirmationId)).toMatchObject({ status: "pending" });
      expect((await store.getOrCreateSession(key)).currentTurn).toBe(7);
      time += 5000;
      await store.pruneExpired({ olderThanMs: 500 });
      expect((await store.getOrCreateSession(key)).currentTurn).toBe(0);
      expect((await store.saveRef(key, REF)).refId).not.toBe(ref.refId);
    });

    it("consumes a confirmation once, even when two calls race", async () => {
      const staged = await store.createConfirmation(key, CONFIRMATION);
      expect(staged).toMatchObject({
        ...key,
        entity: "orders",
        params: { reason: "duplicate" },
        status: "pending",
        expiresAt: START + 1_000,
        consumedAt: null,
      });
      const id = staged.confirmationId;
      for (const stranger of strangers) {
        expect(await store.getConfirmation(stranger, id)).toBeNull();
        expect(await store.consumeConfirmation(stranger, id)).toEqual({ ok: false, reason: "not_found" });
      }
      expect(await store.getConfirmation(key, id)).toEqual(staged);

      const race = await Promise.all([store.consumeConfirmation(key, id), store.consumeConfirmation(key, id)]);
      expect(race.filter((result) => result.ok)).toHaveLength(1);
      expect(race).toContainEqual({ ok: false, reason: "already_consumed" });
      expect(await store.getConfirmation(key, id)).toMatchObject({ status: "consumed", consumedAt: START });
    });

    it("refuses a confirmation from the moment it expires, and for good", async () => {
      const { confirmationId: id } = await store.createConfirmation(key, CONFIRMATION);
      expect(await store.consumeConfirmation(key, id, START + 1_000)).toEqual({ ok: false, reason: "expired" });
      expect(await store.getConfirmation(key, id)).toMatchObject({ status: "expired" });
      expect(await store.consumeConfirmation(key, id, START)).toEqual({ ok: false, reason: "expired" });

      const other = await store.createConfirmation(key, CONFIRMATION);
      time += 1_000;
      expect(await store.consumeConfirmation(key, other.confirmationId)).toEqual({ ok: false, reason: "expired" });
    });

    it("keeps UI state per session", async () => {
      await store.setUiState(key, "selected", [1, 2]);
      expect(await store.setUiState(key, "layout", "grid")).toEqual({ layout: "grid", selected: [1, 2] });
      for (const stranger of strangers) {
        expect(await store.getUiState(stranger)).toEqual({});
        await store.deleteUiState(stranger, "layout");
      }
      expect(await store.deleteUiState(key, "selected")).toEqual({ layout: "grid" });
    });

    it("shares no object with its callers", async () => {
      const ids = [1];
      const params = { note: { text: "original" } };
      const { confirmationId } = await store.createConfirmation(key, { ...CONFIRMATION, ids, params });
      const { refId } = await store.saveRef(key, { ...REF, ids });
      ids.push(2);
      params.note.text = "changed by the caller";

      const read = await store.getConfirmation(key, confirmationId);
      expect(read).toMatchObject({ ids: [1], params: { note: { text: "original" } } });
      Object.assign(read ?? {}, { payloadHash: "changed on a result" });
      expect(await store.getConfirmation(key, confirmationId)).toMatchObject({ payloadHash: "hash" });
      expect((await store.getRef(key, refId))?.ids).toEqual([1]);
    });
  });
}
