# @talvy/core

Say once which fields, rows and actions of a table an AI agent may use. Talvy turns that into typed tools, checks every call on the server, and waits for a person before it does anything irreversible.

This package is the runtime. For the rows of a database, add an adapter, `@talvy/drizzle` or `@talvy/prisma`. For the rows of an API, `createSourceEntity` is in here.

```bash
npm install @talvy/core @talvy/drizzle drizzle-orm @libsql/client zod
```

```ts
// src/runtime.ts
import { createClient } from "@libsql/client";
import { createTalvyRuntime, defineAction } from "@talvy/core";
import { createDrizzleSessionStore, drizzleEntity, ensureTalvySessionStoreSchema } from "@talvy/drizzle";
import { and, eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { z } from "zod";

export const client = createClient({ url: "file:demo.db" });
export const db = drizzle(client);

export const invoices = sqliteTable("invoices", {
  id: integer().primaryKey(),
  orgId: text("org_id").notNull(),
  customer: text().notNull(),
  status: text({ enum: ["open", "void"] }).notNull(),
  internalNote: text("internal_note"),
});

const invoicesEntity = drizzleEntity({
  name: "invoices",
  db,
  table: invoices,
  // An allowlist. `internalNote` never gets into the SELECT.
  expose: ["id", "customer", "status"],
  // Limits every read and every action to the caller's rows.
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

await ensureTalvySessionStoreSchema(client);

export const runtime = createTalvyRuntime({
  entities: [invoicesEntity],
  store: createDrizzleSessionStore(db),
});
```

Every call takes a context. Build it on the server from the signed-in session, never from the request body.

```ts
// src/example.ts
import { client, runtime } from "./runtime";

// Demo data. Your app has its own tables.
await client.executeMultiple(`
  CREATE TABLE IF NOT EXISTS invoices (id INTEGER PRIMARY KEY, org_id TEXT NOT NULL, customer TEXT NOT NULL, status TEXT NOT NULL, internal_note TEXT);
  INSERT OR REPLACE INTO invoices VALUES (1, 'acme', 'Ada', 'open', 'Pays late'), (2, 'globex', 'Grace', 'open', NULL);
`);

const ctx = { tenantId: "acme", userId: "lin", sessionId: "session-1", roles: ["admin"] };

const { card } = await runtime.query(ctx, "invoices", { status: "open", limit: 10 });
console.log(card.rows); // [{ id: 1, customer: "Ada", status: "open" }]

const staged = await runtime.executeAction(ctx, "invoices", "void", {
  ids: card.ids,
  params: { reason: "Duplicate" },
});
if (staged.status === "awaiting_human_confirmation") {
  console.log(staged.confirmation.summary); // Show this to a person. Nothing has changed yet.
  const done = await runtime.confirmAction(ctx, staged.confirmation.confirmationId);
  console.log(done.status); // "executed"
}
```

Set `"type": "module"` in `package.json` and run it with `npx tsx src/example.ts`.

## Work with other services

A `scope` can ask a permission service. One call to the runtime asks it once, and `request.once` shares a lookup between the entities of that call. An approval is a call of its own, so it asks again.

```ts
const listVisibleCases = async (ctx: TalvyContext) => permissions.lookup(ctx.userId, "case");

// In the entity:
scope: async (_ctx, table, request) => inArray(table.caseId, await request.once(listVisibleCases)),
```

An action that calls another service has no transaction to undo it. Declare `execution: "external"` and pass on `idempotencyKey`, so the service can refuse to do the same thing twice.

```ts
close: defineAction({
  execution: "external",
  allOrNothing: true, // One request holds all ids, so a refusal covers every case.
  risk: "irreversible",
  params: {},
  authorize: ({ ctx }) => ctx.roles.includes("lawyer"),
  execute: async ({ ids, idempotencyKey }) => {
    const response = await fetch("https://cases.example.com/close", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": idempotencyKey },
      body: JSON.stringify({ ids }),
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status < 500 && !response.ok) throw new TalvyError("CONFLICT", "The case service refused");
    if (!response.ok) throw new Error(`The case service answered ${response.status}`);
  },
}),
```

`AbortSignal.timeout` matters, because Talvy sets no limit of its own. Throw a `TalvyError` only when you know that nothing happened. Without `allOrNothing`, Talvy believes that for one row only, because a service that gets a request per row can refuse the second after it took the first. After any other error the result is `outcome_unknown`, and the ledger keeps its receipt, which is the same text as the key. Check in the service before anyone runs it again. The entry is written after the service answered, so a process that dies in between leaves none. `runtime.checkApproval(ctx, confirmationId)` reads what became of an approval.

The actions of `createSourceEntity` are external on their own, unless its source has `runInTransaction`.

## Serve it

| Channel | Package |
| --- | --- |
| AI SDK chat with cards | `@talvy/ai-sdk`, `@talvy/react` |
| MCP server | `@talvy/mcp` |
| Next.js routes and `/.well-known/talvy.json` | `@talvy/next` |
| Web component and WebMCP | `@talvy/client` |
| Any server with standard `Request` and `Response` | `@talvy/core/http` |

## Exports

| Name | Use |
| --- | --- |
| `createTalvyRuntime` | Runs entities. Has `query`, `expand`, `executeAction`, `confirmAction`, `cancelConfirmation`, `checkApproval`, `getToolDescriptors` and `store` |
| `defineAction` | Types an action's `params` for its callbacks |
| `defineStandaloneAction` | An action of the app itself, such as sending a report. Goes in `createTalvyRuntime({ actions })` |
| `createSourceEntity` | An entity on functions of your own, for data that isn't in Drizzle or Prisma |
| `defineEntity` | An entity on your own `adapter`, when you want to build the queries yourself |
| `createMemorySessionStore` | Sessions in memory, for tests and for trying Talvy without a migration |
| `createDiscoveryManifest` | The public description of a runtime. It has no rows and no private columns |
| `createStaticSiteRuntime` | In-memory read-only runtime over a `StaticSiteIndex` with lazy Markdown loading |
| `createStaticDiscoveryManifest`, `renderStaticLlmsMarkdown` | Static-transport `/.well-known/talvy.json` and `/llms.txt` helpers |
| `TalvyError`, `isTalvyError` | Errors with a stable `code`, a `message` and often a `hint` |
| `toPublicError` | For handlers of your own. Hides an unexpected error from the caller and prints it on the server |

`@talvy/core/client` has the parts that are safe in a browser, such as the card types and `isActionAvailable`.

ESM only. Needs Node 22.12 or later and Zod 4.5 or later. For the full guide, run `npx @talvy/cli skill print`.
