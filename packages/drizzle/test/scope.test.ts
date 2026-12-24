import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  createTalvyRuntime,
  isTalvyError,
  type AnyCompiledEntity,
  type TalvyContext,
} from "@talvy/core";
import { DIALECTS, acme, useEngine, type ItemsOptions, type ScopeCallback } from "./helpers/engines.js";

/** Items 1 and 2 belong to acme. Item 4 belongs to globex, which shares it. Tests that write restore the value. */
const SEED = [
  "INSERT INTO suppliers (id, tenant_id, name) VALUES (1, 'acme', 'Acme Parts'), (2, 'globex', 'Globex Parts')",
  "INSERT INTO items (id, tenant_id, name, stock, shared, supplier_id) VALUES (1, 'acme', 'Desk', 5, 0, 1), (2, 'acme', 'Lamp', 3, 0, 1), (3, 'globex', 'Globex Prototype', 9, 0, 2), (4, 'globex', 'Shared Cable', 7, 1, 2)",
  "INSERT INTO notes (id, tenant_id, item_id, body) VALUES (1, 'acme', 1, 'Sturdy'), (2, 'globex', 1, 'Globex only')",
];

/** Values that plain JavaScript callers can return although the types forbid them. */
const untyped = (value: unknown): never => value as never;

/** The same scope behind an authorization service that answers a moment later. */
const later =
  (scope: ScopeCallback): ScopeCallback =>
  async (...args) => {
    await new Promise((resolve) => setTimeout(resolve, 1));
    return scope(...args);
  };

const SYNC_BROKEN_SCOPES: readonly { readonly label: string; readonly scope: ScopeCallback }[] = [
  { label: "returns undefined", scope: () => undefined },
  { label: "returns null", scope: () => untyped(null) },
  { label: "returns a boolean", scope: () => untyped(true) },
  {
    label: "throws",
    scope: () => {
      throw new Error("connect postgres://admin:hunter2@db");
    },
  },
];

const BROKEN_SCOPES = SYNC_BROKEN_SCOPES.flatMap(({ label, scope }) => [
  { label, scope },
  { label: `${label} after an await`, scope: later(scope) },
]);

const count = { kind: "count" } as const;

const READS: readonly ((entity: AnyCompiledEntity<TalvyContext>) => Promise<unknown> | undefined)[] = [
  ({ adapter, defaultOrderBy: orderBy }) =>
    adapter.select({ ctx: acme, filters: {}, orderBy, limit: 10, aggregate: count }),
  ({ adapter, defaultOrderBy: orderBy }) =>
    adapter.select({ ctx: acme, filters: {}, orderBy, limit: 10, offset: 1, aggregate: { kind: "sum", field: "stock" } }),
  ({ adapter }) => adapter.loadByIds({ ctx: acme, ids: [1, 3] }),
  ({ adapter }) => adapter.expand?.({ ctx: acme, parentIds: [1, 3], relations: ["supplier"] }),
  ({ adapter }) => adapter.expand?.({ ctx: acme, parentIds: [1, 3], relations: ["notes"] }),
];

async function expectDenied(run: () => Promise<unknown> | undefined): Promise<void> {
  const error: unknown = await Promise.resolve()
    .then(run)
    .then(
      (value) => new Error(`Expected FORBIDDEN but the call returned ${JSON.stringify(value)}`),
      (reason: unknown) => reason,
    );
  if (!isTalvyError(error)) {
    throw error;
  }
  expect(error.code).toBe("FORBIDDEN");
  expect(JSON.stringify(error.toPublicJson())).not.toContain("hunter2");
}

describe.each(DIALECTS)("fail-closed scope on $dialect", ({ open }) => {
  const engine = useEngine(open, SEED);

  const createRuntime = (options: ItemsOptions) =>
    createTalvyRuntime({ entities: [engine.items(options)], store: engine.store });

  it.each(BROKEN_SCOPES)("denies every read when the entity scope $label", async ({ scope }) => {
    const entity = engine.items({ rootScope: scope });
    for (const read of READS) {
      await expectDenied(() => read(entity));
    }
    expect(engine.dataSql()).toEqual([]);
  });

  it.each(BROKEN_SCOPES)("denies every read through a relation whose scope $label", async ({ scope }) => {
    const eager = engine.items({ relationScope: scope, supplier: "left" });
    for (const read of READS) {
      await expectDenied(() => read(eager));
    }

    const { adapter, defaultOrderBy: orderBy } = engine.items({ relationScope: scope });
    await expectDenied(() =>
      adapter.select({ ctx: acme, filters: { supplier_name: "Globex Parts" }, orderBy, limit: 10, aggregate: count }),
    );
    await expectDenied(() => adapter.expand?.({ ctx: acme, parentIds: [1], relations: ["supplier"] }));
    expect(engine.dataSql()).toEqual([]);
  });

  it("applies async scopes to reads, filters, include, expand and actions", async () => {
    const owner: ScopeCallback = later((ctx, table) => eq(table.tenantId, ctx.tenantId));
    const runtime = createRuntime({ rootScope: owner, relationScope: owner });
    const caller: TalvyContext = { ...acme, sessionId: "async-scope" };
    const globex: TalvyContext = { ...caller, tenantId: "globex" };

    const read = await runtime.query(caller, "items", { include: ["supplier", "notes"], orderBy: "id:asc" });
    expect(read.card.rows).toEqual([
      expect.objectContaining({ id: 1, supplier: { id: 1, name: "Acme Parts" }, notes: [{ id: 1, body: "Sturdy" }] }),
      expect.objectContaining({ id: 2, notes: [] }),
    ]);
    const byRelation = (ctx: TalvyContext) => runtime.query(ctx, "items", { where: { "supplier.name": "Globex Parts" } });
    expect((await byRelation(caller)).card.ids).toEqual([]);
    expect((await byRelation(globex)).card.ids).toEqual([3, 4]);

    const notes = await runtime.expand(caller, "items", { ids: [1], relations: ["notes"] });
    expect(notes.items).toEqual([{ id: 1, data: { notes: [{ id: 1, body: "Sturdy" }] } }]);

    const restock = (ctx: TalvyContext, id: number, stock: number) =>
      runtime.executeAction(ctx, "items", "restock", { ids: [id], params: { stock } });
    await expect(restock(caller, 3, 0)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await restock(globex, 3, 1)).toMatchObject({ status: "executed", ids: [3] });
    expect(await restock(globex, 3, 9)).toMatchObject({ status: "executed" });
  });

  it("denies an action whose async scope stops allowing the caller inside the transaction", async () => {
    let calls = 0;
    const runtime = createRuntime({
      rootScope: later((ctx, table) => {
        calls += 1;
        return calls === 1 ? eq(table.tenantId, ctx.tenantId) : undefined;
      }),
    });
    await expectDenied(() => runtime.executeAction(acme, "items", "restock", { ids: [1], params: { stock: 0 } }));
    expect(calls).toBe(2);
    expect(engine.dataSql().filter((statement) => /^update/i.test(statement))).toEqual([]);
  });

  it("still reads the base rows when a broken relation scope is not part of the query", async () => {
    const { adapter, defaultOrderBy: orderBy } = engine.items({ relationScope: () => undefined });
    const { ids } = await adapter.select({ ctx: acme, filters: {}, orderBy, limit: 10, aggregate: count });
    expect(ids).toEqual([1, 2]);
    expect(engine.dataSql()).toHaveLength(1);
  });

  it("denies tools, expand and actions before any SQL, and leaves no ledger entry", async () => {
    const runtime = createRuntime({ rootScope: () => undefined });
    const restock = { ids: [3], params: { stock: 0 } };

    await expectDenied(() => runtime.query(acme, "items", {}));
    await expectDenied(() => runtime.callTool(acme, "talvy_query", { entity: "items" }));
    await expectDenied(() => runtime.expand(acme, "items", { ids: [1], relations: ["notes"] }));
    await expectDenied(() => runtime.executeAction(acme, "items", "restock", restock));
    await expectDenied(() => runtime.callTool(acme, "talvy_act", { entity: "items", ...restock, action: "restock" }));

    expect(engine.dataSql()).toEqual([]);
    expect(await runtime.store.listLedgerEntries(acme, {})).toEqual([]);
  });

  it("keeps a raw OR scope from cancelling the filters and ids it is combined with", async () => {
    const runtime = createRuntime({
      rootScope: (ctx, table) => sql`${table.tenantId} = ${ctx.tenantId} or shared = 1`,
      relationScope: (ctx, table) => sql`${table.tenantId} = ${ctx.tenantId} or 1 = 1`,
      supplier: "left",
    });

    const all = await runtime.query(acme, "items", { orderBy: "id:asc" });
    expect(all.card.ids).toEqual([1, 2, 4]);
    const filtered = await runtime.query(acme, "items", { name: "Lamp" });
    expect(filtered.card.ids).toEqual([2]);
    const rows = await runtime.getEntity("items")?.adapter.loadByIds({ ctx: acme, ids: [1] });
    expect(rows?.map((row) => row["id"])).toEqual([1]);
  });

  it("reads no row when the condition compares with a missing context value", async () => {
    const { adapter, defaultOrderBy: orderBy } = engine.items({
      rootScope: (_ctx, table) => eq(table.tenantId, undefined),
    });
    // Some drivers refuse the undefined parameter and others send NULL. Both keep the rows back.
    const ids = await adapter
      .select({ ctx: acme, filters: {}, orderBy, limit: 10, aggregate: count })
      .then((result) => result.ids, () => []);
    expect(ids).toEqual([]);
  });

  it("allows every row only when the scope says so", async () => {
    const runtime = createRuntime({ rootScope: () => sql`1 = 1`, relationScope: () => sql`1 = 1` });
    const all = await runtime.query(acme, "items", { orderBy: "id:asc" });
    expect(all.card.ids).toEqual([1, 2, 3, 4]);
  });
});
