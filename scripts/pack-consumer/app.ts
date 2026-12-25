import assert from "node:assert/strict";
import { createClient } from "@libsql/client";
import { createTalvyRuntime, defineAction, type TalvyContext } from "@talvy/core";
import { createDrizzleSessionStore, drizzleEntity, ensureTalvySessionStoreSchema } from "@talvy/drizzle";
import { createTalvyMcpHttpHandler } from "@talvy/mcp";
import { and, eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { z } from "zod";
import { invoices } from "./schema.js";

const SECRET = "PRIVATE_NOTE_CANARY";
const statements: string[] = [];

const client = createClient({ url: "file:consumer.db" });
const db = drizzle(client, { logger: { logQuery: (query) => void statements.push(query) } });

const invoicesEntity = drizzleEntity({
  name: "invoices",
  db,
  table: invoices,
  schema: z.object({ id: z.number().int(), customer: z.string(), status: z.enum(["open", "void"]) }),
  expose: ["id", "customer", "status"],
  scope: (ctx, table) => eq(table.orgId, ctx.tenantId),
  actions: {
    void: defineAction({
      risk: "irreversible",
      description: "Void open invoices. reason is free text",
      params: { reason: z.string().min(3) },
      authorize: ({ ctx }) => ctx.roles.includes("admin"),
      summarize: ({ rows, params }) => `Void ${rows.length} invoice(s). Reason: ${params.reason}`,
      execute: async ({ ctx, ids, tx }) => {
        await tx
          .update(invoices)
          .set({ status: "void" })
          .where(and(eq(invoices.orgId, ctx.tenantId), inArray(invoices.id, ids.map(Number))));
      },
    }),
  },
});

await client.executeMultiple(`
  CREATE TABLE invoices (id INTEGER PRIMARY KEY, org_id TEXT NOT NULL, customer TEXT NOT NULL, status TEXT NOT NULL, internal_note TEXT);
  INSERT INTO invoices VALUES (1, 'acme', 'Ada', 'open', '${SECRET}'), (2, 'acme', 'Bob', 'void', NULL), (3, 'globex', 'Grace', 'open', '${SECRET}');
`);
await ensureTalvySessionStoreSchema(client);

const runtime = createTalvyRuntime({ entities: [invoicesEntity], store: createDrizzleSessionStore(db) });
const ctx: TalvyContext = { tenantId: "acme", userId: "lin", sessionId: "session-1", roles: ["admin"] };

const { card } = await runtime.query(ctx, "invoices", { status: "open", limit: 10 });
assert.deepEqual(card.rows, [{ id: 1, customer: "Ada", status: "open" }]);

const handler = createTalvyMcpHttpHandler({
  name: "consumer",
  version: "1.0.0",
  runtime,
  getContext: (req) => (req.headers.get("authorization") === "Bearer acme" ? ctx : null),
});

async function callMcp(method: string, params: Record<string, unknown>, token = "acme"): Promise<Response> {
  return handler(
    new Request("https://consumer.test/api/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
  );
}

assert.equal((await callMcp("tools/list", {}, "wrong")).status, 401);

const listed = z
  .object({ result: z.object({ tools: z.array(z.object({ name: z.string() })) }) })
  .parse(await (await callMcp("tools/list", {})).json());
assert.deepEqual(listed.result.tools.map((tool) => tool.name), ["talvy_query", "talvy_act", "talvy_check"]);

const queried = await (
  await callMcp("tools/call", { name: "talvy_query", arguments: { entity: "invoices", orderBy: "id:asc" } })
).text();
assert.match(queried, /Ada/);
assert.match(queried, /Bob/);
assert.doesNotMatch(queried, /Grace|globex|internal|isError":true/i);
assert.ok(!queried.includes(SECRET));

const staged = await runtime.executeAction(ctx, "invoices", "void", { ids: [1], params: { reason: "Duplicate" } });
assert.equal(staged.status, "awaiting_human_confirmation");
const stored = async () => (await client.execute("SELECT status FROM invoices ORDER BY id")).rows.map((row) => row["status"]);
assert.deepEqual(await stored(), ["open", "void", "open"]);
if (staged.status === "awaiting_human_confirmation") {
  assert.equal((await runtime.confirmAction(ctx, staged.confirmation.confirmationId)).status, "executed");
}
assert.deepEqual(await stored(), ["void", "void", "open"]);

const invoiceReads = statements.filter((sql) => /^select .* from "invoices"/i.test(sql));
assert.ok(invoiceReads.length > 0);
assert.ok(invoiceReads.every((sql) => !sql.includes("internal_note")), "a SELECT reads the private column");

console.log("consumer app ok");
