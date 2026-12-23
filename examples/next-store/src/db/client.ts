import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createClient, type Client } from "@libsql/client";
import { ensureTalvySessionStoreSchema } from "@talvy/drizzle";
import { drizzle, type LibSQLDatabase } from "drizzle-orm/libsql";
import { BENCHMARK_SEED } from "./benchmark-seed";
import { STORE_DDL } from "./schema";
import { seedStoreIfEmpty } from "./seed-data";

export interface StoreDbHandle {
  readonly client: Client;
  readonly db: LibSQLDatabase;
}

/** With `TALVY_SEED_PROFILE=benchmark` the store holds the 200 products of `talvy.benchmark.3way.mjs`. */
export function isBenchmarkStore(): boolean {
  return process.env["TALVY_SEED_PROFILE"] === "benchmark";
}

export function getStoreDbUrl(): string {
  return process.env["TALVY_DB_URL"] ?? (isBenchmarkStore() ? "file:./data/benchmark.db" : "file:./data/store.db");
}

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
  await seedStoreIfEmpty(db, isBenchmarkStore() ? BENCHMARK_SEED : undefined);

  return { client, db };
}

export async function getStoreDb(): Promise<StoreDbHandle> {
  const url = getStoreDbUrl();
  if (initializedDbPromise === null || initializedUrl !== url) {
    initializedUrl = url;
    initializedDbPromise = initStoreDb(url);
  }
  return initializedDbPromise;
}
