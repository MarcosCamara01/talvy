import { eq, type Query, type SQLWrapper } from "drizzle-orm";
import {
  MySqlDatabase,
  MySqlDialect,
  MySqlPreparedQuery,
  MySqlSession,
  MySqlTransaction,
  boolean,
  double,
  int,
  mysqlTable,
  varchar,
  type MySqlPreparedQueryConfig,
  type MySqlQueryResultHKT,
  type PreparedQueryHKTBase,
  type SelectedFieldsOrdered,
} from "drizzle-orm/mysql-core";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createTalvyRuntime, type TalvyContext } from "@talvy/core";
import { createDrizzleEntity, createDrizzleSessionStore } from "../src/index.js";
import {
  TALVY_MYSQL_SESSION_STORE_DDL,
  createDrizzleMysqlEntity,
  createDrizzleMysqlSessionStore,
  ensureTalvyMysqlSessionStoreSchema,
} from "../src/mysql.js";

const mysqlSuppliers = mysqlTable("suppliers", {
  id: int("id").primaryKey(),
  tenantId: varchar("tenant_id", { length: 64 }).notNull(),
  name: varchar("name", { length: 191 }).notNull(),
  secretKickbackPct: double("secret_kickback_pct").notNull(),
});

const mysqlProducts = mysqlTable("products", {
  id: int("id").primaryKey(),
  tenantId: varchar("tenant_id", { length: 64 }).notNull(),
  name: varchar("name", { length: 191 }).notNull(),
  priceCents: int("price_cents").notNull(),
  active: boolean("active").notNull(),
  supplierId: int("supplier_id"),
  wholesaleCostCents: int("wholesale_cost_cents").notNull(),
});

const mysqlReviews = mysqlTable("reviews", {
  id: int("id").primaryKey(),
  tenantId: varchar("tenant_id", { length: 64 }).notNull(),
  productId: int("product_id").notNull(),
  authorName: varchar("author_name", { length: 120 }).notNull(),
  rating: int("rating").notNull(),
  reviewerEmail: varchar("reviewer_email", { length: 191 }).notNull(),
});

const supplierSchema = z.object({
  id: z.number().int(),
  tenantId: z.string(),
  name: z.string(),
  secretKickbackPct: z.number(),
});

const reviewSchema = z.object({
  id: z.number().int(),
  tenantId: z.string(),
  productId: z.number().int(),
  authorName: z.string(),
  rating: z.number().int(),
  reviewerEmail: z.string(),
});

const productSchema = z.object({
  id: z.number().int(),
  tenantId: z.string(),
  name: z.string(),
  priceCents: z.number().int(),
  active: z.boolean(),
  supplierId: z.number().int().nullable(),
  wholesaleCostCents: z.number().int(),
  supplier: supplierSchema.nullable(),
  reviews: z.array(reviewSchema),
});

interface RecordedQuery {
  readonly sql: string;
  readonly params: readonly unknown[];
}

type MockQueryResponder = (query: Query, fields: SelectedFieldsOrdered | undefined) => unknown;

class MockMysqlPreparedQuery<
  T extends MySqlPreparedQueryConfig,
> extends MySqlPreparedQuery<T> {
  private readonly queryObj: Query;
  private readonly fields: SelectedFieldsOrdered | undefined;
  private readonly onExecute: (
    query: Query,
    fields: SelectedFieldsOrdered | undefined,
  ) => unknown;

  constructor(
    query: Query,
    fields: SelectedFieldsOrdered | undefined,
    onExecute: (query: Query, fields: SelectedFieldsOrdered | undefined) => unknown,
  ) {
    super(undefined, undefined, undefined);
    this.queryObj = query;
    this.fields = fields;
    this.onExecute = onExecute;
  }

  async execute(): Promise<T["execute"]> {
    return this.onExecute(this.queryObj, this.fields) as T["execute"];
  }

  async *iterator(): AsyncGenerator<T["iterator"]> {
    return;
  }
}

class MockMysqlTransaction extends MySqlTransaction<
  MySqlQueryResultHKT,
  PreparedQueryHKTBase
> {
  async transaction<T>(
    txFn: (
      tx: MySqlTransaction<MySqlQueryResultHKT, PreparedQueryHKTBase>,
    ) => Promise<T>,
  ): Promise<T> {
    return txFn(this);
  }
}

class MockMysqlSession extends MySqlSession<MySqlQueryResultHKT, PreparedQueryHKTBase> {
  private readonly recorded: RecordedQuery[];
  private readonly responder: MockQueryResponder;

  constructor(
    dialect: MySqlDialect,
    recorded: RecordedQuery[],
    responder: MockQueryResponder,
  ) {
    super(dialect);
    this.recorded = recorded;
    this.responder = responder;
  }

  prepareQuery<T extends MySqlPreparedQueryConfig>(
    query: Query,
    fields: SelectedFieldsOrdered | undefined,
  ) {
    return new MockMysqlPreparedQuery<T>(query, fields, (q, f) => {
      this.recorded.push({ sql: q.sql, params: [...q.params] });
      return this.responder(q, f);
    }) as never;
  }

  async all<T = unknown>(): Promise<T[]> {
    return [];
  }

  async transaction<T>(
    transaction: (
      tx: MySqlTransaction<MySqlQueryResultHKT, PreparedQueryHKTBase>,
    ) => Promise<T>,
  ): Promise<T> {
    const tx = new MockMysqlTransaction(this.dialect, this, undefined, 0, "default");
    return transaction(tx);
  }
}

function createMockMysqlDb(responder: MockQueryResponder) {
  const dialect = new MySqlDialect();
  const recorded: RecordedQuery[] = [];
  const session = new MockMysqlSession(dialect, recorded, responder);
  const db = new MySqlDatabase(dialect, session, undefined, "default");
  return { db, recorded, dialect };
}

const ctxAcme: TalvyContext = {
  tenantId: "tenant_acme",
  userId: "user_alice",
  sessionId: "sess_mysql_1",
  roles: ["admin"],
};

describe("@talvy/drizzle MySQL dialect compilation and execution", () => {
  it("compiles expose-only SELECT, escapes contains with MySQL escape, omits lazy JOINs, and scopes relations", async () => {
    const { db, recorded } = createMockMysqlDb((query, fields) => {
      const normalized = query.sql.toLowerCase();
      const fieldKeys = (fields ?? []).map((entry) => entry.path.join("."));
      if (normalized.includes("from `products`") && fieldKeys.includes("__b_id")) {
        return [
          {
            __b_id: 1,
            __b_name: "100% Pro_Board\\X",
            __b_priceCents: 14900,
            __b_active: true,
          },
        ];
      }
      if (normalized.includes("from `products`") && fieldKeys.includes("__pk")) {
        return [{ __pk: 1, __lk_supplierId: 50 }];
      }
      if (normalized.includes("from `suppliers`")) {
        return [{ __e_id: 50, __e_name: "Acme Keyboards" }];
      }
      if (normalized.includes("from `reviews`")) {
        return [
          { __fk: 1, __e_id: 1, __e_authorName: "Alice", __e_rating: 5 },
          { __fk: 1, __e_id: 2, __e_authorName: "Bob", __e_rating: 4 },
          { __fk: 1, __e_id: 3, __e_authorName: "Carol", __e_rating: 3 },
        ];
      }
      return [];
    });

    const products = createDrizzleMysqlEntity({
      name: "products",
      db,
      table: mysqlProducts,
      schema: productSchema,
      expose: ["id", "name", "priceCents", "active"],
      scope: (ctx, table) => eq(table.tenantId, ctx.tenantId),
      relations: {
        supplier: {
          table: mysqlSuppliers,
          localKey: "supplierId",
          targetKey: "id",
          cardinality: "one",
          lazy: true,
          expose: ["id", "name"],
          scope: (ctx, table) => eq(table.tenantId, ctx.tenantId),
        },
        reviews: {
          table: mysqlReviews,
          localKey: "id",
          targetKey: "productId",
          cardinality: "many",
          lazy: true,
          maxItemsPerParent: 2,
          expose: ["id", "authorName", "rating"],
          scope: (ctx, table) => eq(table.tenantId, ctx.tenantId),
        },
      },
    });

    const store = createDrizzleMysqlSessionStore(db);
    expect(store).toBeDefined();

    // Direct adapter select inspects exact MySQL SQL without session-store queries
    const selectRes = await products.adapter.select({
      ctx: ctxAcme,
      filters: { name_contains: "100% pro_board\\x' OR 1=1 --" },
      orderBy: { field: "priceCents", direction: "asc" },
      limit: 10,
      aggregate: { kind: "count" },
    });

    expect(selectRes.ids).toEqual([1]);
    expect(selectRes.sqlQueries).toBe(1);
    expect(recorded).toHaveLength(1);

    const selectSql = recorded[0]?.sql ?? "";
    const selectParams = recorded[0]?.params ?? [];
    expect(selectSql).not.toContain("wholesale_cost_cents");
    expect(selectSql).not.toContain("secret_kickback_pct");
    expect(selectSql).not.toContain("reviewer_email");
    expect(selectSql.toLowerCase()).not.toContain("join");
    expect(selectSql.toLowerCase()).toContain("lower(`products`.`name`) like lower(?) escape '\\\\'");
    expect(selectParams).toContain("tenant_acme");
    expect(selectParams).toContain("%100\\% pro\\_board\\\\x' OR 1=1 --%");

    // Verify lazy expand compiles batched IN queries with per-relation tenant scope and zero unexposed columns
    recorded.length = 0;
    const expandRes = await products.adapter.expand?.({
      ctx: ctxAcme,
      parentIds: [1],
      relations: ["supplier", "reviews"],
    });

    expect(expandRes?.sqlQueries).toBe(3);
    expect(expandRes?.expandedByParentId["1"]?.["supplier"]).toEqual({
      id: 50,
      name: "Acme Keyboards",
    });
    expect(expandRes?.expandedByParentId["1"]?.["reviews"]).toEqual([
      { id: 1, authorName: "Alice", rating: 5 },
      { id: 2, authorName: "Bob", rating: 4 },
    ]);

    const expandSql = recorded.map((q) => q.sql).join("\n");
    expect(expandSql).not.toContain("secret_kickback_pct");
    expect(expandSql).not.toContain("reviewer_email");
    expect(expandSql).toContain("`suppliers`.`tenant_id` = ?");
    expect(expandSql).toContain("`reviews`.`tenant_id` = ?");

    // Verify auto-detected createDrizzleEntity works for mysqlTable too
    const autoEntity = createDrizzleEntity({
      name: "products_mysql_auto",
      dialect: "mysql",
      db,
      table: mysqlProducts,
      schema: productSchema,
      expose: ["id", "name"],
    });
    expect(autoEntity.name).toBe("products_mysql_auto");
  });

  it("enforces atomic affectedRows confirmation consumption and DDL execution for MySQL session store", async () => {
    const confirmations = new Map<
      string,
      {
        confirmationId: string;
        tenantId: string;
        userId: string;
        sessionId: string;
        entity: string;
        action: string;
        idsJson: string;
        paramsJson: string;
        payloadHash: string;
        summary: string;
        status: string;
        expiresAt: number;
        consumedAt: number | null;
        createdAt: number;
      }
    >();

    const { db, recorded } = createMockMysqlDb((query) => {
      const sqlLower = query.sql.toLowerCase();
      if (sqlLower.startsWith("insert into `talvy_confirmations`")) {
        const [
          confirmationId,
          tenantId,
          userId,
          sessionId,
          entity,
          action,
          idsJson,
          paramsJson,
          payloadHash,
          summary,
          status,
          expiresAt,
          consumedAt,
          createdAt,
        ] = query.params;
        confirmations.set(String(confirmationId), {
          confirmationId: String(confirmationId),
          tenantId: String(tenantId),
          userId: String(userId),
          sessionId: String(sessionId),
          entity: String(entity),
          action: String(action),
          idsJson: String(idsJson),
          paramsJson: String(paramsJson),
          payloadHash: String(payloadHash),
          summary: String(summary),
          status: String(status),
          expiresAt: Number(expiresAt),
          consumedAt: consumedAt === null ? null : Number(consumedAt),
          createdAt: Number(createdAt),
        });
        return [{ affectedRows: 1 }, []];
      }

      if (sqlLower.startsWith("update `talvy_confirmations`")) {
        // Conditional atomic update: SET status = ?, consumed_at = ? WHERE confirmation_id = ? AND ... AND status = ? AND expires_at > ?
        const newStatus = String(query.params[0]);
        if (newStatus === "consumed") {
          const consumedAt = Number(query.params[1]);
          const confirmationId = String(query.params[2]);
          const tenantId = String(query.params[3]);
          const userId = String(query.params[4]);
          const sessionId = String(query.params[5]);
          const expectedStatus = String(query.params[6]);
          const currentTime = Number(query.params[7]);

          const row = confirmations.get(confirmationId);
          if (
            row !== undefined &&
            row.tenantId === tenantId &&
            row.userId === userId &&
            row.sessionId === sessionId &&
            row.status === expectedStatus &&
            row.expiresAt > currentTime
          ) {
            row.status = "consumed";
            row.consumedAt = consumedAt;
            return [{ affectedRows: 1 }, []];
          }
          return [{ affectedRows: 0 }, []];
        }

        if (newStatus === "expired") {
          const confirmationId = String(query.params[1]);
          const row = confirmations.get(confirmationId);
          if (row !== undefined && row.status === "pending") {
            row.status = "expired";
            return [{ affectedRows: 1 }, []];
          }
          return [{ affectedRows: 0 }, []];
        }
      }

      if (sqlLower.includes("from `talvy_confirmations`")) {
        const confirmationId = String(query.params[0]);
        const row = confirmations.get(confirmationId);
        return row === undefined ? [] : [row];
      }

      return [];
    });

    const store = createDrizzleSessionStore(db, {
      dialect: "mysql",
      now: () => 1_700_000_000_000,
    });

    const created = await store.createConfirmation(ctxAcme, {
      entity: "products",
      action: "delete",
      ids: [1],
      params: { reason: "test" },
      payloadHash: "hash_123",
      summary: "Delete product 1",
      ttlMs: 60_000,
    });

    // Concurrent consumption: MySQL conditional UPDATE grants affectedRows=1 to exactly one caller
    const [first, second] = await Promise.all([
      store.consumeConfirmation(ctxAcme, created.confirmationId, 1_700_000_001_000),
      store.consumeConfirmation(ctxAcme, created.confirmationId, 1_700_000_001_000),
    ]);

    expect([first, second].filter((r) => r.ok)).toHaveLength(1);
    const rejected = [first, second].find((r) => !r.ok);
    expect(rejected).toEqual({ ok: false, reason: "already_consumed" });

    // Confirm no RETURNING clause is emitted in MySQL SQL
    for (const q of recorded) {
      expect(q.sql.toLowerCase()).not.toContain("returning");
    }

    // Verify DDL helper executes all MySQL table statements
    const executedDdl: string[] = [];
    await ensureTalvyMysqlSessionStoreSchema({
      async query(statement: string) {
        executedDdl.push(statement);
      },
    });
    expect(executedDdl).toEqual([...TALVY_MYSQL_SESSION_STORE_DDL]);

    // Verify runtime instantiates cleanly with MySQL store
    const runtime = createTalvyRuntime({
      entities: [],
      store,
    });
    expect(runtime.getToolDescriptors()).toEqual([]);

    // Confirm execute() form of MysqlSqlExecutableClient is also supported
    let executedRawCount = 0;
    await ensureTalvyMysqlSessionStoreSchema({
      async execute(_q: SQLWrapper | string) {
        executedRawCount += 1;
      },
    });
    expect(executedRawCount).toBe(TALVY_MYSQL_SESSION_STORE_DDL.length);
  });

  it("atomically claims pending MySQL UI events via conditional UPDATE so concurrent consumers never duplicate", async () => {
    const uiEvents = new Map<
      string,
      {
        id: string;
        seq: number;
        tenantId: string;
        userId: string;
        sessionId: string;
        entity: string;
        eventType: string;
        summaryJson: string;
        consumedAtTurn: number | null;
        createdAt: number;
      }
    >();
    let nextSeq = 1;

    const { db, recorded } = createMockMysqlDb((query) => {
      const lower = query.sql.toLowerCase();
      if (lower.startsWith("insert into `talvy_ui_events`")) {
        const seq = nextSeq++;
        const id = String(query.params[0]);
        uiEvents.set(id, {
          id,
          seq,
          tenantId: String(query.params[1]),
          userId: String(query.params[2]),
          sessionId: String(query.params[3]),
          entity: String(query.params[4]),
          eventType: String(query.params[5]),
          summaryJson: String(query.params[6]),
          consumedAtTurn: null,
          createdAt: Number(query.params[7]),
        });
        return [{ affectedRows: 1 }, []];
      }

      if (lower.startsWith("select ") && lower.includes("from `talvy_ui_events`")) {
        return [...uiEvents.values()]
          .filter(
            (row) =>
              row.tenantId === String(query.params[0]) &&
              row.userId === String(query.params[1]) &&
              row.sessionId === String(query.params[2]) &&
              row.consumedAtTurn === null,
          )
          .sort((a, b) => a.seq - b.seq);
      }

      if (lower.startsWith("update `talvy_ui_events`")) {
        const turn = Number(query.params[0]);
        const id = String(query.params[1]);
        const row = uiEvents.get(id);
        if (
          row !== undefined &&
          row.tenantId === String(query.params[2]) &&
          row.userId === String(query.params[3]) &&
          row.sessionId === String(query.params[4]) &&
          row.consumedAtTurn === null
        ) {
          row.consumedAtTurn = turn;
          return [{ affectedRows: 1 }, []];
        }
        return [{ affectedRows: 0 }, []];
      }

      return [{ affectedRows: 0 }, []];
    });

    const store = createDrizzleMysqlSessionStore(db, {
      now: () => 1_700_000_000_000,
    });

    await store.appendUiEvent(ctxAcme, {
      eventType: "expand",
      entity: "products",
      summary: { relations: ["reviews"], parentCount: 1 },
    });

    const [first, second] = await Promise.all([
      store.consumePendingUiEvents(ctxAcme, 1),
      store.consumePendingUiEvents(ctxAcme, 2),
    ]);

    expect([...first, ...second]).toHaveLength(1);
    expect([...first, ...second][0]?.eventType).toBe("expand");
    const updateSql = recorded.find((entry) =>
      entry.sql.toLowerCase().startsWith("update `talvy_ui_events`"),
    )?.sql;
    expect(updateSql?.toLowerCase()).toContain("`consumed_at_turn` is null");
  });
});
