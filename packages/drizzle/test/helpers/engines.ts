import { PGlite } from "@electric-sql/pglite";
import { createClient, type InValue } from "@libsql/client";
import { eq, sql, type SQL } from "drizzle-orm";
import { drizzle as drizzleLibsql } from "drizzle-orm/libsql";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { int, mysqlTable, varchar } from "drizzle-orm/mysql-core";
import { integer as pgInteger, pgTable, text as pgText } from "drizzle-orm/pg-core";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { afterAll, beforeAll, beforeEach } from "vitest";
import { z } from "zod";
import {
  defineAction,
  type ActionRisk,
  type AnyCompiledEntity,
  type ScopeRequest,
  type ScopeResult,
  type SessionStore,
  type TalvyContext,
} from "@talvy/core";
import {
  createDrizzleSessionStore,
  drizzleEntity,
  ensureTalvySessionStoreSchema,
  type DrizzleMysqlTx,
  type DrizzlePgTx,
  type DrizzleSessionStoreOptions,
  type DrizzleSqliteTx,
} from "../../src/index.js";
import { createDrizzleMysqlEntity, createDrizzleMysqlSessionStore } from "../../src/mysql.js";
import {
  createDrizzlePgEntity,
  createDrizzlePgSessionStore,
  ensureTalvyPgSessionStoreSchema,
} from "../../src/pg.js";
import { createMockMysqlDb } from "./mock-mysql.js";

export const acme: TalvyContext = {
  tenantId: "acme",
  userId: "alice",
  sessionId: "session-1",
  roles: ["admin"],
};

/** Columns a scope callback in these tests may read, common to every dialect. */
interface ScopeColumns {
  readonly tenantId: Parameters<typeof eq>[0];
}
export type ScopeCallback = (ctx: TalvyContext, table: ScopeColumns, request: ScopeRequest) => ScopeResult<SQL>;

export const byTenant: ScopeCallback = (ctx, table) => sql`${table.tenantId} = ${ctx.tenantId}`;

export interface ItemsOptions {
  readonly rootScope?: ScopeCallback;
  readonly relationScope?: ScopeCallback;
  /** How `supplier` is loaded. Defaults to lazy. */
  readonly supplier?: "lazy" | "left" | "inner";
  /** Risk of `restock`. Defaults to reversible. */
  readonly risk?: ActionRisk;
}

export interface Engine {
  /** The `items` entity, scoped by tenant, with `supplier` (N:1), `notes` (1:N) and a `restock` action. */
  readonly items: (options?: ItemsOptions) => AnyCompiledEntity<TalvyContext>;
  readonly store: SessionStore;
  /** Another store on the same database, as a second server process would open. */
  readonly openStore: (options?: DrizzleSessionStoreOptions) => SessionStore;
  /** Statements on application tables since the test started. Session bookkeeping is left out. */
  readonly dataSql: () => readonly string[];
}

interface OpenEngine extends Pick<Engine, "items" | "openStore"> {
  readonly log: string[];
  readonly close: () => unknown;
}

/** Text columns are `VARCHAR` so one statement works on every engine. */
const TABLES = [
  "CREATE TABLE suppliers (id INTEGER PRIMARY KEY, tenant_id VARCHAR(64) NOT NULL, name VARCHAR(64) NOT NULL)",
  "CREATE TABLE items (id INTEGER PRIMARY KEY, tenant_id VARCHAR(64) NOT NULL, name VARCHAR(64) NOT NULL, stock INTEGER NOT NULL, shared INTEGER NOT NULL, supplier_id INTEGER)",
  "CREATE TABLE notes (id INTEGER PRIMARY KEY, tenant_id VARCHAR(64) NOT NULL, item_id INTEGER NOT NULL, body VARCHAR(64) NOT NULL)",
];

const itemSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  stock: z.number().int(),
  supplier: z.object({ id: z.number().int(), name: z.string() }).nullable(),
  notes: z.array(z.object({ id: z.number().int(), body: z.string() })),
});

function itemsConfig({ rootScope = byTenant, relationScope = byTenant, supplier = "lazy" }: ItemsOptions = {}) {
  return {
    entity: {
      name: "items",
      schema: itemSchema,
      expose: ["id", "name", "stock"] as const,
      scope: rootScope,
    },
    supplier: {
      localKey: "supplierId",
      lazy: supplier === "lazy",
      join: supplier === "inner" ? ("inner" as const) : ("left" as const),
      expose: ["id", "name"],
      scope: relationScope,
    },
    notes: {
      localKey: "id",
      targetKey: "itemId",
      cardinality: "many" as const,
      expose: ["id", "body"],
      scope: relationScope,
    },
  };
}

function restockAction<TTx>(
  risk: ActionRisk | undefined = "reversible",
  setStock: (tx: TTx, id: number, stock: number) => PromiseLike<unknown>,
) {
  return defineAction<{ stock: z.ZodNumber }, Record<string, unknown>, TalvyContext, TTx>({
    risk,
    params: { stock: z.number().int() },
    authorize: () => true,
    execute: async ({ ids, params, tx }) => {
      for (const id of ids) {
        await setStock(tx, Number(id), params.stock);
      }
      return { updated: ids.length };
    },
  });
}

async function openSqlite(seed: readonly string[]): Promise<OpenEngine> {
  const suppliers = sqliteTable("suppliers", {
    id: integer("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    name: text("name").notNull(),
  });
  const items = sqliteTable("items", {
    id: integer("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    name: text("name").notNull(),
    stock: integer("stock").notNull(),
    supplierId: integer("supplier_id"),
  });
  const notes = sqliteTable("notes", {
    id: integer("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    itemId: integer("item_id").notNull(),
    body: text("body").notNull(),
  });

  const client = createClient({ url: ":memory:" });
  await client.executeMultiple([...TABLES, ...seed].join(";\n"));
  await ensureTalvySessionStoreSchema(client);
  const log: string[] = [];
  const db = drizzleLibsql(client, { logger: { logQuery: (query) => void log.push(query) } });

  return {
    items: (options) => {
      const config = itemsConfig(options);
      return drizzleEntity({
        ...config.entity,
        db,
        table: items,
        relations: {
          supplier: { ...config.supplier, table: suppliers },
          notes: { ...config.notes, table: notes },
        },
        actions: {
          restock: restockAction(options?.risk, (tx: DrizzleSqliteTx, id, stock) =>
            tx.update(items).set({ stock }).where(eq(items.id, id)),
          ),
        },
      });
    },
    log,
    openStore: (options) => createDrizzleSessionStore(db, options),
    close: () => client.close(),
  };
}

async function openPg(seed: readonly string[]): Promise<OpenEngine> {
  const suppliers = pgTable("suppliers", {
    id: pgInteger("id").primaryKey(),
    tenantId: pgText("tenant_id").notNull(),
    name: pgText("name").notNull(),
  });
  const items = pgTable("items", {
    id: pgInteger("id").primaryKey(),
    tenantId: pgText("tenant_id").notNull(),
    name: pgText("name").notNull(),
    stock: pgInteger("stock").notNull(),
    supplierId: pgInteger("supplier_id"),
  });
  const notes = pgTable("notes", {
    id: pgInteger("id").primaryKey(),
    tenantId: pgText("tenant_id").notNull(),
    itemId: pgInteger("item_id").notNull(),
    body: pgText("body").notNull(),
  });

  const client = new PGlite();
  await client.exec([...TABLES, ...seed].join(";\n"));
  await ensureTalvyPgSessionStoreSchema(client);
  const log: string[] = [];
  const db = drizzlePglite(client, { logger: { logQuery: (query) => void log.push(query) } });

  return {
    items: (options) => {
      const config = itemsConfig(options);
      return createDrizzlePgEntity({
        ...config.entity,
        db,
        table: items,
        relations: {
          supplier: { ...config.supplier, table: suppliers },
          notes: { ...config.notes, table: notes },
        },
        actions: {
          restock: restockAction(options?.risk, (tx: DrizzlePgTx, id, stock) =>
            tx.update(items).set({ stock }).where(eq(items.id, id)),
          ),
        },
      });
    },
    log,
    openStore: (options) => createDrizzlePgSessionStore(db, options),
    close: () => client.close(),
  };
}

/** What SQLite spells differently: row locks, and the inserts of the MySQL session store. Omitted columns there are nullable or autoincrement. */
const toSqlite = (statement: string) =>
  statement.startsWith("insert ")
    ? statement
        .replace(/^insert ignore /, "insert or ignore ")
        .replace(/\bdefault\b/g, "null")
        .replace(/ on duplicate key update /, " on conflict do update set ")
    : statement.replace(/ for update$/, "");

/**
 * MySQL has no embeddable server. SQLite accepts the backticks, `?` parameters and `LIMIT ? OFFSET ?` that Drizzle's
 * MySQL dialect emits, so the MySQL statements of the entity and of the session store run there for real.
 */
async function openMysql(seed: readonly string[]): Promise<OpenEngine> {
  const suppliers = mysqlTable("suppliers", {
    id: int("id").primaryKey(),
    tenantId: varchar("tenant_id", { length: 64 }).notNull(),
    name: varchar("name", { length: 64 }).notNull(),
  });
  const items = mysqlTable("items", {
    id: int("id").primaryKey(),
    tenantId: varchar("tenant_id", { length: 64 }).notNull(),
    name: varchar("name", { length: 64 }).notNull(),
    stock: int("stock").notNull(),
    supplierId: int("supplier_id"),
  });
  const notes = mysqlTable("notes", {
    id: int("id").primaryKey(),
    tenantId: varchar("tenant_id", { length: 64 }).notNull(),
    itemId: int("item_id").notNull(),
    body: varchar("body", { length: 64 }).notNull(),
  });

  const client = createClient({ url: ":memory:" });
  await client.executeMultiple([...TABLES, ...seed].join(";\n"));
  await ensureTalvySessionStoreSchema(client);
  const log: string[] = [];
  const { db } = createMockMysqlDb(async (query, fields) => {
    log.push(query.sql);
    const result = await client.execute({ sql: toSqlite(query.sql), args: query.params as InValue[] });
    if (fields === undefined) {
      return [{ affectedRows: result.rowsAffected }];
    }
    return result.rows.map((row) =>
      Object.fromEntries(fields.map((field, index) => [field.path.join("."), row[index]])),
    );
  });

  return {
    items: (options) => {
      const config = itemsConfig(options);
      return createDrizzleMysqlEntity({
        ...config.entity,
        db,
        table: items,
        relations: {
          supplier: { ...config.supplier, table: suppliers },
          notes: { ...config.notes, table: notes },
        },
        actions: {
          restock: restockAction(options?.risk, (tx: DrizzleMysqlTx, id, stock) =>
            tx.update(items).set({ stock }).where(eq(items.id, id)),
          ),
        },
      });
    },
    log,
    openStore: (options) => createDrizzleMysqlSessionStore(db, options),
    close: () => client.close(),
  };
}

export const DIALECTS = [
  { dialect: "sqlite", open: openSqlite },
  { dialect: "postgresql", open: openPg },
  { dialect: "mysql", open: openMysql },
] as const;

/** Opens one seeded database for the surrounding `describe` block. Tests that write must undo it. */
export function useEngine(open: (seed: readonly string[]) => Promise<OpenEngine>, seed: readonly string[]): Engine {
  let opened: (OpenEngine & Pick<Engine, "store">) | undefined;
  const engine = () => {
    if (opened === undefined) {
      throw new Error("The database opens in beforeAll, so use it inside a test");
    }
    return opened;
  };

  beforeAll(async () => {
    const database = await open(seed);
    opened = { ...database, store: database.openStore() };
  });
  beforeEach(() => {
    engine().log.length = 0;
  });
  afterAll(async () => {
    await opened?.close();
  });

  return {
    items: (options) => engine().items(options),
    get store() {
      return engine().store;
    },
    openStore: (options) => engine().openStore(options),
    dataSql: () => engine().log.filter((statement) => /["`](items|suppliers|notes)["`]/.test(statement)),
  };
}
