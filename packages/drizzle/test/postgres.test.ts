import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { boolean, doublePrecision, integer, pgSchema, pgTable, text } from "drizzle-orm/pg-core";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createTalvyRuntime,
  defineAction,
  isTalvyError,
  type TalvyContext,
} from "@talvy/core";
import {
  createDrizzleEntity,
  createDrizzleSessionStore,
  drizzleEntity,
} from "../src/index.js";
import {
  TALVY_PG_SESSION_STORE_DDL,
  buildTalvyPgSessionStoreDdl,
  createDrizzlePgEntity,
  createDrizzlePgSessionStore,
  createTalvyPgSessionTables,
  ensureTalvyPgSessionStoreSchema,
} from "../src/pg.js";

const pgSuppliers = pgTable("suppliers", {
  id: integer("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  name: text("name").notNull(),
  tier: text("tier").notNull(),
  secretKickbackPct: doublePrecision("secret_kickback_pct").notNull(),
});

const pgProducts = pgTable("products", {
  id: integer("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  name: text("name").notNull(),
  category: text("category").notNull(),
  priceCents: integer("price_cents").notNull(),
  stock: integer("stock").notNull(),
  active: boolean("active").notNull(),
  supplierId: integer("supplier_id"),
  wholesaleCostCents: integer("wholesale_cost_cents").notNull(),
  internalCostMargin: doublePrecision("internal_cost_margin").notNull(),
});

const pgReviews = pgTable("reviews", {
  id: integer("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  productId: integer("product_id").notNull(),
  authorName: text("author_name").notNull(),
  rating: integer("rating").notNull(),
  comment: text("comment").notNull(),
  reviewerEmail: text("reviewer_email").notNull(),
});

const supplierSchema = z.object({
  id: z.number().int(),
  tenantId: z.string(),
  name: z.string(),
  tier: z.string(),
  secretKickbackPct: z.number(),
});

const reviewSchema = z.object({
  id: z.number().int(),
  tenantId: z.string(),
  productId: z.number().int(),
  authorName: z.string(),
  rating: z.number().int(),
  comment: z.string(),
  reviewerEmail: z.string(),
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
  wholesaleCostCents: z.number().int(),
  internalCostMargin: z.number(),
  supplier: supplierSchema.nullable(),
  reviews: z.array(reviewSchema),
});

const acmeCtx: TalvyContext = {
  tenantId: "tenant_acme",
  userId: "user_alice",
  sessionId: "sess_pg_acme",
  roles: ["admin"],
};

const globexCtx: TalvyContext = {
  tenantId: "tenant_globex",
  userId: "user_bob",
  sessionId: "sess_pg_globex",
  roles: ["admin"],
};

const openClients: PGlite[] = [];

afterEach(async () => {
  while (openClients.length > 0) {
    const client = openClients.pop();
    if (client !== undefined) {
      await client.close();
    }
  }
});

async function createPgFixture() {
  const client = new PGlite();
  openClients.push(client);

  await client.exec(`
    CREATE TABLE suppliers (
      id INTEGER PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      tier TEXT NOT NULL,
      secret_kickback_pct DOUBLE PRECISION NOT NULL
    );

    CREATE TABLE products (
      id INTEGER PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      price_cents INTEGER NOT NULL,
      stock INTEGER NOT NULL,
      active BOOLEAN NOT NULL,
      supplier_id INTEGER,
      wholesale_cost_cents INTEGER NOT NULL,
      internal_cost_margin DOUBLE PRECISION NOT NULL
    );

    CREATE TABLE reviews (
      id INTEGER PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      product_id INTEGER NOT NULL,
      author_name TEXT NOT NULL,
      rating INTEGER NOT NULL,
      comment TEXT NOT NULL,
      reviewer_email TEXT NOT NULL
    );
  `);

  await ensureTalvyPgSessionStoreSchema(client);

  const loggedQueries: Array<{ readonly sql: string; readonly params: readonly unknown[] }> = [];
  const db = drizzle(client, {
    logger: {
      logQuery(query, params) {
        loggedQueries.push({ sql: query, params: [...params] });
      },
    },
  });

  await db.insert(pgSuppliers).values([
    {
      id: 1,
      tenantId: "tenant_acme",
      name: "Acme Audio Labs",
      tier: "gold",
      secretKickbackPct: 0.14,
    },
    {
      id: 2,
      tenantId: "tenant_globex",
      name: "Globex Secret Supply",
      tier: "platinum",
      secretKickbackPct: 0.25,
    },
  ]);

  await db.insert(pgProducts).values([
    {
      id: 10,
      tenantId: "tenant_acme",
      name: "100% Pure_Sound\\Pro Headphones",
      category: "audio",
      priceCents: 15000,
      stock: 12,
      active: true,
      supplierId: 1,
      wholesaleCostCents: 6000,
      internalCostMargin: 0.6,
    },
    {
      id: 11,
      tenantId: "tenant_acme",
      name: "Studio Monitor Speaker",
      category: "audio",
      priceCents: 25000,
      stock: 5,
      active: true,
      supplierId: 2,
      wholesaleCostCents: 11000,
      internalCostMargin: 0.56,
    },
    {
      id: 12,
      tenantId: "tenant_acme",
      name: "O'Brien Mechanical Keyboard",
      category: "keyboards",
      priceCents: 12000,
      stock: 20,
      active: true,
      supplierId: 1,
      wholesaleCostCents: 4000,
      internalCostMargin: 0.67,
    },
    {
      id: 20,
      tenantId: "tenant_globex",
      name: "Globex Stealth Mic",
      category: "audio",
      priceCents: 9900,
      stock: 99,
      active: true,
      supplierId: 2,
      wholesaleCostCents: 3000,
      internalCostMargin: 0.7,
    },
  ]);

  await db.insert(pgReviews).values([
    {
      id: 100,
      tenantId: "tenant_acme",
      productId: 10,
      authorName: "Alice",
      rating: 5,
      comment: "Crisp sound",
      reviewerEmail: "alice@private.example",
    },
    {
      id: 101,
      tenantId: "tenant_acme",
      productId: 10,
      authorName: "Bob",
      rating: 4,
      comment: "Solid bass",
      reviewerEmail: "bob@private.example",
    },
    {
      id: 102,
      tenantId: "tenant_acme",
      productId: 10,
      authorName: "Carol",
      rating: 5,
      comment: "Great build",
      reviewerEmail: "carol@private.example",
    },
    {
      id: 103,
      tenantId: "tenant_globex",
      productId: 10,
      authorName: "Mallory CrossTenant",
      rating: 1,
      comment: "Should never leak to acme",
      reviewerEmail: "mallory@evil.example",
    },
  ]);

  loggedQueries.length = 0;

  const productsEntity = createDrizzlePgEntity({
    name: "products",
    db,
    table: pgProducts,
    schema: productSchema,
    expose: ["id", "name", "category", "priceCents", "stock", "active"],
    scope: (ctx, table) => eq(table.tenantId, ctx.tenantId),
    relations: {
      supplier: {
        table: pgSuppliers,
        localKey: "supplierId",
        targetKey: "id",
        cardinality: "one",
        lazy: true,
        expose: ["id", "name", "tier"],
        scope: (ctx, table) => eq(table.tenantId, ctx.tenantId),
      },
      reviews: {
        table: pgReviews,
        localKey: "id",
        targetKey: "productId",
        cardinality: "many",
        lazy: true,
        maxItemsPerParent: 2,
        expose: ["id", "authorName", "rating", "comment"],
        scope: (ctx, table) => eq(table.tenantId, ctx.tenantId),
      },
    },
    actions: {
      adjustStock: defineAction({
        risk: "reversible",
        params: {
          delta: z.number().int(),
          failAfterFirst: z.boolean().optional(),
        },
        authorize: ({ ctx }) => ctx.roles.includes("admin"),
        execute: async ({ rows, params, tx }) => {
          for (const row of rows) {
            const id = Number(row["id"]);
            const currentStock = Number(row["stock"]);
            await tx
              .update(pgProducts)
              .set({ stock: currentStock + params.delta })
              .where(eq(pgProducts.id, id));
            if (params.failAfterFirst === true) {
              throw new Error("Simulated Postgres transaction failure");
            }
          }
          return { updated: rows.length };
        },
      }),
      purgeProducts: defineAction({
        risk: "irreversible",
        params: { reason: z.string().min(1) },
        authorize: ({ ctx }) => ctx.roles.includes("admin"),
        summarize: ({ rows, params }) => `Purge ${rows.length} product(s): ${params.reason}`,
        execute: async ({ ids, tx }) => {
          for (const id of ids) {
            if (typeof id === "number") {
              await tx.delete(pgProducts).where(eq(pgProducts.id, id));
            }
          }
          return { purged: ids.length };
        },
      }),
    },
  });

  const store = createDrizzlePgSessionStore(db);
  const runtime = createTalvyRuntime({
    entities: [productsEntity],
    store,
  });

  return { client, db, productsEntity, store, runtime, loggedQueries };
}

describe("@talvy/drizzle PostgreSQL (real PGlite)", () => {
  it("enforces expose allowlist in SQL, omits lazy JOINs on select, computes windowed aggregates, and isolates tenants", async () => {
    const { runtime, loggedQueries } = await createPgFixture();

    const acmeRes = await runtime.query(acmeCtx, "products", {
      category: "audio",
      orderBy: "priceCents:asc",
      aggregate: "sum_priceCents",
    });

    expect(acmeRes.card.ids).toEqual([10, 11]);
    expect(acmeRes.card.total).toBe(40000);
    expect(acmeRes.sqlQueries).toBe(2);
    expect(acmeRes.card.rows).toHaveLength(2);

    const firstRow = acmeRes.card.rows[0];
    expect(firstRow).toBeDefined();
    expect("wholesaleCostCents" in (firstRow ?? {})).toBe(false);
    expect("internalCostMargin" in (firstRow ?? {})).toBe(false);
    expect("supplier" in (firstRow ?? {})).toBe(false);
    expect("reviews" in (firstRow ?? {})).toBe(false);

    const combinedSql = loggedQueries.map((q) => q.sql.toLowerCase()).join("\n");
    expect(combinedSql).not.toContain("wholesale_cost_cents");
    expect(combinedSql).not.toContain("internal_cost_margin");
    expect(combinedSql).not.toContain("secret_kickback_pct");
    expect(combinedSql).not.toContain("reviewer_email");
    expect(combinedSql).not.toContain("join");

    const avgRes = await runtime.query(acmeCtx, "products", {
      orderBy: "id:asc",
      aggregate: "avg_priceCents",
    });
    expect(avgRes.card.total).toBe(17333.33);

    const globexRes = await runtime.query(globexCtx, "products", {
      orderBy: "id:asc",
    });
    expect(globexRes.card.ids).toEqual([20]);
  });

  it("compiles Postgres native ilike with escaped %, _, \\, quotes, and SQL-injection payloads safely", async () => {
    const { runtime, loggedQueries } = await createPgFixture();

    const percentRes = await runtime.query(acmeCtx, "products", {
      name_contains: "100% pure_sound\\pro",
    });
    expect(percentRes.card.ids).toEqual([10]);
    expect(
      loggedQueries.some((q) => q.sql.toLowerCase().includes("ilike")),
    ).toBe(true);

    const wildcardProbe = await runtime.query(acmeCtx, "products", {
      name_contains: "%",
    });
    expect(wildcardProbe.card.ids).toEqual([10]);

    const underscoreProbe = await runtime.query(acmeCtx, "products", {
      name_contains: "_",
    });
    expect(underscoreProbe.card.ids).toEqual([10]);

    const quoteProbe = await runtime.query(acmeCtx, "products", {
      name_contains: "o'brien",
    });
    expect(quoteProbe.card.ids).toEqual([12]);

    const sqliProbe = await runtime.query(acmeCtx, "products", {
      name_contains: "' OR 1=1 --",
    });
    expect(sqliProbe.card.ids).toEqual([]);
  });

  it("hydrates lazy 1:1 and 1:N relations via batched expand() with per-relation tenant scope and zero column leakage", async () => {
    const { runtime, loggedQueries } = await createPgFixture();

    const sel = await runtime.query(acmeCtx, "products", {
      orderBy: "id:asc",
    });
    expect(sel.card.ids).toEqual([10, 11, 12]);

    loggedQueries.length = 0;

    const expanded = await runtime.expand(acmeCtx, "products", {
      ids: [10, 11],
      relations: ["supplier", "reviews"],
    });

    // 1 FK lookup query + 1 batched suppliers query + 1 batched reviews query = 3 queries (no N+1)
    expect(expanded.sqlQueries).toBe(3);

    const p10 = expanded.items.find((item) => item.id === 10)?.data;
    const p11 = expanded.items.find((item) => item.id === 11)?.data;
    expect(p10?.["supplier"]).toEqual({
      id: 1,
      name: "Acme Audio Labs",
      tier: "gold",
    });
    // Product 11 points to supplier 2 (tenant_globex), which per-relation scope MUST filter out.
    expect(p11?.["supplier"]).toBeNull();

    // Product 10 has 3 acme reviews + 1 globex review; maxItemsPerParent=2 and tenant scope keeps only 2 acme reviews.
    const reviews = p10?.["reviews"];
    expect(Array.isArray(reviews)).toBe(true);
    expect(reviews).toEqual([
      { id: 100, authorName: "Alice", rating: 5, comment: "Crisp sound" },
      { id: 101, authorName: "Bob", rating: 4, comment: "Solid bass" },
    ]);

    const expandSql = loggedQueries.map((q) => q.sql.toLowerCase()).join("\n");
    expect(expandSql).not.toContain("secret_kickback_pct");
    expect(expandSql).not.toContain("reviewer_email");
  });

  it("rolls back real Postgres transactions on action error and supports auto-detected drizzleEntity/createDrizzleSessionStore", async () => {
    const { db, runtime } = await createPgFixture();

    await expect(
      runtime.executeAction(
        acmeCtx,
        "products",
        "adjustStock",
        {
          ids: [10, 11],
          params: { delta: 5, failAfterFirst: true },
        },
        { actor: "human" },
      ),
    ).rejects.toThrow("Simulated Postgres transaction failure");

    const afterRollback = await runtime.query(acmeCtx, "products", {
      id: 10,
    });
    expect(afterRollback.card.rows[0]?.["stock"]).toBe(12);

    // Also verify auto-detected drizzleEntity / createDrizzleEntity + createDrizzleSessionStore on PG
    const autoEntity = createDrizzleEntity({
      name: "products_auto",
      dialect: "postgresql",
      db,
      table: pgProducts,
      schema: productSchema,
      expose: ["id", "name"],
      scope: (ctx, t) => eq(t.tenantId, ctx.tenantId),
    });
    const autoStore = createDrizzleSessionStore(db);
    const autoRuntime = createTalvyRuntime({
      entities: [autoEntity],
      store: autoStore,
    });
    const autoRes = await autoRuntime.query(acmeCtx, "products_auto", {
      orderBy: "id:asc",
    });
    expect(autoRes.card.ids).toEqual([10, 11, 12]);

    const directEntity = drizzleEntity({
      name: "products_direct",
      db,
      table: pgProducts,
      schema: productSchema,
      expose: ["id"],
    });
    expect(directEntity.name).toBe("products_direct");
    expect(TALVY_PG_SESSION_STORE_DDL.length).toBeGreaterThanOrEqual(5);
  });

  it("enforces atomic single-use and concurrent Promise.all confirmation consumption in Postgres session store", async () => {
    const { runtime, store } = await createPgFixture();

    const staged = await runtime.executeAction(
      acmeCtx,
      "products",
      "purgeProducts",
      {
        ids: [12],
        params: { reason: "discontinued" },
      },
      { actor: "agent" },
    );
    expect(staged.status).toBe("awaiting_human_confirmation");
    if (staged.status !== "awaiting_human_confirmation") {
      throw new Error("Expected confirmation staging");
    }

    const confirmationId = staged.confirmation.confirmationId;

    // Concurrent race against real Postgres UPDATE ... RETURNING
    const [r1, r2, r3] = await Promise.all([
      store.consumeConfirmation(acmeCtx, confirmationId),
      store.consumeConfirmation(acmeCtx, confirmationId),
      store.consumeConfirmation(acmeCtx, confirmationId),
    ]);

    const winners = [r1, r2, r3].filter((r) => r.ok);
    const losers = [r1, r2, r3].filter((r) => !r.ok);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(2);
    for (const loser of losers) {
      if (!loser.ok) {
        expect(loser.reason).toBe("already_consumed");
      }
    }

    // Replaying confirmAction after consumption fails cleanly with CONFIRMATION_USED
    try {
      await runtime.confirmAction(acmeCtx, confirmationId);
      expect.unreachable("Expected already-consumed confirmation to fail");
    } catch (error) {
      expect(isTalvyError(error)).toBe(true);
      if (isTalvyError(error)) {
        expect(error.code).toBe("CONFIRMATION_CONSUMED");
      }
    }

    // Fresh confirmation executes and removes product 12
    const staged2 = await runtime.executeAction(
      acmeCtx,
      "products",
      "purgeProducts",
      {
        ids: [12],
        params: { reason: "confirmed cleanup" },
      },
      { actor: "agent" },
    );
    expect(staged2.status).toBe("awaiting_human_confirmation");
    if (staged2.status !== "awaiting_human_confirmation") {
      throw new Error("Expected confirmation staging");
    }

    const executed = await runtime.confirmAction(
      acmeCtx,
      staged2.confirmation.confirmationId,
    );
    expect(executed.status).toBe("executed");

    const remaining = await runtime.query(acmeCtx, "products", {
      orderBy: "id:asc",
    });
    expect(remaining.card.ids).toEqual([10, 11]);
  });

  it("supports custom PostgreSQL schemas for session tables, DDL, and store operations", async () => {
    for (const bad of ["", "   ", " app_private", "app_private ", "bad\u0000name", "bad\nname"]) {
      expect(() => buildTalvyPgSessionStoreDdl({ schema: bad })).toThrow();
      expect(() => createTalvyPgSessionTables({ schema: bad })).toThrow();
    }

    const appPrivate = pgSchema("app_private");
    const ddlFromObj = buildTalvyPgSessionStoreDdl({ schema: appPrivate });
    const ddlFromStr = buildTalvyPgSessionStoreDdl({ schema: "app_private" });
    expect(ddlFromObj).toEqual(ddlFromStr);
    expect(ddlFromObj[0]).toBe('CREATE SCHEMA IF NOT EXISTS "app_private"');
    expect(ddlFromObj[1]).toContain('CREATE TABLE IF NOT EXISTS "app_private"."talvy_sessions"');

    const client = new PGlite();
    openClients.push(client);
    await ensureTalvyPgSessionStoreSchema(client, { schema: appPrivate });

    const tableSchemas = await client.query<{ table_schema: string; table_name: string }>(
      `SELECT table_schema, table_name FROM information_schema.tables
       WHERE table_name LIKE 'talvy_%' ORDER BY table_name`,
    );
    expect(tableSchemas.rows).toHaveLength(6);
    expect(new Set(tableSchemas.rows.map((row) => row.table_schema))).toEqual(
      new Set(["app_private"]),
    );

    const db = drizzle(client);
    let currentTime = 1_700_000_000_000;
    const tables = createTalvyPgSessionTables({ schema: appPrivate });
    const storeBySchema = createDrizzlePgSessionStore(db, {
      schema: appPrivate,
      now: () => currentTime,
    });
    const storeByTables = createDrizzlePgSessionStore(db, {
      tables,
      now: () => currentTime,
    });
    const storeByAuto = createDrizzleSessionStore(db, {
      schema: "app_private",
      now: () => currentTime,
    });

    const session = await storeBySchema.getOrCreateSession(acmeCtx);
    expect(session.currentTurn).toBe(0);
    const updated = await storeByTables.updateSession(acmeCtx, { currentTurn: 2 });
    expect(updated.currentTurn).toBe(2);

    const savedRef = await storeByAuto.saveRef(acmeCtx, {
      entity: "products",
      ids: [10, 11],
      query: { category: "audio" },
      createdTurn: 2,
      ttlMs: 60_000,
    });
    const loadedRef = await storeBySchema.getRef(acmeCtx, savedRef.refId);
    expect(loadedRef?.ids).toEqual([10, 11]);
    await storeByTables.invalidateRefs(acmeCtx, "products");
    expect((await storeByAuto.getRef(acmeCtx, savedRef.refId))?.stale).toBe(true);

    await storeBySchema.appendLedgerEntry(acmeCtx, {
      epoch: 0,
      turn: 2,
      kind: "selection",
      payload: {
        turn: 2,
        entity: "products",
        refId: savedRef.refId,
        filters: { category: "audio" },
        ids: [10, 11],
        count: 2,
        total: 2,
        aggregate: "count",
      },
    });
    expect(await storeByTables.listLedgerEntries(acmeCtx, { epoch: 0 })).toHaveLength(1);

    await storeBySchema.appendUiEvent(acmeCtx, {
      entity: "products",
      eventType: "query",
      summary: { count: 2 },
    });
    expect(await storeByTables.consumePendingUiEvents(acmeCtx, 2)).toHaveLength(1);
    expect(await storeByAuto.listRecentUiEvents(acmeCtx, 5)).toHaveLength(1);

    await storeBySchema.setUiState(acmeCtx, "selectedTab", "orders");
    expect(await storeByTables.getUiState(acmeCtx)).toEqual({ selectedTab: "orders" });
    await storeByAuto.deleteUiState(acmeCtx, "selectedTab");
    expect(await storeBySchema.getUiState(acmeCtx)).toEqual({});

    const conf = await storeBySchema.createConfirmation(acmeCtx, {
      entity: "products",
      action: "purgeProducts",
      ids: [10],
      params: { reason: "cleanup" },
      payloadHash: "hash_1",
      summary: "Purge product 10",
      ttlMs: 30_000,
    });
    expect((await storeByTables.getConfirmation(acmeCtx, conf.confirmationId))?.status).toBe("pending");
    const [winA, winB] = await Promise.all([
      storeBySchema.consumeConfirmation(acmeCtx, conf.confirmationId),
      storeByAuto.consumeConfirmation(acmeCtx, conf.confirmationId),
    ]);
    expect([winA, winB].filter((r) => r.ok)).toHaveLength(1);

    currentTime += 120_000;
    await storeBySchema.pruneExpired({ olderThanMs: 60_000 });
    expect(await storeByTables.getConfirmation(acmeCtx, conf.confirmationId)).toBeNull();

    // Quoted schema names with hyphens work cleanly in real Postgres DDL & queries.
    const hyphenSchema = "app-private";
    await ensureTalvyPgSessionStoreSchema(client, { schema: hyphenSchema });
    const hyphenStore = createDrizzlePgSessionStore(db, { schema: hyphenSchema });
    const hyphenSession = await hyphenStore.getOrCreateSession(globexCtx);
    expect(hyphenSession.sessionId).toBe(globexCtx.sessionId);
  });
});
