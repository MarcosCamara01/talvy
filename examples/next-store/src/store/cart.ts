import type { DrizzleSqliteDb, DrizzleSqliteTx } from "@talvy/drizzle";
import { and, asc, eq } from "drizzle-orm";
import { cartItems, products } from "../db/schema";

export const MAX_QUANTITY = 20;

export interface Shopper {
  readonly tenantId: string;
  readonly userId: string;
}

export interface CartItem {
  readonly id: string;
  readonly productId: number;
  readonly productName: string;
  readonly unitPriceCents: number;
  readonly quantity: number;
}

export interface Cart {
  readonly items: readonly CartItem[];
  readonly totalCents: number;
}

function ownedBy(shopper: Shopper) {
  return and(eq(cartItems.tenantId, shopper.tenantId), eq(cartItems.userId, shopper.userId));
}

export async function readCart(db: DrizzleSqliteDb | DrizzleSqliteTx, shopper: Shopper): Promise<Cart> {
  const items = await db
    .select({
      id: cartItems.id,
      productId: cartItems.productId,
      productName: cartItems.productName,
      unitPriceCents: cartItems.unitPriceCents,
      quantity: cartItems.quantity,
    })
    .from(cartItems)
    .where(ownedBy(shopper))
    .orderBy(asc(cartItems.productName));
  return {
    items,
    totalCents: items.reduce((sum, item) => sum + item.unitPriceCents * item.quantity, 0),
  };
}

export async function addToCart(
  db: DrizzleSqliteDb,
  shopper: Shopper,
  productId: number,
  quantity: number,
): Promise<"added" | "not_found" | "out_of_stock"> {
  return db.transaction(async (tx) => {
    const [product] = await tx
      .select({ name: products.name, priceCents: products.priceCents, stock: products.stock })
      .from(products)
      .where(eq(products.id, productId));
    if (product === undefined) {
      return "not_found";
    }
    if (product.stock === 0) {
      return "out_of_stock";
    }

    const line = and(ownedBy(shopper), eq(cartItems.productId, productId));
    const [existing] = await tx.select({ quantity: cartItems.quantity }).from(cartItems).where(line);
    const current = { productName: product.name, unitPriceCents: product.priceCents };
    if (existing === undefined) {
      await tx.insert(cartItems).values({
        id: `cart_${globalThis.crypto.randomUUID()}`,
        tenantId: shopper.tenantId,
        userId: shopper.userId,
        productId,
        ...current,
        quantity,
        createdAt: Date.now(),
      });
    } else {
      await tx
        .update(cartItems)
        .set({ ...current, quantity: Math.min(MAX_QUANTITY, existing.quantity + quantity) })
        .where(line);
    }
    return "added";
  });
}

export async function removeFromCart(db: DrizzleSqliteDb, shopper: Shopper, cartItemId: string): Promise<boolean> {
  const removed = await db
    .delete(cartItems)
    .where(and(ownedBy(shopper), eq(cartItems.id, cartItemId)))
    .returning({ id: cartItems.id });
  return removed.length > 0;
}
