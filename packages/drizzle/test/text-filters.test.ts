import { createMemorySessionStore, createTalvyRuntime } from "@talvy/core";
import { eq } from "drizzle-orm";
import { int, mysqlTable, text } from "drizzle-orm/mysql-core";
import { describe, expect, it } from "vitest";
import { drizzleEntity } from "../src/index.js";
import { acme, DIALECTS, useEngine } from "./helpers/engines.js";
import { createMockMysqlDb } from "./helpers/mock-mysql.js";

const symbols = ["%", "_", "\\", "'", '"', "☃🌿"];
const names = symbols.map((symbol) => "a" + symbol + "z");
const ranges = [
  { op: "gt", sql: ">", matches: (a: string, b: string) => a > b },
  { op: "gte", sql: ">=", matches: (a: string, b: string) => a >= b },
  { op: "lt", sql: "<", matches: (a: string, b: string) => a < b },
  { op: "lte", sql: "<=", matches: (a: string, b: string) => a <= b },
];
const operators = ["eq", "in", "contains", ...ranges.map(({ op }) => op)];
const unsupported = ["startsWith", "endsWith"];

describe.each(DIALECTS.filter(({ dialect }) => dialect !== "mysql"))("text filters on $dialect", ({ dialect, open }) => {
  const values = [...names, "a0z", "a", "z"];
  const engine = useEngine(open, [
    ...values.map((name, i) =>
      `insert into items values (${i + 1}, 'acme', '${name.replaceAll("'", "''")}', 0, 0, null)`),
    ...(dialect === "sqlite" ? ["insert into items values (98, 'nul', 'A' || char(0) || 'Z', 0, 0, null)"] : []),
    "insert into items values (99, 'globex', 'a%z', 0, 0, null)",
  ]);

  async function ids(op: string, value: string, ctx = acme) {
    const runtime = createTalvyRuntime({ entities: [engine.items()], store: createMemorySessionStore() });
    const { card } = await runtime.query(ctx, "items", {
      where: { name: { [op]: op === "in" ? ["a", value] : value } }, fields: ["id"], orderBy: "id:asc", limit: 50,
    });
    return card.ids;
  }

  it.each(symbols)("matches the literal substring %s", async (symbol) => {
    expect(await ids("contains", symbol)).toEqual([symbols.indexOf(symbol) + 1]);
  });

  it.each(ranges)("compares unescaped text for $op", async ({ op, matches }) => {
    for (const bound of names) {
      expect(await ids(op, bound), bound).toEqual(values.flatMap((name, i) => matches(name, bound) ? [i + 1] : []));
    }
  });

  it.each(unsupported)("rejects unsupported %s before querying", async (op) => {
    for (const symbol of [...symbols, "\0"]) {
      await expect(ids(op, symbol)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    }
    expect(engine.dataSql()).toEqual([]);
  });

  if (dialect === "postgresql") {
    it.each(operators)("rejects NUL in %s before PostgreSQL receives invalid text", async (op) => {
      await expect(ids(op, "a\0z")).rejects.toMatchObject({ code: "INVALID_INPUT" });
      expect(engine.dataSql()).toEqual([]);
    });
  } else {
    it("does not truncate a substring at NUL", async () => {
      expect(await ids("contains", "a\0z")).toEqual([]);
      expect(await ids("contains", "\0")).toEqual([]);
      const ctx = { ...acme, tenantId: "nul" };
      for (const needle of ["a\0z", "\0", "z"]) {
        expect(await ids("contains", needle, ctx)).toEqual([98]);
      }
    });

    it.each(ranges)("keeps the entire SQLite $op bound across NUL", async ({ op, matches }) => {
      const bound = "a\0z";
      expect(await ids(op, bound)).toEqual(values.flatMap((name, i) => matches(name, bound) ? [i + 1] : []));
    });
  }
});

it("binds MySQL literals and escapes only LIKE patterns", async () => {
  const { db, recorded } = createMockMysqlDb(() => []);
  const table = mysqlTable("items", { id: int().primaryKey(), tenant: text(), name: text() });
  const entity = drizzleEntity({
    name: "items", db, table, expose: ["id", "name"], scope: (ctx, items) => eq(items.tenant, ctx.tenantId),
  });
  const runtime = createTalvyRuntime({ entities: [entity], store: createMemorySessionStore() });
  const value = "a%_\\'\"☃🌿\0z";
  const query = (op: string) => runtime.query(acme, "items", { where: { name: { [op]: value } } });
  for (const op of unsupported) await expect(query(op)).rejects.toMatchObject({ code: "INVALID_INPUT" });
  expect(recorded).toEqual([]);
  await query("contains");
  expect(recorded[0]?.sql).toContain("like lower(?) escape '\\\\'");
  expect(recorded[0]?.params).toContain("%a\\%\\_\\\\'\"☃🌿\0z%");
  for (const { op, sql } of ranges) {
    await query(op);
    expect(recorded.at(-1)?.sql).toContain("`name` " + sql + " ?");
    expect(recorded.at(-1)?.params).toContain(value);
  }
  for (const statement of recorded) expect(statement.sql).not.toContain(value);
});
