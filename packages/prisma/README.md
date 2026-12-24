# @talvy/prisma

Turns Prisma models into [Talvy](https://www.npmjs.com/package/@talvy/core) entities that AI agents can read and change, and keeps Talvy's sessions in the same database.

```bash
npm install @talvy/core @talvy/prisma zod
```

It works with Prisma 6 and 7. Prisma 8 has a different client and isn't supported yet.

Append Talvy's six session models to your schema, then migrate. On MySQL, use `TALVY_PRISMA_MYSQL_SESSION_SCHEMA`.

```bash
node --input-type=module -e 'import { TALVY_PRISMA_SESSION_SCHEMA as models } from "@talvy/prisma"; console.log("\n" + models)' >> prisma/schema.prisma
npx prisma migrate dev --name talvy_session
npx prisma generate
```

```ts
// src/talvy/runtime.ts
import { createTalvyRuntime } from "@talvy/core";
import { createPrismaEntity, createPrismaSessionStore } from "@talvy/prisma";
import { z } from "zod";
import { prisma } from "@/lib/prisma";

// Prisma returns Date objects, and entities can only expose JSON scalars.
const isoDate = z.preprocess((v) => (v instanceof Date ? v.toISOString() : v), z.string());

const invoicesEntity = createPrismaEntity({
  name: "invoices",
  description: "Invoices with their customer",
  prisma,
  model: "invoice", // The client property, as in prisma.invoice
  schema: z.object({
    id: z.string(),
    number: z.string(),
    status: z.string(),
    total: z.coerce.number(), // Decimal
    issuedAt: isoDate,
    customer: z.object({ id: z.string(), name: z.string() }).nullable(),
  }),
  expose: ["id", "number", "status", "total", "issuedAt"],
  scope: (ctx) => ({ orgId: ctx.tenantId }),
  filters: { number: ["contains"], status: ["eq"], total: ["gte", "lte"] },
  relations: {
    customer: {
      model: "customer",
      localKey: "customerId",
      expose: ["id", "name"],
      scope: (ctx) => ({ orgId: ctx.tenantId }),
    },
  },
});

export const talvyRuntime = createTalvyRuntime({
  entities: [invoicesEntity],
  store: createPrismaSessionStore(prisma),
});
```

- `expose` is an allowlist and becomes the `select` of every query.
- A `scope` has to return a condition for every caller. Prisma ignores a field set to `undefined`, so Talvy denies the read when it finds one.
- Write actions with `definePrismaAction(prisma, { … })`. It is `defineAction` from `@talvy/core` with a typed `tx`, Prisma's transaction client. Nothing scopes `tx` for you, so repeat the tenant condition in every `where`. An action that calls another service sets `execution: "external"` and gets no `tx`.
- `contains` is case-sensitive on PostgreSQL unless you set `containsMode: "insensitive"`. SQLite and MySQL reject that option.
- An eager relation without a `scope` must have the name of the Prisma relation field.

The package doesn't depend on `@prisma/client`. It only calls the client you pass in.

ESM only. Needs Node 22.12 or later and Zod 4.5 or later. For the full guide, run `npx @talvy/cli skill print references/databases.md`.
