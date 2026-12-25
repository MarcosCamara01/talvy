import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const invoices = sqliteTable("invoices", {
  id: integer().primaryKey(),
  orgId: text("org_id").notNull(),
  customer: text().notNull(),
  status: text({ enum: ["open", "void"] }).notNull(),
  internalNote: text("internal_note"),
});
