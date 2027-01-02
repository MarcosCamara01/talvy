import { createMemorySessionStore, createTalvyRuntime, isTalvyError, type TalvyContext } from "@talvy/core";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createPrismaEntity, type PrismaFindManyArgs, type PrismaWhereInput } from "../src/index.js";

function matchesSimpleWhere(row: Readonly<Record<string, unknown>>, where: PrismaWhereInput | undefined): boolean {
  if (!where) return true;
  for (const [key, val] of Object.entries(where)) {
    if (key === "AND" && Array.isArray(val)) {
      if (!val.every((c) => matchesSimpleWhere(row, c as PrismaWhereInput))) return false;
      continue;
    }
    if (typeof val === "object" && val !== null && "in" in val && Array.isArray((val as { in: unknown[] }).in)) {
      if (!(val as { in: unknown[] }).in.includes(row[key])) return false;
      continue;
    }
    if (row[key] !== val) return false;
  }
  return true;
}

function makeDelegate(rows: readonly Record<string, unknown>[]) {
  return {
    async findMany(args?: PrismaFindManyArgs) {
      return rows.filter((row) => matchesSimpleWhere(row, args?.where));
    },
    async count(args?: { where?: PrismaWhereInput }) {
      return rows.filter((row) => matchesSimpleWhere(row, args?.where)).length;
    },
  };
}

describe("Prisma hybrid public and private entities", () => {
  it("queries public Prisma entities anonymously while keeping private entities fail-closed", async () => {
    const productRows = [
      { id: 1, name: "Desk Lamp", priceCents: 4900, published: true, categoryId: 10 },
      { id: 2, name: "Unreleased Lamp", priceCents: 9900, published: false, categoryId: 10 },
    ];
    const categoryRows = [{ id: 10, name: "Lighting", visible: true }];
    const orderRows = [
      { id: 100, tenantId: "tenant_a", totalCents: 4900 },
      { id: 101, tenantId: "tenant_b", totalCents: 9900 },
    ];

    const prisma = {
      product: makeDelegate(productRows),
      category: makeDelegate(categoryRows),
      order: makeDelegate(orderRows),
      async $transaction<T>(fn: (tx: object) => Promise<T>): Promise<T> {
        return fn(prisma);
      },
    };

    const products = createPrismaEntity({
      name: "products",
      access: "public",
      prisma,
      model: "product",
      schema: z.object({
        id: z.number().int(),
        name: z.string(),
        priceCents: z.number().int(),
        categoryId: z.number().int(),
        category: z.object({ name: z.string() }).nullable(),
      }),
      expose: ["id", "name", "priceCents", "categoryId"],
      scope: () => ({ published: true }),
      relations: {
        category: {
          access: "public",
          model: "category",
          localKey: "categoryId",
          expose: ["name"],
          scope: () => ({ visible: true }),
        },
      },
    });

    const orders = createPrismaEntity({
      name: "orders",
      prisma,
      model: "order",
      schema: z.object({
        id: z.number().int(),
        totalCents: z.number().int(),
      }),
      expose: ["id", "totalCents"],
      scope: (ctx) => ({ tenantId: ctx.tenantId }),
    });

    const runtime = createTalvyRuntime({
      entities: [products, orders],
      store: createMemorySessionStore(),
    });

    const anonProducts = await runtime.query(null, "products");
    expect(anonProducts.card.rows).toEqual([
      { id: 1, name: "Desk Lamp", priceCents: 4900, categoryId: 10, category: { name: "Lighting" } },
    ]);

    await expect(
      runtime.query(null, "orders"),
    ).rejects.toSatisfy((error: unknown) => isTalvyError(error) && error.code === "UNAUTHORIZED");

    const ctx: TalvyContext = {
      tenantId: "tenant_a",
      userId: "alice",
      sessionId: "sess_1",
      roles: ["customer"],
    };
    const authOrders = await runtime.query(ctx, "orders");
    expect(authOrders.card.rows).toEqual([{ id: 100, totalCents: 4900 }]);
  });
});
