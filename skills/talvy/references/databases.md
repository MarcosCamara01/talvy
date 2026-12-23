# Databases: session tables, column types and adapters

- [Session tables](#session-tables)
- [Column types](#column-types)
- [Relations](#relations)
- [Totals](#totals)
- [SQLite and libSQL](#sqlite-and-libsql)
- [MySQL](#mysql)
- [Prisma](#prisma)
- [Other data sources](#other-data-sources)

## Session tables

Talvy keeps refs, chat history, UI events and pending approvals in five `talvy_*` tables in the app's database. Without them, the first query fails with a missing table error.

### Drizzle

Create them where the app runs its migrations, not inside a request. If the project migrates from a script, add one line to it. The call is safe to repeat.

```ts
// scripts/migrate.ts
import { ensureTalvyPgSessionStoreSchema } from "@talvy/drizzle/pg";
import { db } from "@/db";

await ensureTalvyPgSessionStoreSchema(db);
process.exit(0); // An open database pool keeps the script running.
```

| Database | Function | Argument | Statements for a migration file |
| --- | --- | --- | --- |
| Postgres | `ensureTalvyPgSessionStoreSchema` from `@talvy/drizzle/pg` | the Drizzle `db` | `TALVY_PG_SESSION_STORE_DDL` |
| SQLite, libSQL | `ensureTalvySessionStoreSchema` from `@talvy/drizzle` | the libSQL client, not `db` | `TALVY_SESSION_STORE_DDL` |
| MySQL | `ensureTalvyMysqlSessionStoreSchema` from `@talvy/drizzle/mysql` | the Drizzle `db` | `TALVY_MYSQL_SESSION_STORE_DDL` |

If the project only uses the `drizzle-kit` CLI, put the statements in a custom migration:

```bash
npx drizzle-kit generate --custom --name=talvy_session
node --input-type=module -e 'import { TALVY_PG_SESSION_STORE_DDL as ddl } from "@talvy/drizzle/pg"; console.log(ddl.map((s) => s.trim() + ";").join("\n--> statement-breakpoint\n"))' > drizzle/0001_talvy_session.sql
npx drizzle-kit migrate
```

Write into the file `generate` just created; its number will differ.

Two `drizzle-kit` traps:

- **`drizzle-kit push` drops the Talvy tables**, because they aren't in the app's schema. Add `tablesFilter: ["!talvy_*"]` to `drizzle.config.ts`.
- **Don't re-export Talvy's table objects from the schema file.** `drizzle-kit` loads it with `require`, and `@talvy/drizzle` is ESM only, so it fails with `ERR_PACKAGE_PATH_NOT_EXPORTED`.

### Prisma

Append the models to `schema.prisma`, then migrate and regenerate the client. On MySQL, use `TALVY_PRISMA_MYSQL_SESSION_SCHEMA`.

```bash
node --input-type=module -e 'import { TALVY_PRISMA_SESSION_SCHEMA as models } from "@talvy/prisma"; console.log("\n" + models)' >> prisma/schema.prisma
npx prisma migrate dev --name talvy_session
npx prisma generate
```

## Column types

An exposed field must be a string, number, integer, boolean or enum once parsed, and the Zod schema must accept what the driver returns. A mismatch fails at read time, not at compile time: `INVALID_INPUT: Row failed exposed schema validation`.

| Column | Driver returns | Zod field | Filters that work |
| --- | --- | --- | --- |
| Drizzle `timestamp()`, `date({ mode: "date" })`, SQLite `integer({ mode: "timestamp" })` | `Date` | `isoDate` (below) | none, sort by it instead |
| Drizzle `timestamp({ mode: "string" })`, `date()` | `string` | `z.string()` | `eq` |
| Prisma `DateTime` | `Date` | `isoDate` | `eq` with a full ISO string |
| Postgres and MySQL `numeric`, `decimal` | `string` | `z.coerce.number()` | `eq`, `gte`, `lte` |
| Prisma `Decimal`, `BigInt` | object, `bigint` | `z.coerce.number()` | `eq`, `gte`, `lte` |
| Postgres enum, Prisma enum | `string` | `z.enum([...])` | `eq` |
| Postgres `uuid` | `string` | `z.string()` | `eq` |
| JSON, arrays, bytes | object | can't be exposed | none |

```ts
// src/talvy/fields.ts
import { z } from "zod";

export const isoDate = z.preprocess((v) => (v instanceof Date ? v.toISOString() : v), z.string());
```

- `z.date()` is rejected with `INVALID_ENTITY`. `z.coerce.string()` compiles but returns a string in the server's local time zone.
- Add `.nullable()` for nullable columns: `isoDate.nullable()`.
- There is no date range filter. To offer one, store or generate an integer epoch column and expose that.
- To expose something from a JSON column, add a generated scalar column or a view.

## Relations

A relation needs an entry in `relations` and a key with the same name in the Zod schema.

| | One | Many |
| --- | --- | --- |
| Zod | `z.object({...}).nullable()` | `z.array(z.object({...}))` |
| Config | `localKey`, `targetKey` (default `"id"`) | `cardinality: "many"`, `localKey`, `targetKey` (required) |
| Loaded | Joined into every row, or on demand with `lazy: true` | On demand only, through `{entity}_expand` |
| Size limit | | `maxItemsPerParent`, default 10, maximum 100 |

- **Child tables without a tenant column** (invoice lines, order items) need no `scope` as a relation, because `expand` only accepts parents the user can see. Say so in a comment. As an entity of their own they need one: `exists(db.select(...).from(invoices).where(and(eq(invoices.id, table.invoiceId), eq(invoices.orgId, ctx.tenantId))))` in Drizzle, `{ invoice: { orgId: ctx.tenantId } }` in Prisma.
- **Keep `.nullable()` on a scoped relation even if its foreign key is required.** The scope hides a record that belongs to another tenant. Without `.nullable()`, one such row makes the whole query fail with `INVALID_INPUT`. Handle the `null` in `summarize` and in views. Use `join: "inner"` only to drop those rows on purpose.
- Expanding loads all matching children and trims them in memory. Avoid it for parents with thousands of children; make the child its own entity.
- Filters and sorts use the dotted path in config (`"supplier.name"`) and underscores in queries (`supplier_name_contains`). `orderBy` keeps the dot: `"supplier.name:asc"`.

## Totals

**Aggregates only cover the rows returned.** The `sum_`, `avg_`, `min_` and `max_` options and `total` stop at `limit`, which is 20 by default and never more than `maxRows`. On 250 rows worth 25,000, `sum_priceCents` answers 2,000 and gives no warning.

When people will ask for totals, create a view that groups by tenant and expose it as its own entity:

```sql
create view product_totals as
select org_id, status, count(*)::int as products, sum(price_cents)::int as value_cents
from products group by org_id, status;
```

```ts
// src/talvy/product-totals.ts
import { createDrizzlePgEntity } from "@talvy/drizzle/pg";
import { eq } from "drizzle-orm";
import { integer, pgTable, text } from "drizzle-orm/pg-core";
import { z } from "zod";
import { db } from "@/db";

// Talvy rejects pgView, so describe the view as a table. Keep it out of the file drizzle-kit reads.
const productTotals = pgTable("product_totals", {
  orgId: text("org_id").notNull(),
  status: text("status").notNull(),
  products: integer("products").notNull(),
  valueCents: integer("value_cents").notNull(),
});

export const productTotalsEntity = createDrizzlePgEntity({
  name: "productTotals",
  description: "Number of products and their total value, one row per status. Use this for totals",
  key: "status",
  db,
  table: productTotals,
  schema: z.object({ status: z.string(), products: z.number().int(), valueCents: z.number().int() }),
  expose: ["status", "products", "valueCents"],
  scope: (ctx, table) => eq(table.orgId, ctx.tenantId),
});
```

Without such an entity, say it in the `description` of the original one: "Totals only cover the rows returned, 100 at most".

## SQLite and libSQL

Use `@libsql/client`. With `better-sqlite3`, reads work but every action fails with `Transaction function cannot return a promise`, because its transactions are synchronous.

```ts
// src/talvy/sqlite.ts
import { createClient } from "@libsql/client";
import { createTalvyRuntime } from "@talvy/core";
import {
  createDrizzleSessionStore,
  drizzleEntity,
  ensureTalvySessionStoreSchema,
} from "@talvy/drizzle";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { z } from "zod";
import { notes } from "@/db/sqlite-schema";

const client = createClient({ url: process.env["DATABASE_URL"] ?? "file:./app.db" });
const db = drizzle(client);

const notesEntity = drizzleEntity({
  name: "notes",
  db,
  table: notes,
  schema: z.object({ id: z.number().int(), title: z.string() }),
  expose: ["id", "title"],
  scope: (ctx, table) => eq(table.userId, ctx.userId),
});

export const notesRuntime = createTalvyRuntime({
  entities: [notesEntity],
  store: createDrizzleSessionStore(db),
});

// Call this from the migration script or once at server start.
export const migrateTalvy = () => ensureTalvySessionStoreSchema(client);
```

## MySQL

Same shape as Postgres, from `@talvy/drizzle/mysql`: `createDrizzleMysqlEntity`, `createDrizzleMysqlSessionStore`, `ensureTalvyMysqlSessionStoreSchema`. MySQL has no `.returning()`. To report a count from an action, return `ids.length`: Talvy has already checked that every id exists and is in scope.

## Prisma

If an exposed field is a `Decimal`, give the entity this client. With the normal one, every sum and average of that field comes back as `null`, because Talvy 0.3 can't read Prisma's decimal objects there.

```ts
// src/talvy/prisma-totals.ts
import type { PrismaClient } from "@prisma/client";
import { prisma } from "@/lib/prisma";

export const prismaWithTotals = prisma.$extends({
  query: {
    $allModels: {
      // Turns decimals into strings, which Talvy can add up. JSON has no BigInt, so those become strings here too.
      aggregate: async ({ args, query }) =>
        JSON.parse(
          JSON.stringify(await query(args), (_key, value) => (typeof value === "bigint" ? String(value) : value)),
        ),
    },
  },
}) as unknown as PrismaClient;
```

```ts
// src/talvy/invoices.ts
import type { Prisma } from "@prisma/client";
import {
  createTalvyRuntime,
  defineAction,
  type ActionDefinition,
  type TalvyContext,
} from "@talvy/core";
import { createPrismaEntity, createPrismaSessionStore } from "@talvy/prisma";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { isoDate } from "./fields";
import { prismaWithTotals } from "./prisma-totals";

// defineAction can't infer Prisma's transaction client, so set it once here.
function prismaAction<TParams extends z.ZodRawShape>(
  def: ActionDefinition<Record<string, unknown>, TParams, TalvyContext, Prisma.TransactionClient> & {
    readonly params: TParams;
  },
) {
  return defineAction<TParams, Record<string, unknown>, TalvyContext, Prisma.TransactionClient>(def);
}

export const invoicesEntity = createPrismaEntity({
  name: "invoices",
  prisma: prismaWithTotals, // Or `prisma`, if no exposed field is a Decimal.
  model: "invoice",
  schema: z.object({
    id: z.string(),
    number: z.string(),
    status: z.string(),
    total: z.coerce.number(),
    issuedAt: isoDate,
    customer: z.object({ id: z.string(), name: z.string() }).nullable(),
  }),
  expose: ["id", "number", "status", "total", "issuedAt"],
  scope: (ctx) => ({ orgId: ctx.tenantId }),
  filters: { number: ["eq", "contains"], status: ["eq"], total: ["gte", "lte"] },
  relations: {
    customer: {
      model: "customer",
      localKey: "customerId",
      expose: ["id", "name"],
      scope: (ctx) => ({ orgId: ctx.tenantId }),
    },
  },
  actions: {
    void: prismaAction({
      risk: "irreversible",
      description: "Void open invoices. reason is free text",
      params: { reason: z.string().min(3) },
      authorize: ({ ctx }) => ctx.roles.includes("admin"),
      summarize: ({ rows, params }) =>
        `Void ${rows.map((row) => `${String(row["number"])} (${String(row["total"])})`).join(", ")}. Reason: ${params.reason}`,
      execute: async ({ ctx, ids, tx }) => {
        const result = await tx.invoice.updateMany({
          where: { id: { in: ids.map(String) }, orgId: ctx.tenantId },
          data: { status: "void" },
        });
        return { voided: result.count };
      },
    }),
  },
});

export const invoicesRuntime = createTalvyRuntime({
  entities: [invoicesEntity],
  store: createPrismaSessionStore(prisma),
});
```

- **Prisma ignores `undefined` in `where`.** `{ orgId: undefined }` returns every tenant's rows, and `updateMany` would write to them. That is why the context must never contain an empty `tenantId`.
- `model` is the client property (`prisma.invoiceLine` is `"invoiceLine"`).
- `contains` is case-sensitive on Postgres unless you set `containsMode: "insensitive"`. Leave it unset on SQLite and MySQL, which reject the option.
- An eager relation without a `scope` must be named exactly like the Prisma relation field.
- `createPrismaEntity` rejects the type of any client made with `$extends`, although it works at runtime. Cast it as above.

## Other data sources

`defineEntity` from `@talvy/core` accepts a custom `adapter` with `select`, `loadByIds`, `transaction` and `expand`. The adapter has to apply `ctx` scoping itself. Use the ORM adapters whenever the data is in a SQL database.
