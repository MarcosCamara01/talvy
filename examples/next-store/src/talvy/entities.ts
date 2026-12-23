import { defineAction, type AnyCompiledEntity, type TalvyContext } from "@talvy/core";
import {
  drizzleEntity,
  type DrizzleSqliteDb,
  type DrizzleSqliteTx,
} from "@talvy/drizzle";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import {
  cartItems,
  favorites,
  orders,
  productDetails,
  productRatings,
  products,
  reviews,
  suppliers,
} from "../db/schema";
import { readCart } from "../store/cart";

const DEFAULT_CATEGORIES: readonly [string, ...string[]] = [
  "audio",
  "keyboards",
  "desks",
  "accessories",
];

const supplierRelationSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  country: z.string(),
  rating: z.number(),
});

const reviewRelationSchema = z.object({
  id: z.number().int(),
  authorName: z.string(),
  rating: z.number().int(),
  comment: z.string(),
});

const exposedProductRowSchema = z.object({
  id: z.number().int(),
  sku: z.string(),
  name: z.string(),
  category: z.string(),
  priceUsd: z.number(),
  stock: z.number().int(),
  supplier: supplierRelationSchema,
});

const cartItemBaseSchema = z.object({
  id: z.string(),
  productId: z.number().int(),
  productName: z.string(),
  quantity: z.number().int(),
});

const exposedCartItemRowSchema = cartItemBaseSchema.extend({
  unitPriceUsd: z.number(),
});

const orderBaseSchema = z.object({
  id: z.string(),
  itemCount: z.number().int(),
  status: z.string(),
  createdAt: z.number().int(),
});

function centsToUsd(cents: number): number {
  return Math.round(cents) / 100;
}

function usdToCents(usd: unknown): number {
  return Math.round(Number(usd) * 100);
}

function isInStock(row: Record<string, unknown>): boolean {
  return exposedProductRowSchema.parse(row).stock > 0;
}

function formatDollarsFromCents(cents: number): string {
  return (cents / 100).toFixed(2);
}

export interface StoreEntitiesOptions {
  /** Shows the average rating of every product, and its description on demand, as `/store` does. */
  readonly ratingsAndDetails?: boolean;
  /** Distinct catalog categories used to build the enum constraint on `category`. */
  readonly categories?: readonly [string, ...string[]];
}

export function createStoreEntities(
  db: DrizzleSqliteDb,
  options: StoreEntitiesOptions = {},
): readonly AnyCompiledEntity<TalvyContext>[] {
  const categories = options.categories ?? DEFAULT_CATEGORIES;
  const productBaseSchema = z.object({
    id: z.number().int(),
    sku: z.string(),
    name: z.string(),
    category: z.enum(categories),
    stock: z.number().int(),
    supplier: supplierRelationSchema,
    reviews: z.array(reviewRelationSchema).optional(),
    rating: z.object({ average: z.number().nullable(), reviewCount: z.number().int() }).nullable().optional(),
    details: z.object({ description: z.string() }).nullable().optional(),
  });

  const productsEntity = drizzleEntity({
    name: "products",
    db,
    table: products,
    schema: productBaseSchema,
    expose: ["id", "sku", "name", "category", "stock"],
    computed: {
      priceUsd: {
        schema: z.number(),
        from: ["priceCents"],
        compute: (row) => centsToUsd(Number(row["priceCents"])),
        mapFilter: {
          column: "priceCents",
          toSourceValue: usdToCents,
          fromAggregate: centsToUsd,
        },
      },
    },
    relations: {
      supplier: {
        table: suppliers,
        localKey: "supplierId",
        targetKey: "id",
        join: "inner",
        expose: ["id", "name", "country", "rating"],
      },
      reviews: {
        table: reviews,
        localKey: "id",
        targetKey: "productId",
        cardinality: "many",
        lazy: true,
        maxItemsPerParent: 5,
        expose: ["id", "authorName", "rating", "comment"],
      },
      ...(options.ratingsAndDetails === true
        ? {
            rating: {
              table: productRatings,
              localKey: "id",
              targetKey: "productId",
              expose: ["average", "reviewCount"],
            },
            details: {
              table: productDetails,
              localKey: "id",
              targetKey: "productId",
              lazy: true,
              expose: ["description"],
            },
          }
        : {}),
    },
    defaultOrderBy: { field: "priceUsd", direction: "asc" },
    defaultLimit: 20,
    maxRows: 50,
    description: "Storefront hardware catalog with supplier details",
    actions: {
      toggleFavorite: defineAction<
        Record<string, never>,
        Record<string, unknown>,
        TalvyContext,
        DrizzleSqliteTx
      >({
        risk: "reversible",
        description: "Toggle favorite status for selected product(s)",
        params: {},
        authorize: ({ ctx }) => ctx.roles.includes("buyer"),
        execute: async ({ ctx, rows, tx }) => {
          const toggled: Array<{ readonly productId: number; readonly favorited: boolean }> =
            [];

          for (const rawRow of rows) {
            const product = exposedProductRowSchema.parse(rawRow);
            const existing = await tx
              .select({ id: favorites.id })
              .from(favorites)
              .where(
                and(
                  eq(favorites.tenantId, ctx.tenantId),
                  eq(favorites.userId, ctx.userId),
                  eq(favorites.productId, product.id),
                ),
              )
              .limit(1);

            const found = existing[0];
            if (found !== undefined) {
              await tx.delete(favorites).where(eq(favorites.id, found.id));
              toggled.push({ productId: product.id, favorited: false });
            } else {
              await tx.insert(favorites).values({
                id: `fav_${globalThis.crypto.randomUUID()}`,
                tenantId: ctx.tenantId,
                userId: ctx.userId,
                productId: product.id,
                createdAt: Date.now(),
              });
              toggled.push({ productId: product.id, favorited: true });
            }
          }

          return { toggled };
        },
      }),

      addToCart: defineAction<
        { readonly quantity: z.ZodOptional<z.ZodNumber> },
        Record<string, unknown>,
        TalvyContext,
        DrizzleSqliteTx
      >({
        risk: "reversible",
        description: "Add selected product(s) to the current user cart",
        params: {
          quantity: z.number().int().min(1).max(20).exactOptional(),
        },
        authorize: ({ ctx }) => ctx.roles.includes("buyer"),
        available: ({ row }) => isInStock(row),
        guard: ({ rows }) => {
          const soldOut = rows
            .filter((row) => !isInStock(row))
            .map((row) => exposedProductRowSchema.parse(row).name);
          return soldOut.length === 0
            ? { ok: true }
            : { ok: false, reason: `Out of stock: ${soldOut.join(", ")}.` };
        },
        execute: async ({ ctx, rows, params, tx }) => {
          const delta = params.quantity ?? 1;
          const added: Array<{
            readonly cartItemId: string;
            readonly productId: number;
            readonly quantity: number;
          }> = [];

          for (const rawRow of rows) {
            const product = exposedProductRowSchema.parse(rawRow);
            const unitPriceCents = usdToCents(product.priceUsd);
            const existingRows = await tx
              .select({
                id: cartItems.id,
                quantity: cartItems.quantity,
              })
              .from(cartItems)
              .where(
                and(
                  eq(cartItems.tenantId, ctx.tenantId),
                  eq(cartItems.userId, ctx.userId),
                  eq(cartItems.productId, product.id),
                ),
              )
              .limit(1);

            const existing = existingRows[0];
            if (existing !== undefined) {
              const nextQty = Math.min(20, existing.quantity + delta);
              await tx
                .update(cartItems)
                .set({
                  quantity: nextQty,
                  productName: product.name,
                  unitPriceCents,
                })
                .where(eq(cartItems.id, existing.id));
              added.push({
                cartItemId: existing.id,
                productId: product.id,
                quantity: nextQty,
              });
            } else {
              const cartItemId = `cart_${globalThis.crypto.randomUUID()}`;
              await tx.insert(cartItems).values({
                id: cartItemId,
                tenantId: ctx.tenantId,
                userId: ctx.userId,
                productId: product.id,
                productName: product.name,
                unitPriceCents,
                quantity: delta,
                createdAt: Date.now(),
              });
              added.push({
                cartItemId,
                productId: product.id,
                quantity: delta,
              });
            }
          }

          const { totalCents } = await readCart(tx, ctx);
          return { added, cartTotalUsd: centsToUsd(totalCents) };
        },
      }),
    },
  });

  const cartItemsEntity = drizzleEntity({
    name: "cartItems",
    db,
    table: cartItems,
    schema: cartItemBaseSchema,
    expose: ["id", "productId", "productName", "quantity"],
    computed: {
      unitPriceUsd: {
        schema: z.number(),
        from: ["unitPriceCents"],
        compute: (row) => centsToUsd(Number(row["unitPriceCents"])),
        mapFilter: {
          column: "unitPriceCents",
          toSourceValue: usdToCents,
          fromAggregate: centsToUsd,
        },
      },
    },
    scope: (ctx, table) =>
      and(eq(table.tenantId, ctx.tenantId), eq(table.userId, ctx.userId)),
    defaultOrderBy: { field: "productName", direction: "asc" },
    defaultLimit: 50,
    maxRows: 50,
    description: "Shopping cart line items scoped to the signed-in buyer",
    actions: {
      setQuantity: defineAction<
        { readonly quantity: z.ZodNumber },
        Record<string, unknown>,
        TalvyContext,
        DrizzleSqliteTx
      >({
        risk: "reversible",
        description: "Set quantity for selected cart item(s)",
        params: {
          quantity: z.number().int().min(1).max(20),
        },
        authorize: ({ ctx }) => ctx.roles.includes("buyer"),
        execute: async ({ ctx, rows, params, tx }) => {
          const itemIds = rows.map((rawRow) => exposedCartItemRowSchema.parse(rawRow).id);
          await tx
            .update(cartItems)
            .set({ quantity: params.quantity })
            .where(
              and(
                eq(cartItems.tenantId, ctx.tenantId),
                eq(cartItems.userId, ctx.userId),
                inArray(cartItems.id, itemIds),
              ),
            );
          return { updatedIds: itemIds, quantity: params.quantity };
        },
      }),

      remove: defineAction<
        Record<string, never>,
        Record<string, unknown>,
        TalvyContext,
        DrizzleSqliteTx
      >({
        risk: "reversible",
        description: "Remove selected item(s) from the shopping cart",
        params: {},
        authorize: ({ ctx }) => ctx.roles.includes("buyer"),
        execute: async ({ ctx, rows, tx }) => {
          const itemIds = rows.map((rawRow) => exposedCartItemRowSchema.parse(rawRow).id);
          await tx
            .delete(cartItems)
            .where(
              and(
                eq(cartItems.tenantId, ctx.tenantId),
                eq(cartItems.userId, ctx.userId),
                inArray(cartItems.id, itemIds),
              ),
            );
          return { removedIds: itemIds };
        },
      }),

      checkout: defineAction<
        Record<string, never>,
        Record<string, unknown>,
        TalvyContext,
        DrizzleSqliteTx
      >({
        risk: "irreversible",
        description: "Place a confirmed order for the selected cart items",
        params: {},
        authorize: ({ ctx }) => ctx.roles.includes("buyer"),
        guard: ({ rows }) => {
          if (rows.length === 0) {
            return { ok: false, reason: "Cannot checkout an empty cart." };
          }
          return { ok: true };
        },
        summarize: ({ rows }) => {
          let totalCents = 0;
          let itemCount = 0;
          for (const rawRow of rows) {
            const item = exposedCartItemRowSchema.parse(rawRow);
            totalCents += usdToCents(item.unitPriceUsd) * item.quantity;
            itemCount += item.quantity;
          }
          return `Place order for ${itemCount} item(s) totaling $${formatDollarsFromCents(totalCents)}`;
        },
        execute: async ({ ctx, rows, tx }) => {
          const parsedRows = rows.map((rawRow) => exposedCartItemRowSchema.parse(rawRow));
          const itemIds = parsedRows.map((item) => item.id);
          let totalCents = 0;
          let itemCount = 0;
          for (const item of parsedRows) {
            totalCents += usdToCents(item.unitPriceUsd) * item.quantity;
            itemCount += item.quantity;
          }

          const orderId = `ord_${globalThis.crypto.randomUUID().slice(0, 12)}`;
          const createdAt = Date.now();

          await tx.insert(orders).values({
            id: orderId,
            tenantId: ctx.tenantId,
            userId: ctx.userId,
            totalCents,
            itemCount,
            status: "confirmed",
            createdAt,
          });

          await tx
            .delete(cartItems)
            .where(
              and(
                eq(cartItems.tenantId, ctx.tenantId),
                eq(cartItems.userId, ctx.userId),
                inArray(cartItems.id, itemIds),
              ),
            );

          return {
            orderId,
            totalCents,
            totalUsd: centsToUsd(totalCents),
            itemCount,
            status: "confirmed",
            createdAt,
          };
        },
      }),
    },
  });

  const ordersEntity = drizzleEntity({
    name: "orders",
    db,
    table: orders,
    schema: orderBaseSchema,
    expose: ["id", "itemCount", "status", "createdAt"],
    computed: {
      totalUsd: {
        schema: z.number(),
        from: ["totalCents"],
        compute: (row) => centsToUsd(Number(row["totalCents"])),
        mapFilter: {
          column: "totalCents",
          toSourceValue: usdToCents,
          fromAggregate: centsToUsd,
        },
      },
    },
    scope: (ctx, table) =>
      and(eq(table.tenantId, ctx.tenantId), eq(table.userId, ctx.userId)),
    defaultOrderBy: { field: "createdAt", direction: "desc" },
    defaultLimit: 20,
    maxRows: 50,
    description: "Read-only order history scoped to the signed-in buyer",
  });

  return [productsEntity, cartItemsEntity, ordersEntity];
}
