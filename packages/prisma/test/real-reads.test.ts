import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  MAX_UI_STATE_KEYS,
  createLedger,
  createTalvyRuntime,
  defineAction,
  isTalvyError,
  type AnyCompiledEntity,
  type EntityId,
  type ScopeResult,
  type TalvyContext,
} from "@talvy/core";
import {
  createPrismaEntity,
  createPrismaSessionStore,
  type PrismaWhereInput,
} from "../src/index.js";
import { openRealPrisma, type RealPrisma } from "./helpers/real-client.js";

const acme: TalvyContext = {
  tenantId: "acme",
  userId: "alice",
  sessionId: "session-1",
  roles: ["admin"],
};

interface SeedItem {
  readonly id: number;
  readonly tenant: "acme" | "globex";
  readonly name: string;
  readonly stock: number;
  readonly supplier: 1 | 2 | 3 | null;
}

/** Stock repeats, so ordering by it needs the id tiebreak. Supplier 2 is globex's and out of acme's relation scope. */
const ITEMS: readonly SeedItem[] = Array.from({ length: 34 }, (_, index) => ({
  id: index + 1,
  tenant: index % 3 === 2 ? "globex" : "acme",
  name: index % 2 === 0 ? `Item_${index + 1}` : `Item ${index + 1}`,
  stock: index % 5,
  supplier: ([null, 2, 1, 3] as const)[index % 4] ?? null,
}));

const SEED = [
  "INSERT INTO suppliers (id, tenant_id, name) VALUES (1, 'acme', 'Beta Parts'), (2, 'globex', 'AAA Parts'), (3, 'acme', 'Alpha Parts')",
  `INSERT INTO items (id, tenant_id, name, stock, supplier_id) VALUES ${ITEMS.map(
    ({ id, tenant, name, stock, supplier }) => `(${id}, '${tenant}', '${name}', ${stock}, ${supplier ?? "NULL"})`,
  ).join(", ")}`,
  "INSERT INTO notes (id, tenant_id, item_id, body) VALUES (1, 'acme', 1, 'Sturdy'), (2, 'globex', 1, 'Globex only')",
  "INSERT INTO invoices (id, tenant_id, total, bytes) VALUES (1, 'acme', 19.99, 3), (2, 'acme', 5.01, 5000000000), (3, 'globex', 900, 1)",
];

const MODELS = `
model Supplier {
  id       Int    @id
  tenantId String @map("tenant_id")
  name     String
  items    Item[]
  @@map("suppliers")
}

model Item {
  id         Int       @id
  tenantId   String    @map("tenant_id")
  name       String
  stock      Int
  supplierId Int?      @map("supplier_id")
  supplier   Supplier? @relation(fields: [supplierId], references: [id])
  notes      Note[]
  @@map("items")
}

model Note {
  id       Int    @id
  tenantId String @map("tenant_id")
  itemId   Int    @map("item_id")
  body     String
  item     Item   @relation(fields: [itemId], references: [id])
  @@map("notes")
}

model Invoice {
  id       Int     @id
  tenantId String  @map("tenant_id")
  total    Decimal
  bytes    BigInt
  @@map("invoices")
}
`;

const itemSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  stock: z.number().int(),
  supplier: z.object({ id: z.number().int(), name: z.string() }).nullable(),
  notes: z.array(z.object({ id: z.number().int(), body: z.string() })),
});

type ScopeCallback = (ctx: TalvyContext) => ScopeResult<PrismaWhereInput>;

const byTenant: ScopeCallback = (ctx) => ({ tenantId: ctx.tenantId });
const count = { kind: "count" } as const;

let real: RealPrisma;

beforeAll(async () => {
  real = await openRealPrisma(MODELS);
  for (const statement of SEED) {
    await real.client.$executeRawUnsafe(statement);
  }
}, 30_000);

beforeEach(() => {
  real.queries.length = 0;
});

afterAll(() => real?.close());

/** Statements on application tables since the test started. Session bookkeeping is left out. */
const dataSql = (): readonly string[] =>
  real.queries.filter((statement) => /`(items|suppliers|notes)`/.test(statement));

function defineItems(
  options: {
    readonly rootScope?: ScopeCallback;
    readonly relationScope?: ScopeCallback;
    readonly eagerSupplier?: boolean;
  } = {},
): AnyCompiledEntity<TalvyContext> {
  const { rootScope = byTenant, relationScope = byTenant, eagerSupplier = false } = options;
  return createPrismaEntity({
    name: "items",
    prisma: real.client,
    model: "item",
    schema: itemSchema,
    expose: ["id", "name", "stock"],
    scope: rootScope,
    relations: {
      supplier: {
        model: "supplier",
        localKey: "supplierId",
        lazy: !eagerSupplier,
        expose: ["id", "name"],
        scope: relationScope,
      },
      notes: {
        model: "note",
        localKey: "id",
        targetKey: "itemId",
        cardinality: "many",
        expose: ["id", "body"],
        scope: relationScope,
      },
    },
    actions: {
      restock: defineAction({
        risk: "reversible",
        params: { stock: z.number().int() },
        authorize: () => true,
        execute: async () => {
          throw new Error("No test in this file may write");
        },
      }),
    },
  });
}

/** The same scope behind an authorization service that answers a moment later. */
const later =
  (scope: ScopeCallback): ScopeCallback =>
  async (ctx) => {
    await new Promise((resolve) => setTimeout(resolve, 1));
    return scope(ctx);
  };

const createRuntime = (options?: Parameters<typeof defineItems>[0]) =>
  createTalvyRuntime({ entities: [defineItems(options)], store: createPrismaSessionStore(real.client) });

describe("fail-closed scope on a real Prisma client", () => {
  /** Values that plain JavaScript callers can return although the types forbid them. */
  const untyped = (value: unknown): never => value as never;

  const SYNC_BROKEN_SCOPES: readonly { readonly label: string; readonly scope: ScopeCallback }[] = [
    { label: "returns undefined", scope: () => undefined },
    { label: "returns null", scope: () => untyped(null) },
    { label: "returns a boolean", scope: () => untyped(true) },
    { label: "returns an array", scope: () => untyped([]) },
    { label: "leaves the tenant undefined", scope: () => ({ tenantId: undefined }) },
    { label: "leaves a nested operator undefined", scope: () => ({ tenantId: { equals: undefined } }) },
    { label: "leaves one OR branch undefined", scope: () => ({ OR: [{ tenantId: "acme" }, { tenantId: undefined }] }) },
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

  const READS: readonly ((entity: AnyCompiledEntity<TalvyContext>) => Promise<unknown> | undefined)[] = [
    ({ adapter, defaultOrderBy: orderBy }) =>
      adapter.select({ ctx: acme, filters: {}, orderBy, limit: 10, aggregate: count }),
    ({ adapter, defaultOrderBy: orderBy }) =>
      adapter.select({ ctx: acme, filters: {}, orderBy, limit: 10, offset: 1, aggregate: { kind: "sum", field: "stock" } }),
    ({ adapter }) => adapter.loadByIds({ ctx: acme, ids: [1, 3] }),
    ({ adapter }) => adapter.expand?.({ ctx: acme, parentIds: [1, 3], relations: ["supplier"] }),
    ({ adapter }) => adapter.expand?.({ ctx: acme, parentIds: [1, 3], relations: ["notes"] }),
  ];

  async function expectDenied(read: () => Promise<unknown> | undefined): Promise<void> {
    const error: unknown = await Promise.resolve()
      .then(read)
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

  it.each(BROKEN_SCOPES)("denies every read when the entity scope $label", async ({ scope }) => {
    const entity = defineItems({ rootScope: scope });
    for (const read of READS) {
      await expectDenied(() => read(entity));
    }
    expect(dataSql()).toEqual([]);
  });

  it.each(BROKEN_SCOPES)("denies every read through a relation whose scope $label", async ({ scope }) => {
    const eager = defineItems({ relationScope: scope, eagerSupplier: true });
    for (const read of READS) {
      await expectDenied(() => read(eager));
    }

    const { adapter, defaultOrderBy: orderBy } = defineItems({ relationScope: scope });
    await expectDenied(() =>
      adapter.select({ ctx: acme, filters: { supplier_name: "AAA Parts" }, orderBy, limit: 10, aggregate: count }),
    );
    await expectDenied(() => adapter.expand?.({ ctx: acme, parentIds: [1], relations: ["supplier"] }));
    expect(dataSql()).toEqual([]);
  });

  it("denies tools, expand and actions before any SQL, and leaves no ledger entry", async () => {
    const ctx = { ...acme, sessionId: "denied-session" };
    const runtime = createRuntime({ rootScope: () => ({ tenantId: undefined }) });
    const restock = { ids: [3], params: { stock: 0 } };

    await expectDenied(() => runtime.callTool(ctx, "talvy_query", { entity: "items" }));
    await expectDenied(() => runtime.expand(ctx, "items", { ids: [1], relations: ["notes"] }));
    await expectDenied(() => runtime.executeAction(ctx, "items", "restock", restock));
    await expectDenied(() => runtime.callTool(ctx, "talvy_act", { entity: "items", ...restock, action: "restock" }));

    expect(dataSql()).toEqual([]);
    expect(await runtime.store.listLedgerEntries(ctx, {})).toEqual([]);
  });

  it("applies async scopes to reads, filters, include, expand and actions, asking once per relation", async () => {
    let relationCalls = 0;
    const runtime = createRuntime({
      rootScope: later(byTenant),
      relationScope: later((ctx) => {
        relationCalls += 1;
        return byTenant(ctx);
      }),
    });

    const { card } = await runtime.query(acme, "items", { where: { id: 1 }, include: ["notes"] });
    expect(card.rows).toEqual([expect.objectContaining({ id: 1, notes: [{ id: 1, body: "Sturdy" }] })]);
    const { items } = await runtime.expand(acme, "items", { ids: [1], relations: ["notes"] });
    expect(items).toEqual([{ id: 1, data: { notes: [{ id: 1, body: "Sturdy" }] } }]);

    relationCalls = 0;
    const hidden = await runtime.query(acme, "items", { where: { "supplier.name": { eq: "AAA Parts", contains: "A" } } });
    expect(hidden.card.ids).toEqual([]);
    expect(relationCalls).toBe(1);

    await expect(
      runtime.executeAction(acme, "items", "restock", { ids: [3], params: { stock: 0 } }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    // The action of an allowed row gets as far as its execute callback, which refuses to write here.
    await expect(
      runtime.executeAction(acme, "items", "restock", { ids: [1], params: { stock: 0 } }),
    ).rejects.toThrow("No test in this file may write");
  });

  it("asks each scope once for an action that reads the row twice", async () => {
    let asked = 0;
    const runtime = createRuntime({
      rootScope: later((ctx) => {
        asked += 1;
        return byTenant(ctx);
      }),
    });

    await expect(
      runtime.executeAction(acme, "items", "restock", { ids: [1], params: { stock: 0 } }),
    ).rejects.toThrow("No test in this file may write");
    expect(dataSql()).toHaveLength(2);
    expect(asked).toBe(1);
  });

  it("names the field that Prisma would have ignored", async () => {
    const { adapter } = defineItems({ rootScope: () => ({ AND: [{ tenantId: undefined }] }) });
    await expect(adapter.loadByIds({ ctx: acme, ids: [1] })).rejects.toThrow(
      'Row-level scope for entity "items" returned undefined for "AND.0.tenantId", so access is denied',
    );
  });

  it("allows every row only when the scope says so", async () => {
    const { card } = await createRuntime({ rootScope: () => ({}) }).query(acme, "items", { limit: 50 });
    expect(card.ids).toHaveLength(ITEMS.length);
  });
});

describe("offset pagination on a real Prisma client", () => {
  const visible = ITEMS.filter((item) => item.tenant === "acme").sort((a, b) => a.stock - b.stock || a.id - b.id);
  const idsOf = (items: readonly SeedItem[]): readonly EntityId[] => items.map((item) => item.id);

  const query = async (params: Record<string, unknown>, options?: Parameters<typeof defineItems>[0]) => {
    const { card } = await createRuntime(options).query(acme, "items", { orderBy: "stock:asc", ...params });
    return card;
  };

  it("returns every visible row once, in a stable order", async () => {
    expect(visible).toHaveLength(23);
    const pages = [];
    for (const offset of [0, 10, 20]) {
      pages.push(await query({ limit: 10, offset }));
    }
    expect(pages.flatMap((page) => page.ids)).toEqual(idsOf(visible));
    expect(pages.map(({ offset, count: rows, totalCount, hasMore }) => ({ offset, rows, totalCount, hasMore }))).toEqual([
      { offset: 0, rows: 10, totalCount: 23, hasMore: true },
      { offset: 10, rows: 10, totalCount: 23, hasMore: true },
      { offset: 20, rows: 3, totalCount: 23, hasMore: false },
    ]);
  });

  it("counts what the filters and both scopes match, whatever the page is", async () => {
    const inStock = visible.filter((item) => item.stock >= 2);
    expect(await query({ stock_gte: 2, limit: 4, offset: 4 })).toMatchObject({
      ids: idsOf(inStock.slice(4, 8)),
      totalCount: inStock.length,
      hasMore: true,
    });

    const supplied = visible.filter((item) => item.supplier === 1 || item.supplier === 3);
    expect(await query({ supplier_name_contains: "Parts", limit: 3 })).toMatchObject({
      ids: idsOf(supplied.slice(0, 3)),
      totalCount: supplied.length,
      hasMore: true,
    });
  });

  it("pushes text ranges through a scoped relation without matching another tenant", async () => {
    const card = await query({
      where: { supplier: { name: { gte: "A", lt: "Z" } }, name: { gt: "I", lte: "J" } },
      orderBy: '"id:asc"', limit: 50,
    });
    const allowed = visible.filter((item) => item.supplier === 1 || item.supplier === 3);
    expect(card.ids).toEqual(idsOf(allowed).slice().sort((a, b) => Number(a) - Number(b)));
    expect(card.ids.length).toBeGreaterThan(0);
  });

  it("orders scoped groups by aggregate before applying the limit", async () => {
    const card = await query({
      groupBy: "stock", aggregate: "sum_stock", orderBy: "sum_stock DESC", limit: "2",
      where: { stock: { gte: "1" } },
    });
    expect(card.ids).toEqual([]);
    expect(card.hasMore).toBe(true);
    expect(card.rows).toEqual([4, 3].map((stock) => {
      const count = visible.filter((item) => item.stock === stock).length;
      return { stock, count, sum_stock: count * stock };
    }));
  });

  it("groups only visible rows after both tenant predicates and never issues a ref", async () => {
    const matches = visible.filter((item) => item.supplier === 1 || item.supplier === 3);
    const params = {
      where: { supplier: { name: { gte: "A", lt: "Z" } } },
      groupBy: "stock", aggregate: "avg_id", orderBy: "stock:asc",
    };
    const card = (await query(params));
    expect(card.ids).toEqual([]);
    expect(card).not.toHaveProperty("ref");
    expect(card.rows).toEqual([...new Set(matches.map((item) => item.stock))].map((stock) => {
      const group = matches.filter((item) => item.stock === stock);
      return { stock, count: group.length, avg_id: expect.closeTo(group.reduce((sum, item) => sum + item.id, 0) / group.length) };
    }));
    expect((await query({ ...params, offset: 100 }))).toMatchObject({ rows: [], ids: [], hasMore: false });
    expect((await query({ ...params, where: { id: -1 } }))).toMatchObject({ rows: [], ids: [], hasMore: false });
    for (const invalid of [{ groupBy: "tenantId" }, { aggregate: "sum_supplierId" }, { orderBy: "supplierId" }]) {
      await expect(query({ ...params, ...invalid })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    }
  });

  it("aggregates the rows of the requested page", async () => {
    const page = visible.slice(10, 20);
    expect(await query({ limit: 10, offset: 10, aggregate: "sum_stock" })).toMatchObject({
      ids: idsOf(page),
      total: page.reduce((sum, item) => sum + item.stock, 0),
      totalCount: 23,
    });
  });

  it("reports the real total for a page past the end", async () => {
    expect(await query({ limit: 10, offset: 500 })).toMatchObject({
      ids: [],
      count: 0,
      totalCount: 23,
      hasMore: false,
    });
  });

  it("skips rows in SQL, and counts only when the page cannot tell the total", async () => {
    await query({ limit: 10, offset: 10 });
    const [pageSql, countSql, ...rest] = dataSql();
    expect(pageSql).toMatch(/LIMIT \? OFFSET \?/);
    expect(countSql).toMatch(/COUNT\(\*\)/);
    expect(rest).toEqual([]);

    real.queries.length = 0;
    await query({ limit: 10, offset: 20 });
    expect(dataSql()).toHaveLength(1);
  });

  it("pages after filtering in memory when a search contains SQL wildcards", async () => {
    const underscored = visible.filter((item) => item.name.includes("_"));
    const card = await query({ name_contains: "_", limit: 5, offset: 5 });
    expect(card).toMatchObject({
      ids: idsOf(underscored.slice(5, 10)),
      totalCount: underscored.length,
      hasMore: underscored.length > 10,
    });
  });

  it("pages after sorting in memory by a scoped relation", async () => {
    const supplierNames: Readonly<Record<number, string>> = { 1: "Beta Parts", 3: "Alpha Parts" };
    const nameOf = (item: SeedItem) => (item.supplier === null ? undefined : supplierNames[item.supplier]);
    const sorted = [...visible].sort((a, b) => (nameOf(a) ?? "~").localeCompare(nameOf(b) ?? "~") || a.id - b.id);
    const pages = [];
    for (const offset of [0, 9, 18]) {
      pages.push(await query({ orderBy: "supplier.name:asc", limit: 9, offset }, { eagerSupplier: true }));
    }
    const withName = sorted.filter((item) => nameOf(item) !== undefined);
    expect(pages.flatMap((page) => page.ids).slice(0, withName.length)).toEqual(idsOf(withName));
    expect(new Set(pages.flatMap((page) => page.ids)).size).toBe(23);
    expect(pages.map(({ totalCount, hasMore }) => ({ totalCount, hasMore }))).toEqual([
      { totalCount: 23, hasMore: true },
      { totalCount: 23, hasMore: true },
      { totalCount: 23, hasMore: false },
    ]);
  });
});

describe("totals of Decimal and BigInt columns on a real Prisma client", () => {
  it.each([
    ["sum_total", 25],
    ["avg_total", 12.5],
    ["min_total", 5.01],
    ["max_total", 19.99],
    ["sum_bytes", 5_000_000_003],
    ["min_bytes", 3],
    ["max_bytes", 5_000_000_000],
  ])("answers %s with a number", async (aggregate, expected) => {
    const invoices = createPrismaEntity({
      name: "invoices",
      prisma: real.client,
      model: "invoice",
      schema: z.object({ id: z.number().int(), total: z.coerce.number(), bytes: z.coerce.number() }),
      expose: ["id", "total", "bytes"],
      scope: byTenant,
    });
    const runtime = createTalvyRuntime({ entities: [invoices], store: createPrismaSessionStore(real.client) });
    const { card } = await runtime.query(acme, "invoices", { aggregate });
    expect(card.total).toBe(expected);
  });
});

describe("UI state on a real client", () => {
  const session = { tenantId: "acme", userId: "alice", sessionId: "ui-state" };

  it("persists across stores, stays inside its session, and replaces or deletes one key", async () => {
    const selection = { ids: [3, 5], label: "Árbol 🌳", nested: { b: 1, a: null } };
    const store = createPrismaSessionStore(real.client);
    await store.setUiState(session, "products.selected", selection);
    await store.setUiState(session, "size", 42);
    await store.setUiState(session, "size", 43);

    const restarted = createPrismaSessionStore(real.client);
    expect(JSON.stringify(await restarted.getUiState(session))).toBe(
      JSON.stringify({ "products.selected": selection, size: 43 }),
    );
    for (const other of [
      { ...session, tenantId: "globex" },
      { ...session, userId: "bob" },
      { ...session, sessionId: "another" },
    ]) {
      expect(await restarted.getUiState(other)).toEqual({});
      await restarted.setUiState(other, "size", 1);
      await restarted.deleteUiState(other, "products.selected");
    }
    expect(await restarted.deleteUiState(session, "size")).toEqual({ "products.selected": selection });
    expect(await restarted.deleteUiState(session, "size")).toEqual({ "products.selected": selection });
  });

  it("enforces the key limit, also when requests arrive together", async () => {
    const store = createPrismaSessionStore(real.client);
    const full = { ...session, sessionId: "ui-state-full" };
    const writes = await Promise.allSettled(
      Array.from({ length: MAX_UI_STATE_KEYS + 4 }, (_, index) => store.setUiState(full, `key${index}`, index)),
    );
    const stored = Object.keys(await store.getUiState(full));
    expect(stored.length).toBeLessThanOrEqual(MAX_UI_STATE_KEYS);
    expect(stored).toHaveLength(writes.filter((write) => write.status === "fulfilled").length);
  });

  it("reaches the prompt and survives compaction into the stored milestone", async () => {
    const chat = { ...session, sessionId: "ui-state-chat" };
    const ask = async (userMessage: string) => {
      const ledger = createLedger(createPrismaSessionStore(real.client), { compactionTurnInterval: 1 });
      const built = await ledger.buildPrompt({ key: chat, systemPrompt: "Static", userMessage });
      await ledger.recordTurn({ key: chat, userMessage, assistantText: "ok" });
      return built;
    };
    await createPrismaSessionStore(real.client).setUiState(chat, "size", 43);
    expect((await ask("Buy it")).renderedUserMessage).toContain('{"size":43}');
    const compacted = await ask("Thanks");
    expect(compacted.messages[1]?.content).toContain('"uiState":{"size":43}');
    expect(compacted.renderedUserMessage).toBe("Thanks");
  });

  it("explains how to add the model when the client was generated without it", async () => {
    const { $transaction, talvySession, talvyRef, talvyLedgerEntry, talvyUiEvent, talvyConfirmation } = real.client;
    const olderClient = { $transaction, talvySession, talvyRef, talvyLedgerEntry, talvyUiEvent, talvyConfirmation };
    // @ts-expect-error The type requires the model, so TypeScript projects find out when they compile.
    const store = createPrismaSessionStore(olderClient);
    await expect(store.getUiState(session)).rejects.toMatchObject({
      code: "INTERNAL_ERROR",
      hint: expect.stringContaining("prisma generate"),
    });
  });
});
