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

    // Prices for tenant_acme sorted desc: 3200 (id 4), 2500 (id 1), 1500 (id 2), 1001 (id 3)
    const countRes = await runtime.query(acmeCtx, "products", {
      orderBy: "priceCents:desc",
      limit: 3,
      aggregate: "count",
    });
    expect(countRes.card.ids).toEqual([4, 1, 2]);
    expect(countRes.card.total).toBe(3);
    expect(countRes.sqlQueries).toBe(1);

    const sumRes = await runtime.query(acmeCtx, "products", {
      orderBy: "priceCents:desc",
      limit: 2,
      aggregate: "sum_priceCents",
    });
    expect(sumRes.card.ids).toEqual([4, 1]);
    expect(sumRes.card.total).toBe(5700);
    expect(sumRes.sqlQueries).toBe(2);

    // Filter stock_lte: 5 selects ids 2 (1500), 3 (1001), 4 (3200) -> 5701 / 3 = 1900.333... -> 1900.33
    const avgRes = await runtime.query(acmeCtx, "products", {
      stock_lte: 5,
      orderBy: "id:asc",
      limit: 3,
      aggregate: "avg_priceCents",
    });
    expect(avgRes.card.ids).toEqual([2, 3, 4]);
    expect(avgRes.card.total).toBe(1900.33);
    expect(avgRes.sqlQueries).toBe(2);

    const minRes = await runtime.query(acmeCtx, "products", {
      orderBy: "priceCents:desc",
      limit: 2,
      aggregate: "min_priceCents",
    });
    expect(minRes.card.total).toBe(2500);
    expect(minRes.sqlQueries).toBe(2);

    const maxRes = await runtime.query(acmeCtx, "products", {
      orderBy: "priceCents:asc",
      limit: 2,
      aggregate: "max_priceCents",
    });
    expect(maxRes.card.ids).toEqual([3, 2]);
    expect(maxRes.card.total).toBe(1500);
    expect(maxRes.sqlQueries).toBe(2);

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
