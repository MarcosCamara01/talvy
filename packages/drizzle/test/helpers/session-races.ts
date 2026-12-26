import { createTalvyRuntime, type AnyCompiledEntity, type SessionStore, type TalvyContext } from "@talvy/core";
import { expect } from "vitest";

const ctx: TalvyContext = { tenantId: "acme", userId: "alice", sessionId: "decisions", roles: [] };

export const races = [
  { approvals: 8, cancellations: 0 },
  { approvals: 4, cancellations: 4 },
  { approvals: 0, cancellations: 8 },
];

export async function raceDecisions({
  approvals, cancellations, items, openStore,
}: {
  approvals: number;
  cancellations: number;
  items: AnyCompiledEntity<TalvyContext>;
  openStore: () => SessionStore;
}) {
  const runtime = createTalvyRuntime({ entities: [items], store: openStore() });
  const staged = await runtime.executeAction(ctx, "items", "restock", { ids: [1], params: { stock: 7 } });
  if (staged.status !== "awaiting_human_confirmation") throw new Error("Missing confirmation");
  const { confirmationId } = staged.confirmation;

  // Every contender must read pending before any conditional update reaches the database.
  let remaining = approvals + cancellations;
  let release: () => void;
  const ready = new Promise<void>((resolve) => { release = resolve; });
  const wait = () => {
    if (--remaining === 0) release();
    return ready;
  };
  const results = await Promise.allSettled(Array.from({ length: remaining }, (_, i) => {
    const store = openStore();
    const actor = createTalvyRuntime({
      entities: [items],
      store: {
        ...store,
        async consumeConfirmation(...args) {
          await wait();
          return store.consumeConfirmation(...args);
        },
        async cancelPendingConfirmation(...args) {
          await wait();
          return store.cancelPendingConfirmation(...args);
        },
      },
    });
    const decision = i < approvals ? actor.confirmAction(ctx, confirmationId) : actor.cancelConfirmation(ctx, confirmationId);
    return decision.finally(release);
  }));

  expect(remaining).toBe(0);
  const winner = results.findIndex((result) => result.status === "fulfilled");
  expect(winner).toBeGreaterThanOrEqual(0);
  const approved = winner < approvals;
  const status = approved ? "executed" : "refused";
  const code = approved ? "CONFIRMATION_CONSUMED" : "CONFIRMATION_INVALID";
  for (const [i, result] of results.entries()) {
    expect(result).toMatchObject(i === winner
      ? { status: "fulfilled", value: { status } }
      : { status: "rejected", reason: { code } });
  }
  expect(await runtime.checkApproval(ctx, confirmationId)).toMatchObject({ status });
  await expect(runtime.confirmAction(ctx, confirmationId)).rejects.toMatchObject({ code });
  await expect(runtime.cancelConfirmation(ctx, confirmationId)).rejects.toMatchObject({ code });
  const restarted = createTalvyRuntime({ entities: [items], store: openStore() });
  expect(await restarted.checkApproval(ctx, confirmationId)).toMatchObject({ status });
  expect(await restarted.store.getConfirmation(ctx, confirmationId)).toMatchObject({
    status: approved ? "consumed" : "cancelled",
  });
  return approved;
}

export async function checkConcurrentPruning(open: (options: { now: () => number }) => SessionStore) {
  let time = 1_700_000_000_000;
  const openStore = () => open({ now: () => time });
  const store = openStore();
  const key = { ...ctx, sessionId: "cleanup" };
  const other = { ...key, tenantId: "globex" };
  const ref = { entity: "items", ids: [1], query: { stock: 2 }, createdTurn: 0, ttlMs: 100 };
  await store.getOrCreateSession(key);
  await store.updateSession(key, { currentTurn: 7 });
  for (let i = 1; i <= 12; i++) expect((await store.saveRef(key, ref)).refId).toBe("r" + i);
  await store.saveRef(other, { ...ref, ids: [99], ttlMs: 500 });
  const confirmation = {
    entity: "items", action: "restock", ids: [1], params: { stock: 7 },
    payloadHash: "hash", summary: "Restock", ttlMs: 500,
  };
  const old = await store.createConfirmation(key, { ...confirmation, ttlMs: 100 });
  const active = await store.createConfirmation(key, confirmation);
  const pending = await store.createConfirmation(key, confirmation);
  time += 100;
  const [decision] = await Promise.all([
    openStore().consumeConfirmation(key, active.confirmationId),
    openStore().pruneExpired({ olderThanMs: 0 }),
  ]);
  expect(decision).toMatchObject({ ok: true, record: { status: "consumed" } });
  expect(await store.getConfirmation(key, old.confirmationId)).toBeNull();
  expect(await store.getConfirmation(key, pending.confirmationId)).toMatchObject({ status: "pending" });
  expect(await store.getConfirmation(key, active.confirmationId)).toMatchObject({ status: "consumed" });
  expect(await store.getRef(key, "r12")).toBeNull();
  expect(await store.getRef(other, "r1")).toMatchObject({ ids: [99] });
  expect((await store.getOrCreateSession(key)).currentTurn).toBe(7);

  time += 500;
  await store.pruneExpired({ olderThanMs: 0 });
  await openStore().pruneExpired({ olderThanMs: 0 });
  const reopened = openStore();
  expect((await reopened.getOrCreateSession(key)).currentTurn).toBe(0);
  expect(await reopened.getConfirmation(key, pending.confirmationId)).toBeNull();
  const saved = await Promise.all([reopened.saveRef(key, ref), openStore().saveRef(key, ref)]);
  expect(saved.map(({ refId }) => refId).sort()).toEqual(["r13", "r14"]);
  for (let i = 1; i <= 12; i++) expect(await reopened.getRef(key, "r" + i)).toBeNull();
  expect((await reopened.saveRef(other, ref)).refId).toBe("r2");
}
