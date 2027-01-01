import { PGlite } from "@electric-sql/pglite";
import { createClient, type InValue } from "@libsql/client";
import { eq, sql } from "drizzle-orm";
import { drizzle as drizzleLibsql } from "drizzle-orm/libsql";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { int, mysqlTable, varchar } from "drizzle-orm/mysql-core";
import { integer as pgInteger, pgTable, text as pgText } from "drizzle-orm/pg-core";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { type AnyCompiledEntity, type TalvyContext } from "@talvy/core";
import { drizzleEntity } from "../src/index.js";
import { createDrizzleMysqlEntity } from "../src/mysql.js";
import { createDrizzlePgEntity } from "../src/pg.js";
import { createMockMysqlDb } from "./helpers/mock-mysql.js";

const acme: TalvyContext = {
  tenantId: "acme",
  userId: "alice",
  sessionId: "s1",
  roles: ["buyer"],
};

const DDL = [
  "CREATE TABLE suppliers (id INTEGER PRIMARY KEY, tenant_id VARCHAR(32) NOT NULL, name VARCHAR(64) NOT NULL, country VARCHAR(64) NOT NULL)",
  "CREATE TABLE products (id INTEGER PRIMARY KEY, tenant_id VARCHAR(32) NOT NULL, name VARCHAR(64) NOT NULL, category VARCHAR(32) NOT NULL, price_cents INTEGER NOT NULL, stock INTEGER NOT NULL, supplier_id INTEGER NOT NULL)",
  "CREATE TABLE reviews (id INTEGER PRIMARY KEY, tenant_id VARCHAR(32) NOT NULL, product_id INTEGER NOT NULL, author_name VARCHAR(64) NOT NULL, rating INTEGER NOT NULL, comment VARCHAR(128) NOT NULL)",
];

const SEED = [
  "INSERT INTO suppliers (id, tenant_id, name, country) VALUES (1, 'acme', 'Nordlys', 'Norway'), (2, 'acme', 'Meridian', 'Switzerland')",
  "INSERT INTO products (id, tenant_id, name, category, price_cents, stock, supplier_id) VALUES (1, 'acme', 'Aria Speaker', 'audio', 5895, 10, 1), (2, 'acme', 'Drift Speaker', 'audio', 4900, 0, 1), (3, 'acme', 'Ember Keyboard', 'keyboards', 10050, 5, 2), (4, 'globex', 'Secret Unit', 'audio', 1000, 99, 1)",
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

const computedConfig = {
  priceUsd: {
    schema: z.number(),
    from: ["priceCents"],
    compute: (row: Readonly<Record<string, unknown>>) => Number(row["priceCents"]) / 100,
    mapFilter: {
      column: "priceCents",
      toSourceValue: (usd: unknown) => Math.round(Number(usd) * 100),
      fromAggregate: (cents: number) => Math.round(cents) / 100,
    },
  },
} as const;

async function openSqliteFixture() {
  const suppliers = sqliteTable("suppliers", {
    id: integer("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    name: text("name").notNull(),
    country: text("country").notNull(),
  });
  const products = sqliteTable("products", {
    id: integer("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    name: text("name").notNull(),
    category: text("category").notNull(),
    priceCents: integer("price_cents").notNull(),
    stock: integer("stock").notNull(),
    supplierId: integer("supplier_id").notNull(),
  });
  const reviews = sqliteTable("reviews", {
    id: integer("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    productId: integer("product_id").notNull(),
    authorName: text("author_name").notNull(),
    rating: integer("rating").notNull(),
    comment: text("comment").notNull(),
  });

  const client = createClient({ url: ":memory:" });
  await client.executeMultiple([...DDL, ...SEED].join(";\n"));
  const log: string[] = [];
  const db = drizzleLibsql(client, { logger: { logQuery: (q) => void log.push(q) } });
  const entity: AnyCompiledEntity<TalvyContext> = drizzleEntity({
    name: "products",
    db,
    table: products,
    schema: productSchema,
    expose: ["id", "name", "category", "stock"],
    computed: computedConfig,
    scope: (ctx, t) => eq(t.tenantId, ctx.tenantId),
    relations: {
      supplier: {
        table: suppliers,
        localKey: "supplierId",
        join: "inner",
        expose: ["id", "name", "country"],
        scope: (ctx, t) => eq(t.tenantId, ctx.tenantId),
      },
      reviews: {
        table: reviews,
        localKey: "id",
        targetKey: "productId",
        cardinality: "many",
        lazy: true,
        expose: ["id", "authorName", "rating", "comment"],
        scope: (ctx, t) => eq(t.tenantId, ctx.tenantId),
      },
    },
  });
  return { entity, log, close: () => client.close() };
}

async function openPgFixture() {
  const suppliers = pgTable("suppliers", {
    id: pgInteger("id").primaryKey(),
    tenantId: pgText("tenant_id").notNull(),
    name: pgText("name").notNull(),
    country: pgText("country").notNull(),
  });
  const products = pgTable("products", {
    id: pgInteger("id").primaryKey(),
    tenantId: pgText("tenant_id").notNull(),
    name: pgText("name").notNull(),
    category: pgText("category").notNull(),
    priceCents: pgInteger("price_cents").notNull(),
    stock: pgInteger("stock").notNull(),
    supplierId: pgInteger("supplier_id").notNull(),
  });
  const reviews = pgTable("reviews", {
    id: pgInteger("id").primaryKey(),
    tenantId: pgText("tenant_id").notNull(),
    productId: pgInteger("product_id").notNull(),
    authorName: pgText("author_name").notNull(),
    rating: pgInteger("rating").notNull(),
    comment: pgText("comment").notNull(),
  });

  const client = new PGlite();
  await client.exec([...DDL, ...SEED].join(";\n"));
  const log: string[] = [];
  const db = drizzlePglite(client, { logger: { logQuery: (q) => void log.push(q) } });
  const entity: AnyCompiledEntity<TalvyContext> = createDrizzlePgEntity({
    name: "products",
    db,
    table: products,
    schema: productSchema,
    expose: ["id", "name", "category", "stock"],
    computed: computedConfig,
    scope: (ctx, t) => eq(t.tenantId, ctx.tenantId),
    relations: {
      supplier: {
        table: suppliers,
        localKey: "supplierId",
        join: "inner",
        expose: ["id", "name", "country"],
        scope: (ctx, t) => eq(t.tenantId, ctx.tenantId),
      },
      reviews: {
        table: reviews,
        localKey: "id",
        targetKey: "productId",
        cardinality: "many",
        lazy: true,
        expose: ["id", "authorName", "rating", "comment"],
        scope: (ctx, t) => eq(t.tenantId, ctx.tenantId),
      },
    },
  });
  return { entity, log, close: () => client.close() };
}

async function openMysqlFixture() {
  const suppliers = mysqlTable("suppliers", {
    id: int("id").primaryKey(),
    tenantId: varchar("tenant_id", { length: 32 }).notNull(),
    name: varchar("name", { length: 64 }).notNull(),
    country: varchar("country", { length: 64 }).notNull(),
  });
  const products = mysqlTable("products", {
    id: int("id").primaryKey(),
    tenantId: varchar("tenant_id", { length: 32 }).notNull(),
    name: varchar("name", { length: 64 }).notNull(),
    category: varchar("category", { length: 32 }).notNull(),
    priceCents: int("price_cents").notNull(),
    stock: int("stock").notNull(),
    supplierId: int("supplier_id").notNull(),
  });
  const reviews = mysqlTable("reviews", {
    id: int("id").primaryKey(),
    tenantId: varchar("tenant_id", { length: 32 }).notNull(),
    productId: int("product_id").notNull(),
    authorName: varchar("author_name", { length: 64 }).notNull(),
    rating: int("rating").notNull(),
    comment: varchar("comment", { length: 128 }).notNull(),
  });

  const client = createClient({ url: ":memory:" });
  await client.executeMultiple([...DDL, ...SEED].join(";\n"));
  const log: string[] = [];
  const { db } = createMockMysqlDb(async (query, fields) => {
    log.push(query.sql);
    const result = await client.execute({ sql: query.sql, args: query.params as InValue[] });
    if (fields === undefined) {
      return [{ affectedRows: result.rowsAffected }];
    }
    return result.rows.map((row) =>
      Object.fromEntries(fields.map((field, index) => [field.path.join("."), row[index]])),
    );
  });

  const entity: AnyCompiledEntity<TalvyContext> = createDrizzleMysqlEntity({
    name: "products",
    db,
    table: products,
    schema: productSchema,
    expose: ["id", "name", "category", "stock"],
    computed: computedConfig,
    scope: (ctx, t) => sql`${t.tenantId} = ${ctx.tenantId}`,
    relations: {
      supplier: {
        table: suppliers,
        localKey: "supplierId",
        join: "inner",
        expose: ["id", "name", "country"],
        scope: (ctx, t) => sql`${t.tenantId} = ${ctx.tenantId}`,
      },
      reviews: {
        table: reviews,
        localKey: "id",
        targetKey: "productId",
        cardinality: "many",
        lazy: true,
        expose: ["id", "authorName", "rating", "comment"],
        scope: (ctx, t) => sql`${t.tenantId} = ${ctx.tenantId}`,
      },
    },
  });
  return { entity, log, close: () => client.close() };
}

describe.each([
  { dialect: "sqlite", open: openSqliteFixture },
  { dialect: "postgresql", open: openPgFixture },
  { dialect: "mysql", open: openMysqlFixture },
])("Drizzle $dialect projection, computed pushdown, and operators", ({ open }) => {
  let fixture: Awaited<ReturnType<typeof openSqliteFixture>>;

  beforeAll(async () => {
    fixture = await open();
  });
  beforeEach(() => {
    fixture.log.length = 0;
  });
  afterAll(async () => {
    await fixture.close();
  });

  it("pushes column projection into SQL and skips unrequested eager JOINs", async () => {
    const parsed = fixture.entity.parseFilter({
      where: { category: "audio", stock: { gt: 0 }, priceUsd: { lt: 100 } },
      fields: ["name", "priceUsd"],
      orderBy: "priceUsd:asc",
      limit: 5,
    });
    const result = await fixture.entity.adapter.select({
      ctx: acme,
      filters: parsed.filters,
      ...(parsed.conditions !== undefined ? { conditions: parsed.conditions } : {}),
      ...(parsed.fields !== undefined ? { fields: parsed.fields } : {}),
      orderBy: parsed.orderBy,
      limit: parsed.limit,
      offset: parsed.offset,
      aggregate: parsed.aggregate,
    });

    expect(result.ids).toEqual([1]);
    expect(result.rows).toEqual([{ name: "Aria Speaker", priceUsd: 58.95 }]);
    expect(fixture.log).toHaveLength(1);
    const selectSql = fixture.log[0] ?? "";
    expect(selectSql).not.toMatch(/join/i);
    expect(selectSql).not.toMatch(/__b_category|__b_stock/);
    expect(selectSql).toMatch(/price_cents/);
  });

  it("joins and selects only requested relation columns when dot-paths are projected", async () => {
    const parsed = fixture.entity.parseFilter({
      where: { name: { in: ["Aria Speaker", "Ember Keyboard"] } },
      fields: ["name", "supplier.name"],
      orderBy: "priceUsd:desc",
    });
    const result = await fixture.entity.adapter.select({
      ctx: acme,
      filters: parsed.filters,
      ...(parsed.conditions !== undefined ? { conditions: parsed.conditions } : {}),
      ...(parsed.fields !== undefined ? { fields: parsed.fields } : {}),
      orderBy: parsed.orderBy,
      limit: parsed.limit,
      offset: parsed.offset,
      aggregate: parsed.aggregate,
    });

    expect(result.ids).toEqual([3, 1]);
    expect(result.rows).toEqual([
      { name: "Ember Keyboard", supplier: { name: "Meridian" } },
      { name: "Aria Speaker", supplier: { name: "Nordlys" } },
    ]);
    const selectSql = fixture.log[0] ?? "";
    expect(selectSql).toMatch(/join/i);
    expect(selectSql).not.toMatch(/__r_supplier__country/);
  });

  it("handles empty in:[] safely and maps SQL aggregates for computed fields", async () => {
    const emptyQuery = fixture.entity.parseFilter({
      where: { id: { in: [] } },
      fields: ["name"],
    });
    const emptyResult = await fixture.entity.adapter.select({
      ctx: acme,
      filters: emptyQuery.filters,
      ...(emptyQuery.conditions !== undefined ? { conditions: emptyQuery.conditions } : {}),
      ...(emptyQuery.fields !== undefined ? { fields: emptyQuery.fields } : {}),
      orderBy: emptyQuery.orderBy,
      limit: emptyQuery.limit,
      offset: emptyQuery.offset,
      aggregate: emptyQuery.aggregate,
    });
    expect(emptyResult.rows).toEqual([]);
    expect(emptyResult.ids).toEqual([]);

    const sumQuery = fixture.entity.parseFilter({
      where: { stock: { gt: 0 } },
      fields: ["name", "priceUsd"],
      aggregate: "sum_priceUsd",
    });
    const sumResult = await fixture.entity.adapter.select({
      ctx: acme,
      filters: sumQuery.filters,
      ...(sumQuery.conditions !== undefined ? { conditions: sumQuery.conditions } : {}),
      ...(sumQuery.fields !== undefined ? { fields: sumQuery.fields } : {}),
      orderBy: sumQuery.orderBy,
      limit: sumQuery.limit,
      offset: sumQuery.offset,
      aggregate: sumQuery.aggregate,
    });
    expect(sumResult.total).toBe(159.45);
  });

  it("projects requested relationFields during expand and keeps loadByIds full with computed fields", async () => {
    const expanded = await fixture.entity.adapter.expand?.({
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
    const expandSql = fixture.log[0] ?? "";
    expect(expandSql).not.toMatch(/comment/i);

    const loaded = await fixture.entity.adapter.loadByIds({ ctx: acme, ids: [1] });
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

  it("translates null and isNull filters to SQL IS NULL / IS NOT NULL on SQLite", async () => {
    const client = createClient({ url: ":memory:" });
    try {
      await client.execute(
        "CREATE TABLE tickets (id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, title TEXT NOT NULL, assignee_name TEXT)",
      );
      await client.execute(
        "INSERT INTO tickets (id, tenant_id, title, assignee_name) VALUES (1, 'acme', 'Unassigned 502', NULL), (2, 'acme', 'Assigned sync', 'Nora'), (3, 'globex', 'Other tenant', NULL)",
      );
      const tickets = sqliteTable("tickets", {
        id: integer("id").primaryKey(),
        tenantId: text("tenant_id").notNull(),
        title: text("title").notNull(),
        assigneeName: text("assignee_name"),
      });
      const db = drizzleLibsql(client, { schema: { tickets } });
      const entity = drizzleEntity({
        name: "tickets",
        db,
        table: tickets,
        schema: z.object({
          id: z.number().int(),
          title: z.string(),
          assigneeName: z.string().nullable(),
        }),
        expose: ["id", "title", "assigneeName"],
        scope: (ctx, table) => eq(table.tenantId, ctx.tenantId),
      });

      const qNull = entity.parseFilter({ where: { assigneeName: null }, fields: ["id", "title"] });
      const resNull = await entity.adapter.select({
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

      const qNotNull = entity.parseFilter({
        where: { assigneeName: { isNull: false } },
        fields: ["id", "assigneeName"],
      });
      const resNotNull = await entity.adapter.select({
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
    } finally {
      client.close();
    }
  });

  it("rejects grouped aggregates on computed fields without fromAggregate instead of returning raw column values", async () => {
    const client = createClient({ url: ":memory:" });
    try {
      await client.execute(
        "CREATE TABLE items (id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, category TEXT NOT NULL, price_cents INTEGER NOT NULL)",
      );
      await client.execute(
        "INSERT INTO items (id, tenant_id, category, price_cents) VALUES (1, 'acme', 'audio', 5895), (2, 'acme', 'audio', 4900)",
      );
      const items = sqliteTable("items", {
        id: integer("id").primaryKey(),
        tenantId: text("tenant_id").notNull(),
        category: text("category").notNull(),
        priceCents: integer("price_cents").notNull(),
      });
      const db = drizzleLibsql(client, { schema: { items } });
      const entity = drizzleEntity({
        name: "items",
        db,
        table: items,
        schema: z.object({ id: z.number().int(), category: z.string() }),
        expose: ["id", "category"],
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
        scope: (ctx, table) => eq(table.tenantId, ctx.tenantId),
      });

      const base = entity.parseFilter({ groupBy: ["category"] });
      await expect(
        entity.adapter.select({
          ctx: acme,
          filters: base.filters,
          ...(base.groupBy !== undefined ? { groupBy: base.groupBy } : {}),
          orderBy: base.orderBy,
          limit: base.limit,
          offset: base.offset,
          aggregate: { kind: "sum", field: "priceUsd" },
        }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    } finally {
      client.close();
    }
  });
});

describe("Drizzle aggregate rounding, bigint parsing, and tx executor regressions", () => {
  it("passes unrounded raw avg to computed.mapFilter.fromAggregate consistently with Prisma (windowed and grouped)", async () => {
    const client = createClient({ url: ":memory:" });
    try {
      await client.execute(
        "CREATE TABLE routes (id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, region TEXT NOT NULL, km REAL NOT NULL)",
      );
      await client.execute(
        "INSERT INTO routes (id, tenant_id, region, km) VALUES (1, 'acme', 'north', 0.004), (2, 'acme', 'north', 0.004), (3, 'acme', 'north', 0.004)",
      );
      const routes = sqliteTable("routes", {
        id: integer("id").primaryKey(),
        tenantId: text("tenant_id").notNull(),
        region: text("region").notNull(),
        km: integer("km").notNull(),
      });
      const db = drizzleLibsql(client);
      const entity = drizzleEntity({
        name: "routes",
        db,
        table: routes,
        schema: z.object({ id: z.number().int(), region: z.string() }),
        expose: ["id", "region"],
        computed: {
          meters: {
            schema: z.number(),
            from: ["km"],
            compute: (row) => Number(row["km"]) * 1000,
            mapFilter: {
              column: "km",
              toSourceValue: (m) => Number(m) / 1000,
              fromAggregate: (km) => Math.round(km * 1000 * 100) / 100,
            },
          },
        },
        scope: (ctx, t) => eq(t.tenantId, ctx.tenantId),
      });

      const windowed = await entity.adapter.select({
        ctx: acme,
        filters: {},
        orderBy: { field: "id", direction: "asc" },
        limit: 10,
        offset: 0,
        aggregate: { kind: "avg", field: "meters" },
      });
      expect(windowed.total).toBe(4);

      const grouped = await entity.adapter.select({
        ctx: acme,
        filters: {},
        groupBy: ["region"],
        orderBy: { field: "region", direction: "asc" },
        limit: 10,
        offset: 0,
        aggregate: { kind: "avg", field: "meters" },
      });
      expect(grouped.rows).toEqual([{ region: "north", count: 3, avg_meters: 4 }]);
    } finally {
      client.close();
    }
  });

  it("handles bigint aggregate values returned by SQL drivers without collapsing them to null", async () => {
    const items = mysqlTable("items", {
      id: int("id").primaryKey(),
      tenantId: varchar("tenant_id", { length: 32 }).notNull(),
      stock: int("stock").notNull(),
    });
    const { db } = createMockMysqlDb(async (query, fields) => {
      if (query.sql.toLowerCase().includes("sum(")) {
        return [{ agg: 1234n }];
      }
      if (fields === undefined) {
        return [{ affectedRows: 0 }];
      }
      return [{ __pk: 1, __b_id: 1, __b_stock: 1234 }];
    });

    const entity = createDrizzleMysqlEntity({
      name: "items",
      db,
      table: items,
      schema: z.object({ id: z.number().int(), stock: z.number().int() }),
      expose: ["id", "stock"],
      scope: (ctx, t) => sql`${t.tenantId} = ${ctx.tenantId}`,
    });

    const res = await entity.adapter.select({
      ctx: acme,
      filters: {},
      orderBy: { field: "id", direction: "asc" },
      limit: 10,
      offset: 0,
      aggregate: { kind: "sum", field: "stock" },
    });
    expect(res.total).toBe(1234);
  });

  it("runs selectWindowAggregate on the active transaction executor instead of the outer db", async () => {
    const client = new PGlite();
    try {
      await client.exec(
        "CREATE TABLE ledgers (id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, amount INTEGER NOT NULL)",
      );
      await client.exec("INSERT INTO ledgers (id, tenant_id, amount) VALUES (1, 'acme', 100)");
      const ledgers = pgTable("ledgers", {
        id: pgInteger("id").primaryKey(),
        tenantId: pgText("tenant_id").notNull(),
        amount: pgInteger("amount").notNull(),
      });
      const db = drizzlePglite(client);
      const entity = createDrizzlePgEntity({
        name: "ledgers",
        db,
        table: ledgers,
        schema: z.object({ id: z.number().int(), amount: z.number().int() }),
        expose: ["id", "amount"],
        scope: (ctx, t) => eq(t.tenantId, ctx.tenantId),
      });

      const txTotal = await entity.adapter.transaction(async (tx) => {
        await tx.insert(ledgers).values({ id: 2, tenantId: "acme", amount: 250 });
        const result = await entity.adapter.select({
          ctx: acme,
          filters: {},
          orderBy: { field: "id", direction: "asc" },
          limit: 10,
          offset: 0,
          aggregate: { kind: "sum", field: "amount" },
          tx,
        });
        return result.total;
      });
      expect(txTotal).toBe(350);
    } finally {
      await client.close();
    }
  });
});
