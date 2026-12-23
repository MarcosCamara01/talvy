import type { DrizzleSqliteDb } from "@talvy/drizzle";
import { and, asc, count, desc, eq, gt, gte, inArray, lte, sql, type SQL } from "drizzle-orm";
import { productDetails, productRatings, products, reviews, suppliers } from "../db/schema";
import type { ProductSort } from "./sorts";

export interface ProductSearch {
  readonly search?: string;
  readonly category?: string;
  readonly minPriceCents?: number;
  readonly maxPriceCents?: number;
  readonly inStock?: boolean;
  readonly sort: ProductSort;
  readonly page: number;
  readonly pageSize: number;
}

const ORDER_BY: Readonly<Record<ProductSort, readonly SQL[]>> = {
  price_asc: [asc(products.priceCents)],
  price_desc: [desc(products.priceCents)],
  rating_desc: [desc(productRatings.average), desc(productRatings.reviewCount)],
  name_asc: [asc(products.name)],
};

function matching(search: ProductSearch): SQL | undefined {
  const words = (search.search ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  return and(
    ...words.map((word) => gt(sql`instr(lower(${products.name}), ${word})`, 0)),
    search.category !== undefined ? eq(products.category, search.category) : undefined,
    search.minPriceCents !== undefined ? gte(products.priceCents, search.minPriceCents) : undefined,
    search.maxPriceCents !== undefined ? lte(products.priceCents, search.maxPriceCents) : undefined,
    search.inStock === true ? gt(products.stock, 0) : undefined,
  );
}

function selectProducts(db: DrizzleSqliteDb) {
  return db
    .select({
      id: products.id,
      sku: products.sku,
      name: products.name,
      category: products.category,
      priceCents: products.priceCents,
      stock: products.stock,
      description: productDetails.description,
      supplier: {
        id: suppliers.id,
        name: suppliers.name,
        country: suppliers.country,
        rating: suppliers.rating,
      },
      rating: {
        average: productRatings.average,
        reviewCount: productRatings.reviewCount,
      },
    })
    .from(products)
    .innerJoin(suppliers, eq(suppliers.id, products.supplierId))
    .innerJoin(productRatings, eq(productRatings.productId, products.id))
    .leftJoin(productDetails, eq(productDetails.productId, products.id));
}

export type CatalogProduct = Awaited<ReturnType<typeof selectProducts>>[number];

export interface ProductPage {
  readonly products: readonly CatalogProduct[];
  readonly total: number;
  readonly page: number;
  readonly pageCount: number;
}

export async function listProducts(db: DrizzleSqliteDb, search: ProductSearch): Promise<ProductPage> {
  const where = matching(search);
  const [counted] = await db.select({ total: count() }).from(products).where(where);
  const total = counted?.total ?? 0;
  const pageCount = Math.max(1, Math.ceil(total / search.pageSize));
  const page = Math.min(search.page, pageCount);
  const rows = await selectProducts(db)
    .where(where)
    .orderBy(...ORDER_BY[search.sort], asc(products.id))
    .limit(search.pageSize)
    .offset((page - 1) * search.pageSize);
  return { products: rows, total, page, pageCount };
}

export async function getProduct(db: DrizzleSqliteDb, productId: number): Promise<CatalogProduct | undefined> {
  const [product] = await selectProducts(db).where(eq(products.id, productId));
  return product;
}

export async function listCategories(db: DrizzleSqliteDb): Promise<readonly string[]> {
  const rows = await db
    .select({ category: products.category })
    .from(products)
    .groupBy(products.category)
    .orderBy(asc(products.category));
  return rows.map((row) => row.category);
}

export interface ProductReview {
  readonly id: number;
  readonly productId: number;
  readonly authorName: string;
  readonly rating: number;
  readonly comment: string;
  readonly createdAt: number;
}

export async function listReviews(
  db: DrizzleSqliteDb,
  productIds: readonly number[],
): Promise<readonly ProductReview[]> {
  return db
    .select({
      id: reviews.id,
      productId: reviews.productId,
      authorName: reviews.authorName,
      rating: reviews.rating,
      comment: reviews.comment,
      createdAt: reviews.createdAt,
    })
    .from(reviews)
    .where(inArray(reviews.productId, [...productIds]))
    .orderBy(asc(reviews.id));
}
