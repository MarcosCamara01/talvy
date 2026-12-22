import { createClient } from "@libsql/client";
import { createTalvyRuntime, type AnyCompiledEntity, type TalvyContext, type TalvyRuntime } from "@talvy/core";
import { createDrizzleSessionStore, drizzleEntity, ensureTalvySessionStoreSchema, type DrizzleSqliteDb } from "@talvy/drizzle";
import { drizzle } from "drizzle-orm/libsql";
import { z } from "zod";
import type { ColumnName } from "./columns";
import { productEntity } from "./entity";
import { products } from "./schema";

const ROWS: readonly (typeof products.$inferInsert)[] = [
  { id: 1, sku: "KB-SPLIT-01", name: "Split Ergonomic Keyboard", category: "keyboards", priceCents: 24900, stock: 18, supplierId: 2, wholesaleCostCents: 14800 },
  { id: 2, sku: "AU-MON-02", name: "Studio Monitor Headphones", category: "audio", priceCents: 19900, stock: 25, supplierId: 1, wholesaleCostCents: 11200 },
  { id: 3, sku: "DK-WAL-03", name: "Standing Walnut Desk", category: "desks", priceCents: 74900, stock: 7, supplierId: 3, wholesaleCostCents: 41200 },
  { id: 4, sku: "AC-DOCK-04", name: "USB-C Dock Pro", category: "accessories", priceCents: 12900, stock: 34, supplierId: 4, wholesaleCostCents: 7900 },
  { id: 5, sku: "KB-LOW-05", name: "Low-Profile Tactile Keyboard", category: "keyboards", priceCents: 16900, stock: 22, supplierId: 2, wholesaleCostCents: 9900 },
  { id: 6, sku: "AU-MIC-06", name: "USB Condenser Microphone", category: "audio", priceCents: 14900, stock: 19, supplierId: 1, wholesaleCostCents: 8400 },
  { id: 7, sku: "DK-ARM-07", name: "Monitor Arm Dual", category: "desks", priceCents: 18900, stock: 15, supplierId: 3, wholesaleCostCents: 10200 },
  { id: 8, sku: "AC-MAT-08", name: "Acoustic Desk Mat", category: "accessories", priceCents: 4900, stock: 60, supplierId: 4, wholesaleCostCents: 2100 },
];

export interface Demo {
  readonly runtime: TalvyRuntime<TalvyContext>;
  readonly ctx: TalvyContext;
  /** Product queries sent since the demo was created, exactly as SQLite received them. */
  readonly sql: readonly string[];
}

/** A Talvy runtime over a fresh in-memory database, so visitors share nothing and nothing piles up. */
async function createDemo(entity: (db: DrizzleSqliteDb) => AnyCompiledEntity<TalvyContext>): Promise<Demo> {
  const client = createClient({ url: ":memory:" });
  const sql: string[] = [];
  const db = drizzle(client, {
    logger: { logQuery: (query) => void (query.startsWith("select") && query.includes('from "products"') && sql.push(query)) },
  });
  await client.execute(
    "CREATE TABLE products (id INTEGER PRIMARY KEY, sku TEXT, name TEXT, category TEXT, price_cents INTEGER, stock INTEGER, supplier_id INTEGER, wholesale_cost_cents INTEGER)",
  );
  await ensureTalvySessionStoreSchema(client);
  await db.insert(products).values([...ROWS]);
  return {
    runtime: createTalvyRuntime<TalvyContext>({ entities: [entity(db)], store: createDrizzleSessionStore(db) }),
    ctx: { tenantId: "site", userId: "visitor", sessionId: crypto.randomUUID(), roles: [] },
    sql,
  };
}

export const createCatalogDemo = (): Promise<Demo> => createDemo(productEntity);

const COLUMN_TYPES: Record<ColumnName, z.ZodType> = {
  id: z.number(),
  sku: z.string(),
  name: z.string(),
  category: z.string(),
  priceCents: z.number(),
  stock: z.number(),
  supplierId: z.number(),
  wholesaleCostCents: z.number(),
};

/** The SQL Talvy sends for a product query when `expose` lists these columns. */
export async function sqlFor(expose: readonly ColumnName[]): Promise<string> {
  const schema = z.object(Object.fromEntries(expose.map((name) => [name, COLUMN_TYPES[name]])));
  const demo = await createDemo((db) => drizzleEntity({ name: "products", db, table: products, schema, expose }));
  await demo.runtime.query(demo.ctx, "products", {}, { recordUiEvent: false });
  const query = demo.sql[0];
  if (query === undefined) throw new Error("The demo runtime sent no product query.");
  return query;
}
