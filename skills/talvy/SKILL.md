---
name: talvy
description: Talvy (@talvy/* packages) gives AI agents and people safe access to an app's own Drizzle or Prisma data. Load this skill first, before reading the code, whenever a TypeScript web app should let an AI assistant, chat or agent read or change its data. That covers making a Next.js app agent-friendly, an MCP server on top of the app's database, a Vercel AI SDK chat that looks up records and shows them as interactive cards or tables, human approval before an agent deletes, refunds or cancels something, talvy-card web components, WebMCP for browser agents, /.well-known/talvy.json, and measuring browser automation against MCP. Also use it for everything that involves Talvy, such as adding or changing entities, actions, relations or cards, and for errors like TalvyError, UNKNOWN_REF or "Row failed exposed schema validation". Not for MCP servers without an app database, plain Drizzle or Prisma work, or chats that never touch app data.
---

# Talvy v0.3

Talvy turns database tables into typed **entities**. One runtime then serves every channel from them: AI SDK tools, an MCP server, clickable cards, WebMCP and a discovery manifest.

Field allowlists, row scoping and human approval all live in the entity, so every channel inherits them. So does every mistake. Spend your care there; the channels are thin wrappers.

## Pick the channels

Build only what the user asked for, then read the matching reference before writing code.

| The user wants | Build | Read |
| --- | --- | --- |
| An AI SDK chat that reads data and shows cards | Entities, RPC route, chat route, provider | [references/nextjs.md](references/nextjs.md) |
| Claude, Cursor or another MCP client on their data | Entities, MCP route or stdio, approval page for irreversible actions | [references/mcp-webmcp.md](references/mcp-webmcp.md) |
| Browser agents (WebMCP, `/.well-known/talvy.json`) | Entities, RPC route, manifest, browser adapter, registration | [references/mcp-webmcp.md](references/mcp-webmcp.md) |
| Cards in HTML, Vue, Astro or Angular, or a server that isn't Next.js | Entities, RPC handler, `<talvy-card>` | [references/web-components.md](references/web-components.md) |
| Numbers for browser automation vs MCP | `talvy.benchmark.mjs` | [references/benchmark.md](references/benchmark.md) |
| A `TalvyError` or odd behavior fixed | Start from the symptom table | [references/troubleshooting.md](references/troubleshooting.md) |

Any task that touches entities also needs [references/databases.md](references/databases.md): session tables, column types and the differences between Postgres, SQLite, MySQL and Prisma. Before you call the work done, go through [references/security-checklist.md](references/security-checklist.md).

## Workflow

1. **Look first.** Find the ORM and driver, the schema file, how the app identifies the signed-in user and their tenant, and how migrations run. `npx @talvy/cli init --dry-run` prints a report of sensitive and scope columns.
2. **Decide what is exposed.** For each table, write down the fields, the scope column, the relations, and the actions with their risk. If you can't tell whether a field is private, leave it out and tell the user.
3. **Write the core:** context, entities, runtime (below).
4. **Create the session tables.** Nothing works without them, and only `references/databases.md` has the recipe for each ORM.
5. **Wire the channels** from the table above.
6. **Prove it.** Run `tsc --noEmit` and the build, then the leak and approval checks in the security checklist. Compiling proves nothing about scoping. Test with more than 20 rows and with rows of a second tenant, because the limits and the leaks don't show in a small demo database.

`init` without `--dry-run` writes starter files. Treat them as a draft, because it has four habits to undo:

- It writes `scope: () => undefined`, which returns every tenant's rows, when the scope column isn't called `tenantId`, `userId` or `ownerId`.
- For Drizzle on Postgres or MySQL it writes adapters that only throw `TODO`. Use the real adapters below.
- It types timestamps as `z.string()` and Prisma decimals as `z.number()`. Those rows fail validation when read.
- It exposes every table it finds, including Talvy's own session tables if they're already in `schema.prisma`.

## Packages

Every integration needs `@talvy/core`, `zod` 4 and one adapter: `@talvy/drizzle` or `@talvy/prisma`. Zod 3 schemas are rejected, including through its `zod/v4` subpath.

| Channel | Packages |
| --- | --- |
| Next.js routes and manifest | `@talvy/next` |
| AI SDK chat | `@talvy/ai-sdk`, `@talvy/react`, `ai`, `@ai-sdk/react` |
| MCP | `@talvy/mcp`, `@modelcontextprotocol/sdk` |
| Web components, WebMCP | `@talvy/client` |
| Benchmarks | `@talvy/benchmark` (dev) |

Some packages are versioned 0.1.x and others 0.3.x. That is expected.

## The core

These three files are the same for every channel. The snippets in this skill assume the app exports `db` from `@/db`, tables from `@/db/schema`, and `getSession(headers)` from `@/lib/auth`. Use the project's own names.

**Context.** Build it on the server from the verified session. Return `null` when anything is missing, which becomes a 401.

```ts
// src/talvy/context.ts
import type { TalvyContext } from "@talvy/core";
import { getSession } from "@/lib/auth";

export async function getTalvyContext(req: { headers: Headers }): Promise<TalvyContext | null> {
  const session = await getSession(req.headers);
  if (!session?.orgId) return null;
  return {
    tenantId: session.orgId,
    userId: session.user.id,
    sessionId: session.id,
    roles: [session.user.role],
  };
}
```

Map whatever the app calls a tenant (organization, workspace, team) to `tenantId`. In an app without tenants, use a constant and scope by `ctx.userId`.

`sessionId` must stay the same across requests. Refs, chat history and pending approvals are stored under tenant + user + session, so a random id per request breaks all three.

**Entities.** This is the Postgres adapter; `references/databases.md` has the others.

```ts
// src/talvy/entities.ts
import { defineAction } from "@talvy/core";
import { createDrizzlePgEntity } from "@talvy/drizzle/pg";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { products, reviews, suppliers } from "@/db/schema";

// timestamp() columns arrive as Date, and entities can only expose JSON scalars.
const isoDate = z.preprocess((v) => (v instanceof Date ? v.toISOString() : v), z.string());

export const productsEntity = createDrizzlePgEntity({
  name: "products",
  description: "Catalog products with their supplier",
  db,
  table: products,
  schema: z.object({
    id: z.number().int(),
    name: z.string(),
    status: z.enum(["active", "archived"]),
    priceCents: z.number().int(),
    createdAt: isoDate,
    // Nullable even if every product has one, because the relation's scope can hide it.
    supplier: z.object({ id: z.number().int(), name: z.string() }).nullable(),
    reviews: z.array(z.object({ id: z.number().int(), rating: z.number().int(), body: z.string() })),
  }),
  expose: ["id", "name", "status", "priceCents", "createdAt"],
  scope: (ctx, table) => eq(table.orgId, ctx.tenantId),
  filters: {
    name: ["contains"],
    status: ["eq"],
    priceCents: ["gte", "lte"],
    "supplier.name": ["contains"],
  },
  defaultOrderBy: { field: "createdAt", direction: "desc" },
  relations: {
    // One supplier per product: joined into every row.
    supplier: {
      table: suppliers,
      localKey: "supplierId",
      targetKey: "id",
      expose: ["id", "name"],
      scope: (ctx, table) => eq(table.orgId, ctx.tenantId),
    },
    // Many reviews per product: loaded only when the agent calls products_expand.
    // Lists longer than maxItemsPerParent (default 10, maximum 100) are cut without a warning.
    reviews: {
      table: reviews,
      localKey: "id",
      targetKey: "productId",
      cardinality: "many",
      maxItemsPerParent: 50,
      expose: ["id", "rating", "body"],
      scope: (ctx, table) => eq(table.orgId, ctx.tenantId),
    },
  },
  actions: {
    setPrice: defineAction({
      risk: "reversible",
      description: "Set the price. priceCents is an integer from 1 to 1000000",
      params: { priceCents: z.number().int().min(1).max(1_000_000) },
      authorize: ({ ctx }) => ctx.roles.includes("admin"),
      execute: async ({ ctx, ids, params, tx }) => {
        await tx
          .update(products)
          .set({ priceCents: params.priceCents })
          .where(and(eq(products.orgId, ctx.tenantId), inArray(products.id, ids.map(Number))));
      },
    }),
    archive: defineAction({
      risk: "irreversible",
      description: "Archive products and remove them from the storefront. reason is free text",
      params: { reason: z.string().min(3) },
      authorize: ({ ctx }) => ctx.roles.includes("admin"),
      guard: ({ rows }) =>
        rows.every((row) => row["status"] === "active")
          ? { ok: true }
          : { ok: false, reason: "Only active products can be archived." },
      summarize: ({ rows, params }) =>
        `Archive ${rows.map((row) => String(row["name"])).join(", ")}. Reason: ${params.reason}`,
      execute: async ({ ctx, ids, tx }) => {
        const archived = await tx
          .update(products)
          .set({ status: "archived" })
          .where(and(eq(products.orgId, ctx.tenantId), inArray(products.id, ids.map(Number))))
          .returning({ id: products.id });
        return { archived: archived.length };
      },
    }),
  },
});
```

**Runtime.** Create it once per process, not once per request. Avoid naming it `runtime`: that clashes with Next.js's `export const runtime`.

```ts
// src/talvy/runtime.ts
import { createTalvyRuntime } from "@talvy/core";
import { createDrizzlePgSessionStore } from "@talvy/drizzle/pg";
import { db } from "@/db";
import { productsEntity } from "./entities";

export const talvyRuntime = createTalvyRuntime({
  entities: [productsEntity],
  store: createDrizzlePgSessionStore(db),
  // How many rows of a result the model can read. The default is 5, even if 20 match.
  previewLimit: 20,
});
```

An agent now gets `products_select`, `products_expand`, `products_apply_selection` (acts on the `ref` from a select) and `products_commit` (acts on explicit `ids`).

## What the runtime does

These are the questions the type definitions don't answer. All of it was checked against v0.3, so you don't need to read `node_modules/@talvy/*/dist` to confirm it.

| | |
| --- | --- |
| Select | Applies `scope`, then returns 20 rows and never more than 100. Change both on the entity, with `defaultLimit` and `maxRows`. The card shows all of them. The model gets every id but only the first `previewLimit` rows |
| `orderBy` | Sorting upwards puts empty values first in SQLite and MySQL, last in Postgres. Equal values are sorted by id |
| `contains` | Ignores case and treats `%` and `_` as plain text. With Prisma, case depends on the database |
| Expand | Checks the parents against `scope` first. One foreign id fails the call with `NOT_FOUND`. The model gets every child returned, whatever `previewLimit` is. Children come sorted by id, so with serial ids `maxItemsPerParent` cuts the newest |
| Any action | Loads the rows under `scope`, then calls `authorize`, then `guard`. One id out of scope fails the whole call with `NOT_FOUND` |
| Reversible action | Repeats those three steps inside a transaction and runs `execute` there. An error in `execute` rolls it back |
| Irreversible action | Stores a confirmation and returns `awaiting_human_confirmation`, also when a person clicked it on a card |
| Confirming | Works once, within 5 minutes (`confirmationTtlMs`), for the same tenant, user and session. Checks first that the rows haven't changed, then `authorize` and `guard` again |
| `ref` from a select | Lasts 15 minutes (`refTtlMs`) in the same session. Any action on that entity makes its refs stale |

## Rules that keep data safe

- **`expose` is an allowlist on every entity and every relation.** Fields left out never reach the SQL `SELECT`. Leave out credentials, contact details, internal costs and margins, internal notes and the scope column itself.
- **Every tenant or user table needs a `scope` that fails closed.** Omitting `scope`, returning `undefined`, or giving Prisma `{ orgId: undefined }` all mean "no filter", so everyone's rows come back. Take the value from `ctx.tenantId` or `ctx.userId`, which `getTalvyContext` guarantees. If you must read `ctx.claims`, throw when the claim is missing.
- **Relations don't inherit the parent's scope.** Give each one its own, using the `table` argument rather than the imported table, because joins are aliased.
- **Repeat the tenant condition inside `execute`.** `tx` is the raw ORM transaction. Nothing scopes it for you.
- **Mark an action `irreversible` when a person couldn't undo it from the UI:** deleting, paying, refunding, sending something to a third party. Talvy then stages it, and a human has to approve. If you're unsure, choose `irreversible`.
- **Write `summarize` with real names and amounts.** It is the only text the person reads before approving.

## What catches people out

- **There is no pagination.** No offset and no cursor. Give agents good filters and sort orders, and don't build "next page" buttons. If a page has to list everything, raise `defaultLimit` and `maxRows`.
- **The model can see less than the person.** With the default `previewLimit` of 5, it answers "which of these is oldest?" from five rows while the card shows twenty.
- **Totals only cover the rows returned.** `count`, `total` and `sum_*` stop at `limit` (20 by default), so "total revenue" over 5,000 orders comes back wrong without a warning. `references/databases.md` shows how to expose real totals.
- **`filters` replaces the defaults.** Without it, every field gets every operator, including `contains` on Postgres enum, uuid and timestamp columns, where the SQL fails with a 500. List the filters you want.
- **Cards keep the old rows after an action** unless the RPC route has `afterActionCard`. The approval worked, but the row still says "active", so people think it failed. If you are fixing an approval flow that lacks it, add it.
- **An action resets the card's filters.** While an irreversible one waits for approval, the card also shows only the affected rows.
- **`rows` in action callbacks only hold exposed fields and eager relations.** To use a private column, read it through `tx` inside `execute`.
- **Every action needs `params`,** even an empty `params: {}`. Models see the parameter names but not their types, so put the allowed values in `description`.
- **Changing an exposed field between staging and approval cancels the approval** with `CONFIRMATION_INVALID`. Don't expose values that change on every read, such as `lastViewedAt`.
- **Public errors hide the cause.** In a script, call `talvyRuntime.query(ctx, "products")` and print `error.details`.
