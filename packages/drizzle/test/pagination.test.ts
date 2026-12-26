import { describe, expect, it } from "vitest";
import { createTalvyRuntime, type EntityId } from "@talvy/core";
import { DIALECTS, acme, useEngine, type ItemsOptions } from "./helpers/engines.js";

interface SeedItem {
  readonly id: number;
  readonly tenant: "acme" | "globex";
  readonly stock: number;
  readonly supplier: 1 | 2 | null;
}

/** Stock repeats, so ordering by it needs the id tiebreak. Supplier 2 is globex's and out of acme's relation scope. */
const ITEMS: readonly SeedItem[] = Array.from({ length: 34 }, (_, index) => ({
  id: index + 1,
  tenant: index % 3 === 2 ? "globex" : "acme",
  stock: index % 5,
  supplier: index % 4 === 0 ? null : index % 4 === 1 ? 2 : 1,
}));

const SEED = [
  "INSERT INTO suppliers (id, tenant_id, name) VALUES (1, 'acme', 'Parts'), (2, 'globex', 'Parts')",
  `INSERT INTO items (id, tenant_id, name, stock, shared, supplier_id) VALUES ${ITEMS.map(
    ({ id, tenant, stock, supplier }) => `(${id}, '${tenant}', 'Item ${id}', ${stock}, 0, ${supplier ?? "NULL"})`,
  ).join(", ")}`,
];

const visible = ITEMS.filter((item) => item.tenant === "acme").sort((a, b) => a.stock - b.stock || a.id - b.id);

const idsOf = (items: readonly SeedItem[]): readonly EntityId[] => items.map((item) => item.id);

describe.each(DIALECTS)("offset pagination on $dialect", ({ open }) => {
  const engine = useEngine(open, SEED);

  const query = async (params: Record<string, unknown>, options?: ItemsOptions) => {
    const runtime = createTalvyRuntime({ entities: [engine.items(options)], store: engine.store });
    const sentBefore = engine.dataSql().length;
    const { card, sqlQueries } = await runtime.query(acme, "items", { orderBy: "stock:asc", ...params });
    const statements = engine.dataSql().slice(sentBefore);
    expect(sqlQueries).toBe(statements.length);
    return { card, statements };
  };

  it("returns every visible row once, in a stable order", async () => {
    expect(visible).toHaveLength(23);
    const pages = [];
    for (const offset of [0, 10, 20]) {
      pages.push((await query({ limit: 10, offset })).card);
    }
    expect(pages.flatMap((page) => page.ids)).toEqual(idsOf(visible));
    expect(pages.map(({ offset, count, totalCount, hasMore }) => ({ offset, count, totalCount, hasMore }))).toEqual([
      { offset: 0, count: 10, totalCount: 23, hasMore: true },
      { offset: 10, count: 10, totalCount: 23, hasMore: true },
      { offset: 20, count: 3, totalCount: 23, hasMore: false },
    ]);
  });

  it("counts what the filters and scope match, whatever the page is", async () => {
    const inStock = visible.filter((item) => item.stock >= 2);
    const { card } = await query({ stock_gte: 2, limit: 4, offset: 4 });
    expect(card.ids).toEqual(idsOf(inStock.slice(4, 8)));
    expect(card).toMatchObject({ totalCount: inStock.length, hasMore: true });
  });

  it("applies the relation scope to a relation filter, for the rows and for the count", async () => {
    const fromAcme = visible.filter((item) => item.supplier === 1);
    const { card } = await query({ supplier_name: "Parts", limit: 3 });
    expect(card.ids).toEqual(idsOf(fromAcme.slice(0, 3)));
    expect(card.totalCount).toBe(fromAcme.length);
  });

  it("leaves rows that an inner join drops out of the count", async () => {
    const joined = visible.filter((item) => item.supplier === 1);
    const inner = await query({ limit: 2 }, { supplier: "inner" });
    expect(inner.card).toMatchObject({ ids: idsOf(joined.slice(0, 2)), totalCount: joined.length });
    const left = await query({ limit: 2 }, { supplier: "left" });
    expect(left.card).toMatchObject({ ids: idsOf(visible.slice(0, 2)), totalCount: visible.length });
  });

  it("pushes text ranges through a scoped relation without matching another tenant", async () => {
    const { card } = await query({
      where: { supplier: { name: { gte: "A", lt: "Z" } }, name: { gt: "I", lte: "J" } },
      orderBy: '"id:asc"', limit: 50,
    });
    const allowed = visible.filter((item) => item.supplier === 1);
    expect(card.ids).toEqual(idsOf(allowed).slice().sort((a, b) => Number(a) - Number(b)));
    expect(card.ids.length).toBeGreaterThan(0);
  });

  it("orders scoped groups by aggregate before applying the limit", async () => {
    const { card, statements } = await query({
      groupBy: "stock", aggregate: "sum_stock", orderBy: "sum_stock DESC", limit: "2",
      where: { stock: { gte: "1" } },
    });
    expect(card.ids).toEqual([]);
    expect(card.hasMore).toBe(true);
    expect(card.rows).toEqual([4, 3].map((stock) => {
      const count = visible.filter((item) => item.stock === stock).length;
      return { stock, count, sum_stock: count * stock };
    }));
    expect(statements[0]).toMatch(/group by .*order by .*sum\(/i);
  });

  it("groups only visible rows after both tenant predicates and never issues a ref", async () => {
    const matches = visible.filter((item) => item.supplier === 1);
    const params = {
      where: { supplier: { name: { gte: "A", lt: "Z" } } },
      groupBy: "stock", aggregate: "avg_id", orderBy: "stock:asc",
    };
    const card = (await query(params)).card;
    expect(card.ids).toEqual([]);
    expect(card).not.toHaveProperty("ref");
    expect(card.rows).toEqual([...new Set(matches.map((item) => item.stock))].map((stock) => {
      const group = matches.filter((item) => item.stock === stock);
      return { stock, count: group.length, avg_id: expect.closeTo(group.reduce((sum, item) => sum + item.id, 0) / group.length) };
    }));
    expect((await query({ ...params, offset: 100 })).card).toMatchObject({ rows: [], ids: [], hasMore: false });
    expect((await query({ ...params, where: { id: -1 } })).card).toMatchObject({ rows: [], ids: [], hasMore: false });
    for (const invalid of [{ groupBy: "tenantId" }, { aggregate: "sum_supplierId" }, { orderBy: "supplierId" }]) {
      await expect(query({ ...params, ...invalid })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    }
  });

  it("groups missing and out-of-scope suppliers under one null key", async () => {
    const { card } = await query({ groupBy: "supplier.name", orderBy: "count:desc" });
    const allowed = visible.filter((item) => item.supplier === 1).length;
    expect(card.rows).toEqual([
      { "supplier.name": null, count: visible.length - allowed }, { "supplier.name": "Parts", count: allowed },
    ].sort((a, b) => b.count - a.count));
  });

  it("aggregates the rows of the requested page", async () => {
    const page = visible.slice(10, 20);
    const { card } = await query({ limit: 10, offset: 10, aggregate: "sum_stock" });
    expect(card.ids).toEqual(idsOf(page));
    expect(card.total).toBe(page.reduce((sum, item) => sum + item.stock, 0));
    expect(card.totalCount).toBe(23);
  });

  it("reports the real total for a page past the end", async () => {
    const { card } = await query({ limit: 10, offset: 500 });
    expect(card).toMatchObject({ rows: [], ids: [], count: 0, totalCount: 23, hasMore: false });
  });

  it("reads the page back from the persisted ledger", async () => {
    const ctx = { ...acme, sessionId: "ledger-session" };
    const runtime = createTalvyRuntime({ entities: [engine.items()], store: engine.store });
    await runtime.callTool(ctx, "talvy_query", { entity: "items", limit: 5 });
    await runtime.callTool(ctx, "talvy_query", { entity: "items", limit: 5, offset: 5 });

    const { recentSelections } = await runtime.ledger.getSnapshot(ctx);
    expect(recentSelections.map(({ offset, totalCount }) => ({ offset, totalCount }))).toEqual([
      { offset: undefined, totalCount: 23 },
      { offset: 5, totalCount: 23 },
    ]);
  });

  it("skips rows in SQL, and counts only when the page cannot tell the total", async () => {
    const first = await query({ limit: 10 });
    expect(first.statements).toHaveLength(2);
    expect(first.statements[0]).not.toMatch(/offset/i);
    expect(first.statements[1]).toMatch(/select count\(\*\)/i);
    expect(first.statements[1]).not.toMatch(/limit|order by/i);

    const last = await query({ limit: 10, offset: 20 });
    expect(last.statements).toHaveLength(1);
    expect(last.statements[0]).toMatch(/limit \S+ offset \S+$/i);
  });
});
