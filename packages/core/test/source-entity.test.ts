import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { z } from "zod";
import {
  createMemorySessionStore,
  createSourceEntity,
  createTalvyRuntime,
  defineAction,
  isTalvyError,
  type EntitySource,
  type SourceEntityConfig,
  type SourceQuery,
  type TalvyContext,
} from "../src/index.js";

interface Invoice {
  id: string;
  tenantId: string;
  number: string;
  status: "open" | "paid" | "void";
  amountCents: number;
  issuedAt: Date;
  note: string | null;
  bankAccount: string;
  customer: { name: string; email: string };
}

const INVOICES: readonly Invoice[] = [
  { id: "a1", tenantId: "acme", number: "INV-1", status: "open", amountCents: 12_000, issuedAt: new Date("2026-01-05"), note: null, bankAccount: "ES11", customer: { name: "Globex", email: "g@x.io" } },
  { id: "a2", tenantId: "acme", number: "INV-2", status: "paid", amountCents: 4_550, issuedAt: new Date("2026-02-01"), note: "Late", bankAccount: "ES22", customer: { name: "Initech", email: "i@x.io" } },
  { id: "a3", tenantId: "acme", number: "INV-3", status: "open", amountCents: 80_000, issuedAt: new Date("2026-03-09"), note: null, bankAccount: "ES33", customer: { name: "Umbrella", email: "u@x.io" } },
  { id: "z1", tenantId: "zeta", number: "INV-9", status: "open", amountCents: 100, issuedAt: new Date("2026-01-01"), note: null, bankAccount: "ES99", customer: { name: "Hooli", email: "h@x.io" } },
];

const LINES: Readonly<Record<string, readonly object[]>> = {
  a1: [{ sku: "K-1", quantity: 2, costCents: 1 }],
  a3: [{ sku: "K-2", quantity: 1, costCents: 2 }, { sku: "K-3", quantity: 5, costCents: 3 }, { sku: "K-4", quantity: 9, costCents: 4 }],
};

const invoiceSchema = z.object({
  id: z.string(),
  number: z.string(),
  status: z.enum(["open", "paid", "void"]),
  note: z.string().nullable(),
  bankAccount: z.string(),
  customer: z.object({ name: z.string(), email: z.string() }),
  lines: z.array(z.object({ sku: z.string(), quantity: z.number().int(), costCents: z.number().int() })),
});

const options = {
  name: "invoices",
  schema: invoiceSchema,
  expose: ["id", "number", "status", "note"],
  computed: {
    amount: {
      schema: z.number(),
      from: ["amountCents"],
      compute: (row) => Number(row["amountCents"]) / 100,
      mapFilter: {
        column: "amountCents",
        toSourceValue: (value) => Number(value) * 100,
        fromAggregate: (value) => value / 100,
      },
    },
    issuedAt: {
      schema: z.string(),
      from: ["issuedAt"],
      compute: (row) => (row["issuedAt"] as Date).toISOString().slice(0, 10),
      mapFilter: { column: "issuedAt", toSourceValue: (value) => new Date(String(value)) },
    },
  },
  relations: {
    customer: { expose: ["name"] },
    lines: { expose: ["sku", "quantity"], cardinality: "many", lazy: true, maxItemsPerParent: 2 },
  },
} satisfies Partial<SourceEntityConfig<typeof invoiceSchema.shape>>;

const acme: TalvyContext = { tenantId: "acme", userId: "u1", sessionId: "s1", roles: ["clerk"] };

function openRuntime(source: EntitySource<{ tenantId: string }>, overrides: { scope?: (ctx: TalvyContext) => unknown } = {}) {
  const invoices = createSourceEntity({
    ...options,
    scope: (overrides.scope ?? ((ctx) => ({ tenantId: ctx.tenantId }))) as (ctx: TalvyContext) => { tenantId: string },
    source,
  });
  return createTalvyRuntime({ entities: [invoices], store: createMemorySessionStore() });
}

const listSource = {
  list: async ({ scope }) => INVOICES.filter((row) => row.tenantId === scope.tenantId),
  expand: async ({ parentIds }) => Object.fromEntries(parentIds.map((id) => [id, LINES[id] ?? []])),
} satisfies EntitySource<{ tenantId: string }>;

/** A backend that applies the whole request, and records what it was asked for. */
function pagedSource(rows: readonly Invoice[] = INVOICES) {
  const requests: SourceQuery[] = [];
  const source: EntitySource<{ tenantId: string }> = {
    async query({ scope, where, orderBy, limit, offset }) {
      requests.push({ where, orderBy, limit, offset });
      const status = where.find((condition) => condition.field === "status")?.value;
      const matching = rows.filter((row) => row.tenantId === scope.tenantId && (status === undefined || row.status === status));
      return { rows: matching.slice(offset, offset + limit), totalCount: matching.length };
    },
    async byIds({ scope, ids }) {
      return ids.map((id) => rows.find((row) => row.id === id && row.tenantId === scope.tenantId) ?? null);
    },
    expand: listSource.expand,
  };
  return { source, requests };
}

async function numbersFor(params: Readonly<Record<string, unknown>>, source: EntitySource<{ tenantId: string }> = listSource) {
  const { card } = await openRuntime(source).query(acme, "invoices", params);
  return card.rows.map((row) => row["number"]);
}

async function errorOf(run: Promise<unknown>) {
  const error: unknown = await run.then(
    () => undefined,
    (cause: unknown) => cause,
  );
  if (!isTalvyError(error)) {
    throw new Error("Expected a TalvyError", { cause: error });
  }
  return error;
}

describe("createSourceEntity with a list source", () => {
  it("returns only declared fields of the rows in scope", async () => {
    const { card } = await openRuntime(listSource).query(acme, "invoices", { limit: 1 });

    expect(card.rows).toEqual([
      { id: "a1", number: "INV-1", status: "open", note: null, amount: 120, issuedAt: "2026-01-05", customer: { name: "Globex" } },
    ]);
    expect(card).toMatchObject({ count: 1, totalCount: 3, hasMore: true, ids: ["a1"] });
  });

  it.each([
    ["equality", { where: { status: "open" } }, ["INV-1", "INV-3"]],
    ["text without case", { where: { number: { contains: "inv-2" } } }, ["INV-2"]],
    ["a list of values", { where: { status: { in: ["paid", "void"] } } }, ["INV-2"]],
    ["missing values", { where: { note: null } }, ["INV-1", "INV-3"]],
    ["present values", { where: { note: { isNull: false } } }, ["INV-2"]],
    ["a computed number", { where: { amount: { gte: 45.5, lt: 800 } } }, ["INV-1", "INV-2"]],
    ["a computed date", { where: { issuedAt: { eq: "2026-03-09" } } }, ["INV-3"]],
    ["an embedded relation", { where: { "customer.name": "Initech" } }, ["INV-2"]],
    ["a computed order", { orderBy: "amount:desc" }, ["INV-3", "INV-1", "INV-2"]],
    ["a relation order", { orderBy: "customer.name:desc" }, ["INV-3", "INV-2", "INV-1"]],
    ["an order with missing values", { orderBy: "note:desc" }, ["INV-2", "INV-1", "INV-3"]],
    ["the second page", { orderBy: "number:asc", limit: 2, offset: 2 }, ["INV-3"]],
  ])("applies %s in memory", async (_case, params, expected) => {
    expect(await numbersFor(params)).toEqual(expected);
  });

  it("projects fields and aggregates the page", async () => {
    const runtime = openRuntime(listSource);

    const projected = await runtime.query(acme, "invoices", { fields: ["number", "amount"], limit: 2 });
    expect(projected.card.rows).toEqual([{ number: "INV-1", amount: 120 }, { number: "INV-2", amount: 45.5 }]);

    const sum = await runtime.query(acme, "invoices", { where: { status: "open" }, aggregate: "sum_amount" });
    expect(sum.card.total).toBe(920);
  });

  it("loads a lazy relation, and keeps it exposed and bounded", async () => {
    const { card } = await openRuntime(listSource).query(acme, "invoices", { where: { number: "INV-3" }, include: ["lines"] });

    expect(card.rows[0]?.["lines"]).toEqual([{ sku: "K-2", quantity: 1 }, { sku: "K-3", quantity: 5 }]);
  });

  it("leaves out a lazy relation that the rows already carry", async () => {
    const list = async () => INVOICES.map((row) => ({ ...row, lines: LINES["a3"] }));

    const { card } = await openRuntime({ ...listSource, list }).query(acme, "invoices", { limit: 1 });

    expect(card.rows[0]).not.toHaveProperty("lines");
  });

  it("compares filter values with converted fields", async () => {
    const readings = createSourceEntity({
      name: "readings",
      schema: z.object({ id: z.string(), level: z.coerce.number() }),
      expose: ["id", "level"],
      source: { list: async () => [{ id: "1", level: "9" }, { id: "2", level: "10" }] },
    });
    const runtime = createTalvyRuntime({ entities: [readings], store: createMemorySessionStore() });

    const { card } = await runtime.query(acme, "readings", { where: { level: { gte: 9 } }, orderBy: "level:desc", aggregate: "sum_level" });

    expect(card.rows).toEqual([{ id: "2", level: 10 }, { id: "1", level: 9 }]);
    expect(card.total).toBe(19);
  });
});

describe("createSourceEntity with a query source", () => {
  it("sends the request in the terms of the source", async () => {
    const { source, requests } = pagedSource();

    expect(await numbersFor({ where: { status: "open" }, orderBy: "amount:desc", limit: 1, offset: 1 }, source)).toEqual(["INV-3"]);

    expect(requests).toEqual([
      {
        where: [{ field: "status", operator: "eq", value: "open" }],
        orderBy: { field: "amountCents", direction: "desc" },
        limit: 1,
        offset: 1,
      },
    ]);
  });

  it("finishes the request in memory when the source returns an array", async () => {
    const source: EntitySource<{ tenantId: string }> = {
      query: async ({ scope }) => INVOICES.filter((row) => row.tenantId === scope.tenantId),
      byIds: async () => [],
      expand: listSource.expand,
    };

    expect(await numbersFor({ where: { status: "open" }, orderBy: "amount:desc", limit: 1 }, source)).toEqual(["INV-3"]);
  });

  it.each([
    ["ignored a filter", { rows: INVOICES.slice(0, 3), totalCount: 3 }, 'does not match the filter on "status"'],
    ["ignored the limit", { rows: [INVOICES[0], INVOICES[2]], totalCount: 2 }, "2 rows for a page of 1"],
    ["cannot tell whether more rows exist", { rows: [INVOICES[0]] }, 'without "totalCount" or "hasMore"'],
    ["answered with something else", "<html>", "not an array of rows"],
  ])("rejects a page when the backend %s", async (_case, answer, reason) => {
    const source = { ...pagedSource().source, query: async () => answer } as unknown as EntitySource<{ tenantId: string }>;
    const limit = reason.includes("page of 1") ? 1 : 20;

    const error = await errorOf(openRuntime(source).query(acme, "invoices", { where: { status: "open" }, limit }));

    expect(error.code).toBe("INVALID_ENTITY");
    expect(error.message).toContain(reason);
  });

  it("accepts text that the backend compares without case", async () => {
    const source: EntitySource<{ tenantId: string }> = {
      query: async () => ({ rows: [INVOICES[0] as Invoice], hasMore: false }),
      byIds: async () => [],
      expand: listSource.expand,
    };

    expect(await numbersFor({ where: { number: "inv-1" } }, source)).toEqual(["INV-1"]);
  });
});

describe("createSourceEntity scope", () => {
  const FAILING_SCOPES: readonly (readonly [string, () => unknown])[] = [
    ["undefined", () => undefined],
    ["null", () => null],
    ["a field set to undefined", () => ({ tenantId: undefined })],
    ["true", () => true],
    ["false", () => false],
    ["a thrown error", () => { throw new Error("policy service is down"); }],
  ];

  it.each(FAILING_SCOPES)("denies %s before the source runs", async (_case, scope) => {
    for (const evaluate of [scope, async () => scope()]) {
      const list = vi.fn(listSource.list);
      const byIds = vi.fn(async () => []);
      const expand = vi.fn(listSource.expand);
      const runtime = openRuntime({ list, byIds, expand }, { scope: evaluate });

      expect((await errorOf(runtime.query(acme, "invoices"))).code).toBe("FORBIDDEN");
      expect((await errorOf(runtime.expand(acme, "invoices", { ids: ["a1"], relations: ["lines"] }))).code).toBe("FORBIDDEN");
      expect(list).not.toHaveBeenCalled();
      expect(byIds).not.toHaveBeenCalled();
      expect(expand).not.toHaveBeenCalled();
    }
  });

  it("hands an async scope to every read", async () => {
    const seen: unknown[] = [];
    const runtime = openRuntime(
      {
        list: async (input) => { seen.push(input.scope); return listSource.list(input); },
        expand: async (input) => { seen.push(input.scope); return listSource.expand(input); },
      },
      { scope: async (ctx) => ({ tenantId: ctx.tenantId }) },
    );

    await runtime.expand(acme, "invoices", { ids: ["a1"], relations: ["lines"] });

    expect(seen).toEqual([{ tenantId: "acme" }, { tenantId: "acme" }]);
  });

  it("does not find a row of another tenant by id", async () => {
    const error = await errorOf(openRuntime(listSource).expand(acme, "invoices", { ids: ["z1"], relations: ["lines"] }));

    expect(error.code).toBe("NOT_FOUND");
  });

  it("gives the source the types of the context, the scope and the transaction", () => {
    interface AppContext extends TalvyContext { readonly token: string }
    createSourceEntity({
      ...options,
      scope: async (ctx: AppContext) => ({ token: ctx.token }),
      source: {
        list: async ({ ctx, scope }) => {
          expectTypeOf(ctx).toEqualTypeOf<AppContext>();
          expectTypeOf(scope).toEqualTypeOf<{ token: string }>();
          return [];
        },
        expand: async () => ({}),
      },
    });
    createSourceEntity({
      ...options,
      source: {
        list: async ({ scope }) => {
          expectTypeOf(scope).toEqualTypeOf<undefined>();
          return [];
        },
        expand: async () => ({}),
      },
    });
  });
});

describe("createSourceEntity actions", () => {
  function openMarkPaid(runInTransaction: boolean) {
    const rows = INVOICES.map((row) => ({ ...row }));
    const calls: string[] = [];
    const invoices = createSourceEntity({
      ...options,
      scope: (ctx: TalvyContext) => ({ tenantId: ctx.tenantId }),
      source: {
        list: async ({ scope, tx }: { scope: { tenantId: string }; tx?: string }) => {
          calls.push(`list:${tx ?? "none"}`);
          return rows.filter((row) => row.tenantId === scope.tenantId);
        },
        expand: listSource.expand,
        ...(runInTransaction
          ? { runInTransaction: async <TResult>(run: (tx: string) => Promise<TResult>) => run("tx-1") }
          : {}),
      },
      actions: {
        markPaid: defineAction({
          risk: "reversible",
          params: {},
          authorize: ({ ctx }) => ctx.roles.includes("clerk"),
          guard: ({ rows: targets }) =>
            targets.every((row) => row["status"] === "open") ? { ok: true } : { ok: false, reason: "Already settled" },
          execute: async ({ ids, tx }) => {
            calls.push(`execute:${String(tx ?? "none")}`);
            for (const row of rows.filter(({ id }) => ids.includes(id))) {
              row.status = "paid";
            }
          },
        }),
      },
    });
    return { rows, calls, runtime: createTalvyRuntime({ entities: [invoices], store: createMemorySessionStore() }) };
  }

  it.each([
    ["checks the row again in the transaction that writes", true, ["list:tx-1", "list:tx-1", "execute:tx-1"]],
    ["checks the row once when no transaction would hold it still", false, ["execute:none"]],
  ])("%s", async (_name, hasTransaction, afterChecks) => {
    const { rows, calls, runtime } = openMarkPaid(hasTransaction);

    const result = await runtime.executeAction(acme, "invoices", "markPaid", { where: { number: "INV-1" }, expect: "unique" });

    expect(result).toMatchObject({ status: "executed", ids: ["a1"] });
    expect(rows.find(({ id }) => id === "a1")?.status).toBe("paid");
    expect(calls).toEqual(["list:none", "list:none", ...afterChecks]);
  });

  it("reports a guard and an ambiguous filter without writing", async () => {
    const { calls, runtime } = openMarkPaid(true);

    expect(await runtime.executeAction(acme, "invoices", "markPaid", { ids: ["a2"] })).toMatchObject({ status: "guard_rejected", reason: "Already settled" });
    expect(await runtime.executeAction(acme, "invoices", "markPaid", { where: { status: "open" }, expect: "unique" })).toMatchObject({ status: "ambiguous_match", matchCount: 2 });
    expect(calls.some((call) => call.startsWith("execute"))).toBe(false);
  });
});

describe("createSourceEntity actions without runInTransaction", () => {
  const scoped = { ...options, scope: (ctx: TalvyContext) => ({ tenantId: ctx.tenantId }) };
  const rename = {
    risk: "reversible",
    params: {},
    authorize: () => true,
    execute: async (): Promise<void> => {
      throw new Error("socket hang up");
    },
  } as const;

  it("admit that nobody knows the outcome of a failed call, although they do not say that they are external", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const store = createMemorySessionStore();
    const invoices = createSourceEntity({ ...scoped, source: listSource, actions: { rename: defineAction(rename) } });
    const runtime = createTalvyRuntime({ entities: [invoices], store });

    const result = await runtime.executeAction(acme, "invoices", "rename", { ids: ["a1"] });

    expect(result).toMatchObject({ status: "outcome_unknown", ids: ["a1"] });
    expect(await store.listLedgerEntries(acme, { kind: "mutation" })).toMatchObject([{ payload: { outcome: "unknown" } }]);
    logged.mockRestore();
  });

  it("report an error as a failure when a transaction undid it", async () => {
    const invoices = createSourceEntity({
      ...scoped,
      source: { ...listSource, runInTransaction: (run) => run(undefined) },
      actions: { rename: defineAction(rename) },
    });
    const runtime = createTalvyRuntime({ entities: [invoices], store: createMemorySessionStore() });

    await expect(runtime.executeAction(acme, "invoices", "rename", { ids: ["a1"] })).rejects.toThrow("socket hang up");
  });

  it("cannot ask for a transaction", () => {
    const actions = { rename: defineAction({ ...rename, execution: "transaction" }) };

    expect(() => createSourceEntity({ ...scoped, source: listSource, actions })).toThrow(
      'Action "rename" of entity "invoices" needs a transaction, and its source has no "runInTransaction"',
    );
  });
});

describe("createSourceEntity configuration", () => {
  it.each([
    ["no read function", {}, 'needs either "list" or "query"'],
    ["both read functions", { list: async () => [], query: async () => [], byIds: async () => [] }, 'needs either "list" or "query"'],
    ["a query without byIds", { query: async () => [] }, 'also needs "byIds"'],
    ["lazy relations without expand", { list: async () => [] }, 'its source needs "expand"'],
  ])("rejects %s at startup", (_case, source, reason) => {
    expect(() => createSourceEntity({ ...options, source: source as unknown as EntitySource })).toThrow(reason);
  });

  it("refuses to filter a list by a relation it has not loaded", async () => {
    const people = createSourceEntity({
      name: "people",
      schema: z.object({ id: z.string(), team: z.object({ name: z.string() }) }),
      expose: ["id"],
      relations: { team: { expose: ["name"], lazy: true } },
      source: { list: async () => [{ id: "p1" }], expand: async () => ({}) },
    });
    const runtime = createTalvyRuntime({ entities: [people], store: createMemorySessionStore() });

    const error = await errorOf(runtime.query(acme, "people", { where: { "team.name": "Ops" } }));

    expect(error.code).toBe("INVALID_INPUT");
    expect(error.message).toContain('"team.name"');
  });
});

describe("grouped source reads", () => {
  it("applies scope and date ranges before grouping and paging", async () => {
    const runtime = openRuntime(listSource);
    const result = await runtime.callTool(acme, "talvy_query", {
      entity: "invoices", groupBy: "status", aggregate: "sum_amount",
      where: JSON.stringify({ issuedAt: { gte: "2026-01-01", lt: "2026-04-01" } }),
      limit: "1", offset: null, orderBy: { sum_amount: "desc" },
    });
    expect(result).toMatchObject({
      cols: ["status", "count", "sum_amount"], rows: [["open", 2, 920]],
      hasMore: true, _talvyCard: { ids: [], totalCount: 2 },
    });
    expect(result).not.toHaveProperty("ref");
    const { card } = await runtime.query(acme, "invoices", {
      where: { issuedAt: { gte: new Date("2026-02-01") }, amount: { gt: "100" } },
      groupBy: ["status"],
    });
    expect(card.rows).toEqual([{ status: "open", count: 1 }]);
  });

  it("rejects hidden fields, malformed dates and ambiguous group projections", async () => {
    for (const input of [
      { groupBy: ["bankAccount"] }, { groupBy: ["status", "status"] },
      { groupBy: ["status"], orderBy: "number:asc" }, { groupBy: ["status"], fields: ["id"] },
      { where: { issuedAt: { lt: "2026-02-30" } } }, { where: { tenantId: "zeta" } },
    ]) {
      await expect(openRuntime(listSource).query(acme, "invoices", input)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    }
  });
});

describe("source text ranges and relation filters", () => {
  it("uses the same scoped fields for nested and flat conditions", async () => {
    const runtime = openRuntime(listSource);
    const { card } = await runtime.query(acme, "invoices", {
      where: { number: { gt: "INV-1", lte: "INV-3" }, customer: { name: { gte: "Initech", lt: "Umbrella" } } },
      orderBy: '"number:asc"',
    });
    expect(card.ids).toEqual(["a2"]);
    expect(card.query).toMatchObject({ where: { "customer.name": { gte: "Initech", lt: "Umbrella" } } });
    expect((await runtime.query(acme, "invoices", card.query)).card.ids).toEqual(["a2"]);
  });

  it("keeps duplicate paths, private columns, deeper joins and empty relations out of filters", async () => {
    const runtime = openRuntime(listSource);
    for (const where of [
      { customer: { name: "Globex" }, "customer.name": "Umbrella" },
      { "customer.name": "Umbrella", customer: { name: "Globex" } },
      { customer: { email: "private" } }, { customer: { id: 1 } }, { customer: {} },
      { customer: { "name.first": "A" } }, { lines: { sku: "K-1" } },
    ]) {
      await expect(runtime.query(acme, "invoices", { where })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    }
  });
});

it("pages nullable groups and leaves the first ref for a row query", async () => {
  const runtime = openRuntime(listSource);
  const input = { groupBy: "note", aggregate: "avg_amount", orderBy: "count:desc", limit: 1 };
  const { card } = await runtime.query(acme, "invoices", input);
  expect(card).toMatchObject({ rows: [{ note: null, count: 2, avg_amount: 460 }], hasMore: true, ids: [] });
  expect(card).not.toHaveProperty("ref");
  expect((await runtime.query(acme, "invoices", { ...input, offset: 1 })).card)
    .toMatchObject({ rows: [{ note: "Late", count: 1, avg_amount: 45.5 }], hasMore: false });
  expect((await runtime.query(acme, "invoices", { ...input, where: { status: "void" } })).card)
    .toMatchObject({ rows: [], totalCount: 0, ids: [] });
  expect((await runtime.query(acme, "invoices", {})).card.ref).toBe("r1");
});

it("rejects grouped aggregates on an unloaded relation", async () => {
  const people = createSourceEntity({
    name: "people",
    schema: z.object({ id: z.string(), team: z.object({ size: z.number() }) }),
    expose: ["id"],
    relations: { team: { expose: ["size"], lazy: true } },
    source: { list: async () => [{ id: "p1" }], expand: async () => ({}) },
  });
  const runtime = createTalvyRuntime({ entities: [people], store: createMemorySessionStore() });
  await expect(runtime.query(acme, "people", { groupBy: "id", aggregate: "sum_team.size" }))
    .rejects.toMatchObject({ code: "INVALID_INPUT" });
});

describe("source entity Date comparison, groupBy query pagination, and checkPage validation", () => {
  it("compares Date and ISO string values consistently across eq, range, in, contains, and orderBy", async () => {
    const events = createSourceEntity({
      name: "events",
      schema: z.object({ id: z.string(), title: z.string() }),
      expose: ["id", "title"],
      computed: {
        occurredAt: {
          schema: z.string(),
          from: ["occurredAt"],
          compute: (raw) =>
            raw["occurredAt"] instanceof Date
              ? raw["occurredAt"].toISOString().slice(0, 10)
              : String(raw["occurredAt"]),
          mapFilter: {
            column: "occurredAt",
            // Keep filter value as ISO string so source Date compares directly against ISO string!
            toSourceValue: (value) => value,
          },
        },
      },
      source: {
        list: async () => [
          { id: "e1", title: "Alpha", occurredAt: new Date("2026-01-10T00:00:00.000Z") },
          { id: "e2", title: "Beta", occurredAt: new Date("2026-02-15T00:00:00.000Z") },
          { id: "e3", title: "Gamma", occurredAt: new Date("2026-03-20T00:00:00.000Z") },
        ],
      },
    });
    const runtime = createTalvyRuntime({ entities: [events], store: createMemorySessionStore() });

    expect((await runtime.query(acme, "events", { where: { occurredAt: "2026-02-15" } })).card.ids).toEqual(["e2"]);
    expect(
      (await runtime.query(acme, "events", { where: { occurredAt: { gte: "2026-02-01", lt: "2026-03-01" } } })).card.ids,
    ).toEqual(["e2"]);
    expect(
      (await runtime.query(acme, "events", { where: { occurredAt: { in: ["2026-01-10", "2026-03-20"] } } })).card.ids,
    ).toEqual(["e1", "e3"]);
    expect(
      (await runtime.query(acme, "events", { where: { occurredAt: { contains: "2026-02" } } })).card.ids,
    ).toEqual(["e2"]);
  });

  it("does not pass group limit/offset to source.query before grouping", async () => {
    const seenQueries: SourceQuery[] = [];
    const runtime = openRuntime({
      query: async ({ scope, where, orderBy, limit, offset }) => {
        seenQueries.push({ where, orderBy, limit, offset });
        const matching = INVOICES.filter((row) => row.tenantId === scope.tenantId);
        // Simulate a backend that slices the returned array if limit/offset are applied.
        return matching.slice(offset, offset + limit);
      },
      byIds: async ({ scope, ids }) =>
        INVOICES.filter((row) => row.tenantId === scope.tenantId && ids.includes(row.id)),
      expand: async () => ({}),
    });

    const { card } = await runtime.query(acme, "invoices", {
      groupBy: ["status"],
      aggregate: "sum_amount",
      orderBy: "sum_amount:desc",
      limit: 1,
      offset: 1,
    });

    expect(seenQueries).toHaveLength(1);
    expect(seenQueries[0]?.offset).toBe(0);
    expect(seenQueries[0]?.limit).toBeGreaterThanOrEqual(INVOICES.length);
    // Group 0 is "open" (920), group 1 (offset 1, limit 1) is "paid" (45.5)
    expect(card.rows).toEqual([{ status: "paid", count: 1, sum_amount: 45.5 }]);
    expect(card.totalCount).toBe(2);
  });

  it.each([
    { label: "negative totalCount", page: { rows: [], totalCount: -1 } },
    { label: "non-integer totalCount", page: { rows: [], totalCount: 1.5 } },
    { label: "NaN totalCount", page: { rows: [], totalCount: Number.NaN } },
    { label: "string totalCount", page: { rows: [], totalCount: "1" as unknown as number } },
    { label: "non-boolean hasMore", page: { rows: [], hasMore: "yes" as unknown as boolean } },
  ])("rejects invalid SourcePage with $label in checkPage", async ({ page }) => {
    const runtime = openRuntime({
      query: async () => page,
      byIds: async () => [],
      expand: async () => ({}),
    });
    await expect(runtime.query(acme, "invoices", {})).rejects.toMatchObject({
      code: "INVALID_ENTITY",
    });
  });
});
