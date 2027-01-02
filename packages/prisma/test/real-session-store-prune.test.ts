import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sessionRefScopePrefix, type SessionKey } from "@talvy/core";
import { createPrismaSessionStore } from "../src/index.js";
import { openRealPrisma, type RealPrisma } from "./helpers/real-client.js";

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

    const store = createPrismaSessionStore(real.client, { now: () => t0 + 10_000 });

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
    const queryStart = real.queries.length;
    await store.pruneExpired({ olderThanMs: 1_000 });
    const secondPassQueries = real.queries.slice(queryStart);

    const refSelects = secondPassQueries.filter((q) => /^SELECT .*talvy_refs/.test(q));
    const refUpdates = secondPassQueries.filter((q) => /^UPDATE .*talvy_refs/.test(q));
    const refDeletes = secondPassQueries.filter((q) => /^DELETE .*talvy_refs/.test(q));

    expect(refSelects.length).toBeGreaterThanOrEqual(2);
    expect(refSelects.length).toBeLessThanOrEqual(4);
    for (const sql of refSelects) {
      expect(sql).toMatch(/\bLIMIT\b/i);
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

    const store = createPrismaSessionStore(real.client, { now: () => cutoff + 1_000 });
    const queryStart = real.queries.length;
    await store.pruneExpired({ olderThanMs: 1_000 });
    const pruneQueries = real.queries.slice(queryStart);

    const sessionSelects = pruneQueries.filter((q) => /^SELECT .*talvy_sessions/.test(q));
    expect(sessionSelects.length).toBeGreaterThanOrEqual(2);
    for (const sql of sessionSelects) {
      expect(sql).toMatch(/\bLIMIT\b/i);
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

  it("allocates next short ref on cold start with bounded queries for both advancing and frozen clocks", async () => {
    await clearSessionTables();
    const t0 = 1_700_000_000_000;

    // 1. Advancing clock: 600 existing refs -> cold-start saveRef reads only one bounded top-N probe.
    const advancingKey: SessionKey = {
      tenantId: "t_cold",
      userId: "u_cold",
      sessionId: "s_advancing",
    };
    const advancingPrefix = await sessionRefScopePrefix(advancingKey);
    const advancingTuples = Array.from({ length: 600 }, (_, idx) => {
      const seq = idx + 1;
      return `(${sqlLiteral(`${advancingPrefix}r${seq}`)}, 't_cold', 'u_cold', 's_advancing', 'orders', '[${seq}]', '{}', 0, ${seq}, ${t0 + 60_000}, ${t0 + seq})`;
    });
    advancingTuples.push(
      `('ref_legacy_old', 't_cold', 'u_cold', 's_advancing', 'orders', '[0]', '{}', 0, 0, ${t0 + 60_000}, ${t0 + 9999})`,
    );
    await batchInsertSql(
      "talvy_refs",
      "ref_id, tenant_id, user_id, session_id, entity, ids_json, query_json, stale, created_turn, expires_at, created_at",
      advancingTuples,
    );

    const coldAdvancing = createPrismaSessionStore(real.client, { now: () => t0 + 10_000 });
    const startAdv = real.queries.length;
    const savedAdv = await coldAdvancing.saveRef(advancingKey, {
      entity: "orders",
      ids: [601],
      query: {},
      createdTurn: 601,
      ttlMs: 5_000,
    });
    const advRefSelects = real.queries
      .slice(startAdv)
      .filter((q) => /^SELECT .*talvy_refs/.test(q));
    expect(savedAdv.refId).toBe("r601");
    expect(advRefSelects).toHaveLength(1);
    expect(advRefSelects[0]).toMatch(/\bLIMIT\b/i);

    // 2. Frozen clock: 550 refs sharing identical createdAt -> bounded cursor scan finds exact r551.
    const frozenKey: SessionKey = {
      tenantId: "t_cold",
      userId: "u_cold",
      sessionId: "s_frozen",
    };
    const frozenPrefix = await sessionRefScopePrefix(frozenKey);
    const frozenTuples = Array.from({ length: 550 }, (_, idx) => {
      const seq = idx + 1;
      return `(${sqlLiteral(`${frozenPrefix}r${seq}`)}, 't_cold', 'u_cold', 's_frozen', 'orders', '[${seq}]', '{}', 0, ${seq}, ${t0 + 60_000}, ${t0})`;
    });
    await batchInsertSql(
      "talvy_refs",
      "ref_id, tenant_id, user_id, session_id, entity, ids_json, query_json, stale, created_turn, expires_at, created_at",
      frozenTuples,
    );

    const coldFrozen = createPrismaSessionStore(real.client, { now: () => t0 });
    const startFrozen = real.queries.length;
    const savedFrozen = await coldFrozen.saveRef(frozenKey, {
      entity: "orders",
      ids: [551],
      query: {},
      createdTurn: 551,
      ttlMs: 5_000,
    });
    const frozenRefSelects = real.queries
      .slice(startFrozen)
      .filter((q) => /^SELECT .*talvy_refs/.test(q));
    expect(savedFrozen.refId).toBe("r551");
    expect(frozenRefSelects.length).toBeGreaterThanOrEqual(2);
    for (const sql of frozenRefSelects) {
      expect(sql).toMatch(/\bLIMIT\b/i);
    }

    // 3. Backward clock skew: externally inserted r602 with older createdAt triggers unique-error retry -> r603.
    await real.client.$executeRawUnsafe(
      `INSERT INTO talvy_refs (ref_id, tenant_id, user_id, session_id, entity, ids_json, query_json, stale, created_turn, expires_at, created_at) VALUES (${sqlLiteral(`${advancingPrefix}r602`)}, 't_cold', 'u_cold', 's_advancing', 'orders', '[602]', '{}', 0, 602, ${t0 + 60_000}, ${t0 - 500})`,
    );
    const coldSkew = createPrismaSessionStore(real.client, { now: () => t0 + 20_000 });
    const savedSkew = await coldSkew.saveRef(advancingKey, {
      entity: "orders",
      ids: [603],
      query: {},
      createdTurn: 603,
      ttlMs: 5_000,
    });
    expect(savedSkew.refId).toBe("r603");
  }, 30_000);
});
