import { createClient, type Client } from "@libsql/client";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  TalvyError,
  createTalvyRuntime,
  defineAction,
  isTalvyError,
  type TalvyContext,
} from "@talvy/core";
import {
  createDrizzleSessionStore,
  drizzleEntity,
  ensureTalvySessionStoreSchema,
  escapeLikePattern,
  type DrizzleSqliteDb,
} from "../src/index.js";

const suppliersTable = sqliteTable("suppliers", {
  id: integer("id").primaryKey(),
  name: text("name").notNull(),
  tier: text("tier").notNull(),
  secretKickbackPct: real("secret_kickback_pct").notNull(),
});

const productsTable = sqliteTable("products", {
  id: integer("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  name: text("name").notNull(),
  category: text("category").notNull(),
  priceCents: integer("price_cents").notNull(),
  stock: integer("stock").notNull(),
  active: integer("active", { mode: "boolean" }).notNull(),
  supplierId: integer("supplier_id"),
  backupSupplierId: integer("backup_supplier_id"),
  wholesaleCostCents: integer("wholesale_cost_cents").notNull(),
  internalCostMargin: real("internal_cost_margin").notNull(),
});

const supplierSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  tier: z.string(),
  secretKickbackPct: z.number(),
});

const productSchema = z.object({
  id: z.number().int(),
  tenantId: z.string(),
  name: z.string(),
  category: z.string(),
  priceCents: z.number().int(),
  stock: z.number().int(),
  active: z.boolean(),
  supplierId: z.number().int().nullable(),
  backupSupplierId: z.number().int().nullable(),
  wholesaleCostCents: z.number().int(),
  internalCostMargin: z.number(),
  supplier: supplierSchema.nullable(),
  backupSupplier: supplierSchema.nullable(),
});

const acmeCtx: TalvyContext = {
  tenantId: "tenant_acme",
  userId: "user_alice",
  sessionId: "sess_acme_1",
  roles: ["admin"],
};

const globexCtx: TalvyContext = {
  tenantId: "tenant_globex",
  userId: "user_bob",
  sessionId: "sess_globex_1",
  roles: ["admin"],
};

const openClients: Client[] = [];

afterEach(() => {
  while (openClients.length > 0) {
    openClients.pop()?.close();
  }
});

async function createTestFixture() {
  const client = createClient({ url: ":memory:" });
  openClients.push(client);

  await client.execute(`
    CREATE TABLE suppliers (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      tier TEXT NOT NULL,
      secret_kickback_pct REAL NOT NULL
    )
  `);

  await client.execute(`
    CREATE TABLE products (
      id INTEGER PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      price_cents INTEGER NOT NULL,
      stock INTEGER NOT NULL,
      active INTEGER NOT NULL,
      supplier_id INTEGER,
      backup_supplier_id INTEGER,
      wholesale_cost_cents INTEGER NOT NULL,
      internal_cost_margin REAL NOT NULL
    )
  `);

  await ensureTalvySessionStoreSchema(client);

  const db = drizzle(client);
  const schemaDb: DrizzleSqliteDb = drizzle(client, {
    schema: { suppliersTable, productsTable },
  });
  expect(schemaDb).toBeDefined();

  await db.insert(suppliersTable).values([
    { id: 10, name: "Nordic Parts", tier: "gold", secretKickbackPct: 12.5 },
    { id: 20, name: "Pacific Supply", tier: "silver", secretKickbackPct: 7.0 },
  ]);

  await db.insert(productsTable).values([
    {
      id: 1,
      tenantId: "tenant_acme",
      name: "100% Cotton_T-Shirt 'Pro' \\XL",
      category: "apparel",
      priceCents: 2500,
      stock: 10,
      active: true,
      supplierId: 10,
      backupSupplierId: 20,
      wholesaleCostCents: 900,
      internalCostMargin: 0.64,
    },
    {
      id: 2,
      tenantId: "tenant_acme",
      name: "Plain Cotton Shirt",
      category: "apparel",
      priceCents: 1500,
      stock: 4,
      active: true,
      supplierId: 20,
      backupSupplierId: null,
      wholesaleCostCents: 600,
      internalCostMargin: 0.6,
    },
    {
      id: 3,
      tenantId: "tenant_acme",
      name: "Ceramic Mug",
      category: "kitchen",
      priceCents: 1001,
      stock: 2,
      active: false,
      supplierId: null,
      backupSupplierId: null,
      wholesaleCostCents: 300,
      internalCostMargin: 0.7,
    },
    {
      id: 4,
      tenantId: "tenant_acme",
      name: "Steel Bottle",
      category: "kitchen",
      priceCents: 3200,
      stock: 0,
      active: true,
      supplierId: 10,
      backupSupplierId: null,
      wholesaleCostCents: 1200,
      internalCostMargin: 0.625,
    },
    {
      id: 5,
      tenantId: "tenant_globex",
      name: "Globex Secret Prototype",
      category: "hardware",
      priceCents: 9900,
      stock: 50,
      active: true,
      supplierId: 10,
      backupSupplierId: null,
      wholesaleCostCents: 1000,
      internalCostMargin: 0.89,
    },
  ]);

  const store = createDrizzleSessionStore(db);
  return { client, db, store };
}

describe("drizzleEntity adapter", () => {
  it("escapes LIKE wildcards and blocks SQL injection in contains and eq filters", async () => {
    expect(escapeLikePattern("a%b_c\\d")).toBe("a\\%b\\_c\\\\d");

    const { db, store } = await createTestFixture();

    const products = drizzleEntity({
      name: "products",
      db,
      table: productsTable,
      schema: productSchema,
      expose: ["id", "name", "category", "priceCents", "stock", "active"],
      scope: (ctx, t) => eq(t.tenantId, ctx.tenantId),
    });

    const runtime = createTalvyRuntime({ entities: [products], store });

    const percentRes = await runtime.query(acmeCtx, "products", {
      name_contains: "100%",
    });
    expect(percentRes.card.ids).toEqual([1]);

    const underscoreRes = await runtime.query(acmeCtx, "products", {
      name_contains: "Cotton_T",
    });
    expect(underscoreRes.card.ids).toEqual([1]);

    const backslashQuoteRes = await runtime.query(acmeCtx, "products", {
      name_contains: "'Pro' \\XL",
    });
    expect(backslashQuoteRes.card.ids).toEqual([1]);

    const injectionContains = await runtime.query(acmeCtx, "products", {
      name_contains: "' OR 1=1 --",
    });
    expect(injectionContains.card.rows).toEqual([]);
    expect(injectionContains.card.count).toBe(0);

    const injectionEq = await runtime.query(acmeCtx, "products", {
      category: "' OR 1=1 --",
    });
    expect(injectionEq.card.rows).toEqual([]);
  });

  it("enforces strict expose whitelist at definition time and prevents column leakage", async () => {
    const { db, store } = await createTestFixture();

    const schemaWithGhostColumn = productSchema.extend({
      nonExistentSqlColumn: z.string(),
    });

    expect(() =>
      drizzleEntity({
        name: "bad_base_col",
        db,
        table: productsTable,
        schema: schemaWithGhostColumn,
        expose: ["id", "nonExistentSqlColumn"],
      }),
    ).toThrowError(TalvyError);

    expect(() =>
      drizzleEntity({
        name: "bad_rel_local_key",
        db,
        table: productsTable,
        schema: productSchema,
        expose: ["id", "name"],
        relations: {
          supplier: {
            table: suppliersTable,
            localKey: "missingLocalKey",
            expose: ["name"],
          },
        },
      }),
    ).toThrowError(TalvyError);

    expect(() =>
      drizzleEntity({
        name: "bad_rel_target_key",
        db,
        table: productsTable,
        schema: productSchema,
        expose: ["id", "name"],
        relations: {
          supplier: {
            table: suppliersTable,
            localKey: "supplierId",
            targetKey: "missingTargetKey",
            expose: ["name"],
          },
        },
      }),
    ).toThrowError(TalvyError);

    expect(() =>
      drizzleEntity({
        name: "bad_rel_expose",
        db,
        table: productsTable,
        schema: productSchema,
        expose: ["id", "name"],
        relations: {
          supplier: {
            table: suppliersTable,
            localKey: "supplierId",
            expose: ["name", "ghostColumn"],
          },
        },
      }),
    ).toThrowError(TalvyError);

    const products = drizzleEntity({
      name: "products",
      db,
      table: productsTable,
      schema: productSchema,
      expose: ["id", "name", "priceCents", "stock"],
      relations: {
        supplier: {
          table: suppliersTable,
          localKey: "supplierId",
          expose: ["id", "name"],
        },
      },
      scope: (ctx, t) => eq(t.tenantId, ctx.tenantId),
    });

    const runtime = createTalvyRuntime({ entities: [products], store });
    const result = await runtime.query(acmeCtx, "products", {});

    expect(result.card.rows.length).toBe(4);
    for (const row of result.card.rows) {
      expect(row).not.toHaveProperty("wholesaleCostCents");
      expect(row).not.toHaveProperty("internalCostMargin");
      expect(row).not.toHaveProperty("tenantId");
      if (row["supplier"] !== null && typeof row["supplier"] === "object") {
        expect(row["supplier"]).not.toHaveProperty("secretKickbackPct");
        expect(row["supplier"]).not.toHaveProperty("tier");
      }
    }

    await expect(
      runtime.query(acmeCtx, "products", { wholesaleCostCents_gte: 100 }),
    ).rejects.toSatisfy(
      (err: unknown) => isTalvyError(err) && err.code === "INVALID_INPUT",
    );

    await expect(
      runtime.query(acmeCtx, "products", { internalCostMargin_lte: 0.8 }),
    ).rejects.toSatisfy(
      (err: unknown) => isTalvyError(err) && err.code === "INVALID_INPUT",
    );
  });

  it("hydrates LEFT and INNER JOIN relations including multiple aliases to the same table", async () => {
    const { db, store } = await createTestFixture();

    const leftJoined = drizzleEntity({
      name: "products_left",
      db,
      table: productsTable,
      schema: productSchema,
      expose: ["id", "name", "priceCents"],
      relations: {
        supplier: {
          table: suppliersTable,
          localKey: "supplierId",
          join: "left",
          expose: ["id", "name", "tier"],
        },
        backupSupplier: {
          table: suppliersTable,
          localKey: "backupSupplierId",
          join: "left",
          expose: ["id", "name"],
        },
      },
      scope: (ctx, t) => eq(t.tenantId, ctx.tenantId),
    });

    const innerJoined = drizzleEntity({
      name: "products_inner",
      db,
      table: productsTable,
      schema: productSchema,
      expose: ["id", "name"],
      relations: {
        supplier: {
          table: suppliersTable,
          localKey: "supplierId",
          join: "inner",
          expose: ["id", "name", "tier"],
        },
      },
      scope: (ctx, t) => eq(t.tenantId, ctx.tenantId),
    });

    const runtime = createTalvyRuntime({
      entities: [leftJoined, innerJoined],
      store,
    });

    const leftRes = await runtime.query(acmeCtx, "products_left", {
      orderBy: "id:asc",
    });
    expect(leftRes.card.ids).toEqual([1, 2, 3, 4]);
    expect(leftRes.card.rows[0]?.["supplier"]).toEqual({
      id: 10,
      name: "Nordic Parts",
      tier: "gold",
    });
    expect(leftRes.card.rows[0]?.["backupSupplier"]).toEqual({
      id: 20,
      name: "Pacific Supply",
    });
    // Row 3 has NULL supplierId -> hydrated as null on leftJoin
    expect(leftRes.card.rows[2]?.["supplier"]).toBeNull();
    expect(leftRes.card.rows[2]?.["backupSupplier"]).toBeNull();

    // Filter on joined relation column
    const goldOnly = await runtime.query(acmeCtx, "products_left", {
      supplier_tier: "gold",
      orderBy: "id:asc",
    });
    expect(goldOnly.card.ids).toEqual([1, 4]);

    // Inner join excludes row 3 (NULL supplierId)
    const innerRes = await runtime.query(acmeCtx, "products_inner", {
      orderBy: "id:asc",
    });
    expect(innerRes.card.ids).toEqual([1, 2, 4]);
  });

  it("computes windowed SQL aggregates (count, sum, avg, min, max) over ordered + limited windows", async () => {
    const { db, store } = await createTestFixture();

    const products = drizzleEntity({
      name: "products",
      db,
      table: productsTable,
      schema: productSchema,
      expose: ["id", "name", "priceCents", "stock"],
      scope: (ctx, t) => eq(t.tenantId, ctx.tenantId),
    });

    const runtime = createTalvyRuntime({ entities: [products], store });

    // Prices for tenant_acme sorted desc: 3200 (id 4), 2500 (id 1), 1500 (id 2), 1001 (id 3).
    // Each full page costs one extra query, because only COUNT(*) can tell whether more rows match.
    const countRes = await runtime.query(acmeCtx, "products", {
      orderBy: "priceCents:desc",
      limit: 3,
      aggregate: "count",
    });
    expect(countRes.card.ids).toEqual([4, 1, 2]);
    expect(countRes.card.total).toBe(3);
    expect(countRes.sqlQueries).toBe(2);

    const sumRes = await runtime.query(acmeCtx, "products", {
      orderBy: "priceCents:desc",
      limit: 2,
      aggregate: "sum_priceCents",
    });
    expect(sumRes.card.ids).toEqual([4, 1]);
    expect(sumRes.card.total).toBe(5700);
    expect(sumRes.sqlQueries).toBe(3);

    // Filter stock_lte: 5 selects ids 2 (1500), 3 (1001), 4 (3200) -> 5701 / 3 = 1900.333... -> 1900.33
    const avgRes = await runtime.query(acmeCtx, "products", {
      stock_lte: 5,
      orderBy: "id:asc",
      limit: 3,
      aggregate: "avg_priceCents",
    });
    expect(avgRes.card.ids).toEqual([2, 3, 4]);
    expect(avgRes.card.total).toBe(1900.33);
    expect(avgRes.sqlQueries).toBe(3);

    const minRes = await runtime.query(acmeCtx, "products", {
      orderBy: "priceCents:desc",
      limit: 2,
      aggregate: "min_priceCents",
    });
    expect(minRes.card.total).toBe(2500);
    expect(minRes.sqlQueries).toBe(3);

    const maxRes = await runtime.query(acmeCtx, "products", {
      orderBy: "priceCents:asc",
      limit: 2,
      aggregate: "max_priceCents",
    });
    expect(maxRes.card.ids).toEqual([3, 2]);
    expect(maxRes.card.total).toBe(1500);
    expect(maxRes.sqlQueries).toBe(3);

    const emptySum = await runtime.query(acmeCtx, "products", {
      priceCents_gte: 999999,
      aggregate: "sum_priceCents",
    });
    expect(emptySum.card.rows).toEqual([]);
    expect(emptySum.card.total).toBeNull();
    expect(emptySum.sqlQueries).toBe(2);
  });

  it("enforces mandatory scope(ctx) tenant isolation on both select and loadByIds writes", async () => {
    const { db, store } = await createTestFixture();

    const products = drizzleEntity({
      name: "products",
      db,
      table: productsTable,
      schema: productSchema,
      expose: ["id", "name", "priceCents", "stock"],
      scope: (ctx, t) => eq(t.tenantId, ctx.tenantId),
      actions: {
        restock: defineAction({
          risk: "reversible",
          params: { delta: z.number().int().positive() },
          authorize: ({ ctx }) => ctx.roles.includes("admin"),
          execute: async ({ ids, params, tx }) => {
            for (const id of ids) {
              if (typeof id !== "number") {
                continue;
              }
              await tx
                .update(productsTable)
                .set({ stock: params.delta })
                .where(eq(productsTable.id, id));
            }
            return { updated: ids.length };
          },
        }),
      },
    });

    const runtime = createTalvyRuntime({ entities: [products], store });

    const acmeList = await runtime.query(acmeCtx, "products", {});
    expect(acmeList.card.ids).toEqual([1, 2, 3, 4]);

    const globexList = await runtime.query(globexCtx, "products", {});
    expect(globexList.card.ids).toEqual([5]);

    // Tenant acme attempting to mutate tenant_globex's row (id 5) must fail with NOT_FOUND
    await expect(
      runtime.executeAction(acmeCtx, "products", "restock", {
        ids: [5],
        params: { delta: 999 },
      }),
    ).rejects.toSatisfy((err: unknown) => isTalvyError(err) && err.code === "NOT_FOUND");

    // Verify globex's row in DB was untouched
    const globexRows = await db
      .select()
      .from(productsTable)
      .where(eq(productsTable.id, 5));
    expect(globexRows[0]?.stock).toBe(50);
  });

  it("rolls back the real SQLite transaction when guard rejects or execute throws mid-transaction", async () => {
    const { db, store } = await createTestFixture();

    const products = drizzleEntity({
      name: "products",
      db,
      table: productsTable,
      schema: productSchema,
      expose: ["id", "name", "priceCents", "stock"],
      scope: (ctx, t) => eq(t.tenantId, ctx.tenantId),
      actions: {
        guardedDiscount: defineAction({
          risk: "reversible",
          params: { newPriceCents: z.number().int().positive() },
          authorize: () => true,
          guard: ({ rows }) => {
            const outOfStock = rows.some((r) => typeof r["stock"] === "number" && r["stock"] <= 0);
            if (outOfStock) {
              return { ok: false, reason: "Cannot discount out-of-stock product" };
            }
            return { ok: true };
          },
          execute: async ({ ids, params, tx }) => {
            for (const id of ids) {
              if (typeof id === "number") {
                await tx
                  .update(productsTable)
                  .set({ priceCents: params.newPriceCents })
                  .where(eq(productsTable.id, id));
              }
            }
            return { ok: true };
          },
        }),
        failingUpdate: defineAction({
          risk: "reversible",
          params: { newPriceCents: z.number().int().positive() },
          authorize: () => true,
          execute: async ({ ids, params, tx }) => {
            const firstId = ids[0];
            if (typeof firstId === "number") {
              await tx
                .update(productsTable)
                .set({ priceCents: params.newPriceCents })
                .where(eq(productsTable.id, firstId));
            }
            throw new Error("Simulated failure after SQL UPDATE");
          },
        }),
      },
    });

    const runtime = createTalvyRuntime({ entities: [products], store });

    // Row 4 has stock = 0 -> guard rejects before any mutation
    const guardResult = await runtime.executeAction(acmeCtx, "products", "guardedDiscount", {
      ids: [4],
      params: { newPriceCents: 100 },
    });
    expect(guardResult).toEqual({
      status: "guard_rejected",
      done: false,
      reason: "Cannot discount out-of-stock product",
      total: null,
    });
    const row4AfterGuard = await db
      .select()
      .from(productsTable)
      .where(eq(productsTable.id, 4));
    expect(row4AfterGuard[0]?.priceCents).toBe(3200);

    // Row 1 updates inside tx then throws -> SQLite transaction MUST roll back!
    await expect(
      runtime.executeAction(acmeCtx, "products", "failingUpdate", {
        ids: [1],
        params: { newPriceCents: 1 },
      }),
    ).rejects.toThrowError("Simulated failure after SQL UPDATE");

    const row1AfterRollback = await db
      .select()
      .from(productsTable)
      .where(eq(productsTable.id, 1));
    expect(row1AfterRollback[0]?.priceCents).toBe(2500);
  });
});

const scopedSuppliersTable = sqliteTable("scoped_suppliers", {
  id: integer("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  name: text("name").notNull(),
  country: text("country").notNull(),
  rating: real("rating").notNull(),
  secretKickbackPct: real("secret_kickback_pct").notNull(),
});

const scopedProductsTable = sqliteTable("scoped_products", {
  id: integer("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  name: text("name").notNull(),
  priceCents: integer("price_cents").notNull(),
  supplierId: integer("supplier_id"),
});

const reviewsTable = sqliteTable("product_reviews", {
  id: integer("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  productId: integer("product_id").notNull(),
  rating: integer("rating").notNull(),
  comment: text("comment").notNull(),
  reviewerEmail: text("reviewer_email").notNull(),
});

const scopedSupplierSchema = z.object({
  id: z.number().int(),
  tenantId: z.string(),
  name: z.string(),
  country: z.string(),
  rating: z.number(),
  secretKickbackPct: z.number(),
});

const reviewSchema = z.object({
  id: z.number().int(),
  tenantId: z.string(),
  productId: z.number().int(),
  rating: z.number().int(),
  comment: z.string(),
  reviewerEmail: z.string(),
});

const scopedProductSchema = z.object({
  id: z.number().int(),
  tenantId: z.string(),
  name: z.string(),
  priceCents: z.number().int(),
  supplierId: z.number().int().nullable(),
  supplier: scopedSupplierSchema.nullable(),
  reviews: z.array(reviewSchema),
});

async function createV02TestFixture() {
  const client = createClient({ url: ":memory:" });
  openClients.push(client);

  await client.execute(`
    CREATE TABLE scoped_suppliers (
      id INTEGER PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      country TEXT NOT NULL,
      rating REAL NOT NULL,
      secret_kickback_pct REAL NOT NULL
    )
  `);

  await client.execute(`
    CREATE TABLE scoped_products (
      id INTEGER PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      price_cents INTEGER NOT NULL,
      supplier_id INTEGER
    )
  `);

  await client.execute(`
    CREATE TABLE product_reviews (
      id INTEGER PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      product_id INTEGER NOT NULL,
      rating INTEGER NOT NULL,
      comment TEXT NOT NULL,
      reviewer_email TEXT NOT NULL
    )
  `);

  await ensureTalvySessionStoreSchema(client);

  const sqlLog: string[] = [];
  const db = drizzle(client, {
    logger: {
      logQuery(query) {
        sqlLog.push(query);
      },
    },
  });

  await db.insert(scopedSuppliersTable).values([
    {
      id: 10,
      tenantId: "tenant_acme",
      name: "Nordic Parts",
      country: "SE",
      rating: 4.8,
      secretKickbackPct: 12.5,
    },
    {
      id: 20,
      tenantId: "tenant_acme",
      name: "Iberia Goods",
      country: "ES",
      rating: 4.2,
      secretKickbackPct: 6.0,
    },
    {
      id: 30,
      tenantId: "tenant_globex",
      name: "Globex Secret Vendor",
      country: "US",
      rating: 5.0,
      secretKickbackPct: 25.0,
    },
  ]);

  await db.insert(scopedProductsTable).values([
    {
      id: 1,
      tenantId: "tenant_acme",
      name: "Widget Alpha",
      priceCents: 2500,
      supplierId: 10,
    },
    {
      id: 2,
      tenantId: "tenant_acme",
      name: "Widget Beta",
      priceCents: 1500,
      supplierId: 20,
    },
    {
      id: 3,
      tenantId: "tenant_acme",
      name: "Widget CrossTenantRef",
      priceCents: 3000,
      supplierId: 30,
    },
    {
      id: 4,
      tenantId: "tenant_acme",
      name: "Widget NoSupplier",
      priceCents: 1000,
      supplierId: null,
    },
    {
      id: 5,
      tenantId: "tenant_globex",
      name: "Globex Prototype",
      priceCents: 9900,
      supplierId: 30,
    },
  ]);

  await db.insert(reviewsTable).values([
    {
      id: 101,
      tenantId: "tenant_acme",
      productId: 1,
      rating: 5,
      comment: "Great build quality",
      reviewerEmail: "alice@example.com",
    },
    {
      id: 102,
      tenantId: "tenant_acme",
      productId: 1,
      rating: 4,
      comment: "Fast shipping",
      reviewerEmail: "bob@example.com",
    },
    {
      id: 103,
      tenantId: "tenant_acme",
      productId: 1,
      rating: 5,
      comment: "Works as expected",
      reviewerEmail: "carol@example.com",
    },
    {
      id: 104,
      tenantId: "tenant_acme",
      productId: 1,
      rating: 3,
      comment: "Packaging could improve",
      reviewerEmail: "dave@example.com",
    },
    {
      id: 105,
      tenantId: "tenant_globex",
      productId: 1,
      rating: 1,
      comment: "Cross-tenant review must never leak",
      reviewerEmail: "spy@globex.com",
    },
    {
      id: 201,
      tenantId: "tenant_acme",
      productId: 2,
      rating: 4,
      comment: "Solid value",
      reviewerEmail: "eve@example.com",
    },
    {
      id: 301,
      tenantId: "tenant_globex",
      productId: 3,
      rating: 2,
      comment: "Globex-only review on product 3",
      reviewerEmail: "secret@globex.com",
    },
  ]);

  sqlLog.length = 0;
  const store = createDrizzleSessionStore(db);
  return { client, db, store, sqlLog };
}

describe("drizzleEntity v0.2 lazy relations, per-relation scope, and batched expand", () => {
  it("omits unreferenced lazy 'one' relations on select, hydrates on include/fields, and enforces relation scope on filter, sort, and aggregate", async () => {
    const { db, store, sqlLog } = await createV02TestFixture();

    const products = drizzleEntity({
      name: "products",
      db,
      table: scopedProductsTable,
      schema: scopedProductSchema,
      expose: ["id", "name", "priceCents"],
      relations: {
        supplier: {
          table: scopedSuppliersTable,
          localKey: "supplierId",
          lazy: true,
          expose: ["id", "name", "country", "rating"],
          scope: (ctx, t) => eq(t.tenantId, ctx.tenantId),
        },
      },
      scope: (ctx, t) => eq(t.tenantId, ctx.tenantId),
      optimization: { maxResponseTokens: 4000 },
    });

    const eagerProducts = drizzleEntity({
      name: "eager_products",
      db,
      table: scopedProductsTable,
      schema: scopedProductSchema,
      expose: ["id", "name", "priceCents"],
      relations: {
        supplier: {
          table: scopedSuppliersTable,
          localKey: "supplierId",
          join: "left",
          expose: ["id", "name", "country", "rating"],
          scope: (ctx, t) => eq(t.tenantId, ctx.tenantId),
        },
      },
      scope: (ctx, t) => eq(t.tenantId, ctx.tenantId),
      optimization: { maxResponseTokens: 4000 },
    });

    expect(products.optimization).toEqual({ maxResponseTokens: 4000 });
    expect(products.lazyRelationNames).toEqual(["supplier"]);

    const runtime = createTalvyRuntime({ entities: [products, eagerProducts], store });

    // Unreferenced select omits supplier from SQL SELECT, JOIN, and hydrated rows
    sqlLog.length = 0;
    const baseRes = await runtime.query(acmeCtx, "products", { orderBy: "id:asc" });
    expect(baseRes.sqlQueries).toBe(1);
    expect(baseRes.card.ids).toEqual([1, 2, 3, 4]);
    for (const row of baseRes.card.rows) {
      expect(row["supplier"]).toBeUndefined();
    }
    const baseSelectSql = sqlLog.find((q) => q.includes("scoped_products"));
    expect(baseSelectSql).toBeDefined();
    expect(baseSelectSql?.toLowerCase()).not.toContain("join");
    expect(baseSelectSql).not.toContain("__rel_supplier");
    expect(baseSelectSql).not.toContain("secret_kickback_pct");

    // Lazy "one" relation hydrates cleanly via include and respects per-relation scope
    const includedRes = await runtime.query(acmeCtx, "products", {
      include: ["supplier"],
      orderBy: "id:asc",
    });
    expect(includedRes.card.rows[0]?.["supplier"]).toEqual({
      id: 10,
      name: "Nordic Parts",
      country: "SE",
      rating: 4.8,
    });
    expect(includedRes.card.rows[1]?.["supplier"]).toEqual({
      id: 20,
      name: "Iberia Goods",
      country: "ES",
      rating: 4.2,
    });
    expect(includedRes.card.rows[2]?.["supplier"]).toBeNull();
    expect(includedRes.card.rows[3]?.["supplier"]).toBeNull();

    // Lazy "one" relation hydrates only projected columns via fields and enforces per-relation scope
    const projectedLazyRes = await runtime.query(acmeCtx, "products", {
      fields: ["id", "supplier.name"],
      orderBy: "id:asc",
    });
    expect(projectedLazyRes.card.ids).toEqual([1, 2, 3, 4]);
    expect(projectedLazyRes.card.rows).toEqual([
      { id: 1, supplier: { name: "Nordic Parts" } },
      { id: 2, supplier: { name: "Iberia Goods" } },
      { id: 3, supplier: null },
      { id: 4, supplier: null },
    ]);
    expect(JSON.stringify(projectedLazyRes.card.rows)).not.toContain("secretKickbackPct");
    expect(JSON.stringify(projectedLazyRes.card.rows)).not.toContain("Globex");

    // Filtering by supplier_country on lazy relation dynamically joins supplier with per-relation scope
    sqlLog.length = 0;
    const lazyByCountry = await runtime.query(acmeCtx, "products", {
      supplier_country: "SE",
      orderBy: "id:asc",
    });
    expect(lazyByCountry.card.ids).toEqual([1]);
    expect(lazyByCountry.card.rows[0]?.["supplier"]).toEqual({
      id: 10,
      name: "Nordic Parts",
      country: "SE",
      rating: 4.8,
    });
    expect(lazyByCountry.card.rows[0]?.["supplier"]).not.toHaveProperty("secretKickbackPct");
    const lazyCountrySelectSql = sqlLog.find((q) => q.includes("scoped_products"));
    expect(lazyCountrySelectSql?.toLowerCase()).toContain("left join");
    expect(lazyCountrySelectSql).toContain("__rel_supplier");

    // Cross-tenant filter on lazy relation yields empty because per-relation scope blocks Globex supplier
    const lazyCrossTenantCountry = await runtime.query(acmeCtx, "products", {
      supplier_country: "US",
    });
    expect(lazyCrossTenantCountry.card.ids).toEqual([]);

    // Sorting by supplier.rating:desc on lazy relation dynamically joins supplier and respects relation scope
    sqlLog.length = 0;
    const lazySortedByRating = await runtime.query(acmeCtx, "products", {
      orderBy: "supplier.rating:desc",
    });
    expect(lazySortedByRating.card.ids).toEqual([1, 2, 3, 4]);
    expect(lazySortedByRating.card.rows[0]?.["supplier"]).toEqual({
      id: 10,
      name: "Nordic Parts",
      country: "SE",
      rating: 4.8,
    });
    expect(lazySortedByRating.card.rows[1]?.["supplier"]).toEqual({
      id: 20,
      name: "Iberia Goods",
      country: "ES",
      rating: 4.2,
    });
    expect(lazySortedByRating.card.rows[2]?.["supplier"]).toBeNull();
    expect(lazySortedByRating.card.rows[3]?.["supplier"]).toBeNull();
    const lazySortSelectSql = sqlLog.find((q) => q.includes("scoped_products"));
    expect(lazySortSelectSql?.toLowerCase()).toContain("left join");
    expect(lazySortSelectSql).toContain("__rel_supplier");

    // Aggregating over lazy relation field dynamically joins supplier in both select and window subquery
    sqlLog.length = 0;
    const lazyAvgRating = await runtime.query(acmeCtx, "products", {
      aggregate: "avg_supplier.rating",
      orderBy: "id:asc",
    });
    expect(lazyAvgRating.sqlQueries).toBe(2);
    expect(lazyAvgRating.card.total).toBe(4.5);
    const lazyAggSelectSql = sqlLog.find((q) => q.includes("scoped_products"));
    expect(lazyAggSelectSql?.toLowerCase()).toContain("left join");
    expect(lazyAggSelectSql).toContain("__rel_supplier");

    // Filtering by supplier_country on eager relation enforces per-relation scope
    sqlLog.length = 0;
    const byCountry = await runtime.query(acmeCtx, "eager_products", {
      supplier_country: "SE",
      orderBy: "id:asc",
    });
    expect(byCountry.card.ids).toEqual([1]);
    expect(byCountry.card.rows[0]?.["supplier"]).toEqual({
      id: 10,
      name: "Nordic Parts",
      country: "SE",
      rating: 4.8,
    });
    expect(byCountry.card.rows[0]?.["supplier"]).not.toHaveProperty("secretKickbackPct");
    const countrySelectSql = sqlLog.find((q) => q.includes("scoped_products"));
    expect(countrySelectSql?.toLowerCase()).toContain("left join");
    expect(countrySelectSql).toContain("__rel_supplier");

    // Filtering by Globex supplier country yields empty because per-relation scope blocks cross-tenant supplier
    const crossTenantCountry = await runtime.query(acmeCtx, "eager_products", {
      supplier_country: "US",
    });
    expect(crossTenantCountry.card.ids).toEqual([]);

    // Sorting by supplier.rating:desc respects relation scope
    sqlLog.length = 0;
    const sortedByRating = await runtime.query(acmeCtx, "eager_products", {
      orderBy: "supplier.rating:desc",
    });
    expect(sortedByRating.card.ids).toEqual([1, 2, 3, 4]);
    expect(sortedByRating.card.rows[0]?.["supplier"]).toEqual({
      id: 10,
      name: "Nordic Parts",
      country: "SE",
      rating: 4.8,
    });
    expect(sortedByRating.card.rows[1]?.["supplier"]).toEqual({
      id: 20,
      name: "Iberia Goods",
      country: "ES",
      rating: 4.2,
    });
    expect(sortedByRating.card.rows[2]?.["supplier"]).toBeNull();
    expect(sortedByRating.card.rows[3]?.["supplier"]).toBeNull();

    // Aggregating over eager relation field joins supplier in both select and window subquery
    const avgRating = await runtime.query(acmeCtx, "eager_products", {
      aggregate: "avg_supplier.rating",
      orderBy: "id:asc",
    });
    expect(avgRating.sqlQueries).toBe(2);
    expect(avgRating.card.total).toBe(4.5);
  });

  it("enforces per-relation scope on eager LEFT JOIN, eager INNER JOIN, and expand() so cross-tenant rows never leak", async () => {
    const { db, store, sqlLog } = await createV02TestFixture();

    const eagerLeft = drizzleEntity({
      name: "products_left_scoped",
      db,
      table: scopedProductsTable,
      schema: scopedProductSchema,
      expose: ["id", "name"],
      relations: {
        supplier: {
          table: scopedSuppliersTable,
          localKey: "supplierId",
          join: "left",
          expose: ["id", "name", "country"],
          scope: (ctx, t) => eq(t.tenantId, ctx.tenantId),
        },
      },
      scope: (ctx, t) => eq(t.tenantId, ctx.tenantId),
    });

    const eagerInner = drizzleEntity({
      name: "products_inner_scoped",
      db,
      table: scopedProductsTable,
      schema: scopedProductSchema,
      expose: ["id", "name"],
      relations: {
        supplier: {
          table: scopedSuppliersTable,
          localKey: "supplierId",
          join: "inner",
          expose: ["id", "name", "country"],
          scope: (ctx, t) => eq(t.tenantId, ctx.tenantId),
        },
      },
      scope: (ctx, t) => eq(t.tenantId, ctx.tenantId),
    });

    const lazyOneWithoutTargetInExpose = drizzleEntity({
      name: "products_lazy_one",
      db,
      table: scopedProductsTable,
      schema: scopedProductSchema,
      expose: ["id", "name"],
      relations: {
        supplier: {
          table: scopedSuppliersTable,
          localKey: "supplierId",
          lazy: true,
          expose: ["name", "country"],
          scope: (ctx, t) => eq(t.tenantId, ctx.tenantId),
        },
      },
      scope: (ctx, t) => eq(t.tenantId, ctx.tenantId),
    });

    const runtime = createTalvyRuntime({
      entities: [eagerLeft, eagerInner, lazyOneWithoutTargetInExpose],
      store,
    });

    // Eager LEFT JOIN: product 3 (referencing globex supplier 30) remains visible with supplier: null
    const leftRes = await runtime.query(acmeCtx, "products_left_scoped", {
      orderBy: "id:asc",
    });
    expect(leftRes.card.ids).toEqual([1, 2, 3, 4]);
    expect(leftRes.card.rows[0]?.["supplier"]).toEqual({
      id: 10,
      name: "Nordic Parts",
      country: "SE",
    });
    expect(leftRes.card.rows[1]?.["supplier"]).toEqual({
      id: 20,
      name: "Iberia Goods",
      country: "ES",
    });
    expect(leftRes.card.rows[2]?.["supplier"]).toBeNull();
    expect(leftRes.card.rows[3]?.["supplier"]).toBeNull();

    // Eager INNER JOIN: product 3 (cross-tenant supplier) and product 4 (null supplier) are excluded
    const innerRes = await runtime.query(acmeCtx, "products_inner_scoped", {
      orderBy: "id:asc",
    });
    expect(innerRes.card.ids).toEqual([1, 2]);

    // Batched expand() on lazy "one" relation enforces relation scope and strips internal __fk key
    sqlLog.length = 0;
    const expandRes = await runtime.expand(acmeCtx, "products_lazy_one", {
      ids: [1, 2, 3, 4],
      relations: ["supplier"],
    });
    expect(expandRes.sqlQueries).toBe(2);
    expect(expandRes.items).toEqual([
      { id: 1, data: { supplier: { name: "Nordic Parts", country: "SE" } } },
      { id: 2, data: { supplier: { name: "Iberia Goods", country: "ES" } } },
      { id: 3, data: { supplier: null } },
      { id: 4, data: { supplier: null } },
    ]);
    for (const item of expandRes.items) {
      const sup = item.data["supplier"];
      if (sup !== null && typeof sup === "object") {
        expect(sup).not.toHaveProperty("id");
        expect(sup).not.toHaveProperty("__fk");
        expect(sup).not.toHaveProperty("secretKickbackPct");
      }
    }
    const supplierExpandSql = sqlLog.find((q) => q.includes("scoped_suppliers"));
    expect(supplierExpandSql).toBeDefined();
    expect(supplierExpandSql).not.toContain("secret_kickback_pct");
  });

  it("supports 1:N lazy 'many' relations with 1 batched expand query, caps, scope, and zero private column leakage", async () => {
    const { db, store, sqlLog } = await createV02TestFixture();

    // Rejects cardinality "many" with lazy: false
    expect(() =>
      drizzleEntity({
        name: "bad_eager_many",
        db,
        table: scopedProductsTable,
        schema: scopedProductSchema,
        expose: ["id", "name"],
        relations: {
          reviews: {
            table: reviewsTable,
            localKey: "id",
            targetKey: "productId",
            cardinality: "many",
            lazy: false,
            expose: ["id", "rating"],
          },
        },
      }),
    ).toThrowError(TalvyError);

    // Rejects cardinality "many" without explicit targetKey
    expect(() =>
      drizzleEntity({
        name: "bad_many_no_target_key",
        db,
        table: scopedProductsTable,
        schema: scopedProductSchema,
        expose: ["id", "name"],
        relations: {
          reviews: {
            table: reviewsTable,
            localKey: "id",
            cardinality: "many",
            expose: ["id", "rating"],
          },
        },
      }),
    ).toThrowError(TalvyError);

    const products = drizzleEntity({
      name: "products",
      db,
      table: scopedProductsTable,
      schema: scopedProductSchema,
      expose: ["id", "name", "priceCents"],
      relations: {
        reviews: {
          table: reviewsTable,
          localKey: "id",
          targetKey: "productId",
          cardinality: "many",
          maxItemsPerParent: 3,
          expose: ["id", "rating", "comment"],
          scope: (ctx, t) => eq(t.tenantId, ctx.tenantId),
        },
      },
      scope: (ctx, t) => eq(t.tenantId, ctx.tenantId),
    });

    // cardinality "many" defaults lazy to true
    expect(products.lazyRelationNames).toEqual(["reviews"]);
    expect(products.relationMeta["reviews"]?.lazy).toBe(true);
    expect(products.relationMeta["reviews"]?.cardinality).toBe("many");
    expect(products.relationMeta["reviews"]?.maxItemsPerParent).toBe(3);

    const runtime = createTalvyRuntime({ entities: [products], store });

    // query tool returns columnar rows with 1 SQL query and omits reviews from rows
    sqlLog.length = 0;
    const selectOut = await runtime.callTool(acmeCtx, "talvy_query", {
      entity: "products",
      orderBy: "id:asc",
    });
    if (!("cols" in selectOut)) {
      throw new Error("Expected SelectToolResult with columnar rows");
    }
    expect(selectOut._talvyCard.ids).toEqual([1, 2, 3, 4]);
    expect(selectOut.ref).toBe("r1");
    for (const row of selectOut._talvyCard.rows) {
      expect(row["reviews"]).toBeUndefined();
    }
    const productSelectSqls = sqlLog.filter((q) => q.includes("scoped_products"));
    expect(productSelectSqls).toHaveLength(1);
    expect(sqlLog.some((q) => q.includes("product_reviews"))).toBe(false);

    // Batched expand() via ref executes 1 SQL query for all 4 parentIds (zero N+1)
    sqlLog.length = 0;
    const expandRes = await runtime.expand(acmeCtx, "products", {
      ref: selectOut.ref ?? "",
      relations: ["reviews"],
    });
    expect(expandRes.sqlQueries).toBe(1);

    const reviewExpandSqls = sqlLog.filter((q) => q.includes("product_reviews"));
    expect(reviewExpandSqls).toHaveLength(1);
    expect(reviewExpandSqls[0]).not.toContain("reviewer_email");

    // Product 1 has 4 acme reviews + 1 globex review -> capped at maxItemsPerParent (3), deterministic order by id
    expect(expandRes.items).toEqual([
      {
        id: 1,
        data: {
          reviews: [
            { id: 101, rating: 5, comment: "Great build quality" },
            { id: 102, rating: 4, comment: "Fast shipping" },
            { id: 103, rating: 5, comment: "Works as expected" },
          ],
        },
      },
      {
        id: 2,
        data: {
          reviews: [{ id: 201, rating: 4, comment: "Solid value" }],
        },
      },
      {
        id: 3,
        data: {
          reviews: [],
        },
      },
      {
        id: 4,
        data: {
          reviews: [],
        },
      },
    ]);

    for (const item of expandRes.items) {
      const reviews = item.data["reviews"];
      expect(Array.isArray(reviews)).toBe(true);
      if (Array.isArray(reviews)) {
        for (const rev of reviews) {
          expect(rev).not.toHaveProperty("reviewerEmail");
          expect(rev).not.toHaveProperty("tenantId");
          expect(rev).not.toHaveProperty("productId");
          expect(rev).not.toHaveProperty("__fk");
        }
      }
    }

    // limitPerParent: 2 caps each parent below maxItemsPerParent
    const limitedExpand = await runtime.expand(acmeCtx, "products", {
      ids: [1, 2],
      relations: ["reviews"],
      limitPerParent: 2,
    });
    expect(limitedExpand.sqlQueries).toBe(1);
    expect(limitedExpand.items[0]?.data["reviews"]).toEqual([
      { id: 101, rating: 5, comment: "Great build quality" },
      { id: 102, rating: 4, comment: "Fast shipping" },
    ]);

    // limitPerParent larger than maxItemsPerParent (3) is still capped at maxItemsPerParent
    const overLimitExpand = await runtime.expand(acmeCtx, "products", {
      ids: [1],
      relations: ["reviews"],
      limitPerParent: 10,
    });
    expect(overLimitExpand.sqlQueries).toBe(1);
    expect(overLimitExpand.items[0]?.data["reviews"]).toEqual([
      { id: 101, rating: 5, comment: "Great build quality" },
      { id: 102, rating: 4, comment: "Fast shipping" },
      { id: 103, rating: 5, comment: "Works as expected" },
    ]);

    // Empty parentIds returns empty map with 0 SQL queries
    const emptyExpand = await products.adapter.expand?.({
      ctx: acmeCtx,
      parentIds: [],
      relations: ["reviews"],
    });
    expect(emptyExpand).toEqual({ expandedByParentId: {}, sqlQueries: 0 });
  });
});
