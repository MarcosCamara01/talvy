# Quickstart with Next.js and Drizzle

You build a small shop that Claude Code can read. It never sees what the products cost you, and it can only archive one after you approve it. That takes about five minutes.

If you already have an app with Drizzle, start at [step 2](#2-write-the-entities), or [try Talvy there without a migration](try-in-memory.md).

## 1. Create a shop

```bash
npx create-next-app@latest shop --yes
cd shop
```

Pick a database. Everything after this step is the same for both.

### SQLite

It needs no server.

```bash
npm install drizzle-orm @libsql/client
npm install --save-dev drizzle-kit tsx
```

```ts
// db/schema.ts
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const products = sqliteTable("products", {
  id: integer("id").primaryKey(),
  orgId: text("org_id").notNull(),
  name: text("name").notNull(),
  status: text("status", { enum: ["active", "archived"] }).notNull().default("active"),
  priceCents: integer("price_cents").notNull(),
  costCents: integer("cost_cents").notNull(),
});
```

```ts
// db/index.ts
import { drizzle } from "drizzle-orm/libsql";

export const db = drizzle("file:shop.db");
```

```ts
// drizzle.config.ts
import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "sqlite",
  schema: ["./db/schema.ts", "./db/talvy-schema.ts"], // Step 2 writes the second file.
  dbCredentials: { url: "file:shop.db" },
});
```

### PostgreSQL

```bash
docker run --detach --name shop-db --publish 5432:5432 --env POSTGRES_PASSWORD=shop postgres:18
npm install drizzle-orm pg
npm install --save-dev drizzle-kit tsx @types/pg
```

```ts
// db/schema.ts
import { integer, pgEnum, pgTable, text } from "drizzle-orm/pg-core";

export const productStatus = pgEnum("product_status", ["active", "archived"]);

export const products = pgTable("products", {
  id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
  orgId: text("org_id").notNull(),
  name: text("name").notNull(),
  status: productStatus("status").notNull().default("active"),
  priceCents: integer("price_cents").notNull(),
  costCents: integer("cost_cents").notNull(),
});
```

```ts
// db/index.ts
import { drizzle } from "drizzle-orm/node-postgres";

export const db = drizzle("postgres://postgres:shop@localhost:5432/postgres");
```

```ts
// drizzle.config.ts
import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: ["./db/schema.ts", "./db/talvy-schema.ts"], // Step 2 writes the second file.
  dbCredentials: { url: "postgres://postgres:shop@localhost:5432/postgres" },
});
```

## 2. Write the entities

```bash
npx @talvy/cli init --database
npm install @modelcontextprotocol/sdk @talvy/client @talvy/core @talvy/drizzle @talvy/mcp @talvy/next @talvy/react zod
```

Talvy needs Zod 4.5 or later. In an app that still uses Zod 3, install Zod 4 anyway and change the existing imports to `zod/v3`. [More about Zod versions](zod-compatibility.md).

`init` reads your schema and writes the files that agents and pages go through. Add `--dry-run` to see what it would do first.

| File | What it does |
| --- | --- |
| `talvy/entities.ts` | Says which columns, rows and filters each table offers |
| `talvy/runtime.ts` | Runs the queries and keeps the sessions |
| `talvy/context.ts` | Says who is signed in |
| `talvy/mcp-context.ts` | Says who an agent works for |
| `app/api/talvy/[...talvy]/route.ts` | Serves your pages |
| `app/api/mcp/route.ts` | Serves agents |
| `app/.well-known/talvy.json/route.ts` | Tells agents what the shop offers |
| `app/approvals/[id]/page.tsx` | Lets a person approve what an agent asked for |
| `components/talvy/StarterCard.tsx` | Shows the rows on a page |
| `db/talvy-schema.ts` | Adds the tables for sessions and approvals |

Open `talvy/entities.ts`. `costCents` is missing from `expose` because its name looks private, and `productsScope` compares `orgId` with the company of the person who asks.

## 3. Create the tables

```ts
// db/seed.ts
import { db } from "./index";
import { products } from "./schema";

const rows = [
  { orgId: "acme", name: "Desk", priceCents: 24900, costCents: 9000 },
  { orgId: "acme", name: "Lamp", priceCents: 1999, costCents: 500 },
  { orgId: "acme", name: "Chair", priceCents: 8900, costCents: 4100 },
  { orgId: "globex", name: "Robot arm", priceCents: 990000, costCents: 700000 },
];

db.insert(products).values(rows).then(() => process.exit());
```

```bash
npx drizzle-kit generate
npx drizzle-kit migrate
npx tsx db/seed.ts
```

## 4. Say who is signed in

Until now, every request gets a 401. For this guide, everyone is Ana from Acme.

```ts
// talvy/context.ts
import type { TalvyContext } from "@talvy/core";

type GetTalvyContext = (req: { headers: Headers }) => Promise<TalvyContext | null>;

export const getTalvyContext: GetTalvyContext = async () => {
  // Read your own session here before you deploy. This keeps the shop closed until then.
  if (process.env.NODE_ENV === "production") return null;
  return { tenantId: "acme", userId: "ana", sessionId: "demo", roles: ["admin"] };
};
```

For this local fixture, replace `talvy/mcp-context.ts` with the following code. Use the same `SHOP_TOKEN` in both terminals. In production, [verify an app-issued grant](mcp-and-chatgpt.md) tied to a live login.

```ts
import { createBearerContext } from "@talvy/mcp";

export const getMcpContext = createBearerContext((token) =>
  process.env.NODE_ENV !== "production" && token === process.env.SHOP_TOKEN
    ? { tenantId: "acme", userId: "ana", sessionId: "demo", roles: ["admin"] }
    : null,
);
```

## 5. See the rows

```tsx
// app/page.tsx
import { StarterCard } from "@/components/talvy/StarterCard";

export default function Page() {
  return <StarterCard />;
}
```

```bash
export SHOP_TOKEN=$(openssl rand -hex 32)
npm run dev
```

http://localhost:3000 shows the three products of Acme. The robot arm belongs to another company, so it isn't there. If you see an error instead, the terminal says what went wrong.

## 6. Connect an agent

Leave the server running and open a second terminal in the same folder.

```bash
claude mcp add --transport http shop http://localhost:3000/api/mcp --header "Authorization: Bearer $SHOP_TOKEN"
claude "Which products do we sell, and what do they cost us to buy?"
```

Claude lists the three products with their prices. It can't answer the second question, because `costCents` never leaves the server. Every other MCP client connects to the same address.

## 7. Let it change something

In `talvy/entities.ts`, change two imports at the top and add an action at the end of `productsEntity`.

```ts
// talvy/entities.ts, at the top
import { defineAction, type TalvyContext } from "@talvy/core";
import { and, eq, inArray } from "drizzle-orm";
```

```ts
// talvy/entities.ts, inside productsEntity
  actions: {
    archive: defineAction({
      risk: "irreversible",
      description: "Take products out of the shop",
      params: {},
      authorize: ({ ctx }) => ctx.roles.includes("admin"),
      summarize: ({ rows }) => `Archive ${rows.map((row) => String(row["name"])).join(", ")}`,
      execute: async ({ ctx, ids, tx }) => {
        await tx
          .update(products)
          .set({ status: "archived" })
          .where(and(eq(products.orgId, ctx.tenantId), inArray(products.id, ids.map(Number))));
      },
    }),
  },
```

```bash
claude "Archive the lamp"
```

Nothing changes yet. Claude answers with a link to `/approvals/…`, where you read "Archive Lamp" and approve it. Agents have no tool for that. With `risk: "reversible"`, the action runs right away.

## 8. Check it

```bash
npx @talvy/cli audit
```

The audit looks for private columns that agents can read, rows without an owner filter and missing pieces, and says how to fix each one. Run it in CI with `--fail-under 80`.

## Before you deploy

- Read your own session in `talvy/context.ts`. Agents don't have the cookies of your site, so [MCP and ChatGPT](mcp-and-chatgpt.md) shows how they sign in.
- Set `APP_URL` to the address of your site, so that the approval links point there.
- Read `talvy/entities.ts` again. `init` finds private columns by their names, and only you know the rest.
- Teach your coding agent to use Talvy with `npx @talvy/cli skill install`.

See [many-to-many relations](many-to-many.md) to filter documents by tag and load their visible tags in one call.
