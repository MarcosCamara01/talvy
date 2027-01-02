import { createClient, type Client } from "@libsql/client";
import {
  createMemorySessionStore,
  createTalvyRuntime,
  defineAction,
  isTalvyError,
  type TalvyContext,
} from "@talvy/core";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { drizzleEntity } from "../src/index.js";

const categoriesTable = sqliteTable("hybrid_categories", {
  id: integer("id").primaryKey(),
  name: text("name").notNull(),
  visible: integer("visible").notNull(),
});

const productsTable = sqliteTable("hybrid_products", {
  id: integer("id").primaryKey(),
  name: text("name").notNull(),
  priceCents: integer("price_cents").notNull(),
  published: integer("published").notNull(),
  categoryId: integer("category_id").notNull(),
  internalCostCents: integer("internal_cost_cents").notNull(),
});

const notesTable = sqliteTable("hybrid_notes", {
  id: integer("id").primaryKey(),
  productId: integer("product_id").notNull(),
  tenantId: text("tenant_id").notNull(),
  body: text("body").notNull(),
});

const ordersTable = sqliteTable("hybrid_orders", {
  id: integer("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  totalCents: integer("total_cents").notNull(),
  status: text("status").notNull(),
});

const aliceCtx: TalvyContext = {
  tenantId: "tenant_a",
  userId: "alice",
  sessionId: "sess_alice",
  roles: ["customer"],
};

const openClients: Client[] = [];

afterEach(() => {
  while (openClients.length > 0) {
    openClients.pop()?.close();
  }
});

describe("Drizzle hybrid public and private entities", () => {
  it("serves public catalog rows with public relations anonymously while keeping private entities and relations fail-closed", async () => {
    const client = createClient({ url: ":memory:" });
    openClients.push(client);

    await client.executeMultiple(`
      CREATE TABLE hybrid_categories (id INTEGER PRIMARY KEY, name TEXT NOT NULL, visible INTEGER NOT NULL);
      CREATE TABLE hybrid_products (
        id INTEGER PRIMARY KEY, name TEXT NOT NULL, price_cents INTEGER NOT NULL,
        published INTEGER NOT NULL, category_id INTEGER NOT NULL, internal_cost_cents INTEGER NOT NULL
      );
      CREATE TABLE hybrid_notes (id INTEGER PRIMARY KEY, product_id INTEGER NOT NULL, tenant_id TEXT NOT NULL, body TEXT NOT NULL);
      CREATE TABLE hybrid_orders (id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, total_cents INTEGER NOT NULL, status TEXT NOT NULL);
      INSERT INTO hybrid_categories VALUES (1, 'Audio', 1), (2, 'Hidden', 0);
      INSERT INTO hybrid_products VALUES
        (10, 'Studio Headphones', 19900, 1, 1, 6000),
        (11, 'Draft Prototype', 99900, 0, 1, 50000),
        (12, 'Hidden Cat Item', 4900, 1, 2, 1000);
      INSERT INTO hybrid_notes VALUES
        (100, 10, 'tenant_a', 'Alice VIP note'),
        (101, 10, 'tenant_b', 'Tenant B secret note');
      INSERT INTO hybrid_orders VALUES
        (200, 'tenant_a', 19900, 'paid'),
        (201, 'tenant_b', 88800, 'paid');
    `);

    const db = drizzle(client);
    const products = drizzleEntity({
      name: "products",
      access: "public",
      db,
      table: productsTable,
      expose: ["id", "name", "priceCents", "categoryId"],
      privateColumns: ["internalCostCents"],
      scope: (_ctx, t) => eq(t.published, 1),
      relations: {
        category: {
          access: "public",
          table: categoriesTable,
          localKey: "categoryId",
          expose: ["name"],
          scope: (_ctx, t) => eq(t.visible, 1),
        },
        notes: {
          table: notesTable,
          localKey: "id",
          targetKey: "productId",
          cardinality: "many",
          lazy: true,
          expose: ["id", "body"],
          scope: (ctx, t) => eq(t.tenantId, ctx.tenantId),
        },
      },
      actions: {
        estimateShipping: defineAction({
          access: "public",
          risk: "reversible",
          params: { country: z.string().min(2) },
          authorize: () => true,
          execute: async ({ rows, params }) => ({
            country: params.country,
            items: rows.length,
          }),
        }),
      },
    });

    const orders = drizzleEntity({
      name: "orders",
      db,
      table: ordersTable,
      expose: ["id", "totalCents", "status"],
      scope: (ctx, t) => eq(t.tenantId, ctx.tenantId),
    });

    const store = createMemorySessionStore();
    const runtime = createTalvyRuntime({ entities: [products, orders], store });
    expect(runtime.hasPublicSurface).toBe(true);

    // Anonymous query on public products returns only published items and respects public category scope.
    const anonProducts = await runtime.query(null, "products", { orderBy: "id:asc" });
    expect(anonProducts.card.rows).toEqual([
      { id: 10, name: "Studio Headphones", priceCents: 19900, categoryId: 1, category: { name: "Audio" } },
      { id: 12, name: "Hidden Cat Item", priceCents: 4900, categoryId: 2, category: null },
    ]);
    expect(anonProducts.ref).toBeUndefined();

    // Anonymous callers cannot include private lazy relations or query private entities.
    await expect(
      runtime.query(null, "products", { include: ["notes"] }),
    ).rejects.toSatisfy((error: unknown) => isTalvyError(error) && error.code === "UNAUTHORIZED");

    await expect(
      runtime.query(null, "orders"),
    ).rejects.toSatisfy((error: unknown) => isTalvyError(error) && error.code === "UNAUTHORIZED");

    // Public reversible action runs anonymously on published rows without creating session state.
    const estimate = await runtime.callTool(null, "talvy_act", {
      entity: "products",
      action: "estimateShipping",
      ids: [10],
      params: { country: "ES" },
    });
    expect(estimate).toMatchObject({ status: "executed", data: { country: "ES", items: 1 } });

    // Authenticated callers see private lazy relations scoped to their tenant and private orders.
    const authProducts = await runtime.query(aliceCtx, "products", {
      where: { id: 10 },
      include: ["notes"],
    });
    expect(authProducts.card.rows).toEqual([
      {
        id: 10,
        name: "Studio Headphones",
        priceCents: 19900,
        categoryId: 1,
        category: { name: "Audio" },
        notes: [{ id: 100, body: "Alice VIP note" }],
      },
    ]);

    const authOrders = await runtime.query(aliceCtx, "orders");
    expect(authOrders.card.rows).toEqual([{ id: 200, totalCents: 19900, status: "paid" }]);
  });
});
