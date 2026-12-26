import { PGlite } from "@electric-sql/pglite";
import { createClient } from "@libsql/client";
import { createMemorySessionStore, createTalvyRuntime, type TalvyContext } from "@talvy/core";
import { eq } from "drizzle-orm";
import { drizzle as sqlite } from "drizzle-orm/libsql";
import { drizzle as postgres } from "drizzle-orm/pglite";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { integer as pgInt, pgTable, text as pgText } from "drizzle-orm/pg-core";
import { int, mysqlTable, text as mysqlText } from "drizzle-orm/mysql-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { drizzleEntity } from "../src/index.js";
import { createMockMysqlDb } from "./helpers/mock-mysql.js";

const ctx: TalvyContext = { tenantId: "a", userId: "u", sessionId: "s", roles: [] };
const seed = `
  create table docs(id integer primary key, category text, tenant text);
  create table tags(id integer primary key, name text, tenant text, secret text);
  create table links(doc integer, tag integer, tenant text, secret text);
  insert into docs values (1,'x','a'), (2,'x','a'), (3,'y','a'), (4,'x','b');
  insert into tags values (1,'foreign','b','hidden'), (2,'first','a','hidden'),
    (3,'urgent','a','hidden'), (4,'blocked','a','hidden');
  insert into links values (1,1,'a','hidden'), (1,2,'a','hidden'), (1,3,'a','hidden'),
    (2,3,'a','hidden'), (2,4,'b','hidden'), (4,3,'a','hidden');
`;
const docs = sqliteTable("docs", { id: integer().primaryKey(), category: text(), tenant: text() });
const tags = sqliteTable("tags", { id: integer().primaryKey(), name: text(), tenant: text(), secret: text() });
const links = sqliteTable("links", { doc: integer(), tag: integer(), tenant: text(), secret: text() });

const clients: ReturnType<typeof createClient>[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.close();
});

async function fixture(allowed = true, validScope = true) {
  const client = createClient({ url: ":memory:" });
  clients.push(client);
  await client.executeMultiple(seed);
  const statements: string[] = [];
  const db = sqlite(client, { logger: { logQuery: (sql) => statements.push(sql) } });
  const authorizeRead = vi.fn(() => allowed);
  const target = drizzleEntity({
    db, name: "tags", table: tags, expose: ["id", "name"], privateColumns: ["secret"],
    scope: (caller, table) => eq(table.tenant, caller.tenantId), authorizeRead,
    filters: { name: ["eq", "contains"], id: ["eq"] },
  });
  const entity = drizzleEntity({
    db, name: "docs", table: docs, expose: ["id", "category"],
    scope: (caller, table) => eq(table.tenant, caller.tenantId),
    relations: {
      tags: {
        kind: "manyToMany", target, through: links, sourceKey: "doc", targetKey: "tag",
        scope: (caller, table) => validScope ? eq(table.tenant, caller.tenantId) : undefined,
        maxItemsPerParent: 1,
      },
    },
  });
  const runtime = createTalvyRuntime({ entities: [entity], store: createMemorySessionStore() });
  const query = async (input: Record<string, unknown>) => (await runtime.query(ctx, entity.name, input)).card;
  return { query, statements, authorizeRead };
}

describe("Drizzle many-to-many relations", () => {
  it("rejects unknown join keys, private target columns and eager collections at declaration", () => {
    const client = createClient({ url: ":memory:" });
    clients.push(client);
    const db = sqlite(client);
    const target = drizzleEntity({ name: "tags", db, table: tags, expose: ["id", "name"] });
    const base = { name: "docs", db, table: docs, expose: ["id"] } as const;
    const relation = { kind: "manyToMany", target, through: links, sourceKey: "doc", targetKey: "tag" } as const;
    // @ts-expect-error The join table has no "missing" column.
    expect(() => drizzleEntity({ ...base, relations: { tags: { ...relation, targetKey: "missing" } } })).toThrow(/join columns/);
    // @ts-expect-error A collection cannot be eager.
    expect(() => drizzleEntity({ ...base, relations: { tags: { ...relation, lazy: false } } })).toThrow(/must be lazy/);
    expect(() => drizzleEntity({ ...base, relations: { tags: { ...relation, expose: ["secret"] } } })).toThrow(/cannot expose/);
  });

  it("uses one ranked join for a page and applies both scopes before limiting", async () => {
    const { query, statements } = await fixture();
    const card = await query({ include: ["tags"], limitPerParent: 10 });
    expect(card.rows.map((row) => row["tags"])).toEqual([[{ id: 2, name: "first" }], [{ id: 3, name: "urgent" }], []]);
    expect(statements.filter((sql) => sql.includes("links"))).toHaveLength(1);
    expect(statements.join(" ")).toMatch(/row_number\(\) over \(partition by "links"."doc"/);
    expect(statements.join(" ")).not.toContain("secret");
    expect((await query({ fields: ["id", "tags.name"], limit: 1 })).rows).toEqual([{ id: 1, tags: [{ name: "first" }] }]);
  });

  it("filters before limiting, counting and grouping without multiplying parents", async () => {
    const { query, authorizeRead } = await fixture();
    const card = await query({ where: { tags: { name: "urgent" } }, include: ["tags"], limit: 1 });
    expect(card).toMatchObject({ ids: [1], totalCount: 2 });
    expect(authorizeRead).toHaveBeenCalledTimes(1);
    for (const name of ["foreign", "blocked"]) {
      expect((await query({ where: { "tags.name": name } })).ids).toEqual([]);
    }
    expect((await query({ where: { tags: { id: 2, name: "urgent" } } })).ids).toEqual([]);
    const grouped = await query({ where: { "tags.name": { contains: "r" } }, groupBy: ["category"] });
    expect(grouped.rows).toEqual([{ category: "x", count: 2 }]);
    expect(grouped.ids).toEqual([]);
    await expect(query({ where: { "tags.secret": "hidden" } })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(query({ where: { "tags.id": { gt: 1 } } })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("denies missing join scope and denied targets for reads and filters", async () => {
    for (const { query } of [await fixture(false), await fixture(true, false)]) {
      await expect(query({ include: ["tags"] })).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(query({ where: { "tags.name": "first" } })).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
  });

  it("executes a scoped filter and partitioned expansion on PostgreSQL", async () => {
    const client = new PGlite();
    try {
      await client.exec(seed);
      const db = postgres(client);
      const table = pgTable("docs", { id: pgInt().primaryKey(), tenant: pgText() });
      const through = pgTable("links", { doc: pgInt(), tag: pgInt(), tenant: pgText() });
      const target = drizzleEntity({
        name: "tags", db, table: pgTable("tags", { id: pgInt().primaryKey(), name: pgText(), tenant: pgText() }),
        expose: ["id", "name"], scope: (caller, tag) => eq(tag.tenant, caller.tenantId),
      });
      const docs = drizzleEntity({
        name: "docs", db, table, expose: ["id"], scope: (caller, doc) => eq(doc.tenant, caller.tenantId),
        relations: { tags: {
          kind: "manyToMany", target, through, sourceKey: "doc", targetKey: "tag",
          scope: (caller, link) => eq(link.tenant, caller.tenantId),
        } },
      });
      const runtime = createTalvyRuntime({ entities: [docs], store: createMemorySessionStore() });
      const { card } = await runtime.query(ctx, "docs", { where: { "tags.name": "urgent" }, include: ["tags"] });
      expect(card.rows).toEqual([
        { id: 1, tags: [{ id: 2, name: "first" }, { id: 3, name: "urgent" }] },
        { id: 2, tags: [{ id: 3, name: "urgent" }] },
      ]);
    } finally {
      await client.close();
    }
  }, 30000);

  it("binds both scopes in the MySQL filter and expansion", async () => {
    const { db, recorded } = createMockMysqlDb(() => []);
    const table = mysqlTable("docs", { id: int().primaryKey() });
    const through = mysqlTable("links", { doc: int(), tag: int(), tenant: mysqlText() });
    const target = drizzleEntity({
      name: "tags", db, table: mysqlTable("tags", { id: int().primaryKey(), name: mysqlText(), tenant: mysqlText() }),
      expose: ["id", "name"], scope: (caller, tag) => eq(tag.tenant, caller.tenantId),
    });
    const docs = drizzleEntity({
      name: "docs", db, table, expose: ["id"],
      relations: { tags: {
        kind: "manyToMany", target, through, sourceKey: "doc", targetKey: "tag",
        scope: (caller, link) => eq(link.tenant, caller.tenantId),
      } },
    });
    const runtime = createTalvyRuntime({ entities: [docs], store: createMemorySessionStore() });
    await runtime.query(ctx, "docs", { where: { tags: { name: "urgent" } } });
    await docs.adapter.expand?.({ ctx, parentIds: [1, 2], relations: ["tags"] });
    expect(recorded[0]?.sql).toContain("in (select");
    expect(recorded.at(-1)?.sql).toContain("row_number()");
    for (const query of recorded) {
      expect(query.sql).toContain("inner join");
      expect(query.params.filter((value) => value === "a")).toHaveLength(2);
    }
  });
});
