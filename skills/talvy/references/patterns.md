# Talvy v0.3 code patterns

## PostgreSQL entity and session store (`@talvy/drizzle/pg`)

```ts
import { createTalvyRuntime, defineAction, type TalvyContext } from "@talvy/core";
import {
  createDrizzlePgEntity,
  createDrizzlePgSessionStore,
  type DrizzlePgDb,
} from "@talvy/drizzle/pg";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { products, reviews } from "./schema.js";

const reviewSchema = z.object({
  id: z.number().int(),
  authorName: z.string(),
  rating: z.number().int(),
  comment: z.string(),
  reviewerEmail: z.string(),
});

const productSchema = z.object({
  id: z.number().int(),
  tenantId: z.string(),
  name: z.string(),
  priceCents: z.number().int(),
  wholesaleCostCents: z.number().int(),
  reviews: z.array(reviewSchema),
});

export function buildPgRuntime(db: DrizzlePgDb) {
  const productsEntity = createDrizzlePgEntity({
    name: "products",
    db,
    table: products,
    schema: productSchema,
    expose: ["id", "name", "priceCents"],
    scope: (ctx, table) => eq(table.tenantId, ctx.tenantId),
    relations: {
      reviews: {
        table: reviews,
        localKey: "id",
        targetKey: "productId",
        cardinality: "many",
        lazy: true,
        maxItemsPerParent: 5,
        expose: ["id", "authorName", "rating", "comment"],
        scope: (ctx, table) => eq(table.tenantId, ctx.tenantId),
      },
    },
    actions: {
      archive: defineAction({
        risk: "irreversible",
        params: { reason: z.string().min(1) },
        authorize: ({ ctx }) => ctx.roles.includes("admin"),
        summarize: ({ rows, params }) =>
          `Archive ${rows.length} product(s): ${params.reason}`,
        execute: async ({ ids, tx }) => {
          for (const id of ids) {
            if (typeof id === "number") {
              await tx.delete(products).where(eq(products.id, id));
            }
          }
          return { archived: ids.length };
        },
      }),
    },
  });

  return createTalvyRuntime<TalvyContext>({
    entities: [productsEntity],
    store: createDrizzlePgSessionStore(db),
    optimization: { maxResponseTokens: 1200, deduplicate: true },
  });
}
```

## MySQL entity and session store (`@talvy/drizzle/mysql`)

```ts
import {
  createDrizzleMysqlEntity,
  createDrizzleMysqlSessionStore,
  ensureTalvyMysqlSessionStoreSchema,
} from "@talvy/drizzle/mysql";
```

Use the same config shape as PostgreSQL with `mysqlTable` definitions. Call `ensureTalvyMysqlSessionStoreSchema(client)` during setup or apply `TALVY_MYSQL_SESSION_STORE_DDL` in migrations.

## Prisma entity and session store (`@talvy/prisma`)

```ts
import { createTalvyRuntime, type TalvyContext } from "@talvy/core";
import {
  createPrismaEntity,
  createPrismaSessionStore,
  type PrismaSessionStoreClient,
} from "@talvy/prisma";
import { z } from "zod";

const orderSchema = z.object({
  id: z.number().int(),
  tenantId: z.string(),
  status: z.string(),
  totalCents: z.number().int(),
  internalCostCents: z.number().int(),
});

export function buildPrismaRuntime(prisma: PrismaSessionStoreClient) {
  const ordersEntity = createPrismaEntity({
    name: "orders",
    prisma,
    model: "order",
    schema: orderSchema,
    expose: ["id", "status", "totalCents"],
    // Set containsMode: "insensitive" for PostgreSQL only; SQLite and MySQL use the default ("default").
    scope: (ctx) => ({ tenantId: ctx.tenantId }),
  });

  return createTalvyRuntime<TalvyContext>({
    entities: [ordersEntity],
    store: createPrismaSessionStore(prisma),
    optimization: { maxResponseTokens: 1200, deduplicate: true },
  });
}
```

## Next.js discovery manifest and WebMCP browser registration

Server route `src/app/.well-known/talvy.json/route.ts`:

```ts
import { createTalvyWellKnownHandler } from "@talvy/next";
import { getRuntime } from "../../../talvy/runtime";

export async function GET() {
  const runtime = await getRuntime();
  const handler = createTalvyWellKnownHandler({
    runtime,
    name: "Acme Store",
    endpoints: { rpc: "/api/talvy", mcp: "/api/mcp" },
  });
  return handler();
}
```

Client initialization:

```ts
import { createTalvyClient } from "@talvy/client";
import { registerTalvyWebMcp } from "@talvy/client/webmcp";

export async function initBrowserTools() {
  const client = createTalvyClient({ endpoint: "/api/talvy" });
  return registerTalvyWebMcp({
    manifestUrl: "/.well-known/talvy.json",
    client,
  });
}
```
