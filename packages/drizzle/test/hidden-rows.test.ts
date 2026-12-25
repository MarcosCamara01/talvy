import { describe, expect, it } from "vitest";
import { createMemorySessionStore, createTalvyRuntime } from "@talvy/core";
import { DIALECTS, acme, useEngine } from "./helpers/engines.js";

/** Both databases look the same to acme. Only rows of globex differ, and acme items point at some of them. */
const seed = (supplier: string, note: string, extra: number): readonly string[] => [
  `INSERT INTO suppliers (id, tenant_id, name) VALUES (1, 'acme', 'Mid'), (2, 'globex', '${supplier}')`,
  `INSERT INTO items (id, tenant_id, name, stock, shared, supplier_id) VALUES (1, 'acme', 'Desk', 5, 0, 1), (2, 'acme', 'Lamp', 3, 0, 2), (3, 'acme', 'Cup', 3, 0, NULL), (4, 'globex', '${supplier}', ${extra}, 0, 1)`,
  `INSERT INTO notes (id, tenant_id, item_id, body) VALUES (1, 'globex', 1, '${note}'), (2, 'acme', 1, 'Mine'), (3, 'globex', 2, '${note}')`,
];

const RELATION_FILTERS = [
  { "supplier.name": { isNull: true } },
  { "supplier.name": { isNull: false } },
  { "supplier.name": { contains: "a" } },
  { "supplier.name": { in: ["AAA", "ZZZ", "Mid"] } },
  { "supplier.id": { gte: 2 } },
  { "supplier.id": 2 },
  { stock: { gte: 1 } },
];
const QUERIES = [
  ...RELATION_FILTERS.map((where) => ({ where })),
  ...["supplier.name:asc", "supplier.name:desc", "supplier.id:asc", "name:desc"].flatMap((orderBy) => [
    { orderBy },
    { orderBy, limit: 1, offset: 1 },
    { orderBy, limit: 2, fields: ["id"], aggregate: "sum_stock" },
  ]),
  ...["sum_supplier.id", "min_supplier.id", "max_supplier.id", "avg_supplier.id"].map((aggregate) => ({ aggregate })),
  { include: ["supplier", "notes"], limitPerParent: 1 },
  { fields: ["name", "supplier.name", "notes.body"] },
];
const CALLS = [
  ...QUERIES.map((query) => ["talvy_query", { entity: "items", ...query }] as const),
  ["talvy_query", { entity: "items", batch: QUERIES.slice(0, 10) }] as const,
  ...[[4], [1, 4], [999]].map(
    (ids) => ["talvy_act", { entity: "items", action: "restock", ids, params: { stock: 1 } }] as const,
  ),
  ...["AAA", "ZZZ"].map(
    (name) =>
      [
        "talvy_act",
        { entity: "items", action: "restock", where: { "supplier.name": name }, expect: "unique", params: { stock: 1 } },
      ] as const,
  ),
];

describe.each(DIALECTS)("rows of another tenant on $dialect", ({ open }) => {
  const left = useEngine(open, seed("AAA", "one", 1));
  const right = useEngine(open, seed("ZZZ", "two, longer", 900));

  it.each(["lazy", "left", "inner"] as const)("do not change any answer with a %s supplier", async (supplier) => {
    const answers = async (engine: typeof left) => {
      const runtime = createTalvyRuntime({ entities: [engine.items({ supplier })], store: createMemorySessionStore() });
      const out: string[] = [];
      for (const [tool, args] of CALLS) {
        const answer = await runtime
          .callTool({ ...acme, sessionId: supplier }, tool, args)
          .catch((error: unknown) => ({ error: String(error).replace(/"(4|999)"/, '"id"') }));
        out.push(JSON.stringify(answer));
      }
      return out;
    };
    const [a, b] = [await answers(left), await answers(right)];
    expect(a).toEqual(b);
    expect(a.filter((answer) => !answer.includes('"error"')).length).toBeGreaterThan(20);
  });
});
