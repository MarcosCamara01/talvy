"use server";

import { cookies, headers } from "next/headers";
import { SESSION_COOKIE_NAME, verifySessionToken } from "./auth";
import { getStoreRuntime } from "./runtime";

export async function approveCheckout(id: string) {
  const request = await headers();
  const origin = request.get("origin");
  if (!origin || new URL(origin).host !== request.get("host")) throw new Error("Invalid origin");
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  const ctx = token && await verifySessionToken(token);
  if (!ctx || typeof id !== "string") throw new Error("Invalid request");
  const { runtime } = await getStoreRuntime();
  const pending = await runtime.store.getConfirmation(ctx, id);
  if (pending?.entity !== "cartItems" || pending.action !== "checkout") throw new Error("Unknown checkout");
  return runtime.confirmAction(ctx, id);
}
