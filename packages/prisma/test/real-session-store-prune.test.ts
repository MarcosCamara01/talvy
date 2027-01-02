import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sessionRefScopePrefix, type SessionKey } from "@talvy/core";
import {
  createPrismaSessionStore,
  type PrismaSessionStoreClient,
  type PrismaSessionStoreTx,
} from "../src/index.js";
import { openRealPrisma, type RealPrisma, type RealPrismaClient } from "./helpers/real-client.js";

interface ObservedPrismaCall {
  readonly model: string;
  readonly method: string;
  readonly args: unknown;
}

const SESSION_MODELS = [
  "talvySession",
  "talvyRef",
  "talvyLedgerEntry",
  "talvyUiEvent",
  "talvyConfirmation",
  "talvyUiState",
] as const;

function wrapModelDelegate<T extends object>(
  model: string,
  delegate: T,
  calls: ObservedPrismaCall[],
): T {
  return new Proxy(delegate, {
    get(target, prop, receiver) {
      const value: unknown = Reflect.get(target, prop, receiver);
      if (typeof prop !== "string" || typeof value !== "function") {
        return value;
      }
      return (...args: readonly unknown[]) => {
        calls.push({ model, method: prop, args: args[0] });
        return Reflect.apply(value, target, args);
      };
    },
  });
}

function wrapSessionDelegates<T extends PrismaSessionStoreTx>(
  target: T,
  calls: ObservedPrismaCall[],
): PrismaSessionStoreTx {
  return {
    talvySession: wrapModelDelegate(SESSION_MODELS[0], target.talvySession, calls),
    talvyRef: wrapModelDelegate(SESSION_MODELS[1], target.talvyRef, calls),
    talvyLedgerEntry: wrapModelDelegate(SESSION_MODELS[2], target.talvyLedgerEntry, calls),
    talvyUiEvent: wrapModelDelegate(SESSION_MODELS[3], target.talvyUiEvent, calls),
    talvyConfirmation: wrapModelDelegate(SESSION_MODELS[4], target.talvyConfirmation, calls),
    talvyUiState: wrapModelDelegate(SESSION_MODELS[5], target.talvyUiState, calls),
  };
}

/**
 * Observes Prisma delegate invocations synchronously at the store-to-Prisma boundary so raw setup/assertion
 * `$queryRawUnsafe` calls and async `$on("query")` event delivery can never contaminate call assertions.
 */
function observeRealPrismaSessionClient(client: RealPrismaClient): {
  readonly client: PrismaSessionStoreClient<PrismaSessionStoreTx>;
  readonly calls: ObservedPrismaCall[];
} {
  const calls: ObservedPrismaCall[] = [];
  const wrapped: PrismaSessionStoreClient<PrismaSessionStoreTx> = {
    ...wrapSessionDelegates(client, calls),
    $transaction(fn, options) {
      return client.$transaction((tx) => fn(wrapSessionDelegates(tx, calls)), options);
    },
  };
  return { client: wrapped, calls };
}

function expectBoundedBatchTake(call: ObservedPrismaCall, maxTake = 500): void {
  const take =
    typeof call.args === "object" && call.args !== null && "take" in call.args
      ? Reflect.get(call.args, "take")
      : undefined;
  expect(typeof take).toBe("number");
  expect(take).toBeGreaterThan(0);
  expect(take).toBeLessThanOrEqual(maxTake);
}

let real: RealPrisma;

beforeAll(async () => {
  real = await openRealPrisma("");
}, 60_000);

afterAll(() => real?.close());

async function clearSessionTables(): Promise<void> {
  await real.client.$executeRawUnsafe("DELETE FROM talvy_confirmations");
  await real.client.$executeRawUnsafe("DELETE FROM talvy_refs");
  await real.client.$executeRawUnsafe("DELETE FROM talvy_ledger_entries");
  await real.client.$executeRawUnsafe("DELETE FROM talvy_ui_events");
  await real.client.$executeRawUnsafe("DELETE FROM talvy_ui_state");
  await real.client.$executeRawUnsafe("DELETE FROM talvy_sessions");
}

function sqlLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

async function batchInsertSql(
  table: string,
  columns: string,
  valueTuples: readonly string[],
  chunkSize = 200,
): Promise<void> {
  for (let i = 0; i < valueTuples.length; i += chunkSize) {
    const chunk = valueTuples.slice(i, i + chunkSize);
    await real.client.$executeRawUnsafe(
      `INSERT INTO ${table} (${columns}) VALUES ${chunk.join(", ")}`,
    );
  }
}

describe("@talvy/prisma real SQLite session store pruning and cold-start saveRef", () => {
  it("terminates without redundant updates on >500 expired tombstones and preserves ref monotonicity", async () => {
    await clearSessionTables();
    const t0 = 1_700_000_000_000;
    const totalSessions = 550;
    const keys: SessionKey[] = Array.from({ length: totalSessions }, (_, i) => ({
      tenantId: "t_tomb",
      userId: "u_tomb",
      sessionId: `s_${String(i).padStart(4, "0")}`,
    }));

    const refTuples: string[] = [];
    for (const key of keys) {
      const prefix = await sessionRefScopePrefix(key);
      refTuples.push(
        `(${sqlLiteral(`${prefix}r1`)}, ${sqlLiteral(key.tenantId)}, ${sqlLiteral(key.userId)}, ${sqlLiteral(key.sessionId)}, 'orders', '[1]', '{}', 0, 1, ${t0}, ${t0})`,
      );
    }
    await batchInsertSql(
      "talvy_refs",
      "ref_id, tenant_id, user_id, session_id, entity, ids_json, query_json, stale, created_turn, expires_at, created_at",
      refTuples,
    );

    const observed = observeRealPrismaSessionClient(real.client);
    const store = createPrismaSessionStore(observed.client, { now: () => t0 + 10_000 });

    // First prune scrubs all 550 expired refs into tombstones across multiple cursor batches.
    await store.pruneExpired({ olderThanMs: 1_000 });

    const countsAfterFirst = await real.client.$queryRawUnsafe<
      readonly { readonly total: bigint | number; readonly scrubbed: bigint | number }[]
    >(
      "SELECT COUNT(*) AS total, SUM(CASE WHEN entity = '' AND stale = 1 THEN 1 ELSE 0 END) AS scrubbed FROM talvy_refs",
    );
    expect(Number(countsAfterFirst[0]?.total)).toBe(totalSessions);
    expect(Number(countsAfterFirst[0]?.scrubbed)).toBe(totalSessions);

    // Second prune on 550 already-scrubbed tombstones must terminate with bounded SELECTs and 0 UPDATE/DELETEs.
    const callStart = observed.calls.length;
    await store.pruneExpired({ olderThanMs: 1_000 });
    const secondPassCalls = observed.calls.slice(callStart);

    const refSelects = secondPassCalls.filter((c) => c.model === "talvyRef" && c.method === "findMany");
    const refUpdates = secondPassCalls.filter(
      (c) => c.model === "talvyRef" && (c.method === "update" || c.method === "updateMany"),
    );
    const refDeletes = secondPassCalls.filter(
      (c) => c.model === "talvyRef" && (c.method === "delete" || c.method === "deleteMany"),
    );

    expect(refSelects.length).toBeGreaterThanOrEqual(2);
    expect(refSelects.length).toBeLessThanOrEqual(4);
    for (const call of refSelects) {
      expectBoundedBatchTake(call);
    }
    expect(refUpdates).toHaveLength(0);
    expect(refDeletes).toHaveLength(0);

    // Reopened store never reuses scrubbed r1 on first or last session.
    const reopened = createPrismaSessionStore(real.client, { now: () => t0 + 20_000 });
    const boundaryKeys = [keys[0], keys[totalSessions - 1]].filter(
      (k): k is SessionKey => k !== undefined,
    );
    expect(boundaryKeys).toHaveLength(2);
    for (const key of boundaryKeys) {
      expect(await reopened.getRef(key, "r1")).toBeNull();
      const next = await reopened.saveRef(key, {
        entity: "orders",
        ids: [99],
        query: {},
        createdTurn: 2,
        ttlMs: 5_000,
      });
      expect(next.refId).toBe("r2");
    }
  }, 30_000);

  it("retains exactly one highest tombstone when a single session spans the 500-row ref batch boundary", async () => {
    await clearSessionTables();
    const t0 = 1_700_000_000_000;
    const key: SessionKey = { tenantId: "t_big", userId: "u_big", sessionId: "s_span" };
    const prefix = await sessionRefScopePrefix(key);

    const refTuples = Array.from({ length: 550 }, (_, idx) => {
      const seq = idx + 1;
      return `(${sqlLiteral(`${prefix}r${seq}`)}, ${sqlLiteral(key.tenantId)}, ${sqlLiteral(key.userId)}, ${sqlLiteral(key.sessionId)}, 'orders', '[${seq}]', '{}', 0, ${seq}, ${t0}, ${t0 + seq})`;
    });
    // Include a legacy v0.4 ref that must be deleted completely.
    refTuples.push(
      `('ref_legacy_123', ${sqlLiteral(key.tenantId)}, ${sqlLiteral(key.userId)}, ${sqlLiteral(key.sessionId)}, 'orders', '[0]', '{}', 0, 0, ${t0}, ${t0})`,
    );
    await batchInsertSql(
      "talvy_refs",
      "ref_id, tenant_id, user_id, session_id, entity, ids_json, query_json, stale, created_turn, expires_at, created_at",
      refTuples,
    );

    const store = createPrismaSessionStore(real.client, { now: () => t0 + 10_000 });
    await store.pruneExpired({ olderThanMs: 1_000 });

    const remaining = await real.client.$queryRawUnsafe<
      readonly { readonly ref_id: string; readonly entity: string; readonly stale: boolean | number }[]
    >("SELECT ref_id, entity, stale FROM talvy_refs");

    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.ref_id).toBe(`${prefix}r550`);
    expect(remaining[0]?.entity).toBe("");
    expect(Boolean(remaining[0]?.stale)).toBe(true);

    const reopened = createPrismaSessionStore(real.client, { now: () => t0 + 20_000 });
    const next = await reopened.saveRef(key, {
      entity: "orders",
      ids: [551],
      query: {},
      createdTurn: 551,
      ttlMs: 5_000,
    });
    expect(next.refId).toBe("r551");
  }, 30_000);

  it("prunes inactive expired sessions past row 500 even when the first 550 sessions are active", async () => {
    await clearSessionTables();
    const t0 = 1_700_000_000_000;
    const cutoff = t0 + 5_000;
    const activeCount = 550;
    const inactiveCount = 50;

    const sessionTuples: string[] = [];
    const confirmationTuples: string[] = [];
    const refTuples: string[] = [];
    const ledgerTuples: string[] = [];
    const uiEventTuples: string[] = [];
    const uiStateTuples: string[] = [];

    for (let i = 0; i < activeCount; i++) {
      const sid = `a_${String(i).padStart(4, "0")}`;
      const key: SessionKey = { tenantId: "t_mix", userId: "u_mix", sessionId: sid };
      sessionTuples.push(`('t_mix', 'u_mix', ${sqlLiteral(sid)}, 7, 0, 0, 0, NULL, ${t0})`);

      // Spread activity across all 5 session-activity tables.
      switch (i % 5) {
        case 0:
          confirmationTuples.push(
            `(${sqlLiteral(`conf_${i}`)}, 't_mix', 'u_mix', ${sqlLiteral(sid)}, 'orders', 'cancel', '[1]', '{}', 'h', 's', 'pending', ${cutoff + 5_000}, NULL, ${t0})`,
          );
          break;
        case 1: {
          const prefix = await sessionRefScopePrefix(key);
          refTuples.push(
            `(${sqlLiteral(`${prefix}r1`)}, 't_mix', 'u_mix', ${sqlLiteral(sid)}, 'orders', '[1]', '{}', 0, 1, ${cutoff + 5_000}, ${t0})`,
          );
          break;
        }
        case 2:
          ledgerTuples.push(
            `(${sqlLiteral(`led_active_${i}`)}, 't_mix', 'u_mix', ${sqlLiteral(sid)}, 0, 1, 'message', '{"role":"user","content":"hi"}', ${cutoff + 100})`,
          );
          break;
        case 3:
          uiEventTuples.push(
            `(${sqlLiteral(`ui_active_${i}`)}, 't_mix', 'u_mix', ${sqlLiteral(sid)}, 'orders', 'query', '{}', NULL, ${cutoff + 100})`,
          );
          break;
        case 4:
          uiStateTuples.push(
            `('t_mix', 'u_mix', ${sqlLiteral(sid)}, 'view', '"grid"', ${cutoff + 100})`,
          );
          break;
      }
    }

    for (let i = 0; i < inactiveCount; i++) {
      const sid = `z_${String(i).padStart(4, "0")}`;
      sessionTuples.push(`('t_mix', 'u_mix', ${sqlLiteral(sid)}, 3, 0, 0, 0, NULL, ${t0})`);
      ledgerTuples.push(
        `(${sqlLiteral(`led_idle_${i}`)}, 't_mix', 'u_mix', ${sqlLiteral(sid)}, 0, 1, 'message', '{"role":"user","content":"old"}', ${t0})`,
      );
      uiEventTuples.push(
        `(${sqlLiteral(`ui_idle_${i}`)}, 't_mix', 'u_mix', ${sqlLiteral(sid)}, 'orders', 'query', '{}', NULL, ${t0})`,
      );
      uiStateTuples.push(`('t_mix', 'u_mix', ${sqlLiteral(sid)}, 'view', '"list"', ${t0})`);
    }

    await batchInsertSql(
      "talvy_sessions",
      "tenant_id, user_id, session_id, current_turn, current_epoch, epoch_start_turn, epoch_tokens_est, milestone_json, updated_at",
      sessionTuples,
    );
    await batchInsertSql(
      "talvy_confirmations",
      "confirmation_id, tenant_id, user_id, session_id, entity, action, ids_json, params_json, payload_hash, summary, status, expires_at, consumed_at, created_at",
      confirmationTuples,
    );
    await batchInsertSql(
      "talvy_refs",
      "ref_id, tenant_id, user_id, session_id, entity, ids_json, query_json, stale, created_turn, expires_at, created_at",
      refTuples,
    );
    await batchInsertSql(
      "talvy_ledger_entries",
      "id, tenant_id, user_id, session_id, epoch, turn, kind, payload_json, created_at",
      ledgerTuples,
    );
    await batchInsertSql(
      "talvy_ui_events",
      "id, tenant_id, user_id, session_id, entity, event_type, summary_json, consumed_at_turn, created_at",
      uiEventTuples,
    );
    await batchInsertSql(
      "talvy_ui_state",
      "tenant_id, user_id, session_id, state_key, value_json, updated_at",
      uiStateTuples,
    );

    const observed = observeRealPrismaSessionClient(real.client);
    const store = createPrismaSessionStore(observed.client, { now: () => cutoff + 1_000 });
    const callStart = observed.calls.length;
    await store.pruneExpired({ olderThanMs: 1_000 });
    const pruneCalls = observed.calls.slice(callStart);

    const sessionSelects = pruneCalls.filter(
      (c) => c.model === "talvySession" && c.method === "findMany",
    );
    expect(sessionSelects.length).toBeGreaterThanOrEqual(2);
    for (const call of sessionSelects) {
      expectBoundedBatchTake(call);
    }

    const remainingActive = await real.client.$queryRawUnsafe<
      readonly { readonly cnt: bigint | number }[]
    >("SELECT COUNT(*) AS cnt FROM talvy_sessions WHERE session_id LIKE 'a_%'");
    const remainingInactive = await real.client.$queryRawUnsafe<
      readonly { readonly cnt: bigint | number }[]
    >("SELECT COUNT(*) AS cnt FROM talvy_sessions WHERE session_id LIKE 'z_%'");
    const remainingIdleLedger = await real.client.$queryRawUnsafe<
      readonly { readonly cnt: bigint | number }[]
    >("SELECT COUNT(*) AS cnt FROM talvy_ledger_entries WHERE session_id LIKE 'z_%'");
    const remainingIdleUiEvents = await real.client.$queryRawUnsafe<
      readonly { readonly cnt: bigint | number }[]
    >("SELECT COUNT(*) AS cnt FROM talvy_ui_events WHERE session_id LIKE 'z_%'");
    const remainingIdleUiState = await real.client.$queryRawUnsafe<
      readonly { readonly cnt: bigint | number }[]
    >("SELECT COUNT(*) AS cnt FROM talvy_ui_state WHERE session_id LIKE 'z_%'");

    expect(Number(remainingActive[0]?.cnt)).toBe(activeCount);
    expect(Number(remainingInactive[0]?.cnt)).toBe(0);
    expect(Number(remainingIdleLedger[0]?.cnt)).toBe(0);
    expect(Number(remainingIdleUiEvents[0]?.cnt)).toBe(0);
    expect(Number(remainingIdleUiState[0]?.cnt)).toBe(0);
  }, 30_000);

  it("allocates next short ref on cold start with bounded cursor queries even across 600 refs and clock-skew pruned gaps", async () => {
    await clearSessionTables();
    const t0 = 1_700_000_000_000;

    // 1. 600 existing refs + legacy ref -> cold-start saveRef scans strictly bounded primary-key batches.
    const largeKey: SessionKey = {
      tenantId: "t_cold",
      userId: "u_cold",
      sessionId: "s_large",
    };
    const largePrefix = await sessionRefScopePrefix(largeKey);
    const largeTuples = Array.from({ length: 600 }, (_, idx) => {
      const seq = idx + 1;
      return `(${sqlLiteral(`${largePrefix}r${seq}`)}, 't_cold', 'u_cold', 's_large', 'orders', '[${seq}]', '{}', 0, ${seq}, ${t0 + 60_000}, ${t0 + seq})`;
    });
    largeTuples.push(
      `('ref_legacy_old', 't_cold', 'u_cold', 's_large', 'orders', '[0]', '{}', 0, 0, ${t0 + 60_000}, ${t0 + 9999})`,
    );
    await batchInsertSql(
      "talvy_refs",
      "ref_id, tenant_id, user_id, session_id, entity, ids_json, query_json, stale, created_turn, expires_at, created_at",
      largeTuples,
    );

    const observedLarge = observeRealPrismaSessionClient(real.client);
    const coldLarge = createPrismaSessionStore(observedLarge.client, { now: () => t0 + 10_000 });
    const startLarge = observedLarge.calls.length;
    const savedLarge = await coldLarge.saveRef(largeKey, {
      entity: "orders",
      ids: [601],
      query: {},
      createdTurn: 601,
      ttlMs: 5_000,
    });
    const largeRefSelects = observedLarge.calls
      .slice(startLarge)
      .filter((c) => c.model === "talvyRef" && c.method === "findMany");
    expect(savedLarge.refId).toBe("r601");
    expect(largeRefSelects).toHaveLength(2);
    for (const call of largeRefSelects) {
      expectBoundedBatchTake(call);
    }

    // 2. Clock skew + pruned gap: r1..r32 have newer createdAt than tombstone r34, and r33 was deleted.
    // Cold-start saveRef must NEVER reuse r33; it must allocate r35.
    const skewGapKey: SessionKey = {
      tenantId: "t_cold",
      userId: "u_cold",
      sessionId: "s_skew_gap",
    };
    const skewPrefix = await sessionRefScopePrefix(skewGapKey);
    const skewTuples = Array.from({ length: 32 }, (_, idx) => {
      const seq = idx + 1;
      return `(${sqlLiteral(`${skewPrefix}r${seq}`)}, 't_cold', 'u_cold', 's_skew_gap', 'orders', '[${seq}]', '{}', 0, ${seq}, ${t0 + 60_000}, ${t0 + 1_000 + seq})`;
    });
    // r33 is absent (pruned), while r34 is an older-timestamp tombstone from a skewed instance.
    skewTuples.push(
      `(${sqlLiteral(`${skewPrefix}r34`)}, 't_cold', 'u_cold', 's_skew_gap', '', '[]', '{}', 1, 34, ${t0}, ${t0 - 500})`,
    );
    await batchInsertSql(
      "talvy_refs",
      "ref_id, tenant_id, user_id, session_id, entity, ids_json, query_json, stale, created_turn, expires_at, created_at",
      skewTuples,
    );

    const observedSkew = observeRealPrismaSessionClient(real.client);
    const coldSkewGap = createPrismaSessionStore(observedSkew.client, { now: () => t0 + 20_000 });
    const startSkew = observedSkew.calls.length;
    const savedSkew = await coldSkewGap.saveRef(skewGapKey, {
      entity: "orders",
      ids: [35],
      query: {},
      createdTurn: 35,
      ttlMs: 5_000,
    });
    const skewSelects = observedSkew.calls
      .slice(startSkew)
      .filter((c) => c.model === "talvyRef" && c.method === "findMany");
    expect(savedSkew.refId).toBe("r35");
    expect(skewSelects).toHaveLength(1);
    const firstSkewSelect = skewSelects[0];
    expect(firstSkewSelect).toBeDefined();
    if (firstSkewSelect !== undefined) {
      expectBoundedBatchTake(firstSkewSelect);
    }
  }, 30_000);
});
