import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createTalvyRuntime,
  defineAction,
  isTalvyError,
  type TalvyContext,
} from "@talvy/core";
import {
  TALVY_PRISMA_MYSQL_SESSION_SCHEMA,
  TALVY_PRISMA_SESSION_SCHEMA,
  createPrismaEntity,
  createPrismaSessionStore,
} from "../src/index.js";

const require = createRequire(import.meta.url);
const testDir = dirname(fileURLToPath(import.meta.url));
const prismaPackageDir = resolve(testDir, "..");
const prismaBin = require.resolve("prisma/build/index.js");
const tscBin = require.resolve("typescript/bin/tsc");

const acmeCtx: TalvyContext = {
  tenantId: "tenant_acme",
  userId: "user_alice",
  sessionId: "sess_real_prisma_1",
  roles: ["admin"],
};

const globexCtx: TalvyContext = {
  tenantId: "tenant_globex",
  userId: "user_bob",
  sessionId: "sess_real_prisma_2",
  roles: ["admin"],
};

const supplierSchema = z.object({
  id: z.number().int(),
  tenantId: z.string(),
  name: z.string(),
  secretMargin: z.number(),
});

const reviewSchema = z.object({
  id: z.number().int(),
  tenantId: z.string(),
  productId: z.number().int(),
  authorName: z.string(),
  rating: z.number().int(),
  reviewerEmail: z.string(),
});

const productSchema = z.object({
  id: z.number().int(),
  tenantId: z.string(),
  name: z.string(),
  priceCents: z.number().int(),
  stock: z.number().int(),
  supplierId: z.number().int().nullable(),
  wholesaleCostCents: z.number().int(),
  supplier: supplierSchema.nullable(),
  reviews: z.array(reviewSchema),
});

let tempRoot: string | undefined;
let disconnectClient: (() => Promise<void>) | undefined;

afterAll(async () => {
  if (disconnectClient !== undefined) {
    await disconnectClient().catch(() => undefined);
  }
  if (tempRoot !== undefined) {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

describe("@talvy/prisma real generated Prisma 6 SQLite client", () => {
  it(
    "passes tsc --strict uncast with a real PrismaClient and executes queries, literal wildcards, scoped eager relations, lazy expand, transactions, atomic UI events, and single-use confirmations",
    async () => {
      tempRoot = await mkdtemp(join(tmpdir(), "talvy-real-prisma-"));
      const schemaDir = join(tempRoot, "prisma");
      const generatedDir = join(tempRoot, "generated");
      const dbPath = join(tempRoot, "test.db");
      await mkdir(schemaDir, { recursive: true });

      const schemaContent = `
datasource db {
  provider = "sqlite"
  url      = env("DATABASE_URL")
}

generator client {
  provider = "prisma-client-js"
  output   = "../generated"
}

model Supplier {
  id           Int       @id
  tenantId     String    @map("tenant_id")
  name         String
  secretMargin Float     @map("secret_margin")
  products     Product[]
}

model Product {
  id                 Int       @id
  tenantId           String    @map("tenant_id")
  name               String
  priceCents         Int       @map("price_cents")
  stock              Int
  supplierId         Int?      @map("supplier_id")
  wholesaleCostCents Int       @map("wholesale_cost_cents")
  supplier           Supplier? @relation(fields: [supplierId], references: [id])
  reviews            Review[]
}

model Review {
  id            Int     @id
  tenantId      String  @map("tenant_id")
  productId     Int     @map("product_id")
  authorName    String  @map("author_name")
  rating        Int
  reviewerEmail String  @map("reviewer_email")
  product       Product @relation(fields: [productId], references: [id])
}

${TALVY_PRISMA_SESSION_SCHEMA}
`;

      const schemaPath = join(schemaDir, "schema.prisma");
      await writeFile(schemaPath, schemaContent, "utf8");
      await writeFile(
        join(tempRoot, "package.json"),
        JSON.stringify({ name: "talvy-real-prisma-probe", type: "module" }),
        "utf8",
      );
      await symlink(
        join(prismaPackageDir, "node_modules"),
        join(tempRoot, "node_modules"),
        "dir",
      );

      const prismaEnv = {
        ...process.env,
        DATABASE_URL: `file:${dbPath}`,
      };

      execFileSync(
        process.execPath,
        [prismaBin, "generate", "--schema", schemaPath],
        { cwd: prismaPackageDir, env: prismaEnv, stdio: "pipe" },
      );

      execFileSync(
        process.execPath,
        [prismaBin, "db", "push", "--schema", schemaPath, "--skip-generate"],
        { cwd: prismaPackageDir, env: prismaEnv, stdio: "pipe" },
      );

      const typecheckEntry = join(tempRoot, "typecheck-probe.ts");
      await writeFile(
        typecheckEntry,
        [
          'import { z } from "zod";',
          `import { createPrismaEntity, createPrismaSessionStore } from ${JSON.stringify(
            resolve(prismaPackageDir, "dist/index.js"),
          )};`,
          'import { PrismaClient } from "./generated/index.js";',
          "",
          "const prisma = new PrismaClient();",
          "const store = createPrismaSessionStore(prisma);",
          "const supplierSchema = z.object({ id: z.number().int(), name: z.string() });",
          "const productSchema = z.object({",
          "  id: z.number().int(),",
          "  name: z.string(),",
          "  supplier: supplierSchema.nullable(),",
          "});",
          "const entity = createPrismaEntity({",
          '  name: "products",',
          "  prisma,",
          '  model: "product",',
          "  schema: productSchema,",
          '  expose: ["id", "name"],',
          "  scope: (ctx) => ({ tenantId: ctx.tenantId }),",
          "  relations: {",
          "    supplier: {",
          '      model: "supplier",',
          '      localKey: "supplierId",',
          '      targetKey: "id",',
          '      cardinality: "one",',
          "      lazy: false,",
          '      expose: ["id", "name"],',
          "      scope: (ctx) => ({ tenantId: ctx.tenantId }),",
          "    },",
          "  },",
          "});",
          "void store;",
          "void entity;",
          "",
        ].join("\n"),
        "utf8",
      );

      const tsconfigPath = join(tempRoot, "tsconfig.json");
      await writeFile(
        tsconfigPath,
        JSON.stringify(
          {
            compilerOptions: {
              target: "ES2023",
              lib: ["ES2023"],
              module: "ESNext",
              moduleResolution: "Bundler",
              strict: true,
              noUncheckedIndexedAccess: true,
              exactOptionalPropertyTypes: true,
              isolatedModules: true,
              verbatimModuleSyntax: true,
              skipLibCheck: true,
              noEmit: true,
            },
            include: ["typecheck-probe.ts"],
          },
          null,
          2,
        ),
        "utf8",
      );

      try {
        execFileSync(process.execPath, [tscBin, "-p", tsconfigPath], {
          encoding: "utf8",
          stdio: "pipe",
        });
      } catch (error) {
        const stdout =
          typeof error === "object" && error !== null && "stdout" in error
            ? String(error.stdout)
            : "";
        const stderr =
          typeof error === "object" && error !== null && "stderr" in error
            ? String(error.stderr)
            : "";
        throw new Error(`Real PrismaClient tsc --strict failed:\n${stdout}\n${stderr}`);
      }

      // Import the generated PrismaClient and run real SQLite operations end-to-end
      const generatedEntryUrl = pathToFileURL(join(generatedDir, "index.js")).href;
      const prismaModule = (await import(generatedEntryUrl)) as {
        readonly PrismaClient: new (options: {
          readonly datasources: { readonly db: { readonly url: string } };
        }) => {
          $disconnect(): Promise<void>;
          $transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T>;
          supplier: { createMany(args: unknown): Promise<unknown> };
          product: {
            createMany(args: unknown): Promise<unknown>;
            update(args: unknown): Promise<unknown>;
          };
          review: { createMany(args: unknown): Promise<unknown> };
          talvySession: Record<string, (...args: never[]) => PromiseLike<unknown>>;
          talvyRef: Record<string, (...args: never[]) => PromiseLike<unknown>>;
          talvyLedgerEntry: Record<string, (...args: never[]) => PromiseLike<unknown>>;
          talvyUiEvent: Record<string, (...args: never[]) => PromiseLike<unknown>>;
          talvyConfirmation: Record<string, (...args: never[]) => PromiseLike<unknown>>;
        };
      };

      const prisma = new prismaModule.PrismaClient({
        datasources: { db: { url: `file:${dbPath}` } },
      });
      disconnectClient = () => prisma.$disconnect();

      await prisma.supplier.createMany({
        data: [
          { id: 1, tenantId: "tenant_acme", name: "Beta Audio", secretMargin: 0.4 },
          { id: 2, tenantId: "tenant_globex", name: "AAA Globex", secretMargin: 0.8 },
          { id: 3, tenantId: "tenant_acme", name: "Alpha Keys", secretMargin: 0.3 },
        ],
      });

      await prisma.product.createMany({
        data: [
          {
            id: 10,
            tenantId: "tenant_acme",
            name: "100% Pure_Sound Headphones",
            priceCents: 19900,
            stock: 8,
            supplierId: 1,
            wholesaleCostCents: 9000,
          },
          {
            id: 11,
            tenantId: "tenant_acme",
            name: "CrossTenant Linked Mic",
            priceCents: 14900,
            stock: 15,
            supplierId: 2,
            wholesaleCostCents: 5000,
          },
          {
            id: 12,
            tenantId: "tenant_acme",
            name: "Plain Mechanical Board",
            priceCents: 16900,
            stock: 12,
            supplierId: 3,
            wholesaleCostCents: 6000,
          },
          {
            id: 20,
            tenantId: "tenant_globex",
            name: "Globex Only Device",
            priceCents: 9900,
            stock: 30,
            supplierId: 2,
            wholesaleCostCents: 2000,
          },
        ],
      });

      await prisma.review.createMany({
        data: [
          {
            id: 103,
            tenantId: "tenant_acme",
            productId: 10,
            authorName: "Carol",
            rating: 5,
            reviewerEmail: "carol@private.internal",
          },
          {
            id: 101,
            tenantId: "tenant_acme",
            productId: 10,
            authorName: "Alice",
            rating: 5,
            reviewerEmail: "alice@private.internal",
          },
          {
            id: 102,
            tenantId: "tenant_acme",
            productId: 10,
            authorName: "Bob",
            rating: 4,
            reviewerEmail: "bob@private.internal",
          },
          {
            id: 104,
            tenantId: "tenant_globex",
            productId: 10,
            authorName: "Mallory",
            rating: 1,
            reviewerEmail: "mallory@evil.internal",
          },
        ],
      });

      const store = createPrismaSessionStore(prisma as never);
      const productsEntity = createPrismaEntity({
        name: "products",
        prisma: prisma as never,
        model: "product",
        schema: productSchema,
        expose: ["id", "name", "priceCents", "stock"],
        scope: (ctx) => ({ tenantId: ctx.tenantId }),
        relations: {
          supplier: {
            model: "supplier",
            localKey: "supplierId",
            targetKey: "id",
            cardinality: "one",
            lazy: false,
            expose: ["id", "name"],
            scope: (ctx) => ({ tenantId: ctx.tenantId }),
          },
          reviews: {
            model: "review",
            localKey: "id",
            targetKey: "productId",
            cardinality: "many",
            lazy: true,
            maxItemsPerParent: 2,
            expose: ["id", "authorName", "rating"],
            scope: (ctx) => ({ tenantId: ctx.tenantId }),
          },
        },
        actions: {
          restock: defineAction({
            risk: "irreversible",
            params: { delta: z.number().int().min(1) },
            authorize: ({ ctx }) => ctx.roles.includes("admin"),
            summarize: ({ rows, params }) => `Restock ${rows.length} by ${params.delta}`,
            execute: async ({ rows, params, tx }) => {
              const txClient = tx as {
                product: { update(args: unknown): Promise<unknown> };
              };
              for (const row of rows) {
                await txClient.product.update({
                  where: { id: Number(row["id"]) },
                  data: { stock: Number(row["stock"]) + params.delta },
                });
              }
              return { updated: rows.length };
            },
          }),
        },
      });

      const runtime = createTalvyRuntime({
        entities: [productsEntity],
        store,
      });

      // 1. Default containsMode works on SQLite AND literal '%' and '_' do not act as SQL wildcards
      const percentRes = await runtime.query(acmeCtx, "products", {
        name_contains: "%",
      });
      expect(percentRes.card.ids).toEqual([10]);
      expect(percentRes.card.rows[0]?.["supplier"]).toEqual({
        id: 1,
        name: "Beta Audio",
      });
      expect("wholesaleCostCents" in (percentRes.card.rows[0] ?? {})).toBe(false);

      const underscoreRes = await runtime.query(acmeCtx, "products", {
        name_contains: "_",
      });
      expect(underscoreRes.card.ids).toEqual([10]);

      // 2. Scoped eager to-one relation hydrates before parseRow AND sorting by scoped relation never leaks out-of-scope values
      const sortedBySupplier = await runtime.query(acmeCtx, "products", {
        orderBy: "supplier.name:asc",
      });
      // Product 12 -> Alpha Keys, Product 10 -> Beta Audio, Product 11 -> null (Globex supplier "AAA Globex" MUST NOT sort first!)
      expect(sortedBySupplier.card.ids).toEqual([12, 10, 11]);
      expect(sortedBySupplier.card.rows[2]?.["supplier"]).toBeNull();

      // 3. loadByIds with scoped eager relation works cleanly without crashing
      const loaded = await productsEntity.adapter.loadByIds({
        ctx: acmeCtx,
        ids: [10, 11],
      });
      expect(loaded).toHaveLength(2);
      expect(loaded.find((r) => r["id"] === 10)?.["supplier"]).toEqual({
        id: 1,
        name: "Beta Audio",
      });
      expect(loaded.find((r) => r["id"] === 11)?.["supplier"]).toBeNull();

      // 4. Lazy 1:N expand is deterministically ordered by id asc, capped at 2, and tenant-scoped
      const expanded = await runtime.expand(acmeCtx, "products", {
        ids: [10],
        relations: ["reviews"],
      });
      expect(expanded.items[0]?.data["reviews"]).toEqual([
        { id: 101, authorName: "Alice", rating: 5 },
        { id: 102, authorName: "Bob", rating: 4 },
      ]);

      // 5. consumePendingUiEvents runs on tx without SQLite deadlock and never loses or duplicates events
      await store.appendUiEvent(acmeCtx, {
        entity: "products",
        eventType: "query",
        summary: { category: "audio" },
      });
      await store.appendUiEvent(acmeCtx, {
        entity: "products",
        eventType: "expand",
        summary: { relations: ["reviews"] },
      });

      const [batchA, batchB] = await Promise.all([
        store.consumePendingUiEvents(acmeCtx, 1),
        store.consumePendingUiEvents(acmeCtx, 1),
      ]);
      const allClaimed = [...batchA, ...batchB];
      expect(allClaimed).toHaveLength(2);
      expect(allClaimed.map((e) => e.eventType).sort()).toEqual(["expand", "query"]);

      const afterConsume = await store.consumePendingUiEvents(acmeCtx, 2);
      expect(afterConsume).toEqual([]);

      // 6. Action inside $transaction + atomic single-use confirmation consumption
      const staged = await runtime.executeAction(
        acmeCtx,
        "products",
        "restock",
        { ids: [10], params: { delta: 4 } },
        { actor: "agent" },
      );
      expect(staged.status).toBe("awaiting_human_confirmation");
      if (staged.status !== "awaiting_human_confirmation") {
        throw new Error("Expected confirmation");
      }

      const [c1, c2] = await Promise.allSettled([
        runtime.confirmAction(acmeCtx, staged.confirmation.confirmationId),
        runtime.confirmAction(acmeCtx, staged.confirmation.confirmationId),
      ]);
      expect([c1, c2].filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const rej = [c1, c2].find((r) => r.status === "rejected");
      expect(rej?.status).toBe("rejected");
      if (rej?.status === "rejected" && isTalvyError(rej.reason)) {
        expect(rej.reason.code).toBe("CONFIRMATION_CONSUMED");
      }

      const afterRestock = await runtime.query(acmeCtx, "products", { id: 10 });
      expect(afterRestock.card.rows[0]?.["stock"]).toBe(12);

      // Cross-tenant isolation check
      const globexOnly = await runtime.query(globexCtx, "products", {});
      expect(globexOnly.card.ids).toEqual([20]);

      // MySQL Prisma schema export includes @db.Text annotations
      expect(TALVY_PRISMA_MYSQL_SESSION_SCHEMA).toContain("@db.Text");
      expect(TALVY_PRISMA_MYSQL_SESSION_SCHEMA).toContain("@db.VarChar(191)");
    },
    30_000,
  );
});
