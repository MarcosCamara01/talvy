import {
  createTalvyRuntime,
  type TalvyContext,
  type TalvyRuntime,
} from "@talvy/core";
import { createDrizzleSessionStore, type DrizzleSqliteDb } from "@talvy/drizzle";
import { and, desc, eq } from "drizzle-orm";
import { getStoreDb, getStoreDbUrl, isBenchmarkStore } from "../db/client";
import { cartItems, favorites, orders } from "../db/schema";
import { listCategories } from "../store/catalog";
import { createStoreEntities } from "./entities";

export interface RecentOrderSummary {
  readonly id: string;
  readonly totalCents: number;
  readonly itemCount: number;
  readonly status: string;
  readonly createdAt: number;
}

export interface StoreLiveState extends Record<string, unknown> {
  readonly userId: string;
  readonly favoriteProductIds: readonly number[];
  readonly cartCount: number;
  readonly cartTotalCents: number;
  readonly orderCount: number;
  readonly recentOrders: readonly RecentOrderSummary[];
}

export interface StoreRuntimeHandle {
  readonly runtime: TalvyRuntime<TalvyContext>;
  readonly getLiveState: (ctx: TalvyContext) => Promise<StoreLiveState>;
}

let runtimePromise: Promise<StoreRuntimeHandle> | null = null;
let runtimeDbUrl: string | null = null;

async function queryLiveState(
  db: DrizzleSqliteDb,
  ctx: TalvyContext,
): Promise<StoreLiveState> {
  const [favoriteRows, cartRows, orderRows] = await Promise.all([
    db
      .select({ productId: favorites.productId })
      .from(favorites)
      .where(
        and(eq(favorites.tenantId, ctx.tenantId), eq(favorites.userId, ctx.userId)),
      ),
    db
      .select({
        quantity: cartItems.quantity,
        unitPriceCents: cartItems.unitPriceCents,
      })
      .from(cartItems)
      .where(
        and(eq(cartItems.tenantId, ctx.tenantId), eq(cartItems.userId, ctx.userId)),
      ),
    db
      .select({
        id: orders.id,
        totalCents: orders.totalCents,
        itemCount: orders.itemCount,
        status: orders.status,
        createdAt: orders.createdAt,
      })
      .from(orders)
      .where(and(eq(orders.tenantId, ctx.tenantId), eq(orders.userId, ctx.userId)))
      .orderBy(desc(orders.createdAt)),
  ]);

  let cartCount = 0;
  let cartTotalCents = 0;
  for (const row of cartRows) {
    cartCount += row.quantity;
    cartTotalCents += row.unitPriceCents * row.quantity;
  }

  return {
    userId: ctx.userId,
    favoriteProductIds: favoriteRows.map((row) => row.productId),
    cartCount,
    cartTotalCents,
    orderCount: orderRows.length,
    recentOrders: orderRows.slice(0, 5),
  };
}

async function initStoreRuntime(): Promise<StoreRuntimeHandle> {
  const { db } = await getStoreDb();
  const store = createDrizzleSessionStore(db);
  const rawCategories = await listCategories(db);
  const [firstCategory, ...restCategories] = rawCategories;
  const categories: readonly [string, ...string[]] | undefined =
    firstCategory !== undefined ? [firstCategory, ...restCategories] : undefined;
  const entities = createStoreEntities(db, {
    ratingsAndDetails: isBenchmarkStore(),
    ...(categories !== undefined ? { categories } : {}),
  });

  const runtime = createTalvyRuntime<TalvyContext>({
    entities,
    store,
    optimization: {
      maxResponseTokens: 1200,
      deduplicate: true,
    },
  });

  return {
    runtime,
    getLiveState: (ctx) => queryLiveState(db, ctx),
  };
}

export async function getStoreRuntime(): Promise<StoreRuntimeHandle> {
  const url = getStoreDbUrl();
  if (runtimePromise === null || runtimeDbUrl !== url) {
    runtimeDbUrl = url;
    runtimePromise = initStoreRuntime();
  }
  return runtimePromise;
}
