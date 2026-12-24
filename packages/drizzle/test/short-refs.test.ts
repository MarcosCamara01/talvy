import { PGlite } from "@electric-sql/pglite";
import { createClient, type InValue } from "@libsql/client";
import { drizzle as drizzleLibsql } from "drizzle-orm/libsql";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { describe, expect, it } from "vitest";
import { createTalvyRuntime, decodeColumnarRows, type TalvyContext } from "@talvy/core";
import {
  createDrizzleSessionStore,
  ensureTalvySessionStoreSchema,
  talvyRefs,
} from "../src/index.js";
import { createDrizzleMysqlSessionStore, talvyMysqlRefs } from "../src/mysql.js";
import {
  createDrizzlePgSessionStore,
  ensureTalvyPgSessionStoreSchema,
  talvyPgRefs,
} from "../src/pg.js";
import { DIALECTS, acme, useEngine } from "./helpers/engines.js";
import { createMockMysqlDb } from "./helpers/mock-mysql.js";

const SEED = [
  "INSERT INTO suppliers (id, tenant_id, name) VALUES (1, 'acme', 'Acme Parts'), (2, 'globex', 'Globex Parts')",
  "INSERT INTO items (id, tenant_id, name, stock, shared, supplier_id) VALUES (1, 'acme', 'Desk', 5, 0, 1), (2, 'acme', 'Lamp', 3, 0, 1), (3, 'globex', 'Desk', 9, 0, 2)",
  "INSERT INTO notes (id, tenant_id, item_id, body) VALUES (1, 'acme', 1, 'Oak top'), (2, 'acme', 1, 'Adjustable'), (3, 'globex', 1, 'Secret globex note')",
];

describe.each(DIALECTS)("short session refs and compound SQL ops on $dialect", ({ open }) => {
  const engine = useEngine(open, SEED);

  it("allocates r1, r2 per session with strict cross-session isolation and concurrency safety", async () => {
    const sessA: TalvyContext = { ...acme, sessionId: "short_ref_a" };
    const sessB: TalvyContext = { ...acme, sessionId: "short_ref_b" };

    const a1 = await engine.store.saveRef(sessA, {
      entity: "items",
      ids: [1],
      query: {},
      createdTurn: 0,
      ttlMs: 60_000,
    });
    const a2 = await engine.store.saveRef(sessA, {
      entity: "items",
      ids: [2],
      query: {},
      createdTurn: 0,
      ttlMs: 60_000,
    });
    const b1 = await engine.store.saveRef(sessB, {
      entity: "items",
      ids: [1, 2],
      query: {},
      createdTurn: 0,
      ttlMs: 60_000,
    });

    expect(a1.refId).toBe("r1");
    expect(a2.refId).toBe("r2");
    expect(b1.refId).toBe("r1");

    const fetchedA1 = await engine.store.getRef(sessA, "r1");
    const fetchedB1 = await engine.store.getRef(sessB, "r1");
    expect(fetchedA1?.ids).toEqual([1]);
    expect(fetchedB1?.ids).toEqual([1, 2]);
    expect(await engine.store.getRef(sessB, "r2")).toBeNull();

    const sessConcurrent: TalvyContext = { ...acme, sessionId: "short_ref_concurrent" };
    const parallel = await Promise.all([
      engine.store.saveRef(sessConcurrent, { entity: "items", ids: [1], query: {}, createdTurn: 0, ttlMs: 60_000 }),
      engine.store.saveRef(sessConcurrent, { entity: "items", ids: [2], query: {}, createdTurn: 0, ttlMs: 60_000 }),
      engine.store.saveRef(sessConcurrent, { entity: "items", ids: [1, 2], query: {}, createdTurn: 0, ttlMs: 60_000 }),
    ]);
    const refIds = parallel.map((r) => r.refId).sort();
    expect(refIds).toEqual(["r1", "r2", "r3"]);
  });

  it("executes inline lazy include and compound unique act in single calls with tenant scope enforced", async () => {
    const runtime = createTalvyRuntime({
      entities: [engine.items()],
      store: engine.store,
    });
    const ctx: TalvyContext = { ...acme, sessionId: "compound_sql_sess" };

    const sqlBefore = engine.dataSql().length;
    const queryOut = await runtime.callTool(ctx, "talvy_query", {
      entity: "items",
      where: { name: "Desk" },
      fields: ["id", "name"],
      include: ["notes"],
    });
    const sqlDuring = engine.dataSql().slice(sqlBefore);

    expect("cols" in queryOut).toBe(true);
    if (!("cols" in queryOut)) {
      throw new Error("Expected SelectToolResult");
    }
    expect(queryOut.ref).toBe("r1");
    const decoded = decodeColumnarRows({ cols: queryOut.cols, rows: queryOut.rows });
    expect(decoded).toEqual([
      {
        id: 1,
        name: "Desk",
        notes: [
          { id: 1, body: "Oak top" },
          { id: 2, body: "Adjustable" },
        ],
      },
    ]);
    expect(JSON.stringify(decoded)).not.toContain("Secret globex note");
    expect(sqlDuring.length).toBe(2);

    const actOut = await runtime.callTool(ctx, "talvy_act", {
      entity: "items",
      action: "restock",
      where: { name: "Desk" },
      expect: "unique",
      params: { stock: 42 },
    });
    expect(actOut).toMatchObject({
      status: "executed",
      done: true,
      ids: [1],
    });
  });
});

describe("legacy v0.4 ref_<uuid> upgrade compatibility across all three Drizzle dialects", () => {
  const legacyRefId = "ref_11111111-2222-3333-4444-555555555555";
  const upgradedSession: TalvyContext = { ...acme, sessionId: "upgraded_from_v04" };

  it("allocates >16 new short refs alongside a legacy ref_<uuid> on SQLite", async () => {
    const client = createClient({ url: ":memory:" });
    await ensureTalvySessionStoreSchema(client);
    const db = drizzleLibsql(client);
    const store = createDrizzleSessionStore(db);

    await db.insert(talvyRefs).values({
      refId: legacyRefId,
      tenantId: upgradedSession.tenantId,
      userId: upgradedSession.userId,
      sessionId: upgradedSession.sessionId,
      entity: "items",
      idsJson: "[99]",
      queryJson: "{}",
      stale: false,
      createdTurn: 0,
      expiresAt: Date.now() + 60_000,
      createdAt: Date.now(),
    });

    const allocated: string[] = [];
    for (let i = 1; i <= 20; i += 1) {
      const saved = await store.saveRef(upgradedSession, {
        entity: "items",
        ids: [i],
        query: {},
        createdTurn: i,
        ttlMs: 60_000,
      });
      allocated.push(saved.refId);
    }

    expect(allocated[0]).toBe("r1");
    expect(allocated[19]).toBe("r20");
    expect((await store.getRef(upgradedSession, legacyRefId))?.ids).toEqual([99]);
    expect((await store.getRef(upgradedSession, "r20"))?.ids).toEqual([20]);
    client.close();
  });

  it("allocates >16 new short refs alongside a legacy ref_<uuid> on PostgreSQL", async () => {
    const pg = new PGlite();
    await ensureTalvyPgSessionStoreSchema(pg);
    const db = drizzlePglite(pg);
    const store = createDrizzlePgSessionStore(db);

    await db.insert(talvyPgRefs).values({
      refId: legacyRefId,
      tenantId: upgradedSession.tenantId,
      userId: upgradedSession.userId,
      sessionId: upgradedSession.sessionId,
      entity: "items",
      idsJson: "[99]",
      queryJson: "{}",
      stale: false,
      createdTurn: 0,
      expiresAt: Date.now() + 60_000,
      createdAt: Date.now(),
    });

    const allocated: string[] = [];
    for (let i = 1; i <= 20; i += 1) {
      const saved = await store.saveRef(upgradedSession, {
        entity: "items",
        ids: [i],
        query: {},
        createdTurn: i,
        ttlMs: 60_000,
      });
      allocated.push(saved.refId);
    }

    expect(allocated[0]).toBe("r1");
    expect(allocated[19]).toBe("r20");
    expect((await store.getRef(upgradedSession, legacyRefId))?.ids).toEqual([99]);
    expect((await store.getRef(upgradedSession, "r20"))?.ids).toEqual([20]);
    await pg.close();
  });

  it("allocates >16 new short refs alongside a legacy ref_<uuid> on MySQL", async () => {
    const client = createClient({ url: ":memory:" });
    await ensureTalvySessionStoreSchema(client);
    const { db } = createMockMysqlDb(async (query, fields) => {
      const result = await client.execute({
        sql: query.sql.replaceAll("`", '"'),
        args: query.params as InValue[],
      });
      if (fields === undefined) {
        return [{ affectedRows: result.rowsAffected }];
      }
      return result.rows.map((row) =>
        Object.fromEntries(fields.map((field, index) => [field.path.join("."), row[index]])),
      );
    });
    const store = createDrizzleMysqlSessionStore(db);

    await db.insert(talvyMysqlRefs).values({
      refId: legacyRefId,
      tenantId: upgradedSession.tenantId,
      userId: upgradedSession.userId,
      sessionId: upgradedSession.sessionId,
      entity: "items",
      idsJson: "[99]",
      queryJson: "{}",
      stale: false,
      createdTurn: 0,
      expiresAt: Date.now() + 60_000,
      createdAt: Date.now(),
    });

    const allocated: string[] = [];
    for (let i = 1; i <= 20; i += 1) {
      const saved = await store.saveRef(upgradedSession, {
        entity: "items",
        ids: [i],
        query: {},
        createdTurn: i,
        ttlMs: 60_000,
      });
      allocated.push(saved.refId);
    }

    expect(allocated[0]).toBe("r1");
    expect(allocated[19]).toBe("r20");
    expect((await store.getRef(upgradedSession, legacyRefId))?.ids).toEqual([99]);
    expect((await store.getRef(upgradedSession, "r20"))?.ids).toEqual([20]);
    client.close();
  });
});
