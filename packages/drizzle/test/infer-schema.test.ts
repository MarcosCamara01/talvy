import { PGlite } from "@electric-sql/pglite";
import { createClient, type InValue } from "@libsql/client";
import { Column, eq, is } from "drizzle-orm";
import { drizzle as drizzleLibsql } from "drizzle-orm/libsql";
import * as mysql from "drizzle-orm/mysql-core";
import * as pg from "drizzle-orm/pg-core";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import * as sqlite from "drizzle-orm/sqlite-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createMemorySessionStore,
  createTalvyRuntime,
  isTalvyError,
  type AnyCompiledEntity,
  type TalvyContext,
} from "@talvy/core";
import { drizzleEntity } from "../src/index.js";
import { createDrizzleMysqlEntity } from "../src/mysql.js";
import { createDrizzlePgEntity } from "../src/pg.js";
import { acme } from "./helpers/engines.js";
import { createMockMysqlDb } from "./helpers/mock-mysql.js";

const STATUSES = ["open", "closed"] as const;

const EXPOSED = ["id", "title", "status", "priority", "score", "urgent", "note"] as const;
const OWNER = { localKey: "ownerId", expose: ["id", "email"] } as const;
const COMMENTS = { localKey: "id", targetKey: "ticketId", cardinality: "many", expose: ["id", "body"] } as const;

/** `internalCost` and `password` are never exposed. */
const TABLES = [
  "CREATE TABLE users (id INTEGER PRIMARY KEY, email VARCHAR(64) NOT NULL, password VARCHAR(64) NOT NULL)",
  "CREATE TABLE tickets (id INTEGER PRIMARY KEY, title VARCHAR(64) NOT NULL, status __STATUS__ NOT NULL, priority INTEGER NOT NULL, score DOUBLE PRECISION NOT NULL, urgent BOOLEAN NOT NULL, note VARCHAR(64), internal_cost INTEGER NOT NULL, owner_id INTEGER)",
  "CREATE TABLE comments (id INTEGER PRIMARY KEY, ticket_id INTEGER NOT NULL, body VARCHAR(64) NOT NULL)",
  "INSERT INTO users VALUES (1, 'ana@acme.test', 'hunter2')",
  "INSERT INTO tickets VALUES (1, 'Broken lamp', 'open', 2, 1.5, true, NULL, 99, 1), (2, 'Late order', 'closed', 1, 3, false, 'Called back', 98, NULL)",
  "INSERT INTO comments VALUES (1, 1, 'On it')",
];

interface Opened {
  readonly tickets: AnyCompiledEntity<TalvyContext>;
  readonly close: () => unknown;
}

async function openLibsql() {
  const client = createClient({ url: ":memory:" });
  await client.executeMultiple(TABLES.join(";\n").replace("__STATUS__", "TEXT"));
  return client;
}

async function openSqlite(): Promise<Opened> {
  const users = sqlite.sqliteTable("users", {
    id: sqlite.integer("id").primaryKey(),
    email: sqlite.text("email").notNull(),
    password: sqlite.text("password").notNull(),
  });
  const tickets = sqlite.sqliteTable("tickets", {
    id: sqlite.integer("id").primaryKey(),
    title: sqlite.text("title").notNull(),
    status: sqlite.text("status", { enum: STATUSES }).notNull(),
    priority: sqlite.integer("priority").notNull(),
    score: sqlite.real("score").notNull(),
    urgent: sqlite.integer("urgent", { mode: "boolean" }).notNull(),
    note: sqlite.text("note"),
    internalCost: sqlite.integer("internal_cost").notNull(),
    ownerId: sqlite.integer("owner_id"),
  });
  const comments = sqlite.sqliteTable("comments", {
    id: sqlite.integer("id").primaryKey(),
    ticketId: sqlite.integer("ticket_id").notNull(),
    body: sqlite.text("body").notNull(),
  });
  const client = await openLibsql();
  return {
    tickets: drizzleEntity({
      name: "tickets",
      db: drizzleLibsql(client),
      table: tickets,
      expose: EXPOSED,
      relations: { owner: { ...OWNER, table: users }, comments: { ...COMMENTS, table: comments } },
    }),
    close: () => client.close(),
  };
}

async function openPg(): Promise<Opened> {
  const status = pg.pgEnum("ticket_status", STATUSES);
  const users = pg.pgTable("users", {
    id: pg.integer("id").primaryKey(),
    email: pg.text("email").notNull(),
    password: pg.text("password").notNull(),
  });
  const tickets = pg.pgTable("tickets", {
    id: pg.integer("id").primaryKey(),
    title: pg.varchar("title", { length: 64 }).notNull(),
    status: status("status").notNull(),
    priority: pg.integer("priority").notNull(),
    score: pg.doublePrecision("score").notNull(),
    urgent: pg.boolean("urgent").notNull(),
    note: pg.text("note"),
    internalCost: pg.integer("internal_cost").notNull(),
    ownerId: pg.integer("owner_id"),
  });
  const comments = pg.pgTable("comments", {
    id: pg.integer("id").primaryKey(),
    ticketId: pg.integer("ticket_id").notNull(),
    body: pg.text("body").notNull(),
  });
  const client = new PGlite();
  await client.exec("CREATE TYPE ticket_status AS ENUM ('open', 'closed')");
  await client.exec(TABLES.join(";\n").replace("__STATUS__", "ticket_status"));
  return {
    tickets: createDrizzlePgEntity({
      name: "tickets",
      db: drizzlePglite(client),
      table: tickets,
      expose: EXPOSED,
      relations: { owner: { ...OWNER, table: users }, comments: { ...COMMENTS, table: comments } },
    }),
    close: () => client.close(),
  };
}

/**
 * SQLite runs the statements of the MySQL dialect, which writes a backslash as two in a string literal. The columns
 * decode the driver values, as mysql2 rows would be.
 */
async function openMysql(): Promise<Opened> {
  const users = mysql.mysqlTable("users", {
    id: mysql.int("id").primaryKey(),
    email: mysql.varchar("email", { length: 64 }).notNull(),
    password: mysql.varchar("password", { length: 64 }).notNull(),
  });
  const tickets = mysql.mysqlTable("tickets", {
    id: mysql.int("id").primaryKey(),
    title: mysql.varchar("title", { length: 64 }).notNull(),
    status: mysql.mysqlEnum("status", STATUSES).notNull(),
    priority: mysql.int("priority").notNull(),
    score: mysql.double("score").notNull(),
    urgent: mysql.boolean("urgent").notNull(),
    note: mysql.text("note"),
    internalCost: mysql.int("internal_cost").notNull(),
    ownerId: mysql.int("owner_id"),
  });
  const comments = mysql.mysqlTable("comments", {
    id: mysql.int("id").primaryKey(),
    ticketId: mysql.int("ticket_id").notNull(),
    body: mysql.varchar("body", { length: 64 }).notNull(),
  });
  const client = await openLibsql();
  const { db } = createMockMysqlDb(async (query, fields) => {
    const result = await client.execute({ sql: query.sql.replaceAll("\\\\", "\\"), args: query.params as InValue[] });
    return result.rows.map((row) =>
      Object.fromEntries(
        (fields ?? []).map(({ path, field }, index) => {
          const value: unknown = row[index];
          return [path.join("."), value !== null && is(field, Column) ? field.mapFromDriverValue(value) : value];
        }),
      ),
    );
  });
  return {
    tickets: createDrizzleMysqlEntity({
      name: "tickets",
      db,
      table: tickets,
      expose: EXPOSED,
      relations: { owner: { ...OWNER, table: users }, comments: { ...COMMENTS, table: comments } },
    }),
    close: () => client.close(),
  };
}

describe.each([
  { dialect: "sqlite", open: openSqlite },
  { dialect: "postgresql", open: openPg },
  { dialect: "mysql", open: openMysql },
])("entity without a schema on $dialect", ({ open }) => {
  let opened: Opened;
  beforeAll(async () => {
    opened = await open();
  });
  afterAll(() => opened.close());

  const createRuntime = () =>
    createTalvyRuntime({ entities: [opened.tickets], store: createMemorySessionStore() });
  const readRows = async (query: Readonly<Record<string, unknown>>) =>
    (await createRuntime().query(acme, "tickets", query)).card.rows;
  const ids = async (where: Readonly<Record<string, unknown>>) =>
    (await readRows({ where })).map((row) => row["id"]);

  it("infers kind, enum values and nullability of every exposed field", () => {
    const fields = Object.values(opened.tickets.fields).map(({ path, kind, enumValues, nullable }) => ({
      path,
      kind,
      ...(enumValues !== undefined ? { enumValues } : {}),
      ...(nullable === true ? { nullable } : {}),
    }));
    expect(fields).toEqual([
      { path: "id", kind: "integer" },
      { path: "title", kind: "string" },
      { path: "status", kind: "string", enumValues: ["open", "closed"] },
      { path: "priority", kind: "integer" },
      { path: "score", kind: "number" },
      { path: "urgent", kind: "boolean" },
      { path: "note", kind: "string", nullable: true },
      { path: "owner.id", kind: "integer", nullable: true },
      { path: "owner.email", kind: "string", nullable: true },
    ]);
  });

  it("reads rows with their relations, and nothing that is not exposed", async () => {
    expect(await readRows({ include: ["comments"] })).toEqual([
      {
        id: 1,
        title: "Broken lamp",
        status: "open",
        priority: 2,
        score: 1.5,
        urgent: true,
        note: null,
        owner: { id: 1, email: "ana@acme.test" },
        comments: [{ id: 1, body: "On it" }],
      },
      {
        id: 2,
        title: "Late order",
        status: "closed",
        priority: 1,
        score: 3,
        urgent: false,
        note: "Called back",
        owner: null,
        comments: [],
      },
    ]);
  });

  it("filters by enum, null, and text inside any string column", async () => {
    expect(await ids({ status: "open" })).toEqual([1]);
    expect(await ids({ status: { contains: "LOS" } })).toEqual([2]);
    expect(await ids({ note: { isNull: true } })).toEqual([1]);
    expect(await ids({ note: { isNull: false } })).toEqual([2]);
    expect(await ids({ "owner.email": { isNull: true } })).toEqual([2]);
  });

  it.each([
    { label: "a value outside the enum", where: { status: "archived" } },
    { label: "a decimal for an integer column", where: { priority: 1.5 } },
    { label: "isNull on a column that is never null", where: { title: { isNull: true } } },
    { label: "a column that is not exposed", where: { internalCost: 99 } },
    { label: "a relation column that is not exposed", where: { "owner.password": "hunter2" } },
  ])("rejects $label", async ({ where }) => {
    await expect(ids(where)).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("offers the enum to the agent, and no column outside expose", () => {
    const tools = JSON.stringify(createRuntime().getToolDescriptors());
    expect(tools).toContain("closed");
    expect(tools).not.toMatch(/internalCost|password|ownerId|ticketId/);
  });
});

/** Entities are only compiled here, so no statement reaches a database. */
const sqliteDb = drizzleLibsql(createClient({ url: ":memory:" }));
const pgDb = drizzlePglite(new PGlite());
const mysqlDb = createMockMysqlDb(() => []).db;

const compileSqlite = (column: sqlite.SQLiteColumnBuilderBase) =>
  drizzleEntity({
    name: "samples",
    db: sqliteDb,
    table: sqlite.sqliteTable("samples", { id: sqlite.text("id").primaryKey(), value: column }),
    expose: ["id", "value"],
  });
const compilePg = (column: pg.PgColumnBuilderBase) =>
  createDrizzlePgEntity({
    name: "samples",
    db: pgDb,
    table: pg.pgTable("samples", { id: pg.uuid("id").primaryKey(), value: column }),
    expose: ["id", "value"],
  });
const compileMysql = (column: mysql.MySqlColumnBuilderBase) =>
  createDrizzleMysqlEntity({
    name: "samples",
    db: mysqlDb,
    table: mysql.mysqlTable("samples", {
      id: mysql.varchar("id", { length: 36 }).primaryKey(),
      value: column,
    }),
    expose: ["id", "value"],
  });

describe("column types", () => {
  it.each([
    ["integer", () => compileSqlite(sqlite.integer())],
    ["number", () => compileSqlite(sqlite.real())],
    ["string", () => compileSqlite(sqlite.numeric())],
    ["number", () => compileSqlite(sqlite.numeric({ mode: "number" }))],
    ["boolean", () => compileSqlite(sqlite.integer({ mode: "boolean" }))],
    ["integer", () => compilePg(pg.smallint())],
    ["integer", () => compilePg(pg.serial())],
    ["integer", () => compilePg(pg.bigint({ mode: "number" }))],
    ["integer", () => compilePg(pg.bigserial({ mode: "number" }))],
    ["number", () => compilePg(pg.real())],
    ["string", () => compilePg(pg.numeric())],
    ["number", () => compilePg(pg.numeric({ mode: "number" }))],
    ["string", () => compilePg(pg.date())],
    ["string", () => compilePg(pg.timestamp({ mode: "string" }))],
    ["string", () => compilePg(pg.uuid())],
    ["string", () => compilePg(pg.inet())],
    ["integer", () => compileMysql(mysql.tinyint())],
    ["integer", () => compileMysql(mysql.serial())],
    ["integer", () => compileMysql(mysql.bigint({ mode: "number" }))],
    ["integer", () => compileMysql(mysql.year())],
    ["number", () => compileMysql(mysql.float())],
    ["string", () => compileMysql(mysql.decimal())],
    ["string", () => compileMysql(mysql.datetime({ mode: "string" }))],
    ["string", () => compileMysql(mysql.char())],
  ])("reads a %s column (case %#)", (kind, compile) => {
    expect(compile().fields["value"]?.kind).toBe(kind);
  });

  it.each([
    ["SQLiteTimestamp", () => compileSqlite(sqlite.integer({ mode: "timestamp" }))],
    ["SQLiteTextJson", () => compileSqlite(sqlite.text({ mode: "json" }))],
    ["SQLiteBlobBuffer", () => compileSqlite(sqlite.blob({ mode: "buffer" }))],
    ["PgTimestamp", () => compilePg(pg.timestamp())],
    ["PgBigInt64", () => compilePg(pg.bigint({ mode: "bigint" }))],
    ["PgJsonb", () => compilePg(pg.jsonb())],
    ["PgArray", () => compilePg(pg.text().array())],
    ["MySqlDateTime", () => compileMysql(mysql.datetime())],
    ["MySqlJson", () => compileMysql(mysql.json())],
  ])("refuses a %s column and says how to expose it", (columnType, compile) => {
    let error: unknown;
    try {
      compile();
    } catch (thrown) {
      error = thrown;
    }
    if (!isTalvyError(error)) {
      throw new Error(`Expected a TalvyError, got ${String(error)}`);
    }
    expect(error.code).toBe("INVALID_ENTITY");
    expect(error.message).toContain(`column "value" of type "${columnType}"`);
    expect(error.hint).toContain('"computed"');
  });

  it("rejects an id that PostgreSQL could not read as a uuid", () => {
    const { schema } = compilePg(pg.text()).fields["id"] ?? {};
    expect(schema?.safeParse("6f1c1b1e-0000-4000-8000-000000000001").success).toBe(true);
    expect(schema?.safeParse("1").success).toBe(false);
  });
});

describe("schema that declares only some fields", () => {
  const citext = pg.customType<{ data: string }>({ dataType: () => "citext" });
  const owners = pg.pgTable("owners", { id: pg.integer("id").primaryKey(), email: citext("email").notNull() });
  const accounts = pg.pgTable("accounts", {
    id: pg.integer("id").primaryKey(),
    email: citext("email").notNull(),
    plan: pg.text("plan", { enum: ["free", "pro"] }),
    ownerId: pg.integer("owner_id").notNull(),
    secret: pg.text("secret").notNull(),
  });

  it("keeps what it declares and infers the rest", () => {
    const email = z.email();
    const entity = createDrizzlePgEntity({
      name: "accounts",
      db: pgDb,
      table: accounts,
      schema: z.object({ email }),
      expose: ["id", "email", "plan"],
      scope: (_ctx, table) => eq(table.id, 1),
    });
    expect(entity.fields["email"]?.schema).toBe(email);
    expect(entity.fields["id"]?.kind).toBe("integer");
    expect(entity.fields["plan"]).toMatchObject({ enumValues: ["free", "pro"], nullable: true });
    expect(Object.keys(entity.fields)).toEqual(["id", "email", "plan"]);
  });

  it("names the relation column that needs a declaration, and accepts it", () => {
    const base = {
      name: "accounts",
      db: pgDb,
      table: accounts,
      expose: ["id"],
      relations: { owner: { table: owners, localKey: "ownerId", join: "inner", expose: ["id", "email"] } },
    } as const;
    expect(() => createDrizzlePgEntity(base)).toThrow('column "owner.email" of type "PgCustomColumn"');

    const entity = createDrizzlePgEntity({
      ...base,
      schema: z.object({ owner: z.object({ id: z.number().int(), email: z.string() }) }),
    });
    expect(entity.fields["owner.email"]).toMatchObject({ kind: "string" });
    expect(entity.fields["owner.email"]?.nullable).toBeUndefined();
  });

  it("catches a misspelled column when compiling, with and without a schema", () => {
    expect(() =>
      createDrizzlePgEntity({
        name: "accounts",
        db: pgDb,
        table: accounts,
        // @ts-expect-error "plna" is not a column
        expose: ["id", "plna"],
      }),
    ).toThrow('cannot expose column "plna"');
    expect(() =>
      drizzleEntity({
        name: "accounts",
        db: pgDb,
        table: accounts,
        schema: z.object({ id: z.number().int() }),
        // @ts-expect-error "plna" is neither a column nor a declared field
        expose: ["id", "plna"],
      }),
    ).toThrow('cannot expose column "plna"');
  });
});

it("binds ISO bounds and Date objects to native timestamp columns", async () => {
  const client = createClient({ url: ":memory:" });
  try {
    await client.executeMultiple("CREATE TABLE events (id INTEGER PRIMARY KEY, at INTEGER NOT NULL); INSERT INTO events VALUES (1, 1000), (2, 2000)");
    const table = sqlite.sqliteTable("events", {
      id: sqlite.integer("id").primaryKey(),
      at: sqlite.integer("at", { mode: "timestamp_ms" }).notNull(),
    });
    const events = drizzleEntity({
      name: "events", db: drizzleLibsql(client), table, expose: ["id", "at"],
      schema: z.object({ id: z.number(), at: z.preprocess((value) => value instanceof Date ? value.toISOString() : value, z.string()) }),
    });
    const runtime = createTalvyRuntime({ entities: [events], store: createMemorySessionStore() });
    const { card } = await runtime.query(acme, "events", { where: { at: { gte: new Date(1000), lt: new Date(2000).toISOString() } } });
    expect(card.ids).toEqual([1]);
    await expect(runtime.query(acme, "events", { where: { at: { gt: "never" } } })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  } finally {
    client.close();
  }
});
