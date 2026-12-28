# Try Talvy without a migration

You connect Claude Code to a Next.js app that you already have. Talvy adds no table to your database, so there is nothing to migrate and nothing to undo. When you want to keep it, you change one file.

Your app needs tables in Drizzle or models in Prisma. Without them, read [Talvy without an ORM](without-an-orm.md). If you have no app at hand, make the shop from the quickstart with [Drizzle](quickstart-drizzle.md) or [Prisma](quickstart-prisma.md) instead.

## 1. Write the entities

```bash
npx @talvy/cli init --memory
```

`init` reads your schema and prints which columns it leaves out and why. It never connects to your database. It lists missing packages and uses `talvy/*` imports when you already have the umbrella package. With Drizzle it is this one. With Prisma, `@talvy/prisma` takes the place of `@talvy/drizzle`.

```bash
npm install @modelcontextprotocol/sdk @talvy/client @talvy/core @talvy/drizzle @talvy/mcp @talvy/next @talvy/react zod
```

Talvy needs Zod 4.5 or later. [More about Zod versions](zod-compatibility.md).

Open `talvy/entities.ts` and delete the entities that agents don't need. If the CLI found no owner, replace the deny-all scope with the access policy for that table. If your app has a `src` folder, `talvy` is in there.

## 2. Say who is signed in

Until now, every request gets a 401. To look around on your own machine, return somebody who has rows in your database.

```ts
// talvy/context.ts
import type { TalvyContext } from "@talvy/core";

type GetTalvyContext = (req: { headers: Headers }) => Promise<TalvyContext | null>;

export const getTalvyContext: GetTalvyContext = async () => {
  // Read your own session here before you deploy. This keeps the app closed until then.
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

`talvy/entities.ts` compares `tenantId` and `userId` with your owner columns, such as `orgId`.

## 3. Ask something

```bash
export SHOP_TOKEN=$(openssl rand -hex 32)
npm run dev
```

Copy the same SHOP_TOKEN securely into a second terminal in the same folder.

```bash
claude mcp add --transport http my-app http://localhost:3000/api/mcp --header "Authorization: Bearer $SHOP_TOKEN"
claude "What can you read in my-app?"
```

To let agents change something too, [add an action](quickstart-drizzle.md#7-let-it-change-something).

## What the memory store forgets

`init --memory` puts this store in `talvy/runtime.ts`.

```ts
const shared = globalThis as typeof globalThis & { talvySessionStore?: SessionStore };
const store = (shared.talvySessionStore ??= createMemorySessionStore());
```

Your own rows stay in your database. The store only keeps what Talvy remembers about a session, which is the refs to rows, the pending approvals, the history of a chat and what people selected on the page.

**It lives in one process, and a restart loses all of it.** An approval that waits when the server stops is gone, and its link says that the page could not be found. A second server doesn't see it either. On a serverless host, the approval page can run in another process than the agent's request, so approvals fail there at random. Use the memory store on your machine, in tests and for an app that runs as a single process and can lose approvals.

It keeps 1,000 sessions and drops the one that was idle the longest. `createMemorySessionStore({ maxSessions: 5_000 })` keeps more.

The lines with `globalThis` matter. Next.js loads `talvy/runtime.ts` once for the routes and once more for the approval page. Without them, each one gets a store of its own.

## Keep the sessions in your database

Run `npx @talvy/cli init --database --dry-run` to preview the schema and migration steps. Run it again without `--dry-run` to add missing files. Existing files are preserved. In your existing runtime, replace the memory store with the adapter below and apply the schema before serving requests. All instances must share the same database.

| Database | Store |
| --- | --- |
| SQLite with Drizzle | `createDrizzleSessionStore(db)` from `@talvy/drizzle` |
| PostgreSQL with Drizzle | `createDrizzlePgSessionStore(db)` from `@talvy/drizzle/pg` |
| MySQL with Drizzle | `createDrizzleMysqlSessionStore(db)` from `@talvy/drizzle/mysql` |
| Prisma | `createPrismaSessionStore(prisma)` from `@talvy/prisma` |

Then create the tables. With Drizzle, `init` wrote them to `talvy-schema.ts` next to your schema. Add that file to `schema` in `drizzle.config.ts` and migrate.

```bash
npx drizzle-kit generate
npx drizzle-kit migrate
```

With Prisma, follow [step 3 of its quickstart](quickstart-prisma.md#3-create-the-tables).

Nothing else changes. Before you deploy, read [the end of the quickstart](quickstart-drizzle.md#before-you-deploy).
