import {
  createScopeRequest,
  createTalvyRuntime,
  isTalvyError,
  type TalvyContext,
} from "@talvy/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createPrismaEntity,
  createPrismaSessionStore,
  definePrismaAction,
} from "../src/index.js";
import { openRealPrisma, type RealPrisma } from "./helpers/real-client.js";

interface TestModels {
  readonly category: { createMany(args: unknown): Promise<unknown> };
  readonly supplier: { createMany(args: unknown): Promise<unknown> };
  readonly product: {
    createMany(args: unknown): Promise<unknown>;
    update(args: unknown): Promise<unknown>;
  };
  readonly productNote: { createMany(args: unknown): Promise<unknown> };
  readonly tag: { createMany(args: unknown): Promise<unknown> };
  readonly productPrivateTag: { createMany(args: unknown): Promise<unknown> };
  readonly order: { createMany(args: unknown): Promise<unknown> };
}

const aliceCtx: TalvyContext = {
  tenantId: "tenant_a",
  userId: "alice",
  sessionId: "sess_hybrid_alice",
  roles: ["customer"],
};

let real: RealPrisma | undefined;

function getPrisma(): RealPrisma["client"] & TestModels {
  if (real === undefined) {
    throw new Error("Real Prisma client was not initialized");
  }
  return real.client as RealPrisma["client"] & TestModels;
}

function expectTalvyErrorSync(fn: () => unknown, code: string): void {
  try {
    fn();
    expect.unreachable(`Expected TalvyError("${code}")`);
  } catch (error) {
    expect(isTalvyError(error)).toBe(true);
    if (isTalvyError(error)) {
      expect(error.code).toBe(code);
    }
  }
}

beforeAll(async () => {
  real = await openRealPrisma(`
model Category {
  id       Int       @id
  name     String
  visible  Boolean
  products Product[]
}

model Supplier {
  id                  Int       @id
  secretVendorName    String    @map("secret_vendor_name")
  wholesaleMarginCode String    @map("wholesale_margin_code")
  products            Product[]
}

model Product {
  id              Int                 @id
  name            String
  priceCents      Int                 @map("price_cents")
  published       Boolean
  categoryId      Int                 @map("category_id")
  supplierId      Int                 @map("supplier_id")
  category        Category            @relation(fields: [categoryId], references: [id])
  supplier        Supplier            @relation(fields: [supplierId], references: [id])
  notes           ProductNote[]
  tags            Tag[]
  privateTagLinks ProductPrivateTag[]
}

model ProductNote {
  id        Int     @id
  productId Int     @map("product_id")
  tenantId  String  @map("tenant_id")
  body      String
  product   Product @relation(fields: [productId], references: [id])
}

model Tag {
  id              Int                 @id
  label           String
  publicVisible   Boolean             @map("public_visible")
  products        Product[]
  privateTagLinks ProductPrivateTag[]
}

model ProductPrivateTag {
  productId Int     @map("product_id")
  tagId     Int     @map("tag_id")
  product   Product @relation(fields: [productId], references: [id])
  tag       Tag     @relation(fields: [tagId], references: [id])
  @@id([productId, tagId])
}

model Order {
  id         Int    @id
  tenantId   String @map("tenant_id")
  totalCents Int    @map("total_cents")
}
`);

  const prisma = getPrisma();

  await prisma.category.createMany({
    data: [
      { id: 10, name: "Lighting", visible: true },
      { id: 11, name: "Hidden Internal", visible: false },
    ],
  });

  await prisma.supplier.createMany({
    data: [
      { id: 20, secretVendorName: "Apex Factory LLC", wholesaleMarginCode: "MARGIN-88-GOLD" },
      { id: 21, secretVendorName: "Shadow Works", wholesaleMarginCode: "MARGIN-42-TIER" },
    ],
  });

  await prisma.product.createMany({
    data: [
      { id: 1, name: "Desk Lamp", priceCents: 4900, published: true, categoryId: 10, supplierId: 20 },
      { id: 2, name: "Internal Spec Lamp", priceCents: 6500, published: true, categoryId: 11, supplierId: 21 },
      { id: 3, name: "Unreleased Draft Lamp", priceCents: 9900, published: false, categoryId: 10, supplierId: 20 },
    ],
  });

  await prisma.productNote.createMany({
    data: [
      { id: 100, productId: 1, tenantId: "tenant_a", body: "Tenant A priority note" },
      { id: 101, productId: 1, tenantId: "tenant_b", body: "Tenant B confidential note" },
      { id: 102, productId: 2, tenantId: "tenant_a", body: "Tenant A hidden-category note" },
    ],
  });

  await prisma.tag.createMany({
    data: [
      { id: 30, label: "Featured", publicVisible: true },
      { id: 31, label: "50%_Promo", publicVisible: true },
      { id: 32, label: "Internal Only", publicVisible: false },
    ],
  });

  await prisma.product.update({
    where: { id: 1 },
    data: { tags: { connect: [{ id: 30 }, { id: 32 }] } },
  });

  await prisma.product.update({
    where: { id: 2 },
    data: { tags: { connect: [{ id: 30 }] } },
  });

  await prisma.productPrivateTag.createMany({
    data: [
      { productId: 1, tagId: 30 },
      { productId: 1, tagId: 31 },
    ],
  });

  await prisma.order.createMany({
    data: [
      { id: 500, tenantId: "tenant_a", totalCents: 4900 },
      { id: 501, tenantId: "tenant_b", totalCents: 9900 },
    ],
  });
}, 60_000);

afterAll(() => real?.close());

function createFixture() {
  const prisma = getPrisma();

  const tags = createPrismaEntity({
    name: "tags",
    access: "public",
    prisma,
    model: "tag",
    schema: z.object({
      id: z.number().int(),
      label: z.string(),
    }),
    expose: ["id", "label"],
    scope: () => ({ publicVisible: true }),
  });

  const products = createPrismaEntity({
    name: "products",
    access: "public",
    prisma,
    model: "product",
    schema: z.object({
      id: z.number().int(),
      name: z.string(),
      priceCents: z.number().int(),
      categoryId: z.number().int(),
      category: z.object({ name: z.string() }).nullable(),
      supplier: z
        .object({
          secretVendorName: z.string(),
          wholesaleMarginCode: z.string(),
        })
        .nullable(),
      notes: z.array(z.object({ id: z.number().int(), body: z.string() })),
    }),
    expose: ["id", "name", "priceCents", "categoryId"],
    scope: () => ({ published: true }),
    relations: {
      category: {
        access: "public",
        model: "category",
        localKey: "categoryId",
        expose: ["name"],
        scope: () => ({ visible: true }),
      },
      supplier: {
        model: "supplier",
        localKey: "supplierId",
        cardinality: "one",
        lazy: true,
        expose: ["secretVendorName", "wholesaleMarginCode"],
      },
      notes: {
        model: "productNote",
        localKey: "id",
        targetKey: "productId",
        cardinality: "many",
        lazy: true,
        expose: ["id", "body"],
        scope: (ctx) => ({ tenantId: ctx.tenantId }),
      },
      tags: {
        kind: "manyToMany",
        access: "public",
        target: tags,
      },
      privateTags: {
        kind: "manyToMany",
        target: tags,
        through: {
          relation: "privateTagLinks",
          target: "tag",
        },
      },
    },
    actions: {
      estimateShipping: definePrismaAction(prisma, {
        access: "public",
        risk: "reversible",
        params: { country: z.string().min(2) },
        authorize: () => true,
        execute: async ({ rows, params }) => ({
          country: params.country,
          productIds: rows.map((row) => row["id"]),
          estimatedCents: rows.length * 750,
        }),
      }),
      archiveProduct: definePrismaAction(prisma, {
        risk: "reversible",
        params: { reason: z.string().min(1) },
        authorize: ({ ctx }) => ctx.roles.includes("admin"),
        execute: async ({ ids, params }) => ({
          archivedIds: ids,
          reason: params.reason,
        }),
      }),
    },
  });

  const orders = createPrismaEntity({
    name: "orders",
    prisma,
    model: "order",
    schema: z.object({
      id: z.number().int(),
      totalCents: z.number().int(),
    }),
    expose: ["id", "totalCents"],
    scope: (ctx) => ({ tenantId: ctx.tenantId }),
  });

  const store = createPrismaSessionStore(prisma);
  const saveRefSpy = vi.spyOn(store, "saveRef");
  const appendLedgerEntrySpy = vi.spyOn(store, "appendLedgerEntry");
  const appendUiEventSpy = vi.spyOn(store, "appendUiEvent");
  const createConfirmationSpy = vi.spyOn(store, "createConfirmation");

  const runtime = createTalvyRuntime({
    entities: [tags, products, orders],
    store,
  });

  const expectZeroStoreWrites = (): void => {
    expect(saveRefSpy).not.toHaveBeenCalled();
    expect(appendLedgerEntrySpy).not.toHaveBeenCalled();
    expect(appendUiEventSpy).not.toHaveBeenCalled();
    expect(createConfirmationSpy).not.toHaveBeenCalled();
  };

  return {
    prisma,
    tags,
    products,
    orders,
    store,
    runtime,
    expectZeroStoreWrites,
  };
}

describe("Prisma hybrid public and private entities (real Prisma 6 SQLite)", () => {
  it("queries public products anonymously with category scope enforcement, omits ref, writes 0 session records, and keeps private entities fail-closed", async () => {
    const { runtime, expectZeroStoreWrites } = createFixture();
    expect(runtime.hasPublicSurface).toBe(true);

    const anonProducts = await runtime.query(null, "products", { orderBy: "id:asc" });
    expect(anonProducts.card.rows).toEqual([
      { id: 1, name: "Desk Lamp", priceCents: 4900, categoryId: 10, category: { name: "Lighting" } },
      { id: 2, name: "Internal Spec Lamp", priceCents: 6500, categoryId: 11, category: null },
    ]);
    expect(anonProducts.ref).toBeUndefined();
    expect(anonProducts.card.ref).toBeUndefined();
    expectZeroStoreWrites();

    await expect(runtime.query(null, "orders")).rejects.toSatisfy(
      (error: unknown) => isTalvyError(error) && error.code === "UNAUTHORIZED",
    );
    expectZeroStoreWrites();
  });

  it("blocks anonymous where-filter oracles and direct adapter access on unscoped private direct and M2M relations before touching SQLite", async () => {
    const { products, runtime, expectZeroStoreWrites } = createFixture();
    const queriesBefore = real?.queries.length ?? 0;

    await expect(
      runtime.executeAction(null, "products", "estimateShipping", {
        where: { "supplier.wholesaleMarginCode": { contains: "MARGIN" } },
        expect: "unique",
        params: { country: "ES" },
      }),
    ).rejects.toSatisfy((error: unknown) => {
      if (!isTalvyError(error) || error.code !== "UNAUTHORIZED") {
        return false;
      }
      return (
        !error.message.includes("MARGIN") &&
        !error.message.includes("Apex") &&
        !error.message.includes("wholesaleMarginCode")
      );
    });

    const adapterExpand = products.adapter.expand;
    if (adapterExpand === undefined) {
      throw new Error("Expected Prisma adapter to implement expand()");
    }

    await expect(
      adapterExpand({
        ctx: null,
        request: createScopeRequest(null),
        parentIds: [1],
        relations: ["supplier"],
      }),
    ).rejects.toSatisfy((error: unknown) => isTalvyError(error) && error.code === "UNAUTHORIZED");

    await expect(
      products.adapter.select({
        ctx: null,
        request: createScopeRequest(null),
        filters: {},
        conditions: [
          {
            path: "supplier.wholesaleMarginCode",
            column: "wholesaleMarginCode",
            relationName: "supplier",
            operator: "contains",
            kind: "string",
            value: "MARGIN",
          },
        ],
        orderBy: { field: "id", direction: "asc" },
        limit: 10,
        offset: 0,
        aggregate: { kind: "count" },
      }),
    ).rejects.toSatisfy((error: unknown) => isTalvyError(error) && error.code === "UNAUTHORIZED");

    await expect(
      adapterExpand({
        ctx: null,
        request: createScopeRequest(null),
        parentIds: [1],
        relations: ["privateTags"],
      }),
    ).rejects.toSatisfy((error: unknown) => isTalvyError(error) && error.code === "UNAUTHORIZED");

    await expect(
      products.adapter.select({
        ctx: null,
        request: createScopeRequest(null),
        filters: {},
        conditions: [
          {
            path: "privateTags.label",
            column: "label",
            relationName: "privateTags",
            operator: "contains",
            kind: "string",
            value: "50%_",
          },
        ],
        orderBy: { field: "id", direction: "asc" },
        limit: 10,
        offset: 0,
        aggregate: { kind: "count" },
      }),
    ).rejects.toSatisfy((error: unknown) => isTalvyError(error) && error.code === "UNAUTHORIZED");

    expect(real?.queries.slice(queriesBefore)).toEqual([]);
    expectZeroStoreWrites();
  });

  it("denies anonymous access to private lazy and private M2M relations while serving public M2M relations with 0 store writes", async () => {
    const { runtime, expectZeroStoreWrites } = createFixture();

    await expect(
      runtime.query(null, "products", { include: ["notes"] }),
    ).rejects.toSatisfy((error: unknown) => isTalvyError(error) && error.code === "UNAUTHORIZED");

    await expect(
      runtime.expand(null, "products", { ids: [1], relations: ["notes"] }),
    ).rejects.toSatisfy((error: unknown) => isTalvyError(error) && error.code === "UNAUTHORIZED");

    await expect(
      runtime.query(null, "products", { include: ["privateTags"] }),
    ).rejects.toSatisfy((error: unknown) => isTalvyError(error) && error.code === "UNAUTHORIZED");

    await expect(
      runtime.expand(null, "products", { ids: [1], relations: ["privateTags"] }),
    ).rejects.toSatisfy((error: unknown) => isTalvyError(error) && error.code === "UNAUTHORIZED");

    await expect(
      runtime.query(null, "products", { where: { "privateTags.label": { contains: "50%_" } } }),
    ).rejects.toSatisfy((error: unknown) => isTalvyError(error) && error.code === "UNAUTHORIZED");

    const publicM2m = await runtime.query(null, "products", {
      orderBy: "id:asc",
      include: ["tags"],
    });
    expect(publicM2m.card.rows).toEqual([
      {
        id: 1,
        name: "Desk Lamp",
        priceCents: 4900,
        categoryId: 10,
        category: { name: "Lighting" },
        tags: [{ id: 30, label: "Featured" }],
      },
      {
        id: 2,
        name: "Internal Spec Lamp",
        priceCents: 6500,
        categoryId: 11,
        category: null,
        tags: [{ id: 30, label: "Featured" }],
      },
    ]);
    expect(publicM2m.ref).toBeUndefined();

    const expandedPublicTags = await runtime.expand(null, "products", {
      ids: [1],
      relations: ["tags"],
    });
    expect(expandedPublicTags.items).toEqual([
      { id: 1, data: { tags: [{ id: 30, label: "Featured" }] } },
    ]);

    expectZeroStoreWrites();
  });

  it("executes public reversible actions anonymously with 0 store writes and rejects private actions", async () => {
    const { runtime, expectZeroStoreWrites } = createFixture();

    const estimate = await runtime.executeAction(null, "products", "estimateShipping", {
      ids: [1],
      params: { country: "ES" },
    });
    expect(estimate).toMatchObject({
      status: "executed",
      done: true,
      data: {
        country: "ES",
        productIds: [1],
        estimatedCents: 750,
      },
    });
    expectZeroStoreWrites();

    await expect(
      runtime.executeAction(null, "products", "estimateShipping", {
        ids: [3],
        params: { country: "ES" },
      }),
    ).rejects.toSatisfy((error: unknown) => isTalvyError(error) && error.code === "NOT_FOUND");

    await expect(
      runtime.executeAction(null, "products", "archiveProduct", {
        ids: [1],
        params: { reason: "discontinued" },
      }),
    ).rejects.toSatisfy((error: unknown) => isTalvyError(error) && error.code === "UNAUTHORIZED");

    expectZeroStoreWrites();
  });

  it("rejects invalid public entity authorizeRead and public irreversible actions at compile time and runtime", () => {
    const prisma = getPrisma();

    expectTalvyErrorSync(
      () =>
        // @ts-expect-error Public Prisma entities cannot combine access: "public" with authorizeRead.
        createPrismaEntity({
          name: "invalidPublicEntity",
          access: "public",
          prisma,
          model: "product",
          schema: z.object({ id: z.number().int() }),
          expose: ["id"],
          authorizeRead: () => true,
        }),
      "INVALID_ENTITY",
    );

    expectTalvyErrorSync(
      () =>
        // @ts-expect-error Public Prisma actions cannot combine access: "public" with risk: "irreversible".
        definePrismaAction(prisma, {
          access: "public",
          risk: "irreversible",
          params: { country: z.string() },
          authorize: () => true,
          execute: async () => ({ ok: true }),
        }),
      "INVALID_ENTITY",
    );
  });

  it("scopes authenticated tenant queries to tenant_a rows only and permits authenticated lazy relations", async () => {
    const { runtime } = createFixture();

    const authOrders = await runtime.query(aliceCtx, "orders", { orderBy: "id:asc" });
    expect(authOrders.card.rows).toEqual([{ id: 500, totalCents: 4900 }]);

    const authProducts = await runtime.query(aliceCtx, "products", {
      orderBy: "id:asc",
      include: ["notes"],
    });
    expect(authProducts.card.rows).toEqual([
      {
        id: 1,
        name: "Desk Lamp",
        priceCents: 4900,
        categoryId: 10,
        category: { name: "Lighting" },
        notes: [{ id: 100, body: "Tenant A priority note" }],
      },
      {
        id: 2,
        name: "Internal Spec Lamp",
        priceCents: 6500,
        categoryId: 11,
        category: null,
        notes: [{ id: 102, body: "Tenant A hidden-category note" }],
      },
    ]);

    const expandedPrivate = await runtime.expand(aliceCtx, "products", {
      ids: [1],
      relations: ["supplier", "privateTags"],
    });
    expect(expandedPrivate.items).toEqual([
      {
        id: 1,
        data: {
          supplier: {
            secretVendorName: "Apex Factory LLC",
            wholesaleMarginCode: "MARGIN-88-GOLD",
          },
          privateTags: [
            { id: 30, label: "Featured" },
            { id: 31, label: "50%_Promo" },
          ],
        },
      },
    ]);

    const literalPrivateM2m = await runtime.query(aliceCtx, "products", {
      where: { "privateTags.label": { contains: "50%_" } },
    });
    expect(literalPrivateM2m.card.ids).toEqual([1]);
  });
});
