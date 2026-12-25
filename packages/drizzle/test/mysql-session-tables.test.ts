import { createClient, type InValue } from "@libsql/client";
import { createLedger, createTalvyRuntime, defineEntity, type SessionKey, type TalvyContext } from "@talvy/core";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { TALVY_MYSQL_SESSION_STORE_DDL, createDrizzleMysqlSessionStore } from "../src/mysql.js";
import { createMockMysqlDb } from "./helpers/mock-mysql.js";

/**
 * Two MySQL rules, applied to the DDL that Talvy ships. A VARCHAR without a collation compares without case, because
 * the default of MySQL 8 is utf8mb4_0900_ai_ci. A TEXT column holds 65,535 bytes, and strict mode refuses more.
 */
function toSqlite(statement: string): string {
  return statement
    .split("\n")
    .filter((line) => !/^\s*INDEX /.test(line))
    .map((line) =>
      line
        .replace("BIGINT AUTO_INCREMENT PRIMARY KEY", "INTEGER PRIMARY KEY AUTOINCREMENT")
        .replace(/VARCHAR\(\d+\)(?: CHARACTER SET \w+)?(?: COLLATE (\w+))?/, (_match, collation?: string) =>
          collation !== undefined && /_(bin|cs)$/.test(collation) ? "TEXT" : "TEXT COLLATE NOCASE",
        )
        .replace(/^(\s*)(\w+) TEXT( NOT NULL)?(,?)$/, "$1$2 TEXT$3 CHECK (length(CAST($2 AS BLOB)) <= 65535)$4"),
    )
    .join("\n")
    .replace(/,\s*\)$/, "\n)");
}

const closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers.splice(0)) {
    close();
  }
});

async function openStore() {
  const client = createClient({ url: ":memory:" });
  closers.push(() => client.close());
  for (const statement of TALVY_MYSQL_SESSION_STORE_DDL) {
    await client.execute(toSqlite(statement));
  }
  const { db } = createMockMysqlDb(async (query, fields) => {
    const text = query.sql.startsWith("insert ")
      ? query.sql.replace(/^insert ignore /, "insert or ignore ").replace(/\bdefault\b/g, "null")
      : query.sql;
    const result = await client.execute({ sql: text, args: query.params as InValue[] });
    return fields === undefined
      ? [{ affectedRows: result.rowsAffected }]
      : result.rows.map((row) => Object.fromEntries(fields.map((field, i) => [field.path.join("."), row[i]])));
  });
  return createDrizzleMysqlSessionStore(db);
}

describe("the MySQL session tables", () => {
  it.each<[string, SessionKey]>([
    ["user", { tenantId: "acme", userId: "ANA", sessionId: "s1" }],
    ["tenant", { tenantId: "ACME", userId: "ana", sessionId: "s1" }],
  ])("keep the chat of a %s apart from one whose id differs only in case", async (_name, stranger) => {
    const ledger = createLedger(await openStore());
    await ledger.recordTurn({
      key: { tenantId: "acme", userId: "ana", sessionId: "s1" },
      userMessage: "My diagnosis is in the file",
      assistantText: "Understood",
    });

    const prompt = await ledger.buildPrompt({ key: stranger, systemPrompt: "Help", userMessage: "Hi" });

    expect(JSON.stringify(prompt.messages)).not.toContain("diagnosis");
  });

  it("let an agent read a page of rows with long texts", async () => {
    const ctx: TalvyContext = { tenantId: "acme", userId: "ana", sessionId: "s1", roles: [] };
    const reviews = Array.from({ length: 20 }, (_, i) => ({ id: i + 1, body: "x".repeat(3_500) }));
    const runtime = createTalvyRuntime({
      store: await openStore(),
      entities: [
        defineEntity({
          name: "reviews",
          schema: z.object({ id: z.number().int(), body: z.string() }),
          expose: ["id", "body"],
          adapter: {
            select: async () => ({ rows: reviews, ids: reviews.map(({ id }) => id), total: 20, sqlQueries: 1 }),
            loadByIds: async () => reviews,
            transaction: (fn) => fn(null),
          },
        }),
      ],
    });

    await expect(runtime.callTool(ctx, "talvy_query", { entity: "reviews" })).resolves.toMatchObject({ count: 20 });
  });
});
