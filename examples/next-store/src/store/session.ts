import { cookies } from "next/headers";
import { mintSessionToken, SESSION_COOKIE_NAME, SESSION_MAX_AGE_SECONDS, verifySessionToken } from "../talvy/auth";
import type { Shopper } from "./cart";

export async function readShopper(): Promise<Shopper | null> {
  const token = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
  return token === undefined ? null : verifySessionToken(token);
}

/** Gives a visitor a guest account the first time they put something in the cart. */
export async function signInGuest(): Promise<Shopper> {
  const { token, ctx } = await mintSessionToken();
  (await cookies()).set(SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: SESSION_MAX_AGE_SECONDS,
  });
  return ctx;
}
