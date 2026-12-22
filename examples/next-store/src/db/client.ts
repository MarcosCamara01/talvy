import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createClient, type Client } from "@libsql/client";
import { ensureTalvySessionStoreSchema } from "@talvy/drizzle";
import { drizzle, type LibSQLDatabase } from "drizzle-orm/libsql";
import { STORE_DDL } from "./schema";
import { seedStoreIfEmpty } from "./seed-data";

export interface StoreDbHandle {
  readonly client: Client;
  readonly db: LibSQLDatabase;
}

const DEFAULT_DB_URL = "file:./data/store.db";

let initializedDbPromise: Promise<StoreDbHandle> | null = null;
let initializedUrl: string | null = null;

function ensureLocalSqliteDir(url: string): void {
  if (!url.startsWith("file:")) {
    return;
  }
  const withoutScheme = url.slice("file:".length);
  const pathPart = withoutScheme.split("?")[0] ?? "";
  if (pathPart === "" || pathPart === ":memory:") {
    return;
  }
  const absolutePath = resolve(/*turbopackIgnore: true*/ process.cwd(), pathPart);
  mkdirSync(dirname(absolutePath), { recursive: true });
}

async function initStoreDb(url: string): Promise<StoreDbHandle> {
  ensureLocalSqliteDir(url);
  const client = createClient({ url });
  const db = drizzle(client);

  for (const statement of STORE_DDL) {
    await client.execute(statement);
  }
  await ensureTalvySessionStoreSchema(client);
  await seedStoreIfEmpty(db);

  return { client, db };
}

export async function getStoreDb(): Promise<StoreDbHandle> {
  const url = process.env["TALVY_DB_URL"] ?? DEFAULT_DB_URL;
  if (initializedDbPromise === null || initializedUrl !== url) {
    initializedUrl = url;
    initializedDbPromise = initStoreDb(url);
  }
  return initializedDbPromise;
}
