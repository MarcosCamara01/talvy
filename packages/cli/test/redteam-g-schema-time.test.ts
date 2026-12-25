import { expect, it } from "vitest";
import { classifyTables, introspectDrizzleSource } from "../src/index.js";

it("classifies 23 tables with two foreign keys each in under a second", () => {
  const tables = Array.from({ length: 22 }, (_, index) => {
    const target = `() => t${index}.id`;
    return `export const t${index + 1} = pgTable("t${index + 1}", {
      id: integer("id").primaryKey(),
      a: integer("a").notNull().references(${target}),
      b: integer("b").notNull().references(${target}),
    });`;
  });
  const parsed = introspectDrizzleSource("schema.ts", `
    import { integer, pgTable, text } from "drizzle-orm/pg-core";
    export const t0 = pgTable("t0", { id: integer("id").primaryKey(), orgId: text("org_id").notNull() });
    ${tables.join("\n")}
  `);
  const start = performance.now();
  classifyTables(parsed);
  expect(performance.now() - start).toBeLessThan(1_000);
}, 60_000);
