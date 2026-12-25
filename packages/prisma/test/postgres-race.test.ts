import { execFile, execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createTalvyRuntime, defineAction, isTalvyError, type ActionRisk, type TalvyContext } from "@talvy/core";
import {
  TALVY_PRISMA_SESSION_SCHEMA,
  createPrismaEntity,
  createPrismaSessionStore,
  type PrismaSessionStoreClient,
  type PrismaSessionStoreTx,
} from "../src/index.js";
import { prismaPackageDir } from "./helpers/real-client.js";

const run = promisify(execFile);
const prismaBin = createRequire(import.meta.url).resolve("prisma/build/index.js");

/** PGlite has one connection, so a race needs a server. The tests are skipped on a computer without PostgreSQL. */
function findPostgres(): string | undefined {
  const folders = ["/usr/lib/postgresql", "/opt/homebrew/opt", "/usr/local/opt"].filter(existsSync).flatMap((root) =>
    readdirSync(root)
      .filter((name) => /^(postgresql@)?\d+$/.test(name))
      .map((name) => `${root}/${name}/bin/`),
  );
  for (const dir of ["", ...folders]) {
    try {
      execFileSync(`${dir}initdb`, ["--version"], { stdio: "ignore" });
      return dir;
    } catch {
      continue;
    }
  }
  return undefined;
}
const bin = findPostgres();

interface VoucherTx extends PrismaSessionStoreTx {
  $executeRawUnsafe(statement: string): Promise<number>;
}
interface Db extends PrismaSessionStoreClient<VoucherTx> {
  $connect(): Promise<void>;
  $disconnect(): Promise<void>;
  $executeRawUnsafe(statement: string): Promise<number>;
  $queryRawUnsafe(statement: string): Promise<unknown[]>;
}

const ana: TalvyContext = { tenantId: "acme", userId: "ana", sessionId: "s1", roles: [] };
let dir = "";
let db: Db;

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => (address !== null && typeof address === "object" ? resolve(address.port) : reject(new Error("No port"))));
    });
  });

describe.skipIf(bin === undefined)("actions on one row at the same time, on PostgreSQL", () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "talvy-race-"));
    const data = join(dir, "data");
    const port = await freePort();
    await run(`${bin}initdb`, ["-D", data, "-U", "talvy", "-A", "trust", "-E", "UTF8", "--locale=C"]);
    execFileSync(`${bin}pg_ctl`, ["-D", data, "-l", join(dir, "log"), "-w", "-o", `-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories=''`, "start"], { stdio: "ignore" });
    const url = `postgresql://talvy@127.0.0.1:${port}/postgres?connection_limit=10`;
    const schema = join(dir, "prisma", "schema.prisma");
    await mkdir(join(dir, "prisma"));
    await writeFile(
      schema,
      `datasource db {
  provider = "postgresql"
  url      = env("DATABASE_URL")
}
generator client {
  provider = "prisma-client-js"
  output   = "../generated"
}
model Voucher {
  id     Int    @id
  status String
}
model Payout {
  id        Int @id @default(autoincrement())
  voucherId Int
}
${TALVY_PRISMA_SESSION_SCHEMA}`,
    );
    await writeFile(join(dir, "package.json"), JSON.stringify({ name: "talvy-race", type: "module" }));
    await symlink(join(prismaPackageDir, "node_modules"), join(dir, "node_modules"), "dir");
    const options = { cwd: prismaPackageDir, env: { ...process.env, DATABASE_URL: url } };
    await run(process.execPath, [prismaBin, "generate", "--schema", schema], options);
    await run(process.execPath, [prismaBin, "db", "push", "--schema", schema, "--skip-generate"], options);
    const generated = await import(pathToFileURL(join(dir, "generated", "index.js")).href);
    db = new generated.PrismaClient({ datasources: { db: { url } } });
    await db.$connect();
  }, 90_000);

  afterAll(async () => {
    await db?.$disconnect();
    if (dir !== "") {
      execFileSync(`${bin}pg_ctl`, ["-D", join(dir, "data"), "-m", "immediate", "stop"], { stdio: "ignore" });
      await rm(dir, { recursive: true, force: true });
    }
  });

  beforeEach(async () => {
    await db.$executeRawUnsafe('TRUNCATE "Voucher", "Payout"');
    await db.$executeRawUnsafe(`INSERT INTO "Voucher" SELECT n, 'open' FROM generate_series(1, 4) n`);
  });

  function openRuntime(risk: ActionRisk) {
    const vouchers = createPrismaEntity({
      name: "vouchers",
      prisma: db,
      model: "voucher",
      schema: z.object({ id: z.number().int(), status: z.string() }),
      expose: ["id", "status"],
      scope: () => ({}),
      actions: {
        redeem: defineAction<Record<never, never>, Record<string, unknown>, TalvyContext, VoucherTx>({
          risk,
          params: {},
          authorize: () => true,
          guard: ({ rows }) =>
            rows.every((row) => row["status"] === "open") ? { ok: true } : { ok: false, reason: "Already redeemed." },
          execute: async ({ ids, tx }) => {
            await tx.$executeRawUnsafe(`UPDATE "Voucher" SET status = 'redeemed' WHERE id = ${Number(ids[0])}`);
            await tx.$executeRawUnsafe(`INSERT INTO "Payout" ("voucherId") VALUES (${Number(ids[0])})`);
          },
        }),
      },
    });
    return createTalvyRuntime({ entities: [vouchers], store: createPrismaSessionStore(db) });
  }

  it("runs a guarded action once, and tells the other parallel calls that nothing happened", async () => {
    const runtime = openRuntime("reversible");
    const outcomes = await Promise.all(
      Array.from({ length: 8 }, () =>
        runtime.executeAction(ana, "vouchers", "redeem", { ids: [1] }).then(
          ({ status }) => status,
          (error: unknown) => (isTalvyError(error) ? error.code : String(error)),
        ),
      ),
    );
    expect(await db.$queryRawUnsafe('SELECT * FROM "Payout"')).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome === "executed")).toHaveLength(1);
    expect(outcomes.filter((outcome) => !["executed", "guard_rejected", "CONFLICT"].includes(outcome))).toEqual([]);
  });

  it("runs parallel calls on different rows, also as the first ones of a session", async () => {
    const runtime = openRuntime("reversible");
    for (let round = 0; round < 5; round += 1) {
      await db.$executeRawUnsafe(`UPDATE "Voucher" SET status = 'open'`);
      const ctx = { ...ana, sessionId: `new-${round}` };
      const results = await Promise.all(
        [1, 2, 3, 4].map((id) => runtime.executeAction(ctx, "vouchers", "redeem", { ids: [id] })),
      );
      expect(results.map(({ status }) => status)).toEqual(Array(4).fill("executed"));
    }
  });

  it("lets the changed row cancel the second of two approvals", async () => {
    const runtime = openRuntime("irreversible");
    const ids: string[] = [];
    for (let i = 0; i < 2; i += 1) {
      const staged = await runtime.executeAction(ana, "vouchers", "redeem", { ids: [1] });
      if (staged.status === "awaiting_human_confirmation") ids.push(staged.confirmation.confirmationId);
    }
    expect(ids).toHaveLength(2);
    await Promise.allSettled(ids.map((id) => runtime.confirmAction(ana, id)));
    expect(await db.$queryRawUnsafe('SELECT * FROM "Payout"')).toHaveLength(1);
  });

  it("runs one confirmation once however often it is approved at the same time", async () => {
    const runtime = openRuntime("irreversible");
    const staged = await runtime.executeAction(ana, "vouchers", "redeem", { ids: [1] });
    if (staged.status !== "awaiting_human_confirmation") throw new Error("Not staged");
    await Promise.allSettled(
      Array.from({ length: 10 }, () => runtime.confirmAction(ana, staged.confirmation.confirmationId)),
    );
    expect(await db.$queryRawUnsafe('SELECT * FROM "Payout"')).toHaveLength(1);
  });

  it("lets a unique filter stop the second of several parallel calls", async () => {
    const runtime = openRuntime("reversible");
    await Promise.allSettled(
      Array.from({ length: 8 }, () =>
        runtime.executeAction(ana, "vouchers", "redeem", { where: { id: 1 }, expect: "unique" }),
      ),
    );
    expect(await db.$queryRawUnsafe('SELECT * FROM "Payout"')).toHaveLength(1);
  });
});
