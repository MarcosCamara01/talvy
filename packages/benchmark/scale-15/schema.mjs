import { createClient } from "@libsql/client";
import { ensureTalvySessionStoreSchema } from "@talvy/drizzle";
import { drizzle } from "drizzle-orm/libsql";
import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const customers = sqliteTable("customers", {
  id: integer("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  name: text("name").notNull(),
  tier: text("tier").notNull(),
  country: text("country").notNull(),
  active: integer("active", { mode: "boolean" }).notNull(),
  billingEmail: text("billing_email").notNull(),
});

export const subscriptions = sqliteTable("subscriptions", {
  id: integer("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  customerId: integer("customer_id").notNull(),
  plan: text("plan").notNull(),
  status: text("status").notNull(),
  mrrCents: integer("mrr_cents").notNull(),
});

export const invoices = sqliteTable("invoices", {
  id: integer("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  customerId: integer("customer_id").notNull(),
  status: text("status").notNull(),
  amountCents: integer("amount_cents").notNull(),
  dueDate: text("due_date").notNull(),
});

export const products = sqliteTable("products", {
  id: integer("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  sku: text("sku").notNull(),
  name: text("name").notNull(),
  category: text("category").notNull(),
  priceCents: integer("price_cents").notNull(),
  stock: integer("stock").notNull(),
  wholesaleCostCents: integer("wholesale_cost_cents").notNull(),
});

export const orders = sqliteTable("orders", {
  id: integer("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  customerId: integer("customer_id").notNull(),
  status: text("status").notNull(),
  totalCents: integer("total_cents").notNull(),
  createdAt: text("created_at").notNull(),
});

export const orderItems = sqliteTable("order_items", {
  id: integer("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  orderId: integer("order_id").notNull(),
  productId: integer("product_id").notNull(),
  quantity: integer("quantity").notNull(),
  unitPriceCents: integer("unit_price_cents").notNull(),
});

export const shipments = sqliteTable("shipments", {
  id: integer("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  orderId: integer("order_id").notNull(),
  carrier: text("carrier").notNull(),
  status: text("status").notNull(),
  trackingCode: text("tracking_code").notNull(),
});

export const warehouses = sqliteTable("warehouses", {
  id: integer("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  code: text("code").notNull(),
  region: text("region").notNull(),
  capacityPct: integer("capacity_pct").notNull(),
});

export const suppliers = sqliteTable("suppliers", {
  id: integer("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  name: text("name").notNull(),
  country: text("country").notNull(),
  rating: real("rating").notNull(),
  leadDays: integer("lead_days").notNull(),
  contactEmail: text("contact_email").notNull(),
});

export const tickets = sqliteTable("tickets", {
  id: integer("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  customerId: integer("customer_id").notNull(),
  subject: text("subject").notNull(),
  priority: text("priority").notNull(),
  status: text("status").notNull(),
  assignee: text("assignee").notNull(),
});

export const incidents = sqliteTable("incidents", {
  id: integer("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  service: text("service").notNull(),
  severity: text("severity").notNull(),
  status: text("status").notNull(),
  startedAt: text("started_at").notNull(),
});

export const deployments = sqliteTable("deployments", {
  id: integer("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  service: text("service").notNull(),
  version: text("version").notNull(),
  env: text("env").notNull(),
  status: text("status").notNull(),
});

export const featureFlags = sqliteTable("feature_flags", {
  id: integer("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  key: text("key").notNull(),
  env: text("env").notNull(),
  enabled: integer("enabled", { mode: "boolean" }).notNull(),
  rolloutPct: integer("rollout_pct").notNull(),
});

export const apiKeys = sqliteTable("api_keys", {
  id: integer("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  customerId: integer("customer_id").notNull(),
  label: text("label").notNull(),
  scope: text("scope").notNull(),
  active: integer("active", { mode: "boolean" }).notNull(),
  secretHash: text("secret_hash").notNull(),
});

export const auditLogs = sqliteTable("audit_logs", {
  id: integer("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  actor: text("actor").notNull(),
  resource: text("resource").notNull(),
  action: text("action").notNull(),
  createdAt: text("created_at").notNull(),
});

export const SCALE_15_DDL = [
  `CREATE TABLE IF NOT EXISTS customers (id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL, tier TEXT NOT NULL, country TEXT NOT NULL, active INTEGER NOT NULL, billing_email TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS subscriptions (id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, customer_id INTEGER NOT NULL, plan TEXT NOT NULL, status TEXT NOT NULL, mrr_cents INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS invoices (id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, customer_id INTEGER NOT NULL, status TEXT NOT NULL, amount_cents INTEGER NOT NULL, due_date TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS products (id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, sku TEXT NOT NULL, name TEXT NOT NULL, category TEXT NOT NULL, price_cents INTEGER NOT NULL, stock INTEGER NOT NULL, wholesale_cost_cents INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS orders (id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, customer_id INTEGER NOT NULL, status TEXT NOT NULL, total_cents INTEGER NOT NULL, created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS order_items (id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, order_id INTEGER NOT NULL, product_id INTEGER NOT NULL, quantity INTEGER NOT NULL, unit_price_cents INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS shipments (id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, order_id INTEGER NOT NULL, carrier TEXT NOT NULL, status TEXT NOT NULL, tracking_code TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS warehouses (id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, code TEXT NOT NULL, region TEXT NOT NULL, capacity_pct INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS suppliers (id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL, country TEXT NOT NULL, rating REAL NOT NULL, lead_days INTEGER NOT NULL, contact_email TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS tickets (id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, customer_id INTEGER NOT NULL, subject TEXT NOT NULL, priority TEXT NOT NULL, status TEXT NOT NULL, assignee TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS incidents (id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, service TEXT NOT NULL, severity TEXT NOT NULL, status TEXT NOT NULL, started_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS deployments (id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, service TEXT NOT NULL, version TEXT NOT NULL, env TEXT NOT NULL, status TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS feature_flags (id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, key TEXT NOT NULL, env TEXT NOT NULL, enabled INTEGER NOT NULL, rollout_pct INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS api_keys (id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, customer_id INTEGER NOT NULL, label TEXT NOT NULL, scope TEXT NOT NULL, active INTEGER NOT NULL, secret_hash TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS audit_logs (id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, actor TEXT NOT NULL, resource TEXT NOT NULL, action TEXT NOT NULL, created_at TEXT NOT NULL)`,
];

export const TENANT_ID = "org_acme";

export async function createScale15Db() {
  const client = createClient({ url: ":memory:" });
  for (const ddl of SCALE_15_DDL) {
    await client.execute(ddl);
  }
  await ensureTalvySessionStoreSchema(client);
  const db = drizzle(client);
  await resetScale15Data(db, client);
  return { client, db };
}

export async function resetScale15Data(db, client) {
  const tables = [
    "customers",
    "subscriptions",
    "invoices",
    "products",
    "orders",
    "order_items",
    "shipments",
    "warehouses",
    "suppliers",
    "tickets",
    "incidents",
    "deployments",
    "feature_flags",
    "api_keys",
    "audit_logs",
    "talvy_refs",
    "talvy_ledger_entries",
    "talvy_ui_events",
    "talvy_confirmations",
    "talvy_ui_state",
    "talvy_sessions",
  ];
  for (const t of tables) {
    await client.execute(`DELETE FROM ${t}`);
  }

  await db.insert(customers).values([
    { id: 1, tenantId: TENANT_ID, name: "Northstar Logistics", tier: "enterprise", country: "US", active: true, billingEmail: "billing@northstar.internal" },
    { id: 2, tenantId: TENANT_ID, name: "Kestrel Health", tier: "enterprise", country: "UK", active: true, billingEmail: "ap@kestrel.internal" },
    { id: 3, tenantId: TENANT_ID, name: "Boreal Studio", tier: "pro", country: "CA", active: true, billingEmail: "pay@boreal.internal" },
    { id: 4, tenantId: TENANT_ID, name: "Linden Retail", tier: "free", country: "DE", active: true, billingEmail: "ops@linden.internal" },
    { id: 5, tenantId: "org_other", name: "Other Tenant Corp", tier: "enterprise", country: "US", active: true, billingEmail: "secret@other.internal" },
  ]);

  await db.insert(subscriptions).values([
    { id: 1, tenantId: TENANT_ID, customerId: 1, plan: "scale", status: "active", mrrCents: 480000 },
    { id: 2, tenantId: TENANT_ID, customerId: 2, plan: "scale", status: "active", mrrCents: 320000 },
    { id: 3, tenantId: TENANT_ID, customerId: 3, plan: "growth", status: "active", mrrCents: 69000 },
    { id: 4, tenantId: TENANT_ID, customerId: 4, plan: "starter", status: "canceled", mrrCents: 0 },
  ]);

  await db.insert(invoices).values([
    { id: 101, tenantId: TENANT_ID, customerId: 1, status: "open", amountCents: 145000, dueDate: "2026-12-30" },
    { id: 102, tenantId: TENANT_ID, customerId: 2, status: "open", amountCents: 225000, dueDate: "2026-12-28" },
    { id: 103, tenantId: TENANT_ID, customerId: 3, status: "open", amountCents: 69000, dueDate: "2026-12-31" },
    { id: 104, tenantId: TENANT_ID, customerId: 1, status: "paid", amountCents: 480000, dueDate: "2026-11-30" },
  ]);

  await db.insert(products).values([
    { id: 1, tenantId: TENANT_ID, sku: "CMP-8X", name: "Edge Compute Node 8x", category: "compute", priceCents: 29900, stock: 24, wholesaleCostCents: 11000 },
    { id: 2, tenantId: TENANT_ID, sku: "STR-10T", name: "NVMe Vault 10TB", category: "storage", priceCents: 54900, stock: 12, wholesaleCostCents: 22000 },
    { id: 3, tenantId: TENANT_ID, sku: "NET-40G", name: "Fiber Switch 40G", category: "network", priceCents: 89900, stock: 7, wholesaleCostCents: 39000 },
    { id: 4, tenantId: TENANT_ID, sku: "SUP-24", name: "Dedicated TAM Pack", category: "support", priceCents: 150000, stock: 99, wholesaleCostCents: 45000 },
  ]);

  await db.insert(orders).values([
    { id: 501, tenantId: TENANT_ID, customerId: 1, status: "shipped", totalCents: 119600, createdAt: "2026-12-10" },
    { id: 502, tenantId: TENANT_ID, customerId: 2, status: "processing", totalCents: 89900, createdAt: "2026-12-20" },
  ]);

  await db.insert(orderItems).values([
    { id: 1, tenantId: TENANT_ID, orderId: 501, productId: 1, quantity: 4, unitPriceCents: 29900 },
    { id: 2, tenantId: TENANT_ID, orderId: 502, productId: 3, quantity: 1, unitPriceCents: 89900 },
  ]);

  await db.insert(shipments).values([
    { id: 1, tenantId: TENANT_ID, orderId: 501, carrier: "fedex", status: "in_transit", trackingCode: "FDX-9012" },
    { id: 2, tenantId: TENANT_ID, orderId: 502, carrier: "ups", status: "label_created", trackingCode: "UPS-4410" },
  ]);

  await db.insert(warehouses).values([
    { id: 1, tenantId: TENANT_ID, code: "IAD-1", region: "us-east", capacityPct: 72 },
    { id: 2, tenantId: TENANT_ID, code: "FRA-2", region: "eu-central", capacityPct: 61 },
  ]);

  await db.insert(suppliers).values([
    { id: 1, tenantId: TENANT_ID, name: "Nordic Silicon", country: "SE", rating: 4.8, leadDays: 6, contactEmail: "sales@nordicsilicon.internal" },
    { id: 2, tenantId: TENANT_ID, name: "Osaka Photonics", country: "JP", rating: 4.9, leadDays: 9, contactEmail: "supply@osakaphotonics.internal" },
  ]);

  await db.insert(tickets).values([
    { id: 1, tenantId: TENANT_ID, customerId: 1, subject: "Webhook retries spiking on EU queue", priority: "urgent", status: "open", assignee: "Maya Chen" },
    { id: 2, tenantId: TENANT_ID, customerId: 2, subject: "SSO SAML clock skew error", priority: "high", status: "open", assignee: "Devon Patel" },
    { id: 3, tenantId: TENANT_ID, customerId: 3, subject: "Invoice PDF font issue", priority: "urgent", status: "open", assignee: "Sofia Ruiz" },
    { id: 4, tenantId: TENANT_ID, customerId: 1, subject: "Add secondary billing contact", priority: "low", status: "open", assignee: "Maya Chen" },
    { id: 5, tenantId: TENANT_ID, customerId: 2, subject: "Legacy TLS cipher removal", priority: "high", status: "resolved", assignee: "Devon Patel" },
  ]);

  await db.insert(incidents).values([
    { id: 1, tenantId: TENANT_ID, service: "billing-api", severity: "sev2", status: "investigating", startedAt: "2026-12-23T18:10:00Z" },
    { id: 2, tenantId: TENANT_ID, service: "search-indexer", severity: "sev3", status: "mitigated", startedAt: "2026-12-23T14:00:00Z" },
    { id: 3, tenantId: TENANT_ID, service: "billing-api", severity: "sev1", status: "resolved", startedAt: "2026-12-20T09:00:00Z" },
  ]);

  await db.insert(deployments).values([
    { id: 1, tenantId: TENANT_ID, service: "billing-api", version: "v2.18.4", env: "prod", status: "running" },
    { id: 2, tenantId: TENANT_ID, service: "billing-api", version: "v2.19.0-rc1", env: "staging", status: "succeeded" },
    { id: 3, tenantId: TENANT_ID, service: "search-indexer", version: "v1.9.2", env: "prod", status: "succeeded" },
  ]);

  await db.insert(featureFlags).values([
    { id: 1, tenantId: TENANT_ID, key: "checkout_v2", env: "staging", enabled: false, rolloutPct: 0 },
    { id: 2, tenantId: TENANT_ID, key: "checkout_v2", env: "prod", enabled: false, rolloutPct: 0 },
    { id: 3, tenantId: TENANT_ID, key: "instant_payouts", env: "prod", enabled: true, rolloutPct: 100 },
  ]);

  await db.insert(apiKeys).values([
    { id: 1, tenantId: TENANT_ID, customerId: 1, label: "prod-ingest", scope: "write", active: true, secretHash: "sha256_secret_1" },
    { id: 2, tenantId: TENANT_ID, customerId: 2, label: "readonly-bi", scope: "read", active: true, secretHash: "sha256_secret_2" },
  ]);

  await db.insert(auditLogs).values([
    { id: 1, tenantId: TENANT_ID, actor: "ops_bot", resource: "deployments:1", action: "deploy", createdAt: "2026-12-23T18:00:00Z" },
    { id: 2, tenantId: TENANT_ID, actor: "admin_lee", resource: "feature_flags:3", action: "enable", createdAt: "2026-12-22T12:30:00Z" },
  ]);
}
