import { describe, expect, it } from "vitest";
import { createTalvyRuntime, decodeColumnarRows, type TalvyContext } from "@talvy/core";
import { DIALECTS, acme, useEngine } from "./helpers/engines.js";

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
