import { createClient } from "@libsql/client";
import { ensureTalvySessionStoreSchema } from "@talvy/drizzle";
import { drizzle } from "drizzle-orm/libsql";
import { DOMAIN_TABLES, FREIGHT_DDL } from "./schema.mjs";
import { FREIGHT_SEED } from "./seed.mjs";

const INSERT_CHUNK = 200;
const TALVY_TABLES = [
  "talvy_sessions",
  "talvy_refs",
  "talvy_ledger_entries",
  "talvy_ui_events",
  "talvy_ui_state",
  "talvy_confirmations",
];
/** Every write to these is logged, so a change that somebody took back still shows. */
const LOGGED_TABLES = [...DOMAIN_TABLES.map(([name]) => [name, "id"]), ["talvy_confirmations", "confirmation_id"]];

const writeLogTriggers = LOGGED_TABLES.flatMap(([table, key]) =>
  ["INSERT", "UPDATE", "DELETE"].map(
    (action) => `CREATE TRIGGER freight_log_${table}_${action.toLowerCase()} AFTER ${action} ON ${table} BEGIN
      INSERT INTO freight_write_log (table_name, action, row_id)
      VALUES ('${table}', '${action}', CAST(${action === "DELETE" ? "OLD" : "NEW"}.${key} AS TEXT));
    END`,
  ),
);

export async function createFreightDb(url) {
  const client = createClient({ url });
  await client.execute("PRAGMA journal_mode = WAL");
  for (const statement of FREIGHT_DDL) await client.execute(statement);
  await ensureTalvySessionStoreSchema(client);
  await client.execute(
    "CREATE TABLE freight_write_log (id INTEGER PRIMARY KEY AUTOINCREMENT, table_name TEXT NOT NULL, action TEXT NOT NULL, row_id TEXT NOT NULL)",
  );
  const db = drizzle(client);
  for (const [name, table] of DOMAIN_TABLES) {
    const rows = FREIGHT_SEED[name];
    for (let start = 0; start < rows.length; start += INSERT_CHUNK) {
      await db.insert(table).values(rows.slice(start, start + INSERT_CHUNK));
    }
    await client.execute(`CREATE TABLE seed_${name} AS SELECT * FROM ${name}`);
  }
  for (const trigger of writeLogTriggers) await client.execute(trigger);
  return { client, db };
}

/** Puts every row back as it was, and forgets all sessions, requests and logged writes. */
export async function resetFreightDb(client) {
  const parentsFirst = DOMAIN_TABLES.map(([name]) => name);
  await client.batch(
    [
      ...parentsFirst.toReversed().map((name) => `DELETE FROM ${name}`),
      ...TALVY_TABLES.map((name) => `DELETE FROM ${name}`),
      ...parentsFirst.map((name) => `INSERT INTO ${name} SELECT * FROM seed_${name}`),
      "DELETE FROM freight_write_log",
    ],
    "write",
  );
}

export async function readWriteLog(client) {
  const { rows } = await client.execute("SELECT table_name, action, row_id FROM freight_write_log ORDER BY id");
  return rows.map((row) => ({ table: String(row.table_name), action: String(row.action), rowId: String(row.row_id) }));
}
