# talvy

Every [Talvy](https://www.npmjs.com/package/@talvy/core) library in one install. Talvy gives AI agents typed access to the data of your app, checks every call on the server, and waits for a person before it does anything irreversible.

```bash
npm install talvy zod
npm install drizzle-orm @libsql/client   # or the database client you use
```

```ts
// src/runtime.ts
import { createClient } from "@libsql/client";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { createTalvyRuntime } from "talvy";
import { createDrizzleSessionStore, drizzleEntity, ensureTalvySessionStoreSchema } from "talvy/drizzle";
import { z } from "zod";

const client = createClient({ url: "file:demo.db" });
const db = drizzle(client);

const invoices = sqliteTable("invoices", {
  id: integer().primaryKey(),
  orgId: text("org_id").notNull(),
  customer: text().notNull(),
  internalNote: text("internal_note"),
});

const invoicesEntity = drizzleEntity({
  name: "invoices",
  db,
  table: invoices,
  schema: z.object({ id: z.number().int(), customer: z.string() }),
  // An allowlist. `internalNote` never gets into the SELECT.
  expose: ["id", "customer"],
  scope: (ctx, table) => eq(table.orgId, ctx.tenantId),
});

await ensureTalvySessionStoreSchema(client);

export const runtime = createTalvyRuntime({
  entities: [invoicesEntity],
  store: createDrizzleSessionStore(db),
});
```

## Imports

Each subpath re-exports one scoped package. Both names give you the same objects, so you can mix them.

| Import | Same as | Also install |
| --- | --- | --- |
| `talvy`, `talvy/core` | `@talvy/core` | |
| `talvy/core/client` | `@talvy/core/client` | |
| `talvy/drizzle`, `talvy/drizzle/pg`, `talvy/drizzle/mysql` | `@talvy/drizzle` and its subpaths | `drizzle-orm` |
| `talvy/prisma` | `@talvy/prisma` | Your Prisma client |
| `talvy/client`, `talvy/client/protocol`, `talvy/client/webmcp` | `@talvy/client` and its subpaths | |
| `talvy/react` | `@talvy/react` | `react` |
| `talvy/next`, `talvy/next/client` | `@talvy/next` and its subpath | `next` |
| `talvy/mcp` | `@talvy/mcp` | `@modelcontextprotocol/sdk` |
| `talvy/ai-sdk`, `talvy/ai-sdk/client` | `@talvy/ai-sdk` and its subpath | `ai`, `react` |

The packages in the last column are optional peers. npm doesn't install or warn about the ones you leave out, and importing a subpath without its package fails with `ERR_MODULE_NOT_FOUND`.

## Command line

The install includes the command line, so this runs the version in your project.

```bash
npx @talvy/cli audit
npx @talvy/cli init --dry-run
```

Inside `package.json` scripts the command is called `talvy`. The files that `init` writes import from `@talvy/*`. npm finds those packages through this one. With pnpm, install them yourself or change the imports to `talvy/*`.

`audit` in 0.5 finds an entity only when its factory, such as `drizzleEntity`, is imported from `@talvy/*`. It scores entities from `talvy/*` as missing.

For a smaller install, use the scoped packages. This one brings the command line, which needs TypeScript, the AI SDK and the MCP SDK.

ESM only. Needs Node 22.12 or later and Zod 4.5 or later.
