import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  TALVY_PRISMA_SESSION_SCHEMA,
  type PrismaSessionStoreClient,
  type PrismaSessionStoreTx,
} from "../../src/index.js";

const run = promisify(execFile);
const prismaBin = createRequire(import.meta.url).resolve("prisma/build/index.js");

export const prismaPackageDir = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

export interface RealPrismaClient extends PrismaSessionStoreClient<PrismaSessionStoreTx> {
  $connect(): Promise<void>;
  $disconnect(): Promise<void>;
  $executeRawUnsafe(statement: string): Promise<number>;
  $queryRawUnsafe<T = unknown>(statement: string): Promise<T>;
  $on(event: "query", listener: (event: { readonly query: string }) => void): void;
}

interface GeneratedModule {
  readonly PrismaClient: new (options: {
    readonly datasources: { readonly db: { readonly url: string } };
    readonly log: readonly { readonly emit: "event"; readonly level: "query" }[];
  }) => RealPrismaClient;
}

export interface RealPrisma {
  readonly client: RealPrismaClient;
  /** Every SQL statement the client sent, oldest first. */
  readonly queries: string[];
  /** Temporary project that holds the generated client in `generated/`. */
  readonly dir: string;
  readonly close: () => Promise<void>;
}

/** Generates and opens a Prisma 6 client for `models` plus the Talvy session tables, on a temporary SQLite file. */
export async function openRealPrisma(models: string): Promise<RealPrisma> {
  const dir = await mkdtemp(join(tmpdir(), "talvy-real-prisma-"));
  try {
    const schemaPath = join(dir, "prisma", "schema.prisma");
    const url = `file:${join(dir, "test.db")}`;
    await mkdir(dirname(schemaPath), { recursive: true });
    await writeFile(
      schemaPath,
      `
datasource db {
  provider = "sqlite"
  url      = env("DATABASE_URL")
}

generator client {
  provider = "prisma-client-js"
  output   = "../generated"
}

${models}

${TALVY_PRISMA_SESSION_SCHEMA}
`,
    );
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: "talvy-real-prisma-probe", type: "module" }));
    await symlink(join(prismaPackageDir, "node_modules"), join(dir, "node_modules"), "dir");

    const options = { cwd: prismaPackageDir, env: { ...process.env, DATABASE_URL: url } };
    await Promise.all([
      run(process.execPath, [prismaBin, "generate", "--schema", schemaPath], options),
      run(process.execPath, [prismaBin, "db", "push", "--schema", schemaPath, "--skip-generate"], options),
    ]);

    const generated: GeneratedModule = await import(pathToFileURL(join(dir, "generated", "index.js")).href);
    const clientUrl = `${url}?connection_limit=1&socket_timeout=30&pool_timeout=30`;
    const client = new generated.PrismaClient({
      datasources: { db: { url: clientUrl } },
      log: [{ emit: "event", level: "query" }],
    });
    await client.$connect();
    await client.$queryRawUnsafe("PRAGMA journal_mode = WAL");
    await client.$queryRawUnsafe("PRAGMA busy_timeout = 30000");
    const queries: string[] = [];
    client.$on("query", (event) => void queries.push(event.query));

    return {
      client,
      queries,
      dir,
      close: async () => {
        await client.$disconnect();
        await rm(dir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}
