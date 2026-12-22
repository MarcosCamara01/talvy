import { drizzleEntity, type DrizzleSqliteDb } from "@talvy/drizzle";
import { z } from "zod";
import { products } from "./schema";

export const productEntity = (db: DrizzleSqliteDb) =>
  drizzleEntity({
    name: "products",
    db,
    table: products,
    schema: z.object({
      id: z.number(),
      sku: z.string(),
      name: z.string(),
      category: z.string(),
      priceCents: z.number(),
      stock: z.number(),
    }),
    expose: ["id", "sku", "name", "category", "priceCents", "stock"],
    defaultOrderBy: { field: "priceCents", direction: "asc" },
  });
