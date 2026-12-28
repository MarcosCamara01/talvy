# Quickstart with Next.js and Prisma

You build a small shop that Claude Code can read. It never sees what the products cost you, and it can only archive one after you approve it. That takes about five minutes.

Talvy works with Prisma 6 and 7. Prisma 8 has a different client and isn't supported yet, so this guide pins version 7. A plain `npm install prisma` would install 8.

If you already have an app with Prisma, start at [step 2](#2-write-the-entities), or [try Talvy there without a migration](try-in-memory.md).

## 1. Create a shop

The guide uses SQLite, which needs no server.

```bash
npx create-next-app@latest shop --yes
cd shop
npm install @prisma/client@7 @prisma/adapter-libsql@7
npm install --save-dev prisma@7 tsx
```

```prisma
// prisma/schema.prisma
generator client {
  provider = "prisma-client"
  output   = "../generated/prisma"
}

datasource db {
  provider = "sqlite"
}

model Product {
  id         Int    @id @default(autoincrement())
  orgId      String
  name       String
  status     String @default("active")
  priceCents Int
  costCents  Int
}
```

```ts
// prisma.config.ts
import { defineConfig } from "prisma/config";

export default defineConfig({
  schema: "prisma/schema.prisma",
  datasource: { url: "file:./shop.db" },
});
```

```ts
// lib/prisma.ts
import { PrismaLibSql } from "@prisma/adapter-libsql";
import { PrismaClient } from "../generated/prisma/client";

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

export const prisma =
  globalForPrisma.prisma ?? new PrismaClient({ adapter: new PrismaLibSql({ url: "file:./shop.db" }) });

// The dev server loads this file again after every change.
if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = prisma;
```

For PostgreSQL, set `provider = "postgresql"` in the schema, put your address in `prisma.config.ts`, and use `new PrismaPg({ connectionString })` from `@prisma/adapter-pg@7` as the adapter. The rest stays the same.

## 2. Write the entities

```bash
npx @talvy/cli init --database
npm install @modelcontextprotocol/sdk @talvy/client @talvy/core @talvy/mcp @talvy/next @talvy/prisma @talvy/react zod
```

Talvy needs Zod 4.5 or later. In an app that still uses Zod 3, install Zod 4 anyway and change the existing imports to `zod/v3`. [More about Zod versions](zod-compatibility.md).

`init` reads your schema and writes the files that agents and pages go through. Add `--dry-run` to see what it would do first.

| File | What it does |
| --- | --- |
| `talvy/entities.ts` | Says which fields, rows and filters each model offers |
| `talvy/runtime.ts` | Runs the queries and keeps the sessions |
| `talvy/context.ts` | Says who is signed in |
| `talvy/mcp-context.ts` | Says who an agent works for |
| `app/api/talvy/[...talvy]/route.ts` | Serves your pages |
| `app/api/mcp/route.ts` | Serves agents |
| `app/.well-known/talvy.json/route.ts` | Tells agents what the shop offers |
| `app/approvals/[id]/page.tsx` | Lets a person approve what an agent asked for |
| `components/talvy/StarterCard.tsx` | Shows the rows on a page |

Open `talvy/entities.ts`. `costCents` is missing from `expose` because its name looks private, and `productScope` compares `orgId` with the company of the person who asks.

## 3. Create the tables

Talvy keeps its sessions and approvals in your database. The first command adds their models to your schema.

```bash
node --input-type=module -e 'import { TALVY_PRISMA_SESSION_SCHEMA as models } from "@talvy/prisma"; console.log("\n" + models)' >> prisma/schema.prisma
npx prisma migrate dev --name init
npx prisma generate
```

If your `datasource` lists several `schemas`, add `@@schema("public")` to each Talvy model before you migrate.

```ts
// prisma/seed.ts
import { prisma } from "../lib/prisma";

const data = [
  { orgId: "acme", name: "Desk", priceCents: 24900, costCents: 9000 },
  { orgId: "acme", name: "Lamp", priceCents: 1999, costCents: 500 },
  { orgId: "acme", name: "Chair", priceCents: 8900, costCents: 4100 },
  { orgId: "globex", name: "Robot arm", priceCents: 990000, costCents: 700000 },
];

prisma.product.createMany({ data }).then(() => process.exit());
```

```bash
npx tsx prisma/seed.ts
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

In `talvy/entities.ts`, import `definePrismaAction` at the top and add an action at the end of `productEntity`.

```ts
// talvy/entities.ts, at the top
import { createPrismaEntity, definePrismaAction } from "@talvy/prisma";
```

```ts
// talvy/entities.ts, inside productEntity
  actions: {
    archive: definePrismaAction(prisma, {
      risk: "irreversible",
      description: "Take products out of the shop",
      params: {},
      authorize: ({ ctx }) => ctx.roles.includes("admin"),
      summarize: ({ rows }) => `Archive ${rows.map((row) => String(row["name"])).join(", ")}`,
      execute: async ({ ctx, ids, tx }) => {
        await tx.product.updateMany({
          where: { id: { in: ids.map(Number) }, orgId: ctx.tenantId },
          data: { status: "archived" },
        });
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
