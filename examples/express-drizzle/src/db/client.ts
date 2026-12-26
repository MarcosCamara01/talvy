import { createClient, type Client as LibsqlClient } from "@libsql/client";
import {
  ensureTalvySessionStoreSchema,
  type DrizzleSqliteDb,
} from "@talvy/drizzle";
import { drizzle } from "drizzle-orm/libsql";

const OPS_SCHEMA_DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS organizations (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    tier TEXT NOT NULL DEFAULT 'standard',
    webhook_secret TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
    org_id TEXT NOT NULL REFERENCES organizations(id),
    name TEXT NOT NULL,
    plan TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    internal_api_key TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_accounts_org ON accounts (org_id)`,
  `CREATE TABLE IF NOT EXISTS tickets (
    id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
    org_id TEXT NOT NULL REFERENCES organizations(id),
    account_id INTEGER NOT NULL REFERENCES accounts(id),
    subject TEXT NOT NULL,
    priority TEXT NOT NULL DEFAULT 'normal',
    status TEXT NOT NULL DEFAULT 'open',
    internal_notes TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_tickets_org_status ON tickets (org_id, status)`,
];

export interface OpsDatabaseHandle {
  readonly client: LibsqlClient;
  readonly db: DrizzleSqliteDb;
  readonly close: () => void;
}

export async function openOpsDatabase(
  databaseUrl?: string,
): Promise<OpsDatabaseHandle> {
  const url = databaseUrl ?? process.env["DATABASE_URL"] ?? "file:./ops.db";
  const client = createClient({ url });
  for (const statement of OPS_SCHEMA_DDL) {
    await client.execute(statement);
  }
  await ensureTalvySessionStoreSchema(client);
  const db: DrizzleSqliteDb = drizzle(client);
  return {
    client,
    db,
    close: () => {
      client.close();
    },
  };
}
