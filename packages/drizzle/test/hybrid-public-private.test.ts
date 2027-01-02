import { PGlite } from "@electric-sql/pglite";
import { createClient, type Client } from "@libsql/client";
import {
  createMemorySessionStore,
  createScopeRequest,
  createTalvyRuntime,
  defineAction,
  isTalvyError,
  type TalvyContext,
  type TalvyErrorCode,
} from "@talvy/core";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { drizzle as drizzlePg } from "drizzle-orm/pglite";
import { boolean as pgBoolean, integer as pgInteger, pgTable, text as pgText } from "drizzle-orm/pg-core";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { drizzleEntity } from "../src/index.js";
import { createDrizzlePgEntity } from "../src/pg.js";

const categoriesTable = sqliteTable("hybrid_categories", {
  id: integer("id").primaryKey(),
  name: text("name").notNull(),
  visible: integer("visible").notNull(),
});

const suppliersTable = sqliteTable("hybrid_suppliers", {
  id: integer("id").primaryKey(),
  secretVendorName: text("secret_vendor_name").notNull(),
  wholesaleMarginCode: text("wholesale_margin_code").notNull(),
});

const productsTable = sqliteTable("hybrid_products", {
  id: integer("id").primaryKey(),
  name: text("name").notNull(),
  priceCents: integer("price_cents").notNull(),
  published: integer("published").notNull(),
  categoryId: integer("category_id").notNull(),
  supplierId: integer("supplier_id").notNull(),
  internalCostCents: integer("internal_cost_cents").notNull(),
});

const reviewsTable = sqliteTable("hybrid_reviews", {
  id: integer("id").primaryKey(),
  productId: integer("product_id").notNull(),
  author: text("author").notNull(),
  comment: text("comment").notNull(),
  approved: integer("approved").notNull(),
});

const notesTable = sqliteTable("hybrid_notes", {
  id: integer("id").primaryKey(),
  productId: integer("product_id").notNull(),
  tenantId: text("tenant_id").notNull(),
  body: text("body").notNull(),
});

const tagsTable = sqliteTable("hybrid_tags", {
  id: integer("id").primaryKey(),
  name: text("name").notNull(),
  visible: integer("visible").notNull(),
});

const productTagsTable = sqliteTable("hybrid_product_tags", {
  productId: integer("product_id").notNull(),
  tagId: integer("tag_id").notNull(),
});

const ordersTable = sqliteTable("hybrid_orders", {
  id: integer("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  totalCents: integer("total_cents").notNull(),
  status: text("status").notNull(),
});

const pgCategoriesTable = pgTable("pg_hybrid_categories", {
  id: pgInteger("id").primaryKey(),
  name: pgText("name").notNull(),
  visible: pgBoolean("visible").notNull(),
});

const pgSuppliersTable = pgTable("pg_hybrid_suppliers", {
  id: pgInteger("id").primaryKey(),
  secretVendorName: pgText("secret_vendor_name").notNull(),
  wholesaleMarginCode: pgText("wholesale_margin_code").notNull(),
});

const pgProductsTable = pgTable("pg_hybrid_products", {
  id: pgInteger("id").primaryKey(),
  name: pgText("name").notNull(),
  priceCents: pgInteger("price_cents").notNull(),
  published: pgBoolean("published").notNull(),
  categoryId: pgInteger("category_id").notNull(),
  supplierId: pgInteger("supplier_id").notNull(),
  internalCostCents: pgInteger("internal_cost_cents").notNull(),
});

const pgNotesTable = pgTable("pg_hybrid_notes", {
  id: pgInteger("id").primaryKey(),
  productId: pgInteger("product_id").notNull(),
  tenantId: pgText("tenant_id").notNull(),
  body: pgText("body").notNull(),
});

const pgOrdersTable = pgTable("pg_hybrid_orders", {
  id: pgInteger("id").primaryKey(),
  tenantId: pgText("tenant_id").notNull(),
  totalCents: pgInteger("total_cents").notNull(),
  status: pgText("status").notNull(),
});

const aliceCtx: TalvyContext = {
  tenantId: "tenant_a",
  userId: "alice",
  sessionId: "sess_alice",
  roles: ["customer"],
};

const bobCtx: TalvyContext = {
  tenantId: "tenant_b",
  userId: "bob",
  sessionId: "sess_bob",
  roles: ["customer"],
};

const openClients: Client[] = [];
const openPgClients: PGlite[] = [];

afterEach(async () => {
  while (openClients.length > 0) {
    openClients.pop()?.close();
  }
  while (openPgClients.length > 0) {
    const pgClient = openPgClients.pop();
    if (pgClient !== undefined) {
      await pgClient.close();
    }
  }
});

function expectTalvyError(code: TalvyErrorCode) {
  return (error: unknown) => isTalvyError(error) && error.code === code;
}

function spyStoreWrites(store: ReturnType<typeof createMemorySessionStore>) {
  return {
    saveRef: vi.spyOn(store, "saveRef"),
    appendLedgerEntry: vi.spyOn(store, "appendLedgerEntry"),
    appendUiEvent: vi.spyOn(store, "appendUiEvent"),
    createConfirmation: vi.spyOn(store, "createConfirmation"),
  };
}

function expectZeroStoreWrites(spies: ReturnType<typeof spyStoreWrites>): void {
  expect(spies.saveRef).not.toHaveBeenCalled();
  expect(spies.appendLedgerEntry).not.toHaveBeenCalled();
  expect(spies.appendUiEvent).not.toHaveBeenCalled();
  expect(spies.createConfirmation).not.toHaveBeenCalled();
}

async function createSqliteHybridFixture() {
  const client = createClient({ url: ":memory:" });
  openClients.push(client);

  await client.executeMultiple(`
    CREATE TABLE hybrid_categories (id INTEGER PRIMARY KEY, name TEXT NOT NULL, visible INTEGER NOT NULL);
    CREATE TABLE hybrid_suppliers (
      id INTEGER PRIMARY KEY,
      secret_vendor_name TEXT NOT NULL,
      wholesale_margin_code TEXT NOT NULL
    );
    CREATE TABLE hybrid_products (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL, price_cents INTEGER NOT NULL,
      published INTEGER NOT NULL, category_id INTEGER NOT NULL,
      supplier_id INTEGER NOT NULL, internal_cost_cents INTEGER NOT NULL
    );
    CREATE TABLE hybrid_reviews (
      id INTEGER PRIMARY KEY, product_id INTEGER NOT NULL,
      author TEXT NOT NULL, comment TEXT NOT NULL, approved INTEGER NOT NULL
    );
    CREATE TABLE hybrid_notes (
      id INTEGER PRIMARY KEY, product_id INTEGER NOT NULL,
      tenant_id TEXT NOT NULL, body TEXT NOT NULL
    );
    CREATE TABLE hybrid_tags (id INTEGER PRIMARY KEY, name TEXT NOT NULL, visible INTEGER NOT NULL);
    CREATE TABLE hybrid_product_tags (product_id INTEGER NOT NULL, tag_id INTEGER NOT NULL);
    CREATE TABLE hybrid_orders (
      id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL,
      total_cents INTEGER NOT NULL, status TEXT NOT NULL
    );

    INSERT INTO hybrid_categories VALUES (1, 'Audio', 1), (2, 'Hidden', 0);
    INSERT INTO hybrid_suppliers VALUES
      (1, 'Shadow OEM Co', 'MARGIN_GOLD_42'),
      (2, 'Apex Private Vendor', 'tier-platinum');
    INSERT INTO hybrid_products VALUES
      (10, 'Studio Headphones', 19900, 1, 1, 1, 6000),
      (11, 'Draft Prototype', 99900, 0, 1, 2, 50000),
      (12, 'Hidden Cat Item', 4900, 1, 2, 2, 1000);
    INSERT INTO hybrid_reviews VALUES
      (300, 10, 'Sam', 'Crisp audio', 1),
      (301, 10, 'Spammer', 'Unmoderated review', 0);
    INSERT INTO hybrid_notes VALUES
      (100, 10, 'tenant_a', 'Alice VIP note'),
      (101, 10, 'tenant_b', 'Tenant B secret note');
    INSERT INTO hybrid_tags VALUES (1, 'bestseller', 1), (2, 'internal-flag', 0);
    INSERT INTO hybrid_product_tags VALUES (10, 1), (10, 2), (12, 1);
    INSERT INTO hybrid_orders VALUES
      (200, 'tenant_a', 19900, 'paid'),
      (201, 'tenant_b', 88800, 'paid');
  `);

  const db = drizzle(client);

  const publicTags = drizzleEntity({
    name: "tags",
    access: "public",
    db,
    table: tagsTable,
    expose: ["id", "name"],
    scope: (_ctx, t) => eq(t.visible, 1),
  });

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
      reviews: {
        access: "public",
        table: reviewsTable,
        localKey: "id",
        targetKey: "productId",
        cardinality: "many",
        lazy: true,
        expose: ["id", "author", "comment"],
        scope: (_ctx, t) => eq(t.approved, 1),
      },
      // Unscoped lazy private "one" relation (default access: "authenticated", no scope).
      supplier: {
        table: suppliersTable,
        localKey: "supplierId",
        targetKey: "id",
        cardinality: "one",
        lazy: true,
        expose: ["secretVendorName", "wholesaleMarginCode"],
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
      // Unscoped private many-to-many relation targeting a public entity.
      secretTags: {
        kind: "manyToMany",
        target: publicTags,
        through: productTagsTable,
        sourceKey: "productId",
        targetKey: "tagId",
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
      adjustCost: defineAction({
        risk: "reversible",
        params: { deltaCents: z.number().int() },
        authorize: ({ ctx }) => ctx.roles.includes("customer"),
        execute: async ({ rows, params }) => ({
          adjusted: rows.length,
          deltaCents: params.deltaCents,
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
  const runtime = createTalvyRuntime({ entities: [products, orders, publicTags], store });
  return { db, products, orders, publicTags, store, runtime };
}

describe("Drizzle hybrid public and private entities (SQLite)", () => {
  it("serves public catalog rows, public lazy relations, and public actions anonymously with zero SessionStore writes while keeping private surfaces fail-closed", async () => {
    const { runtime, store } = await createSqliteHybridFixture();
    const storeWrites = spyStoreWrites(store);
    expect(runtime.hasPublicSurface).toBe(true);

    // Anonymous query on public products returns only published items and respects public category scope.
    const anonProducts = await runtime.query(null, "products", { orderBy: "id:asc" });
    expect(anonProducts.card.rows).toEqual([
      { id: 10, name: "Studio Headphones", priceCents: 19900, categoryId: 1, category: { name: "Audio" } },
      { id: 12, name: "Hidden Cat Item", priceCents: 4900, categoryId: 2, category: null },
    ]);
    expect(anonProducts.ref).toBeUndefined();

    // Anonymous expand on a public lazy relation succeeds and enforces its public scope.
    const anonReviews = await runtime.expand(null, "products", {
      ids: [10],
      relations: ["reviews"],
    });
    expect(anonReviews.items).toEqual([
      {
        id: 10,
        data: {
          reviews: [{ id: 300, author: "Sam", comment: "Crisp audio" }],
        },
      },
    ]);

    // Anonymous callers cannot include or expand private lazy relations or query private entities.
    await expect(
      runtime.query(null, "products", { include: ["notes"] }),
    ).rejects.toSatisfy(expectTalvyError("UNAUTHORIZED"));

    await expect(
      runtime.expand(null, "products", { ids: [10], relations: ["notes"] }),
    ).rejects.toSatisfy(expectTalvyError("UNAUTHORIZED"));

    await expect(
      runtime.query(null, "orders"),
    ).rejects.toSatisfy(expectTalvyError("UNAUTHORIZED"));

    // Private action on public products is rejected anonymously.
    await expect(
      runtime.executeAction(null, "products", "adjustCost", {
        ids: [10],
        params: { deltaCents: 250 },
      }),
    ).rejects.toSatisfy(expectTalvyError("UNAUTHORIZED"));

    await expect(
      runtime.callTool(null, "talvy_act", {
        entity: "products",
        action: "adjustCost",
        ids: [10],
        params: { deltaCents: 250 },
      }),
    ).rejects.toSatisfy(expectTalvyError("UNAUTHORIZED"));

    // Public reversible action runs anonymously via both executeAction and callTool without creating session state.
    const estimateDirect = await runtime.executeAction(null, "products", "estimateShipping", {
      ids: [10],
      params: { country: "ES" },
    });
    expect(estimateDirect).toMatchObject({ status: "executed", data: { country: "ES", items: 1 } });

    const estimateTool = await runtime.callTool(null, "talvy_act", {
      entity: "products",
      action: "estimateShipping",
      ids: [10],
      params: { country: "ES" },
    });
    expect(estimateTool).toMatchObject({ status: "executed", data: { country: "ES", items: 1 } });

    // Every anonymous read, expand, action, and rejection leaves zero SessionStore writes.
    expectZeroStoreWrites(storeWrites);

    // Authenticated callers see private lazy relations scoped to their tenant, private actions, and private orders.
    const authProducts = await runtime.query(aliceCtx, "products", {
      where: { id: 10 },
      include: ["notes", "supplier"],
    });
    expect(authProducts.card.rows).toEqual([
      {
        id: 10,
        name: "Studio Headphones",
        priceCents: 19900,
        categoryId: 1,
        category: { name: "Audio" },
        notes: [{ id: 100, body: "Alice VIP note" }],
        supplier: { secretVendorName: "Shadow OEM Co", wholesaleMarginCode: "MARGIN_GOLD_42" },
      },
    ]);

    const authAdjust = await runtime.executeAction(aliceCtx, "products", "adjustCost", {
      ids: [10],
      params: { deltaCents: 250 },
    });
    expect(authAdjust).toMatchObject({ status: "executed", data: { adjusted: 1, deltaCents: 250 } });

    const authOrders = await runtime.query(aliceCtx, "orders");
    expect(authOrders.card.rows).toEqual([{ id: 200, totalCents: 19900, status: "paid" }]);
  });

  it("blocks unscoped private lazy one-relation filters and direct adapter access anonymously (P0-1)", async () => {
    const { products, runtime, store } = await createSqliteHybridFixture();
    const storeWrites = spyStoreWrites(store);

    // (a) Filtering via executeAction(where) on an unscoped private lazy "one" relation rejects with UNAUTHORIZED (no oracle).
    await expect(
      runtime.executeAction(null, "products", "estimateShipping", {
        where: { "supplier.wholesaleMarginCode": { contains: "MARGIN" } },
        expect: "unique",
        params: { country: "ES" },
      }),
    ).rejects.toSatisfy(expectTalvyError("UNAUTHORIZED"));

    await expect(
      runtime.executeAction(null, "products", "estimateShipping", {
        where: { "supplier.wholesaleMarginCode": "MARGIN_GOLD_42" },
        expect: "unique",
        params: { country: "ES" },
      }),
    ).rejects.toSatisfy(expectTalvyError("UNAUTHORIZED"));

    // (b) Direct adapter.expand and adapter.select fail closed with UNAUTHORIZED even without a scope callback.
    await expect(
      products.adapter.expand?.({
        ctx: null,
        request: createScopeRequest(null),
        parentIds: [10],
        relations: ["supplier"],
      }),
    ).rejects.toSatisfy(expectTalvyError("UNAUTHORIZED"));

    await expect(
      products.adapter.select({
        ctx: null,
        request: createScopeRequest(null),
        filters: {},
        conditions: [
          {
            path: "supplier.wholesaleMarginCode",
            column: "wholesaleMarginCode",
            relationName: "supplier",
            operator: "contains",
            kind: "string",
            value: "MARGIN",
          },
        ],
        orderBy: products.defaultOrderBy,
        limit: 10,
        aggregate: { kind: "count" },
      }),
    ).rejects.toSatisfy(expectTalvyError("UNAUTHORIZED"));

    expectZeroStoreWrites(storeWrites);
  });

  it("blocks unscoped private many-to-many relations targeting a public entity anonymously (P0-1)", async () => {
    const { products, runtime, store } = await createSqliteHybridFixture();
    const storeWrites = spyStoreWrites(store);

    await expect(
      runtime.query(null, "products", { where: { "secretTags.name": "bestseller" } }),
    ).rejects.toSatisfy(expectTalvyError("UNAUTHORIZED"));

    await expect(
      runtime.query(null, "products", { include: ["secretTags"] }),
    ).rejects.toSatisfy(expectTalvyError("UNAUTHORIZED"));

    await expect(
      runtime.expand(null, "products", { ids: [10], relations: ["secretTags"] }),
    ).rejects.toSatisfy(expectTalvyError("UNAUTHORIZED"));

    await expect(
      runtime.executeAction(null, "products", "estimateShipping", {
        where: { "secretTags.name": "bestseller" },
        expect: "unique",
        params: { country: "ES" },
      }),
    ).rejects.toSatisfy(expectTalvyError("UNAUTHORIZED"));

    await expect(
      products.adapter.expand?.({
        ctx: null,
        request: createScopeRequest(null),
        parentIds: [10],
        relations: ["secretTags"],
      }),
    ).rejects.toSatisfy(expectTalvyError("UNAUTHORIZED"));

    await expect(
      products.adapter.select({
        ctx: null,
        request: createScopeRequest(null),
        filters: {},
        conditions: [
          {
            path: "secretTags.name",
            column: "name",
            relationName: "secretTags",
            operator: "eq",
            kind: "string",
            value: "bestseller",
          },
        ],
        orderBy: products.defaultOrderBy,
        limit: 10,
        aggregate: { kind: "count" },
      }),
    ).rejects.toSatisfy(expectTalvyError("UNAUTHORIZED"));

    expectZeroStoreWrites(storeWrites);

    // Authenticated callers can still query and expand the private M2M relation while respecting the target's scope.
    const authTags = await runtime.expand(aliceCtx, "products", {
      ids: [10],
      relations: ["secretTags"],
    });
    expect(authTags.items).toEqual([
      {
        id: 10,
        data: {
          secretTags: [{ id: 1, name: "bestseller" }],
        },
      },
    ]);
  });

  it("rejects public entities with authorizeRead at compile time and runtime, and rejects eager non-public relations on public entities (P0-3)", () => {
    const client = createClient({ url: ":memory:" });
    openClients.push(client);
    const db = drizzle(client);

    const invalidAuthorizeRead = () =>
      // @ts-expect-error Public Drizzle entities cannot declare authorizeRead.
      drizzleEntity({
        name: "bad_public_auth",
        access: "public",
        db,
        table: productsTable,
        expose: ["id", "name"],
        authorizeRead: () => true,
      });

    expect(invalidAuthorizeRead).toThrow();
    try {
      invalidAuthorizeRead();
      expect.unreachable("Expected INVALID_ENTITY for public entity with authorizeRead");
    } catch (error) {
      expect(expectTalvyError("INVALID_ENTITY")(error)).toBe(true);
    }

    const eagerPrivateRelation = () =>
      drizzleEntity({
        name: "bad_public_eager_rel",
        access: "public",
        db,
        table: productsTable,
        expose: ["id", "name"],
        relations: {
          supplier: {
            table: suppliersTable,
            localKey: "supplierId",
            expose: ["secretVendorName"],
          },
        },
      });

    expect(eagerPrivateRelation).toThrow();
    try {
      eagerPrivateRelation();
      expect.unreachable("Expected INVALID_ENTITY for eager non-public relation on public entity");
    } catch (error) {
      expect(expectTalvyError("INVALID_ENTITY")(error)).toBe(true);
    }
  });
});

describe("Drizzle hybrid public and private entities (PostgreSQL / PGlite)", () => {
  async function createPgHybridFixture() {
    const client = new PGlite();
    openPgClients.push(client);

    await client.exec(`
      CREATE TABLE pg_hybrid_categories (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        visible BOOLEAN NOT NULL
      );
      CREATE TABLE pg_hybrid_suppliers (
        id INTEGER PRIMARY KEY,
        secret_vendor_name TEXT NOT NULL,
        wholesale_margin_code TEXT NOT NULL
      );
      CREATE TABLE pg_hybrid_products (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        price_cents INTEGER NOT NULL,
        published BOOLEAN NOT NULL,
        category_id INTEGER NOT NULL,
        supplier_id INTEGER NOT NULL,
        internal_cost_cents INTEGER NOT NULL
      );
      CREATE TABLE pg_hybrid_notes (
        id INTEGER PRIMARY KEY,
        product_id INTEGER NOT NULL,
        tenant_id TEXT NOT NULL,
        body TEXT NOT NULL
      );
      CREATE TABLE pg_hybrid_orders (
        id INTEGER PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        total_cents INTEGER NOT NULL,
        status TEXT NOT NULL
      );

      INSERT INTO pg_hybrid_categories VALUES (1, 'Audio', TRUE), (2, 'Hidden', FALSE);
      INSERT INTO pg_hybrid_suppliers VALUES
        (1, 'Shadow OEM Co', 'MARGIN_GOLD_42'),
        (2, 'Apex Private Vendor', 'tier-platinum');
      INSERT INTO pg_hybrid_products VALUES
        (10, 'Studio Headphones', 19900, TRUE, 1, 1, 6000),
        (11, 'Draft Prototype', 99900, FALSE, 1, 2, 50000),
        (12, 'Hidden Cat Item', 4900, TRUE, 2, 2, 1000);
      INSERT INTO pg_hybrid_notes VALUES
        (100, 10, 'tenant_a', 'Alice PG note'),
        (101, 10, 'tenant_b', 'Bob PG secret note');
      INSERT INTO pg_hybrid_orders VALUES
        (200, 'tenant_a', 19900, 'paid'),
        (201, 'tenant_b', 88800, 'paid');
    `);

    const db = drizzlePg(client);

    const products = createDrizzlePgEntity({
      name: "products",
      access: "public",
      db,
      table: pgProductsTable,
      expose: ["id", "name", "priceCents", "categoryId"],
      privateColumns: ["internalCostCents"],
      scope: (_ctx, t) => eq(t.published, true),
      relations: {
        category: {
          access: "public",
          table: pgCategoriesTable,
          localKey: "categoryId",
          expose: ["name"],
          scope: (_ctx, t) => eq(t.visible, true),
        },
        supplier: {
          table: pgSuppliersTable,
          localKey: "supplierId",
          targetKey: "id",
          cardinality: "one",
          lazy: true,
          expose: ["secretVendorName", "wholesaleMarginCode"],
        },
        notes: {
          table: pgNotesTable,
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

    const orders = createDrizzlePgEntity({
      name: "orders",
      db,
      table: pgOrdersTable,
      expose: ["id", "totalCents", "status"],
      scope: (ctx, t) => eq(t.tenantId, ctx.tenantId),
    });

    const store = createMemorySessionStore();
    const runtime = createTalvyRuntime({ entities: [products, orders], store });
    return { db, products, orders, store, runtime };
  }

  it("enforces hybrid public/private boundaries, unscoped private relation guards, zero SessionStore writes, and tenant isolation on real PostgreSQL", async () => {
    const { products, runtime, store } = await createPgHybridFixture();
    const storeWrites = spyStoreWrites(store);
    expect(runtime.hasPublicSurface).toBe(true);

    // Public catalog query returns published rows and enforces public category scope (hidden category becomes null).
    const anonProducts = await runtime.query(null, "products", { orderBy: "id:asc" });
    expect(anonProducts.card.rows).toEqual([
      { id: 10, name: "Studio Headphones", priceCents: 19900, categoryId: 1, category: { name: "Audio" } },
      { id: 12, name: "Hidden Cat Item", priceCents: 4900, categoryId: 2, category: null },
    ]);
    expect(anonProducts.ref).toBeUndefined();

    // Unscoped private lazy "one" relation rejects anonymous action filter and direct adapter.expand with UNAUTHORIZED.
    await expect(
      runtime.executeAction(null, "products", "estimateShipping", {
        where: { "supplier.wholesaleMarginCode": { contains: "MARGIN" } },
        expect: "unique",
        params: { country: "ES" },
      }),
    ).rejects.toSatisfy(expectTalvyError("UNAUTHORIZED"));

    await expect(
      products.adapter.expand?.({
        ctx: null,
        request: createScopeRequest(null),
        parentIds: [10],
        relations: ["supplier"],
      }),
    ).rejects.toSatisfy(expectTalvyError("UNAUTHORIZED"));

    // Tenant-scoped private lazy "many" relation and private entity fail closed anonymously.
    await expect(
      runtime.query(null, "products", { include: ["notes"] }),
    ).rejects.toSatisfy(expectTalvyError("UNAUTHORIZED"));

    await expect(
      runtime.expand(null, "products", { ids: [10], relations: ["notes"] }),
    ).rejects.toSatisfy(expectTalvyError("UNAUTHORIZED"));

    await expect(
      runtime.query(null, "orders"),
    ).rejects.toSatisfy(expectTalvyError("UNAUTHORIZED"));

    // Public reversible action succeeds anonymously without writing to SessionStore.
    const estimate = await runtime.executeAction(null, "products", "estimateShipping", {
      ids: [10],
      params: { country: "ES" },
    });
    expect(estimate).toMatchObject({ status: "executed", data: { country: "ES", items: 1 } });

    const estimateTool = await runtime.callTool(null, "talvy_act", {
      entity: "products",
      action: "estimateShipping",
      ids: [10],
      params: { country: "ES" },
    });
    expect(estimateTool).toMatchObject({ status: "executed", data: { country: "ES", items: 1 } });

    expectZeroStoreWrites(storeWrites);

    // Authenticated callers are strictly isolated by tenant across private relations and private entities.
    const aliceProducts = await runtime.query(aliceCtx, "products", {
      where: { id: 10 },
      include: ["notes", "supplier"],
    });
    expect(aliceProducts.card.rows).toEqual([
      {
        id: 10,
        name: "Studio Headphones",
        priceCents: 19900,
        categoryId: 1,
        category: { name: "Audio" },
        notes: [{ id: 100, body: "Alice PG note" }],
        supplier: { secretVendorName: "Shadow OEM Co", wholesaleMarginCode: "MARGIN_GOLD_42" },
      },
    ]);

    const bobProducts = await runtime.query(bobCtx, "products", {
      where: { id: 10 },
      include: ["notes"],
    });
    expect(bobProducts.card.rows).toEqual([
      {
        id: 10,
        name: "Studio Headphones",
        priceCents: 19900,
        categoryId: 1,
        category: { name: "Audio" },
        notes: [{ id: 101, body: "Bob PG secret note" }],
      },
    ]);

    expect((await runtime.query(aliceCtx, "orders")).card.rows).toEqual([
      { id: 200, totalCents: 19900, status: "paid" },
    ]);
    expect((await runtime.query(bobCtx, "orders")).card.rows).toEqual([
      { id: 201, totalCents: 88800, status: "paid" },
    ]);
  }, 30000);

  it("rejects public PostgreSQL entities with authorizeRead at compile time and runtime (P0-3)", () => {
    const client = new PGlite();
    openPgClients.push(client);
    const db = drizzlePg(client);

    const invalidPgPublic = () =>
      // @ts-expect-error Public PostgreSQL Drizzle entities cannot declare authorizeRead.
      createDrizzlePgEntity({
        name: "bad_pg_public_auth",
        access: "public",
        db,
        table: pgProductsTable,
        expose: ["id", "name"],
        authorizeRead: () => true,
      });

    try {
      invalidPgPublic();
      expect.unreachable("Expected INVALID_ENTITY for public PG entity with authorizeRead");
    } catch (error) {
      expect(expectTalvyError("INVALID_ENTITY")(error)).toBe(true);
    }
  });
});
