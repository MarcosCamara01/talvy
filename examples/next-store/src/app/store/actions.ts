"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getStoreDb } from "../../db/client";
import { addToCart, removeFromCart } from "../../store/cart";
import { readShopper, signInGuest } from "../../store/session";

const productIdSchema = z.number().int();
const cartItemIdSchema = z.string();

export async function addOne(productId: number): Promise<void> {
  const id = productIdSchema.parse(productId);
  const shopper = (await readShopper()) ?? (await signInGuest());
  const { db } = await getStoreDb();
  await addToCart(db, shopper, id, 1);
  revalidatePath("/store");
}

export async function removeItem(cartItemId: string): Promise<void> {
  const id = cartItemIdSchema.parse(cartItemId);
  const shopper = await readShopper();
  if (shopper === null) {
    return;
  }
  const { db } = await getStoreDb();
  await removeFromCart(db, shopper, id);
  revalidatePath("/store");
}
