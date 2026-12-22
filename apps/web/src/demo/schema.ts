import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const products = sqliteTable("products", {
  id: integer("id").primaryKey(),
  sku: text("sku").notNull(),
  name: text("name").notNull(),
  category: text("category").notNull(),
  priceCents: integer("price_cents").notNull(),
  stock: integer("stock").notNull(),
  supplierId: integer("supplier_id").notNull(),
  wholesaleCostCents: integer("wholesale_cost_cents").notNull(),
});
