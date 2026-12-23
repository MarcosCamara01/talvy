import {
  index,
  integer,
  real,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";

export {
  TALVY_SESSION_STORE_DDL,
  ensureTalvySessionStoreSchema,
  talvyConfirmations,
  talvyLedgerEntries,
  talvyRefs,
  talvySessions,
  talvyUiEvents,
  talvyUiState,
} from "@talvy/drizzle";

export const suppliers = sqliteTable("suppliers", {
  id: integer("id").primaryKey(),
  name: text("name").notNull(),
  country: text("country").notNull(),
  rating: real("rating").notNull(),
  internalCostMargin: real("internal_cost_margin").notNull(),
  contactEmail: text("contact_email").notNull(),
});

export const products = sqliteTable(
  "products",
  {
    id: integer("id").primaryKey(),
    sku: text("sku").notNull().unique(),
    name: text("name").notNull(),
    category: text("category").notNull(),
    priceCents: integer("price_cents").notNull(),
    stock: integer("stock").notNull(),
    supplierId: integer("supplier_id")
      .notNull()
      .references(() => suppliers.id),
    wholesaleCostCents: integer("wholesale_cost_cents").notNull(),
  },
  (table) => [
    index("idx_products_category").on(table.category),
    index("idx_products_supplier").on(table.supplierId),
  ],
);

export const reviews = sqliteTable(
  "reviews",
  {
    id: integer("id").primaryKey(),
    productId: integer("product_id")
      .notNull()
      .references(() => products.id),
    authorName: text("author_name").notNull(),
    rating: integer("rating").notNull(),
    comment: text("comment").notNull(),
    reviewerEmail: text("reviewer_email").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [index("idx_reviews_product").on(table.productId)],
);

export const productDetails = sqliteTable("product_details", {
  productId: integer("product_id")
    .primaryKey()
    .references(() => products.id),
  description: text("description").notNull(),
});

/** A view over `reviews`. Talvy relations and drizzle joins read it like a table. */
export const productRatings = sqliteTable("product_ratings", {
  productId: integer("product_id").primaryKey(),
  average: real("average"),
  reviewCount: integer("review_count").notNull(),
});

export const favorites = sqliteTable(
  "favorites",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    userId: text("user_id").notNull(),
    productId: integer("product_id")
      .notNull()
      .references(() => products.id),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_favorites_scope_product").on(
      table.tenantId,
      table.userId,
      table.productId,
    ),
  ],
);

export const cartItems = sqliteTable(
  "cart_items",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    userId: text("user_id").notNull(),
    productId: integer("product_id")
      .notNull()
      .references(() => products.id),
    productName: text("product_name").notNull(),
    unitPriceCents: integer("unit_price_cents").notNull(),
    quantity: integer("quantity").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_cart_items_scope_product").on(
      table.tenantId,
      table.userId,
      table.productId,
    ),
  ],
);

export const orders = sqliteTable(
  "orders",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    userId: text("user_id").notNull(),
    totalCents: integer("total_cents").notNull(),
    itemCount: integer("item_count").notNull(),
    status: text("status").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("idx_orders_scope_created").on(
      table.tenantId,
      table.userId,
      table.createdAt,
    ),
  ],
);

export const STORE_DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS suppliers (
    id INTEGER PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    country TEXT NOT NULL,
    rating REAL NOT NULL,
    internal_cost_margin REAL NOT NULL,
    contact_email TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS products (
    id INTEGER PRIMARY KEY NOT NULL,
    sku TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    category TEXT NOT NULL,
    price_cents INTEGER NOT NULL,
    stock INTEGER NOT NULL,
    supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
    wholesale_cost_cents INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_products_category ON products (category)`,
  `CREATE INDEX IF NOT EXISTS idx_products_supplier ON products (supplier_id)`,
  `CREATE TABLE IF NOT EXISTS reviews (
    id INTEGER PRIMARY KEY NOT NULL,
    product_id INTEGER NOT NULL REFERENCES products(id),
    author_name TEXT NOT NULL,
    rating INTEGER NOT NULL,
    comment TEXT NOT NULL,
    reviewer_email TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_reviews_product ON reviews (product_id)`,
  `CREATE TABLE IF NOT EXISTS product_details (
    product_id INTEGER PRIMARY KEY NOT NULL REFERENCES products(id),
    description TEXT NOT NULL
  )`,
  `CREATE VIEW IF NOT EXISTS product_ratings AS
    SELECT products.id AS product_id,
      round(avg(reviews.rating), 2) AS average,
      count(reviews.id) AS review_count
    FROM products LEFT JOIN reviews ON reviews.product_id = products.id
    GROUP BY products.id`,
  `CREATE TABLE IF NOT EXISTS favorites (
    id TEXT PRIMARY KEY NOT NULL,
    tenant_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    product_id INTEGER NOT NULL REFERENCES products(id),
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_favorites_scope_product
    ON favorites (tenant_id, user_id, product_id)`,
  `CREATE TABLE IF NOT EXISTS cart_items (
    id TEXT PRIMARY KEY NOT NULL,
    tenant_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    product_id INTEGER NOT NULL REFERENCES products(id),
    product_name TEXT NOT NULL,
    unit_price_cents INTEGER NOT NULL,
    quantity INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_cart_items_scope_product
    ON cart_items (tenant_id, user_id, product_id)`,
  `CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY NOT NULL,
    tenant_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    total_cents INTEGER NOT NULL,
    item_count INTEGER NOT NULL,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_orders_scope_created
    ON orders (tenant_id, user_id, created_at)`,
];
