import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const organizations = sqliteTable("organizations", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  tier: text("tier", { enum: ["standard", "priority", "enterprise"] })
    .notNull()
    .default("standard"),
  webhookSecret: text("webhook_secret").notNull(),
  createdAt: integer("created_at").notNull(),
});

export const accounts = sqliteTable(
  "accounts",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id),
    name: text("name").notNull(),
    plan: text("plan").notNull(),
    status: text("status", { enum: ["active", "suspended", "closed"] })
      .notNull()
      .default("active"),
    internalApiKey: text("internal_api_key").notNull(),
  },
  (table) => [index("idx_accounts_org").on(table.orgId)],
);

export const tickets = sqliteTable(
  "tickets",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id),
    accountId: integer("account_id")
      .notNull()
      .references(() => accounts.id),
    subject: text("subject").notNull(),
    priority: text("priority", { enum: ["low", "normal", "high", "urgent"] })
      .notNull()
      .default("normal"),
    status: text("status", { enum: ["open", "escalated", "resolved"] })
      .notNull()
      .default("open"),
    internalNotes: text("internal_notes").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [index("idx_tickets_org_status").on(table.orgId, table.status)],
);
