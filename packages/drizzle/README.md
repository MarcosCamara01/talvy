# @talvy/drizzle

Turns Drizzle tables into [Talvy](https://www.npmjs.com/package/@talvy/core) entities that AI agents can read and change, and keeps Talvy's sessions in the same database.

```bash
npm install @talvy/core @talvy/drizzle drizzle-orm zod
```

| Database | Import from | Entity | Session store |
| --- | --- | --- | --- |
| PostgreSQL | `@talvy/drizzle/pg` | `createDrizzlePgEntity` | `createDrizzlePgSessionStore` |
| SQLite, libSQL | `@talvy/drizzle` | `drizzleEntity` | `createDrizzleSessionStore` |
| MySQL | `@talvy/drizzle/mysql` | `createDrizzleMysqlEntity` | `createDrizzleMysqlSessionStore` |

```ts
// src/talvy/runtime.ts
import { createTalvyRuntime } from "@talvy/core";
import { createDrizzlePgEntity, createDrizzlePgSessionStore } from "@talvy/drizzle/pg";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { products, reviews, suppliers } from "@/db/schema";

const productsEntity = createDrizzlePgEntity({
  name: "products",
  description: "Catalog products with their supplier",
  db,
  table: products,
  schema: z.object({
    id: z.number().int(),
    name: z.string(),
    priceCents: z.number().int(),
    supplier: z.object({ id: z.number().int(), name: z.string() }).nullable(),
    reviews: z.array(z.object({ id: z.number().int(), rating: z.number().int(), body: z.string() })),
  }),
  expose: ["id", "name", "priceCents"],
  scope: (ctx, table) => eq(table.orgId, ctx.tenantId),
  filters: { name: ["contains"], priceCents: ["gte", "lte"], "supplier.name": ["contains"] },
  relations: {
    // One per product, joined into the same query.
    supplier: {
      table: suppliers,
      localKey: "supplierId",
      targetKey: "id",
      expose: ["id", "name"],
      scope: (ctx, table) => eq(table.orgId, ctx.tenantId),
    },
    // Many per product, read only when the agent calls products_expand.
    reviews: {
      table: reviews,
      localKey: "id",
      targetKey: "productId",
      cardinality: "many",
      maxItemsPerParent: 20,
      expose: ["id", "rating", "body"],
      scope: (ctx, table) => eq(table.orgId, ctx.tenantId),
    },
  },
});

export const talvyRuntime = createTalvyRuntime({
  entities: [productsEntity],
  store: createDrizzlePgSessionStore(db),
});
```

- `expose` is an allowlist, so other columns never get into the SQL.
- A `scope` has to return a condition for every caller. If it returns `undefined`, Talvy denies the read.
- `filters` become the parameters of the tool. Here they are `name_contains`, `priceCents_gte`, `priceCents_lte` and `supplier_name_contains`.

## Session tables

Talvy keeps refs, chat history, clicks, selections and pending approvals in six `talvy_*` tables. With `drizzle-kit`, export them from your schema, then run `drizzle-kit generate` and `drizzle-kit migrate`.

```ts
// src/db/talvy-schema.ts
export {
  talvyPgConfirmations,
  talvyPgLedgerEntries,
  talvyPgRefs,
  talvyPgSessions,
  talvyPgUiEvents,
  talvyPgUiState,
} from "@talvy/drizzle/pg";
```

Without `drizzle-kit`, call `ensureTalvyPgSessionStoreSchema(db)` once from a script. SQLite has `ensureTalvySessionStoreSchema(client)`, which takes the libSQL client, and MySQL has `ensureTalvyMysqlSessionStoreSchema(db)`.

## Column types

Exposed fields must be strings, numbers, booleans or enums once Zod has parsed them. A type that doesn't match fails when the row is read, not when you compile.

| Column | Zod field |
| --- | --- |
| `timestamp()`, `integer({ mode: "timestamp" })` | `z.preprocess((v) => (v instanceof Date ? v.toISOString() : v), z.string())` |
| `numeric()`, `decimal()` | `z.coerce.number()` |
| `json()`, arrays | Can't be exposed. Add a column that holds the value you need |

On SQLite, use `@libsql/client`. The transactions of `better-sqlite3` are synchronous, so every action fails there.

ESM only. Needs Node 22.12 or later, Zod 4.5 or later and Drizzle ORM 0.40 or later. For the full guide, run `npx @talvy/cli skill print references/databases.md`.
