import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { type TalvyContext } from "@talvy/core";
import { createPrismaEntity } from "../src/index.js";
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
`;

const SEED = [
  "INSERT INTO suppliers (id, tenant_id, name, country) VALUES (1, 'acme', 'Nordlys', 'Norway'), (2, 'acme', 'Meridian', 'Switzerland')",
  "INSERT INTO products (id, tenant_id, name, category, price_cents, stock, supplier_id) VALUES (1, 'acme', 'Aria Speaker', 'audio', 5895, 10, 1), (2, 'acme', 'Drift Speaker', 'audio', 4900, 0, 1), (3, 'acme', 'Ember Keyboard', 'keyboards', 10050, 5, 2), (4, 'globex', 'Hidden', 'audio', 500, 99, 1)",
  "INSERT INTO reviews (id, tenant_id, product_id, author_name, rating, comment) VALUES (1, 'acme', 3, 'Yusuf', 5, 'Solid'), (2, 'acme', 3, 'Amara', 4, 'Nice'), (3, 'globex', 3, 'Leak', 1, 'Hidden')",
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
});
