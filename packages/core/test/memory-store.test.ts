import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createMemorySessionStore,
  createTalvyRuntime,
  defineAction,
  defineEntity,
  type EntityAdapter,
  type SessionKey,
  type TalvyContext,
} from "../src/index.js";
import { describeSessionStore } from "./helpers/session-store-contract.js";

describeSessionStore("memory", (options) => createMemorySessionStore(options));

const session = (sessionId: string): SessionKey => ({ tenantId: "acme", userId: "alice", sessionId });
const REF = { entity: "orders", ids: [1], query: {}, createdTurn: 0, ttlMs: 1_000 };

describe("memory store limits", () => {
  it("drops the least recently used session", async () => {
    const store = createMemorySessionStore({ maxSessions: 2 });
    await store.saveRef(session("a"), REF);
    await store.saveRef(session("b"), REF);
    await store.getRef(session("a"), "r1");
    await store.saveRef(session("c"), REF);
    expect(await store.getRef(session("b"), "r1")).toBeNull();
    expect(await store.getRef(session("a"), "r1")).not.toBeNull();
  });

  it("does not reuse a ref name of a dropped session, which the model may still hold", async () => {
    const store = createMemorySessionStore({ maxSessions: 1 });
    await store.saveRef(session("a"), REF);
    await store.saveRef(session("a"), REF);
    await store.getOrCreateSession(session("b"));
    expect((await store.saveRef(session("a"), REF)).refId).toBe("r3");
    expect(await store.getRef(session("a"), "r1")).toBeNull();
  });

  it("keeps the receipt of an action however many searches follow", async () => {
    const store = createMemorySessionStore({ maxEntriesPerSession: 2 });
    const mutation = { turn: 0, receiptId: "rcpt_1", entity: "orders", action: "refund", ids: [1], total: null, actor: "human" } as const;
    const selection = { turn: 0, entity: "orders", filters: {}, ids: [1], count: 1, total: 1, aggregate: "count" } as const;
    await store.appendLedgerEntry(session("a"), { epoch: 0, turn: 0, kind: "mutation", payload: mutation });
    for (let i = 0; i < 5; i += 1) {
      await store.appendLedgerEntry(session("a"), { epoch: 0, turn: 0, kind: "selection", payload: selection });
    }
    expect((await store.listLedgerEntries(session("a"), {})).map(({ kind }) => kind)).toEqual([
      "mutation",
      "selection",
      "selection",
    ]);
  });

  it("reads of an unknown session do not create one", async () => {
    const store = createMemorySessionStore({ maxSessions: 1 });
    await store.saveRef(session("a"), REF);
    const unknown = session("b");
    await Promise.all([
      store.getRef(unknown, "r1"),
      store.invalidateRefs(unknown),
      store.listLedgerEntries(unknown, {}),
      store.listRecentUiEvents(unknown, 5),
      store.consumePendingUiEvents(unknown, 1),
      store.getConfirmation(unknown, "conf_x"),
      store.consumeConfirmation(unknown, "conf_x"),
      store.getUiState(unknown),
      store.deleteUiState(unknown, "layout"),
    ]);
    expect(await store.getRef(session("a"), "r1")).not.toBeNull();
  });

  it("keeps the newest entries of each kind", async () => {
    const store = createMemorySessionStore({ maxEntriesPerSession: 2 });
    const key = session("a");
    const confirmations: string[] = [];
    for (const n of [1, 2, 3]) {
      await store.saveRef(key, REF);
      await store.appendLedgerEntry(key, {
        epoch: 0,
        turn: n,
        kind: "message",
        payload: { role: "user", content: String(n) },
      });
      await store.appendUiEvent(key, { entity: "orders", eventType: "query", summary: { n } });
      const staged = await store.createConfirmation(key, {
        entity: "orders",
        action: "cancel",
        ids: [n],
        params: {},
        payloadHash: "hash",
        summary: "",
        ttlMs: 1_000,
      });
      confirmations.push(staged.confirmationId);
    }

    expect(await store.getRef(key, "r1")).toBeNull();
    expect((await store.getRef(key, "r3"))?.refId).toBe("r3");
    expect((await store.listLedgerEntries(key, {})).map((entry) => entry.turn)).toEqual([2, 3]);
    expect((await store.listRecentUiEvents(key, 10)).map((event) => event.summary["n"])).toEqual([2, 3]);
    expect(await store.consumeConfirmation(key, confirmations[0] ?? "")).toEqual({ ok: false, reason: "not_found" });
    expect(await store.consumeConfirmation(key, confirmations[2] ?? "")).toMatchObject({ ok: true });
  });

  it.each([{ maxSessions: 0 }, { maxEntriesPerSession: 1.5 }])("rejects the limit %o", (options) => {
    expect(() => createMemorySessionStore(options)).toThrow("must be a positive integer");
  });
});

describe("runtime on the memory store", () => {
  it("runs a query, a ref action and a single-use confirmation", async () => {
    const ctx: TalvyContext = { ...session("runtime"), roles: [] };
    const orders = new Map([[1, { id: 1, status: "open" }]]);
    const adapter: EntityAdapter<Record<string, unknown>> = {
      async select() {
        const rows = [...orders.values()];
        return { rows, ids: rows.map((row) => row.id), total: rows.length, sqlQueries: 1 };
      },
      loadByIds: async ({ ids }) => ids.flatMap((id) => orders.get(Number(id)) ?? []),
      transaction: (fn) => fn(undefined),
    };
    const runtime = createTalvyRuntime({
      entities: [
        defineEntity({
          name: "orders",
          schema: z.object({ id: z.number().int(), status: z.string() }),
          expose: ["id", "status"],
          adapter,
          actions: {
            cancel: defineAction({
              risk: "irreversible",
              params: {},
              authorize: () => true,
              execute: async () => {
                orders.set(1, { id: 1, status: "cancelled" });
              },
            }),
          },
        }),
      ],
      store: createMemorySessionStore(),
    });

    const { ref } = await runtime.query(ctx, "orders");
    expect(ref).toBe("r1");
    const staged = await runtime.executeAction(ctx, "orders", "cancel", { ref: "r1" });
    if (staged.status !== "awaiting_human_confirmation") {
      throw new Error("Expected a staged confirmation");
    }
    const { confirmationId } = staged.confirmation;
    await expect(runtime.confirmAction({ ...ctx, userId: "mallory" }, confirmationId)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });

    const race = await Promise.allSettled([
      runtime.confirmAction(ctx, confirmationId),
      runtime.confirmAction(ctx, confirmationId),
    ]);
    expect(race.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(orders.get(1)?.status).toBe("cancelled");
    await expect(runtime.executeAction(ctx, "orders", "cancel", { ref: "r1" })).rejects.toMatchObject({
      code: "STALE_REF",
    });
  });
});
