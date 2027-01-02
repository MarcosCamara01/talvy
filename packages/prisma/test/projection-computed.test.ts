import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createTalvyRuntime,
  decodeColumnarRows,
  defineAction,
  type TalvyContext,
} from "@talvy/core";
import { createPrismaEntity, createPrismaSessionStore } from "../src/index.js";
import { openRealPrisma, type RealPrisma } from "./helpers/real-client.js";

const acme: TalvyContext = {
  tenantId: "acme",
  userId: "alice",
  sessionId: "s1",
  roles: ["buyer"],
};

const MODELS = `
model Supplier {
  id       Int       @id
  tenantId String    @map("tenant_id")
  name     String
  country  String
  products Product[]
  @@map("suppliers")
}

model Product {
  id         Int      @id
  tenantId   String   @map("tenant_id")
  name       String
  category   String
  priceCents Int      @map("price_cents")
  stock      Int
  supplierId Int      @map("supplier_id")
  supplier   Supplier @relation(fields: [supplierId], references: [id])
  reviews    Review[]
  @@map("products")
}

model Review {
  id         Int     @id
  tenantId   String  @map("tenant_id")
  productId  Int     @map("product_id")
  authorName String  @map("author_name")
  rating     Int
  comment    String
  product    Product @relation(fields: [productId], references: [id])
  @@map("reviews")
}

model Ticket {
  id           Int     @id
  tenantId     String  @map("tenant_id")
  title        String
  assigneeName String? @map("assignee_name")
  @@map("tickets")
}
`;

const SEED = [
  "INSERT INTO suppliers (id, tenant_id, name, country) VALUES (1, 'acme', 'Nordlys', 'Norway'), (2, 'acme', 'Meridian', 'Switzerland')",
  "INSERT INTO products (id, tenant_id, name, category, price_cents, stock, supplier_id) VALUES (1, 'acme', 'Aria Speaker', 'audio', 5895, 10, 1), (2, 'acme', 'Drift Speaker', 'audio', 4900, 0, 1), (3, 'acme', 'Ember Keyboard', 'keyboards', 10050, 5, 2), (4, 'globex', 'Hidden', 'audio', 500, 99, 1)",
  "INSERT INTO reviews (id, tenant_id, product_id, author_name, rating, comment) VALUES (1, 'acme', 3, 'Yusuf', 5, 'Solid'), (2, 'acme', 3, 'Amara', 4, 'Nice'), (3, 'globex', 3, 'Leak', 1, 'Hidden')",
  "INSERT INTO tickets (id, tenant_id, title, assignee_name) VALUES (1, 'acme', 'Unassigned 502', NULL), (2, 'acme', 'Assigned sync', 'Nora'), (3, 'globex', 'Other tenant', NULL)",
];

const productSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  category: z.enum(["audio", "keyboards"]),
  stock: z.number().int(),
  supplier: z.object({ id: z.number().int(), name: z.string(), country: z.string() }),
  reviews: z.array(
    z.object({ id: z.number().int(), authorName: z.string(), rating: z.number().int(), comment: z.string() }),
  ),
});

describe("@talvy/prisma projection, computed pushdown, and operators on real Prisma 6", () => {
  let real: RealPrisma;

  beforeAll(async () => {
    real = await openRealPrisma(MODELS);
    for (const statement of SEED) {
      await real.client.$executeRawUnsafe(statement);
    }
  });

  afterAll(async () => {
    if (real !== undefined) {
      await real.close();
    }
  });

  it("pushes projection, skips unrequested scoped relations, maps computed filters/sorts/aggregates, and projects expand", async () => {
    const products = createPrismaEntity({
      name: "products",
      prisma: real.client,
      model: "product",
      schema: productSchema,
      expose: ["id", "name", "category", "stock"],
      computed: {
        priceUsd: {
          schema: z.number(),
          from: ["priceCents"],
          compute: (row) => Number(row["priceCents"]) / 100,
          mapFilter: {
            column: "priceCents",
            toSourceValue: (usd) => Math.round(Number(usd) * 100),
            fromAggregate: (cents) => Math.round(cents) / 100,
          },
        },
      },
      scope: (ctx) => ({ tenantId: ctx.tenantId }),
      relations: {
        supplier: {
          model: "supplier",
          localKey: "supplierId",
          expose: ["id", "name", "country"],
          scope: (ctx) => ({ tenantId: ctx.tenantId }),
        },
        reviews: {
          model: "review",
          localKey: "id",
          targetKey: "productId",
          cardinality: "many",
          lazy: true,
          expose: ["id", "authorName", "rating", "comment"],
          scope: (ctx) => ({ tenantId: ctx.tenantId }),
        },
      },
    });

    const projectedQuery = products.parseFilter({
      where: { category: "audio", stock: { gt: 0 }, priceUsd: { lt: 100 } },
      fields: ["name", "priceUsd"],
      orderBy: "priceUsd:asc",
    });
    real.queries.length = 0;
    const projected = await products.adapter.select({
      ctx: acme,
      filters: projectedQuery.filters,
      ...(projectedQuery.conditions !== undefined ? { conditions: projectedQuery.conditions } : {}),
      ...(projectedQuery.fields !== undefined ? { fields: projectedQuery.fields } : {}),
      orderBy: projectedQuery.orderBy,
      limit: projectedQuery.limit,
      offset: projectedQuery.offset,
      aggregate: projectedQuery.aggregate,
    });
    // Skipping the scoped supplier relation means only 1 SQL query runs instead of 2!
    expect(projected.sqlQueries).toBe(1);
    expect(projected.ids).toEqual([1]);
    expect(projected.rows).toEqual([{ name: "Aria Speaker", priceUsd: 58.95 }]);
    expect(real.queries.every((q) => !/suppliers/i.test(q))).toBe(true);
    expect(real.queries[0]).not.toMatch(/\bstock\b.*from/i);

    const inQuery = products.parseFilter({
      where: { name: { in: ["Aria Speaker", "Ember Keyboard"] } },
      fields: ["name", "supplier.name"],
      orderBy: "priceUsd:desc",
      aggregate: "sum_priceUsd",
    });
    const inResult = await products.adapter.select({
      ctx: acme,
      filters: inQuery.filters,
      ...(inQuery.conditions !== undefined ? { conditions: inQuery.conditions } : {}),
      ...(inQuery.fields !== undefined ? { fields: inQuery.fields } : {}),
      orderBy: inQuery.orderBy,
      limit: inQuery.limit,
      offset: inQuery.offset,
      aggregate: inQuery.aggregate,
    });
    expect(inResult.rows).toEqual([
      { name: "Ember Keyboard", supplier: { name: "Meridian" } },
      { name: "Aria Speaker", supplier: { name: "Nordlys" } },
    ]);
    expect(inResult.total).toBe(159.45);

    const expanded = await products.adapter.expand?.({
      ctx: acme,
      parentIds: [3],
      relations: ["reviews"],
      relationFields: { reviews: ["authorName", "rating"] },
    });
    expect(expanded?.expandedByParentId["3"]).toEqual({
      reviews: [
        { authorName: "Yusuf", rating: 5 },
        { authorName: "Amara", rating: 4 },
      ],
    });

    const loaded = await products.adapter.loadByIds({ ctx: acme, ids: [1] });
    expect(loaded).toEqual([
      {
        id: 1,
        name: "Aria Speaker",
        category: "audio",
        stock: 10,
        priceUsd: 58.95,
        supplier: { id: 1, name: "Nordlys", country: "Norway" },
      },
    ]);
  });

  it("allocates session-scoped short refs and executes inline include and unique compound act on real Prisma 6", async () => {
    const store = createPrismaSessionStore(real.client);
    const updatedIds: number[] = [];
    const products = createPrismaEntity({
      name: "products",
      prisma: real.client,
      model: "product",
      schema: productSchema,
      expose: ["id", "name", "category", "stock"],
      scope: (ctx) => ({ tenantId: ctx.tenantId }),
      relations: {
        reviews: {
          model: "review",
          localKey: "id",
          targetKey: "productId",
          cardinality: "many",
          lazy: true,
          expose: ["id", "authorName", "rating", "comment"],
          scope: (ctx) => ({ tenantId: ctx.tenantId }),
        },
      },
      actions: {
        reserve: defineAction({
          risk: "reversible",
          params: { qty: z.number().int().min(1) },
          authorize: () => true,
          execute: async ({ ids }) => {
            for (const id of ids) {
              if (typeof id === "number") updatedIds.push(id);
            }
            return { reserved: ids };
          },
        }),
      },
    });

    const runtime = createTalvyRuntime({ entities: [products], store });
    const sessA: TalvyContext = { ...acme, sessionId: "prisma_ref_a" };
    const sessB: TalvyContext = { ...acme, sessionId: "prisma_ref_b" };

    const qA = await runtime.callTool(sessA, "talvy_query", {
      entity: "products",
      where: { category: "keyboards" },
      fields: ["id", "name"],
      include: ["reviews"],
    });
    const qB = await runtime.callTool(sessB, "talvy_query", {
      entity: "products",
      where: { name: "Aria Speaker" },
      fields: ["id", "name"],
    });
    if (!("cols" in qA) || !("cols" in qB)) {
      throw new Error("Expected SelectToolResult");
    }
    expect(qA.ref).toBe("r1");
    expect(qB.ref).toBe("r1");
    expect(decodeColumnarRows({ cols: qA.cols, rows: qA.rows })).toEqual([
      {
        id: 3,
        name: "Ember Keyboard",
        reviews: [
          { id: 1, authorName: "Yusuf", rating: 5, comment: "Solid" },
          { id: 2, authorName: "Amara", rating: 4, comment: "Nice" },
        ],
      },
    ]);

    const actOut = await runtime.callTool(sessA, "talvy_act", {
      entity: "products",
      action: "reserve",
      where: { name: "Ember Keyboard" },
      expect: "unique",
      params: { qty: 1 },
    });
    expect(actOut).toMatchObject({ status: "executed", done: true, ids: [3] });
    expect(updatedIds).toEqual([3]);
  });

  it("refreshes Prisma short-ref cache on multi-process collisions beyond 16 concurrent advances", async () => {
    const storeA = createPrismaSessionStore(real.client);
    const storeB = createPrismaSessionStore(real.client);
    const sharedSession: TalvyContext = { ...acme, sessionId: "prisma_multi_proc" };

    const first = await storeA.saveRef(sharedSession, {
      entity: "products",
      ids: [1],
      query: {},
      createdTurn: 0,
      ttlMs: 60_000,
    });
    expect(first.refId).toBe("r1");

    // Process B advances the same session past 20 refs while Process A holds a stale cache of r1.
    for (let i = 0; i < 20; i += 1) {
      await storeB.saveRef(sharedSession, {
        entity: "products",
        ids: [2],
        query: {},
        createdTurn: i + 1,
        ttlMs: 60_000,
      });
    }

    // Process A must refresh from the DB on first collision and allocate r22 cleanly.
    const nextFromA = await storeA.saveRef(sharedSession, {
      entity: "products",
      ids: [3],
      query: {},
      createdTurn: 21,
      ttlMs: 60_000,
    });
    expect(nextFromA.refId).toBe("r22");
    expect((await storeB.getRef(sharedSession, "r22"))?.ids).toEqual([3]);
  });

  it("filters nullable columns with null and isNull on real Prisma 6", async () => {
    const ticketEntity = createPrismaEntity({
      name: "tickets",
      prisma: real.client,
      model: "ticket",
      schema: z.object({
        id: z.number().int(),
        title: z.string(),
        assigneeName: z.string().nullable(),
      }),
      expose: ["id", "title", "assigneeName"],
      scope: (ctx) => ({ tenantId: ctx.tenantId }),
    });

    const qNull = ticketEntity.parseFilter({ where: { assigneeName: null }, fields: ["id", "title"] });
    const resNull = await ticketEntity.adapter.select({
      ctx: acme,
      filters: qNull.filters,
      ...(qNull.conditions !== undefined ? { conditions: qNull.conditions } : {}),
      ...(qNull.fields !== undefined ? { fields: qNull.fields } : {}),
      orderBy: qNull.orderBy,
      limit: qNull.limit,
      offset: qNull.offset,
      aggregate: qNull.aggregate,
    });
    expect(resNull.rows).toEqual([{ id: 1, title: "Unassigned 502" }]);

    const qNotNull = ticketEntity.parseFilter({
      where: { assigneeName: { isNull: false } },
      fields: ["id", "assigneeName"],
    });
    const resNotNull = await ticketEntity.adapter.select({
      ctx: acme,
      filters: qNotNull.filters,
      ...(qNotNull.conditions !== undefined ? { conditions: qNotNull.conditions } : {}),
      ...(qNotNull.fields !== undefined ? { fields: qNotNull.fields } : {}),
      orderBy: qNotNull.orderBy,
      limit: qNotNull.limit,
      offset: qNotNull.offset,
      aggregate: qNotNull.aggregate,
    });
    expect(resNotNull.rows).toEqual([{ id: 2, assigneeName: "Nora" }]);
  });

  it("rejects grouped aggregates on computed fields without fromAggregate and rounds grouped avg consistently", async () => {
    const productsNoFromAgg = createPrismaEntity({
      name: "productsNoFromAgg",
      prisma: real.client,
      model: "product",
      schema: productSchema,
      expose: ["id", "name", "category", "stock"],
      computed: {
        priceUsd: {
          schema: z.number(),
          from: ["priceCents"],
          compute: (row) => Number(row["priceCents"]) / 100,
          mapFilter: {
            column: "priceCents",
            toSourceValue: (usd) => Math.round(Number(usd) * 100),
          },
        },
      },
      scope: (ctx) => ({ tenantId: ctx.tenantId }),
    });

    const groupedBase = productsNoFromAgg.parseFilter({
      groupBy: ["category"],
    });
    await expect(
      productsNoFromAgg.adapter.select({
        ctx: acme,
        filters: groupedBase.filters,
        ...(groupedBase.groupBy !== undefined ? { groupBy: groupedBase.groupBy } : {}),
        orderBy: groupedBase.orderBy,
        limit: groupedBase.limit,
        offset: groupedBase.offset,
        aggregate: { kind: "sum", field: "priceUsd" },
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    // Seed an isolated tenant with 3 rows whose mean is repeating (4 / 3 = 1.3333...) -> must round to 1.33.
    await real.client.$executeRawUnsafe(
      "INSERT INTO products (id, tenant_id, name, category, price_cents, stock, supplier_id) VALUES (101, 'acme_avg', 'A', 'audio', 100, 1, 1), (102, 'acme_avg', 'B', 'audio', 100, 1, 1), (103, 'acme_avg', 'C', 'audio', 100, 2, 1)",
    );
    try {
      const avgCtx: TalvyContext = { ...acme, tenantId: "acme_avg" };
      const groupedAvg = productsNoFromAgg.parseFilter({
        groupBy: ["category"],
        aggregate: "avg_stock",
      });
      const res = await productsNoFromAgg.adapter.select({
        ctx: avgCtx,
        filters: groupedAvg.filters,
        ...(groupedAvg.groupBy !== undefined ? { groupBy: groupedAvg.groupBy } : {}),
        orderBy: groupedAvg.orderBy,
        limit: groupedAvg.limit,
        offset: groupedAvg.offset,
        aggregate: groupedAvg.aggregate,
      });
      expect(res.rows).toEqual([{ category: "audio", count: 3, avg_stock: 1.33 }]);
    } finally {
      await real.client.$executeRawUnsafe("DELETE FROM products WHERE tenant_id = 'acme_avg'");
    }
  });

  it("matches literal % and _ contains filters on an unexposed computed.mapFilter.column without leaking it", async () => {
    await real.client.$executeRawUnsafe(
      "INSERT INTO tickets (id, tenant_id, title, assignee_name) VALUES (201, 'acme_wild', 'Promo 50% off', 'Nora'), (202, 'acme_wild', 'Promo 500 off', 'Nora'), (203, 'acme_wild', 'Code foo_bar ready', 'Nora'), (204, 'acme_wild', 'Code fooxbar ready', 'Nora')",
    );
    try {
      const wildCtx: TalvyContext = { ...acme, tenantId: "acme_wild" };
      const tickets = createPrismaEntity({
        name: "tickets",
        prisma: real.client,
        model: "ticket",
        schema: z.object({ id: z.number().int() }),
        expose: ["id"],
        computed: {
          headline: {
            schema: z.string(),
            from: ["id"],
            compute: (row) => `Ticket #${String(row["id"])}`,
            mapFilter: {
              column: "title",
              toSourceValue: (v) => v,
            },
          },
        },
        scope: (ctx) => ({ tenantId: ctx.tenantId }),
      });

      const pctQuery = tickets.parseFilter({ where: { headline: { contains: "50%" } } });
      const pctRes = await tickets.adapter.select({
        ctx: wildCtx,
        filters: pctQuery.filters,
        ...(pctQuery.conditions !== undefined ? { conditions: pctQuery.conditions } : {}),
        orderBy: pctQuery.orderBy,
        limit: pctQuery.limit,
        offset: pctQuery.offset,
        aggregate: pctQuery.aggregate,
      });
      expect(pctRes.ids).toEqual([201]);
      expect(pctRes.rows).toEqual([{ id: 201, headline: "Ticket #201" }]);
      expect(pctRes.rows[0]).not.toHaveProperty("title");

      const underQuery = tickets.parseFilter({
        where: { headline: { contains: "foo_bar" } },
        fields: ["id"],
      });
      const underRes = await tickets.adapter.select({
        ctx: wildCtx,
        filters: underQuery.filters,
        ...(underQuery.conditions !== undefined ? { conditions: underQuery.conditions } : {}),
        ...(underQuery.fields !== undefined ? { fields: underQuery.fields } : {}),
        orderBy: underQuery.orderBy,
        limit: underQuery.limit,
        offset: underQuery.offset,
        aggregate: underQuery.aggregate,
      });
      expect(underRes.ids).toEqual([203]);
      expect(underRes.rows).toEqual([{ id: 203 }]);
    } finally {
      await real.client.$executeRawUnsafe("DELETE FROM tickets WHERE tenant_id = 'acme_wild'");
    }
  });
});
