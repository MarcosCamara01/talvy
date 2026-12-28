import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { EntityId, TalvyContext, TalvyRuntime } from "@talvy/core";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openRealPrisma, prismaPackageDir } from "../../prisma/test/helpers/real-client.js";
import { runCli } from "../src/cli.js";
import {
  classifyTables,
  introspectDrizzleSource,
  introspectPrismaSource,
  renderScope,
  runInitCommand,
  type IntrospectedTable,
} from "../src/index.js";

const run = promisify(execFile);
const cliPackageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tscBin = createRequire(import.meta.url).resolve("typescript/bin/tsc");

const closers: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

type Files = Readonly<Record<string, string>>;

async function writeFiles(dir: string, files: Files): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), content, "utf8");
  }
}

async function createApp(files: Files): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "talvy-init-"));
  closers.push(() => rm(dir, { recursive: true, force: true }));
  await symlink(join(cliPackageDir, "node_modules"), join(dir, "node_modules"), "dir");
  await writeFiles(dir, files);
  return dir;
}

function packageJson(...dependencies: readonly string[]): string {
  return JSON.stringify({
    name: "corner-shop",
    type: "module",
    dependencies: Object.fromEntries(dependencies.map((name) => [name, "*"])),
  });
}

async function plan(files: Files): Promise<ReadonlyMap<string, string>> {
  const result = await runInitCommand({ dir: await createApp(files), dryRun: true, memory: false });
  return new Map(result.files.map((file) => [file.relativePath, file.content]));
}

/** Compiles every file of an app the way a strict Next.js project does. */
async function typecheck(dir: string): Promise<void> {
  await writeFiles(dir, {
    "tsconfig.json": JSON.stringify({
      compilerOptions: {
        target: "ES2023",
        lib: ["ES2023", "DOM", "DOM.Iterable"],
        module: "ESNext",
        moduleResolution: "Bundler",
        jsx: "react-jsx",
        types: [],
        strict: true,
        noUncheckedIndexedAccess: true,
        exactOptionalPropertyTypes: true,
        isolatedModules: true,
        verbatimModuleSyntax: true,
        skipLibCheck: true,
        noEmit: true,
      },
      // A wildcard skips folders that start with a dot.
      include: ["**/*.ts", "**/*.tsx", "**/.well-known/**/*.ts"],
    }),
  });
  await run(process.execPath, [tscBin, "-p", dir]).catch((error: { stdout?: string }) => {
    throw new Error(`tsc failed:\n${error.stdout ?? String(error)}`);
  });
}

interface GeneratedRuntime {
  readonly talvyRuntime: TalvyRuntime<TalvyContext>;
}

interface ApprovalPageProps {
  readonly params: Promise<{ readonly id: string }>;
  readonly searchParams: Promise<{ readonly result?: string }>;
}

interface ApprovalPageModule {
  readonly default: (props: ApprovalPageProps) => ReactElement<{
    readonly children: ReactElement<
      ApprovalPageProps,
      (props: ApprovalPageProps) => Promise<ReactElement<{ readonly action: () => Promise<void> }>>
    >;
  }>;
}

interface McpRouteModule {
  readonly POST: (req: Request) => Promise<Response>;
}

interface PostgresModule {
  readonly client: { exec(statement: string): Promise<unknown>; close(): Promise<void> };
  readonly db: Parameters<typeof import("@talvy/drizzle/pg").ensureTalvyPgSessionStoreSchema>[0];
}

interface LibsqlModule {
  readonly client: Parameters<typeof import("@talvy/drizzle").ensureTalvySessionStoreSchema>[0] & {
    executeMultiple(statements: string): Promise<void>;
    close(): void;
  };
}

function readPath(row: Readonly<Record<string, unknown>>, path: string): unknown {
  return path.split(".").reduce<unknown>(
    (value, key) => (typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined),
    row,
  );
}

/** Reads every entity, uses every filter it offers and expands every relation. Returns the ids that came back. */
async function readEverything(
  runtime: TalvyRuntime<TalvyContext>,
  ctx: TalvyContext,
): Promise<Readonly<Record<string, readonly EntityId[]>>> {
  const read = async (entity: string, params: Readonly<Record<string, unknown>> = {}) =>
    (await runtime.query(ctx, entity, params, { recordUiEvent: false })).card;
  const seen: Record<string, readonly EntityId[]> = {};

  for (const [name, entity] of runtime.entities) {
    const { ids, rows } = await read(name);
    seen[name] = ids;

    for (const { paramName, path } of Object.values(entity.filterRules)) {
      const value = rows.map((row) => readPath(row, path)).find((item) => item !== null && item !== undefined);
      if (value !== undefined) {
        expect((await read(name, { [paramName]: value })).count, `${name} filtered by ${paramName}`).toBeGreaterThan(0);
      }
    }

    for (const relation of ids.length === 0 ? [] : entity.lazyRelationNames) {
      const { items } = await runtime.expand(ctx, name, { ids, relations: [relation] });
      seen[`${name}.${relation}`] = items.flatMap(({ data }) => {
        const children = data[relation];
        return Array.isArray(children) ? children.map((child: Record<string, EntityId>) => child["id"] ?? "no id") : [];
      });
    }
  }
  return seen;
}

const ORG_A = "11111111-1111-1111-1111-111111111111";
const ORG_B = "22222222-2222-2222-2222-222222222222";
const ANAS_ORDER = "aaaaaaaa-0000-0000-0000-000000000001";
const ALS_ORDER = "aaaaaaaa-0000-0000-0000-000000000002";

const ana: TalvyContext = { tenantId: ORG_A, userId: "ana", sessionId: "s1", roles: [] };
const bo: TalvyContext = { tenantId: ORG_B, userId: "bo", sessionId: "s2", roles: [] };

const POSTGRES_APP: Files = {
  "package.json": packageJson("next", "drizzle-orm", "drizzle-kit"),
  "app/page.tsx": "export default function Page() { return null; }",
  "db/index.ts": `
    import { PGlite } from "@electric-sql/pglite";
    import { drizzle } from "drizzle-orm/pglite";
    export const client = new PGlite();
    export const db = drizzle(client);
  `,
  "db/schema.ts": `
    import {
      bigint, boolean, date, doublePrecision, integer, jsonb, numeric, pgEnum, pgTable, primaryKey, serial, text,
      time, timestamp, uuid, varchar, type AnyPgColumn,
    } from "drizzle-orm/pg-core";

    export const orderStatus = pgEnum("order_status", ["open", "paid"]);

    export const organizations = pgTable("organizations", {
      id: uuid("id").primaryKey(),
      name: text("name").notNull(),
    });
    export const users = pgTable("users", {
      id: text("id").primaryKey(),
      orgId: uuid("org_id").notNull().references(() => organizations.id),
      name: text("name").notNull(),
      email: text("email").notNull(),
    });
    export const verification = pgTable("verification", {
      id: text("id").primaryKey(),
      identifier: text("identifier").notNull(),
      value: text("value").notNull(),
      expiresAt: timestamp("expires_at").notNull(),
    });
    export const categories = pgTable("categories", {
      id: serial("id").primaryKey(),
      name: varchar({ length: 100 }).notNull(),
      parentId: integer("parent_id").references((): AnyPgColumn => categories.id),
    });
    export const products = pgTable("products", {
      id: serial("id").primaryKey(),
      orgId: uuid("org_id").notNull().references(() => organizations.id),
      categoryId: integer("category_id").references(() => categories.id),
      name: text("name").notNull(),
      price: numeric("price", { precision: 10, scale: 2 }).notNull(),
      unitCost: numeric("unit_cost", { precision: 10, scale: 2 }).notNull(),
      rating: doublePrecision("rating"),
      active: boolean("active").notNull(),
      tags: text("tags").array().notNull(),
      attributes: jsonb("attributes"),
      views: bigint("views", { mode: "bigint" }).notNull(),
      opensAt: time("opens_at"),
      releasedOn: date("released_on"),
      createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    });
    export const orders = pgTable("orders", {
      id: uuid("id").primaryKey(),
      orgId: uuid("org_id").notNull(),
      userId: text("user_id").notNull().references(() => users.id),
      status: orderStatus("status").notNull(),
      placedAt: timestamp("placed_at").notNull(),
    });
    export const orderLines = pgTable("order_lines", {
      id: serial("id").primaryKey(),
      orderId: uuid("order_id").notNull().references(() => orders.id),
      productId: integer("product_id").notNull().references(() => products.id),
      quantity: integer("quantity").notNull(),
    });
    export const productCategories = pgTable(
      "product_categories",
      {
        productId: integer("product_id").notNull().references(() => products.id),
        categoryId: integer("category_id").notNull().references(() => categories.id),
      },
      (table) => [primaryKey({ columns: [table.productId, table.categoryId] })],
    );
  `,
};

const POSTGRES_ROWS = `
  create type order_status as enum ('open', 'paid');
  create table organizations (id uuid primary key, name text not null);
  create table users (id text primary key, org_id uuid not null, name text not null, email text not null);
  create table verification (id text primary key, identifier text not null, value text not null, expires_at timestamp not null);
  create table categories (id serial primary key, name varchar(100) not null, parent_id integer);
  create table products (
    id serial primary key, org_id uuid not null, category_id integer, name text not null, price numeric(10, 2) not null,
    unit_cost numeric(10, 2) not null, rating double precision, active boolean not null, tags text[] not null,
    attributes jsonb, views bigint not null, opens_at time, released_on date, created_at timestamptz not null
  );
  create table orders (
    id uuid primary key, org_id uuid not null, user_id text not null, status order_status not null, placed_at timestamp not null
  );
  create table order_lines (id serial primary key, order_id uuid not null, product_id integer not null, quantity integer not null);
  create table product_categories (product_id integer, category_id integer, primary key (product_id, category_id));

  insert into organizations values ('${ORG_A}', 'Acme'), ('${ORG_B}', 'Globex');
  insert into users values
    ('ana', '${ORG_A}', 'Ana', 'ana@acme.test'), ('al', '${ORG_A}', 'Al', 'al@acme.test'), ('bo', '${ORG_B}', 'Bo', 'bo@globex.test');
  insert into verification values ('v1', 'reset-password:secret', 'ana', now());
  insert into categories (name, parent_id) values ('Office', null), ('Desks', 1);
  insert into products (org_id, category_id, name, price, unit_cost, rating, active, tags, attributes, views, opens_at, released_on, created_at) values
    ('${ORG_A}', 2, 'Desk', 249.50, 90, 4.5, true, '{wood}', '{"w": 1}', 9007199254740, '09:00', '2026-01-31', '2026-02-01T10:00:00Z'),
    ('${ORG_B}', 2, 'Lamp', 19.99, 5, null, false, '{}', null, 3, null, null, '2026-02-01T10:00:00Z');
  insert into orders values
    ('${ANAS_ORDER}', '${ORG_A}', 'ana', 'open', '2026-03-01T08:00:00'), ('${ALS_ORDER}', '${ORG_A}', 'al', 'paid', '2026-03-02T08:00:00');
  insert into order_lines (order_id, product_id, quantity) values ('${ANAS_ORDER}', 1, 2), ('${ALS_ORDER}', 1, 5);
  insert into product_categories values (1, 2), (2, 2);
`;

describe("the files of talvy init", () => {
  it("read a PostgreSQL app with every column type, and show each person only their own rows", async () => {
    const dir = await createApp(POSTGRES_APP);
    await runInitCommand({ dir, memory: false });
    const { client, db }: PostgresModule = await import(join(dir, "db/index.ts"));
    closers.push(() => client.close());
    await client.exec(POSTGRES_ROWS);
    const { ensureTalvyPgSessionStoreSchema } = await import("@talvy/drizzle/pg");
    await ensureTalvyPgSessionStoreSchema(db);
    const { talvyRuntime }: GeneratedRuntime = await import(join(dir, "talvy/runtime.ts"));

    expect(await readEverything(talvyRuntime, ana)).toEqual({
      organizations: [ORG_A],
      "organizations.products": [1],
      categories: [],
      products: [1],
      "products.orderLines": [1],
      "products.productCategories": ["no id"],
      orders: [ANAS_ORDER],
      "orders.orderLines": [1],
      orderLines: [1],
    });
    expect(await readEverything(talvyRuntime, bo)).toMatchObject({
      organizations: [ORG_B],
      products: [2],
      "products.orderLines": [],
      orders: [],
      orderLines: [],
    });

    const { card } = await talvyRuntime.query(ana, "products");
    expect(card.rows[0]).toMatchObject({
      price: 249.5,
      views: 9007199254740,
      opensAt: "09:00:00",
      releasedOn: "2026-01-31",
      createdAt: "2026-02-01T10:00:00.000Z",
      category: null,
    });
    expect(card.rows[0]).not.toHaveProperty("orgId");
    expect(card.rows[0]).not.toHaveProperty("unitCost");
    await typecheck(dir);
  }, 60_000);

  it("read a SQLite app with a src folder and a default export", async () => {
    const dir = await createApp({
      "package.json": packageJson("next", "drizzle-orm"),
      "src/app/page.tsx": "export default function Page() { return null; }",
      "src/lib/database.ts": `
        import { createClient } from "@libsql/client";
        import { drizzle } from "drizzle-orm/libsql";
        export const client = createClient({ url: ":memory:" });
        const connection = drizzle(client);
        export default connection;
      `,
      "src/lib/schema.ts": `
        import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";
        export const users = sqliteTable("users", { id: integer("id").primaryKey(), name: text("name").notNull() });
        export const notes = sqliteTable("notes", {
          id: integer("id").primaryKey(),
          userId: integer("user_id").notNull().references(() => users.id),
          title: text({ length: 200 }).notNull(),
          mood: text("mood", { enum: ["good", "bad"] }).notNull(),
          pinned: integer("pinned", { mode: "boolean" }).notNull(),
          score: real("score"),
          extra: text("extra", { mode: "json" }),
          createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
          updatedAt: integer({ mode: "timestamp_ms" }),
        });
        export const comments = sqliteTable("comments", {
          id: integer("id").primaryKey(),
          authorId: integer("author_id").references(() => users.id),
          limit: integer("limit").notNull(),
        });
      `,
    });
    await runInitCommand({ dir, memory: false });
    const { client }: LibsqlModule = await import(join(dir, "src/lib/database.ts"));
    closers.push(async () => client.close());
    await client.executeMultiple(`
      create table users (id integer primary key, name text not null);
      create table comments (id integer primary key, author_id integer, "limit" integer not null);
      create table notes (
        id integer primary key, user_id integer not null, title text not null, mood text not null, pinned integer not null,
        score real, extra text, created_at integer not null, updatedAt integer
      );
      insert into users values (7, 'Ana'), (8, 'Bo');
      insert into comments values (1, 7, 5), (2, 8, 5), (3, null, 5);
      insert into notes values
        (1, 7, 'Plan', 'good', 1, 0.5, '{"a":1}', 1767225600, 1767225600000), (2, 8, 'Diary', 'fine', 0, null, null, 1767225600, null);
    `);
    const { ensureTalvySessionStoreSchema } = await import("@talvy/drizzle");
    await ensureTalvySessionStoreSchema(client);
    const { talvyRuntime }: GeneratedRuntime = await import(join(dir, "src/talvy/runtime.ts"));

    const withNumber = { ...ana, userId: "7" };
    expect(await readEverything(talvyRuntime, withNumber)).toEqual({
      notes: [1],
      comments: [1],
    });
    expect(await readEverything(talvyRuntime, { ...bo, userId: "8" })).toMatchObject({ notes: [2], comments: [2] });
    expect((await talvyRuntime.query(withNumber, "notes")).card.rows).toEqual([
      {
        id: 1,
        title: "Plan",
        mood: "good",
        pinned: true,
        score: 0.5,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ]);
    await typecheck(dir);
  }, 60_000);

  it("read a Prisma app with every column type, and show each person only their own rows", async () => {
    const real = await openRealPrisma(`
      enum Status {
        OPEN
        PAID
      }
      model User {
        id       String    @id
        name     String
        email    String
        invoices Invoice[]
      }
      model Invoice {
        id       Int           @id
        userId   String        @map("user_id")
        status   Status
        total    Decimal
        bytes    BigInt
        weight   Float?
        meta     Json?
        file     Bytes?
        issuedAt DateTime
        user     User          @relation(fields: [userId], references: [id])
        lines    InvoiceLine[]
        labels   Label[]
      }
      model Label {
        id       Int       @id
        text     String
        invoices Invoice[]
      }
      model InvoiceLine {
        id        Int     @id
        invoiceId Int
        label     String
        invoice   Invoice @relation(fields: [invoiceId], references: [id])
        tags      Tag[]
      }
      model Tag {
        lineId Int
        name   String
        line   InvoiceLine @relation(fields: [lineId], references: [id])
        @@id([lineId, name])
      }
    `);
    closers.push(real.close);
    const { dir, client } = real;
    // The generated client needs the packages of @talvy/prisma, and the app those of the CLI.
    const modules = join(cliPackageDir, "node_modules");
    await rm(join(dir, "node_modules"));
    await mkdir(join(dir, "node_modules"));
    await symlink(join(prismaPackageDir, "node_modules/@prisma"), join(dir, "node_modules/@prisma"), "dir");
    for (const name of await readdir(modules)) {
      await symlink(join(modules, name), join(dir, "node_modules", name), "dir");
    }
    await writeFiles(dir, {
      "package.json": packageJson("next", "@prisma/client"),
      "app/page.tsx": "export default function Page() { return null; }",
      "lib/prisma.ts": `
        import { PrismaClient } from "../generated/index.js";
        const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };
        const create = () => new PrismaClient({ datasources: { db: { url: ${JSON.stringify(`file:${dir}/test.db`)} } } });
        export const prisma = globalForPrisma.prisma ?? create();
      `,
    });
    for (const statement of [
      `insert into User values ('ana', 'Ana', 'ana@acme.test'), ('bo', 'Bo', 'bo@globex.test')`,
      `insert into Invoice (id, user_id, status, total, bytes, weight, meta, issuedAt) values
        (1, 'ana', 'OPEN', 10.5, 9007199254740, 1.5, '{}', '2026-01-31T10:00:00.000Z'),
        (2, 'bo', 'PAID', 7, 1, null, null, '2026-01-31T10:00:00.000Z')`,
      `insert into InvoiceLine values (1, 1, 'Desk'), (2, 2, 'Lamp')`,
      `insert into Tag values (1, 'wood')`,
      `insert into Label values (1, 'late')`,
    ]) {
      await client.$executeRawUnsafe(statement);
    }
    await runInitCommand({ dir, memory: false });
    const { talvyRuntime }: GeneratedRuntime = await import(join(dir, "talvy/runtime.ts"));

    expect(await readEverything(talvyRuntime, ana)).toEqual({
      invoice: [1],
      "invoice.lines": [1],
      invoiceLine: [1],
      "invoiceLine.tags": ["no id"],
      label: [],
    });
    expect(await readEverything(talvyRuntime, bo)).toMatchObject({ invoice: [2], invoiceLine: [2] });
    expect((await talvyRuntime.query(ana, "invoice")).card.rows[0]).toMatchObject({
      status: "OPEN",
      total: 10.5,
      bytes: 9007199254740,
      issuedAt: "2026-01-31T10:00:00.000Z",
    });
    await typecheck(dir);
  }, 60_000);

  it("compile for MySQL", async () => {
    const dir = await createApp({
      "package.json": packageJson("next", "drizzle-orm"),
      "app/page.tsx": "export default function Page() { return null; }",
      "db.ts": `
        import { drizzle } from "drizzle-orm/mysql-proxy";
        export const db = drizzle(async () => ({ rows: [] }));
      `,
      "db/schema.ts": `
        import { date, datetime, decimal, int, mysqlEnum, mysqlTable, varchar } from "drizzle-orm/mysql-core";
        export const invoices = mysqlTable("invoices", {
          id: int("id").primaryKey().autoincrement(),
          orgId: varchar("org_id", { length: 40 }).notNull(),
          status: mysqlEnum("status", ["open", "paid"]).notNull(),
          total: decimal("total").notNull(),
          dueOn: date("due_on"),
          paidAt: datetime("paid_at"),
        });
      `,
    });
    await runInitCommand({ dir, memory: false });
    await typecheck(dir);

    const entities = await readFile(join(dir, "talvy/entities.ts"), "utf8");
    expect(entities).toContain("createDrizzleMysqlEntity({");
    expect(entities).toContain('status: z.enum(["open", "paid"]),');
    expect(entities).toContain("dueOn: isoDate.nullable(),");
    expect(entities).toContain("  eq(table.orgId, ctx.tenantId);");
  }, 60_000);

  it("leave out sign-in codes, keys that open an account and tables without a single key", async () => {
    const files = await plan({
      ...POSTGRES_APP,
      "db/auth.ts": `
        import { pgTable, text } from "drizzle-orm/pg-core";
        import { users } from "./schema";
        export const sessions = pgTable("sessions", {
          sessionToken: text("session_token").primaryKey(),
          userId: text("user_id").notNull().references(() => users.id),
          device: text("device"),
        });
      `,
    });
    const entities = files.get("talvy/entities.ts") ?? "";

    expect(entities).not.toContain("verification");
    expect(entities).not.toContain("sessionToken");
    expect(entities).not.toContain("sessionsEntity");
    expect(entities).not.toContain("productCategoriesEntity");
    expect(entities).not.toContain("sessionsRow");
    expect(entities).not.toContain("usersEntity");
  });

  it("leave out keys of files, ids at payment providers and raw requests, but not the customer of an order", () => {
    const [, orders] = classifyTables(
      introspectDrizzleSource(
        "schema.ts",
        `
        export const customers = pgTable("customers", { id: text("id").primaryKey() });
        export const orders = pgTable("orders", {
          id: text("id").primaryKey(),
          userId: text("user_id").notNull(),
          customerId: text("customer_id").references(() => customers.id),
          stripeId: text("stripe_id"),
          fileEncryptionKeyWrapped: text("file_encryption_key_wrapped"),
          originalStorageKey: text("original_storage_key"),
          requestPayload: text("request_payload"),
          title: text("title"),
        });
        `,
      ),
    );

    expect(orders?.exposed).toEqual(["id", "customerId", "title"]);
  });

  it("scope a row without an owner column through the rows it has to belong to", async () => {
    const entities = (await plan(POSTGRES_APP)).get("talvy/entities.ts") ?? "";

    expect(entities).toContain("typeof organizations) =>\n  eq(table.id, ctx.tenantId);");
    expect(entities).toContain("typeof orders) =>\n  and(eq(table.orgId, ctx.tenantId), eq(table.userId, ctx.userId));");
    expect(entities).toContain(
      "inArray(table.orderId, db.select({ id: orders.id }).from(orders).where(ordersScope(ctx, orders))),",
    );
    expect(entities).toContain("Replace this condition with the access policy for categories.");
  });
});

interface WellKnownRouteModule {
  readonly GET: (req: Request) => Promise<Response>;
}

describe("talvy init without a migration", () => {
  /** The generated runtime leaves its store on globalThis. */
  function dropSharedStore(): void {
    closers.push(async () => void Reflect.deleteProperty(globalThis, "talvySessionStore"));
  }

  it("--memory reads the tables of an app and keeps sessions out of the database", async () => {
    dropSharedStore();
    const dir = await createApp(POSTGRES_APP);
    const { files, nextSteps } = await runInitCommand({ dir, memory: true });
    const { client }: PostgresModule = await import(join(dir, "db/index.ts"));
    closers.push(() => client.close());
    await client.exec(POSTGRES_ROWS);
    const { talvyRuntime }: GeneratedRuntime = await import(join(dir, "talvy/runtime.ts"));

    const { card } = await talvyRuntime.query(ana, "products", {}, { actor: "human" });
    expect(card.ids).toEqual([1]);
    expect((await talvyRuntime.ledger.getSnapshot(ana)).recentUiEvents).toHaveLength(1);

    expect(files.map((file) => file.relativePath)).not.toContain("db/talvy-schema.ts");
    expect(nextSteps.join("\n")).not.toContain("drizzle-kit");
    expect(nextSteps.at(-1)).toContain('createDrizzlePgSessionStore(db) from "@talvy/drizzle/pg"');
    await typecheck(dir);
  }, 60_000);

  it("--source serves sample rows of the caller, the same store everywhere and a manifest", async () => {
    dropSharedStore();
    const dir = await createApp({
      "package.json": packageJson("next", "react"),
      "app/page.tsx": "export default function Page() { return null; }",
    });
    const { stack, files } = await runInitCommand({ dir, source: true });
    await writeFiles(dir, {
      "talvy/context.ts": `export async function getTalvyContext(req: { headers: Headers }) {
        return req.headers.has("cookie") ? ${JSON.stringify(ana)} : null;
      }`,
    });
    const { talvyRuntime }: GeneratedRuntime = await import(join(dir, "talvy/runtime.ts"));
    const { GET }: WellKnownRouteModule = await import(join(dir, "app/.well-known/talvy.json/route.ts"));

    const { card } = await talvyRuntime.query(ana, "tasks", { status: "open", title_contains: "sample" });
    expect(card).toMatchObject({ totalCount: 1, rows: [{ title: `Replace these sample rows of ${ana.tenantId}` }] });
    const url = "https://shop.example/.well-known/talvy.json";
    expect((await GET(new Request(url))).status).toBe(401);
    const signedIn = new Request(url, { headers: { cookie: "session=ana" } });
    expect((await GET(new Request(url, { headers: { authorization: "Bearer invalid", cookie: "session=ana" } }))).status).toBe(401);
    expect(await (await GET(signedIn)).json()).toMatchObject({
      name: "corner-shop",
      endpoints: { rpc: "/api/talvy", mcp: "/api/mcp" },
      entities: [{ name: "tasks" }],
    });

    const { talvyRuntime: ofAnotherBundle }: GeneratedRuntime = await import(`${join(dir, "talvy/runtime.ts")}?page`);
    expect(ofAnotherBundle).not.toBe(talvyRuntime);
    expect(ofAnotherBundle.store).toBe(talvyRuntime.store);

    expect(stack).toEqual({ framework: "nextjs", orm: null, schemaFiles: [] });
    expect(files.map((file) => file.relativePath)).toContain("app/approvals/[id]/page.tsx");
    await typecheck(dir);
  }, 60_000);
});

describe("the approvals page that talvy init writes", () => {
  it("lets a person approve what an agent asked for, although each signs in their own way", async () => {
    const dir = await createApp({
      "package.json": packageJson("next", "drizzle-orm"),
      "tsconfig.json": `{ "compilerOptions": { "jsx": "react-jsx" } }`,
      "app/page.tsx": "export default function Page() { return null; }",
      "db/index.ts": `
        import { createClient } from "@libsql/client";
        import { drizzle } from "drizzle-orm/libsql";
        export const client = createClient({ url: ":memory:" });
        export const db = drizzle(client);
      `,
      "db/schema.ts": `
        import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
        export const products = sqliteTable("products", {
          id: integer("id").primaryKey(),
          orgId: text("org_id").notNull(),
          name: text("name").notNull(),
        });
      `,
    });
    await runInitCommand({ dir, memory: false });
    const entities = await readFile(join(dir, "talvy/entities.ts"), "utf8");
    const agentContext = await readFile(join(dir, "talvy/mcp-context.ts"), "utf8");
    await writeFiles(dir, {
      "talvy/entities.ts": `import { defineAction, TalvyError } from "@talvy/core";\n${entities.replace(
        /\n\}\);\n$/,
        `
          actions: {
            remove: defineAction({
              risk: "irreversible",
              params: {},
              authorize: ({ ctx }) => ctx.roles.includes("admin"),
              execute: async ({ tx }) => void (await tx.delete(products)),
            }),
            recall: defineAction({
              execution: "external",
              risk: "irreversible",
              params: {},
              authorize: () => true,
              execute: async () => { throw new Error("The warehouse did not answer"); },
            }),
            refund: defineAction({
              execution: "external",
              risk: "irreversible",
              params: {},
              authorize: () => true,
              execute: async () => { throw new TalvyError("CONFLICT", "Already refunded"); },
            }),
          },
        });`,
      )}`,
      "talvy/context.ts": `
        import type { TalvyContext } from "@talvy/core";
        type GetTalvyContext = (req: { headers: Headers }) => Promise<TalvyContext | null>;
        export const getTalvyContext: GetTalvyContext = async (req) => {
          const userId = /^session=(.+)$/.exec(req.headers.get("cookie") ?? "")?.[1];
          return userId === undefined ? null : { tenantId: "acme", userId, sessionId: "browser", roles: ["admin"] };
        };
      `,
      "talvy/mcp-context.ts": agentContext.replace("return null;", `
        const userId = /^token-of-(.+)$/.exec(_token)?.[1];
        return userId ? { tenantId: "acme", userId, sessionId: "browser", roles: ["admin"] } : null;`),
    });
    const { client }: LibsqlModule = await import(join(dir, "db/index.ts"));
    closers.push(async () => client.close());
    await client.executeMultiple(`
      create table products (id integer primary key, org_id text not null, name text not null);
      insert into products values (1, 'acme', 'Desk');
    `);
    const { ensureTalvySessionStoreSchema } = await import("@talvy/drizzle");
    await ensureTalvySessionStoreSchema(client);

    const { POST }: McpRouteModule = await import(join(dir, "app/api/mcp/route.ts"));
    const callTool = async (name: string, args: Readonly<Record<string, unknown>>): Promise<string> => {
      const answer = await POST(
        new Request("http://localhost:3000/api/mcp", {
          method: "POST",
          headers: {
            authorization: "Bearer token-of-ana",
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        }),
      );
      return answer.text();
    };
    const ask = async (action: string): Promise<string> => {
      const answer = await callTool("talvy_act", { entity: "products", action, ids: [1] });
      const link = /http:\/\/localhost:3000\/approvals\/([\w-]+)/.exec(answer)?.[1];
      if (link === undefined) {
        throw new Error(`The agent got no link to approve "${action}"`);
      }
      return link;
    };
    const link = await ask("remove");

    let cookie = "";
    vi.doMock("next/headers", () => ({ headers: async () => new Headers({ cookie }) }));
    vi.doMock("next/navigation", () => ({
      notFound: () => {
        throw new Error("404");
      },
      redirect: (to: string) => {
        throw new Error(to);
      },
    }));
    closers.push(async () => {
      vi.doUnmock("next/headers");
      vi.doUnmock("next/navigation");
    });
    const { default: ApprovalPage }: ApprovalPageModule = await import(join(dir, "app/approvals/[id]/page.tsx"));
    const open = (as: string, id = link, result?: string) => {
      cookie = as;
      const { type: Approval, props } = ApprovalPage({
        params: Promise.resolve({ id }),
        searchParams: Promise.resolve(result === undefined ? {} : { result }),
      }).props.children;
      return Approval(props);
    };

    await expect(open("")).rejects.toThrow("404");
    await expect(open("session=bo")).rejects.toThrow("404");

    const recall = await ask("recall");
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect((await open("session=ana", recall)).props.action()).rejects.toThrow(`/approvals/${recall}?result=UNKNOWN`);
    logged.mockRestore();
    expect(JSON.stringify((await open("session=ana", recall, "UNKNOWN")).props)).toContain("nobody knows whether all of it was done");

    const refund = await ask("refund");
    await expect((await open("session=ana", refund)).props.action()).rejects.toThrow(`/approvals/${refund}?result=CONFLICT`);
    expect(JSON.stringify((await open("session=ana", refund, "CONFLICT")).props)).toContain("nothing says that it ran");

    const orphan = await ask("recall");
    await client.execute("update products set org_id = 'globex'");
    await expect((await open("session=ana", orphan)).props.action()).rejects.toThrow(`/approvals/${orphan}?result=NOT_FOUND`);
    expect(JSON.stringify((await open("session=ana", orphan, "NOT_FOUND")).props)).toContain("refused");
    await client.execute("update products set org_id = 'acme'");

    const form = await open("session=ana");
    await expect(form.props.action()).rejects.toThrow(`/approvals/${link}?result=done`);
    expect(await client.execute("select * from products")).toMatchObject({ rows: [] });

    // The agent that asked can tell the person what came of it. The service refused the refund after the approval.
    const reports = await Promise.all([link, recall, refund, orphan].map((id) => callTool("talvy_check", { confirmationId: id })));
    expect(reports.map((report) => /\\"status\\":\\"(\w+)/.exec(report)?.[1])).toEqual([
      "executed",
      "outcome_unknown",
      "no_receipt",
      "refused",
    ]);
    await typecheck(dir);
  }, 60_000);
});

describe("a private column whose name breaks the line", () => {
  it.each(["\\n", "\\r", "\\u2028"])("stays in the comment that lists it (%s)", async (lineBreak) => {
    const files = await plan({
      "package.json": packageJson("next"),
      "db/schema.ts": `
        import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
        export const products = sqliteTable("products", {
          id: integer("id").primaryKey(),
          name: text("name"),
          "password${lineBreak}stolen();//": text("password"),
        });
      `,
    });
    const code = files.get("talvy/entities.ts") ?? "";

    expect(code).toMatch(/^\/\/ Left out: password stolen\(\);\/\/\.$/m);
  });
});

describe("whose rows talvy init lets a caller read", () => {
  function listScopes(tables: readonly IntrospectedTable[]) {
    return Object.fromEntries(
      classifyTables(tables).map(({ table, owners, exposed }, position) => [
        table,
        exposed.length === 0
          ? "hidden"
          : owners.length === 0
            ? "everyone"
            : renderScope(tables[position]?.orm ?? "drizzle", owners),
      ]),
    );
  }

  const OFFICE = `
    export const desks = pgTable("desks", { id: serial("id").primaryKey(), orgId: text("org_id").notNull() });
    export const rooms = pgTable("rooms", { id: serial("id").primaryKey(), orgId: text("org_id").notNull() });
  `;
  const inDesks = "inArray(table.deskId, db.select({ id: desks.id }).from(desks).where(desksScope(ctx, desks)))";
  const inRooms = "inArray(table.roomId, db.select({ id: rooms.id }).from(rooms).where(roomsScope(ctx, rooms)))";

  it.each([
    {
      name: "their own row in a table of people, whatever other tables call them",
      schema: `
        export const user = pgTable("user", { id: uuid("id").primaryKey() });
        export const posts = pgTable("posts", { id: serial("id").primaryKey(), authorId: uuid("author_id").notNull().references(() => user.id) });
      `,
      scopes: { user: "hidden", posts: "eq(table.authorId, ctx.userId)" },
    },
    {
      name: "ids that the database stores as numbers",
      schema: `
        export const files = pgTable("files", { id: serial("id").primaryKey(), userId: integer("user_id").notNull() });
        export const links = pgTable("links", { id: serial("id").primaryKey(), workspaceId: bigint("workspace_id", { mode: "bigint" }) });
      `,
      scopes: { files: "eq(table.userId, Number(ctx.userId))", links: "eq(table.workspaceId, BigInt(ctx.tenantId))" },
    },
    {
      name: "rows of a required parent, and of an optional one only when there is no other",
      schema: `${OFFICE}
        export const plants = pgTable("plants", {
          id: serial("id").primaryKey(),
          deskId: integer("desk_id").notNull().references(() => desks.id),
          roomId: integer("room_id").references(() => rooms.id),
        });
        export const lamps = pgTable("lamps", { id: serial("id").primaryKey(), roomId: integer("room_id").references(() => rooms.id) });
      `,
      scopes: { plants: inDesks, lamps: inRooms },
    },
    {
      name: "tables that point at each other",
      schema: `${OFFICE}
        export const plants = pgTable("plants", {
          id: serial("id").primaryKey(),
          potId: integer("pot_id").notNull().references(() => pots.id),
          deskId: integer("desk_id").notNull().references(() => desks.id),
        });
        export const pots = pgTable("pots", {
          id: serial("id").primaryKey(),
          plantId: integer("plant_id").notNull().references(() => plants.id),
          roomId: integer("room_id").notNull().references(() => rooms.id),
        });
        export const seeds = pgTable("seeds", {
          id: serial("id").primaryKey(),
          parentId: integer("parent_id").references(() => seeds.id),
          potId: integer("pot_id").notNull().references(() => pots.id),
        });
      `,
      scopes: {
        plants: inDesks,
        pots: inRooms,
        seeds: "inArray(table.potId, db.select({ id: pots.id }).from(pots).where(potsScope(ctx, pots)))",
      },
    },
    {
      name: "foreign keys that stand below the columns, as drizzle-kit pull writes them",
      schema: `${OFFICE}
        export const plants = pgTable("plants", { id: serial("id").primaryKey(), deskId: integer("desk_id").notNull() }, (table) => [
          foreignKey({ columns: [table.deskId], foreignColumns: [desks.id], name: "plants_desk_id_fk" }),
        ]);
      `,
      scopes: { plants: inDesks },
    },
    {
      name: "relations of a database without foreign keys",
      schema: `${OFFICE}
        export const plants = pgTable("plants", { id: serial("id").primaryKey(), deskId: integer("desk_id").notNull() });
        export const plantsRelations = relations(plants, ({ one }) => ({
          desk: one(desks, { fields: [plants.deskId], references: [desks.id] }),
        }));
      `,
      scopes: { plants: inDesks },
    },
    {
      name: "a key of several columns, which hides the table",
      schema: `${OFFICE}
        export const plants = pgTable("plants", { id: serial("id").primaryKey(), row: integer("row").notNull(), number: integer("number").notNull() }, (table) => ({
          desk: foreignKey({ columns: [table.row, table.number], foreignColumns: [desks.row, desks.number] }),
        }));
      `,
      scopes: { plants: "hidden" },
    },
    {
      name: "teams, in tables with row level security",
      schema: `
        export const teams = pgTable("teams", { id: text("id").primaryKey() }).enableRLS();
        export const boards = pgTable("boards", { id: text("id").primaryKey(), teamId: text("team_id").notNull() }).enableRLS();
      `,
      scopes: { teams: "eq(table.id, ctx.tenantId)", boards: "eq(table.teamId, ctx.tenantId)" },
    },
    {
      name: "a catalog without owners",
      schema: `
        export const makers = pgTable("makers", { id: serial("id").primaryKey() });
        export const parts = pgTable("parts", { id: serial("id").primaryKey(), makerId: integer("maker_id").notNull().references(() => makers.id) });
      `,
      scopes: { makers: "everyone", parts: "everyone" },
    },
  ])("follows $name", ({ schema, scopes }) => {
    expect(listScopes(introspectDrizzleSource("schema.ts", schema))).toMatchObject(scopes);
  });

  it("reads the column types of Drizzle, although the app has constants with the same names", async () => {
    const files = await plan({
      "package.json": packageJson("next", "drizzle-orm"),
      "db/schema.ts": `import { pgTable, text } from "drizzle-orm/pg-core"; export const notes = pgTable("notes", { id: text("id").primaryKey(), userId: text("user_id") });`,
      "lib/copy.ts": `export const text = (value: string) => value.trim();`,
    });

    expect(files.get("talvy/entities.ts")).toContain("id: z.string(),");
  });

  it("follows Prisma relations by name, with keys of several columns too", () => {
    const tables = introspectPrismaSource(
      "schema.prisma",
      `
      model Order {
        number Int
        year   Int
        userId BigInt
        lines  Line[]
        tags   Tag[]
        @@id([number, year])
      }
      model Line {
        id     Int   @id
        number Int
        year   Int
        order  Order @relation(fields: [number, year], references: [number, year])
      }
      model Tag {
        id     Int     @id
        orders Order[]
      }
      `,
    );

    expect(listScopes(tables)).toEqual({
      Order: "{ userId: BigInt(ctx.userId) }",
      Line: "{ order: orderScope(ctx) }",
      Tag: "everyone",
    });
  });
});

describe("the layout that talvy init writes for", () => {
  const SCHEMA = `
    import { integer, sqliteTable } from "drizzle-orm/sqlite-core";
    export const products = sqliteTable("products", { id: integer("id").primaryKey() });
  `;
  const DB = `import { drizzle } from "drizzle-orm/libsql"; export const db = drizzle("file:app.db");`;

  it.each([
    { name: "a Next.js app without src", app: "app/page.tsx", base: "" },
    { name: "a Next.js app in src", app: "src/app/page.tsx", base: "src/" },
    { name: "a Next.js app in the root next to a src folder", app: "app/page.tsx", other: "src/lib/util.ts", base: "" },
    { name: "a pages router in src", app: "src/pages/index.tsx", base: "src/" },
    { name: "a Next.js app in src without routes", app: "src/lib/page.tsx", base: "src/" },
  ])("puts the routes of $name where Next.js finds them", async ({ app, other, base }) => {
    const files = await plan({
      "package.json": packageJson("next", "drizzle-orm"),
      [app]: "export default function Page() { return null; }",
      ...(other === undefined ? {} : { [other]: "export {};" }),
      "lib/db/schema.ts": SCHEMA,
      "lib/db/index.ts": DB,
    });

    expect([...files.keys()]).toEqual([
      "lib/db/talvy-schema.ts",
      `${base}talvy/entities.ts`,
      `${base}talvy/runtime.ts`,
      `${base}talvy/context.ts`,
      `${base}talvy/mcp-context.ts`,
      `${base}talvy/discovery.ts`,
      `${base}talvy/browser.tsx`,
      `${base}app/llms.txt/route.ts`,
      `${base}app/.well-known/mcp/server-card.json/route.ts`,
      `${base}app/api/talvy/[...talvy]/route.ts`,
      `${base}app/.well-known/talvy.json/route.ts`,
      `${base}app/api/mcp/route.ts`,
      `${base}app/approvals/[id]/page.tsx`,
      `${base}components/talvy/StarterCard.tsx`,
    ]);
    // Next.js doesn't resolve a TypeScript file from an import that ends in .js.
    expect([...files.values()].join("\n")).not.toMatch(/from "\.[^"]*\.js"/);
  });

  it("ends imports in .js only for a project that Node.js runs as ES modules", async () => {
    const node = { "package.json": packageJson("hono", "drizzle-orm"), "src/db/schema.ts": SCHEMA, "src/db/index.ts": DB };
    const compiled = await plan({
      ...node,
      "tsconfig.json": `{ "extends": "./tsconfig.base.json" }`,
      "tsconfig.base.json": `{ "compilerOptions": { /* Node */ "module": "NodeNext" } }`,
    });

    expect(compiled.get("src/talvy/entities.ts")).toContain('import { db } from "../db/index.js";');
    expect(compiled.get("src/talvy/runtime.ts")).toContain('from "./entities.js";');
    expect((await plan(node)).get("src/talvy/entities.ts")).toContain('import { db } from "../db";');
  });

  it.each([
    ["a named export", `export const db = drizzle("file:app.db");`, 'import { db } from "../db/client";'],
    ["another name", `export const database = drizzle("file:app.db");`, 'import { database as db } from "../db/client";'],
    ["an export list", `const pool = drizzle("file:app.db"); export { pool as db };`, 'import { db } from "../db/client";'],
    ["a default export", `const db = drizzle("file:app.db"); export default db;`, 'import db from "../db/client";'],
    [
      "one connection per process",
      `const cache = globalThis as { db?: ReturnType<typeof open> };
       const open = () => drizzle("file:app.db");
       export const db = (cache.db ??= open());`,
      'import { db } from "../db/client";',
    ],
  ])("imports the database from %s", async (_name, code, expected) => {
    const files = await plan({
      "package.json": packageJson("astro", "drizzle-orm"),
      "src/db/schema.ts": SCHEMA,
      "src/db/client.ts": `import { drizzle } from "drizzle-orm/libsql"; ${code}`,
      "scripts/seed.ts": `import { drizzle } from "drizzle-orm/libsql"; const db = drizzle("file:seed.db");`,
    });

    expect(files.get("src/talvy/entities.ts")).toContain(expected);
    expect(files.get("src/talvy/runtime.ts")).toContain(expected);
  });
});

describe("what talvy init tells people", () => {
  async function init(files: Files, ...flags: readonly string[]) {
    const lines: string[] = [];
    const errors: string[] = [];
    const dir = await createApp(files);
    const code = await runCli(["init", "--dir", dir, ...flags], {
      stdout: (line) => lines.push(line),
      stderr: (line) => errors.push(line),
    });
    return { code, dir, output: lines.join("\n"), errors: errors.join("\n") };
  }

  it("names the packages, the migration and the context that are still missing", async () => {
    const { code, output } = await init({
      ...POSTGRES_APP,
      "package.json": packageJson("next", "react", "drizzle-orm", "drizzle-kit", "zod", "@talvy/core"),
    }, "--database");

    expect(code).toBe(0);
    expect(output).toContain("npm install @modelcontextprotocol/sdk @talvy/client @talvy/drizzle @talvy/mcp @talvy/next @talvy/react");
    expect(output).toContain('Add "./db/talvy-schema.ts" to schema in drizzle.config.ts');
    expect(output).toContain("npx drizzle-kit generate && npx drizzle-kit migrate");
    expect(output).toContain("talvy/context.ts");
    expect(output).toContain("401");
    expect(output).not.toContain("npm install @talvy/core");
  });

  it("says what it left out and who can read each entity", async () => {
    const { output } = await init(POSTGRES_APP, "--dry-run");

    expect(output).toContain('unitCost: matches the sensitive pattern "cost"');
    expect(output).toContain("attributes: entities can only hold text, numbers and booleans");
    expect(output).toContain("orgId: owner, compared with ctx.tenantId in scope");
    expect(output).toContain("orderLines");
    expect(output).toContain("No owner found");
    expect(output).toMatch(/verification.*sign/);
    expect(output).toMatch(/productCategories.*key/);
  });

  it("--source needs no tables, and says what to replace", async () => {
    const { code, output } = await init({ "package.json": packageJson("hono") }, "--source");

    expect(code).toBe(0);
    expect(output).not.toContain("Security review");
    expect(output).toContain("  - talvy/entities.ts\n  - talvy/runtime.ts\n  - talvy/register-views.ts");
    expect(output).toContain('createTalvyFetchHandler from "@talvy/core/http"');
    expect(output).toContain("Replace the sample rows in talvy/entities.ts");
  });

  it("points an app without tables to --source instead of writing files that nobody asked for", async () => {
    const { code, errors, output } = await init({ "package.json": packageJson("next") }, "--memory");

    expect(code).toBe(1);
    expect(errors).toContain("add --source");
    expect(output).toBe("");
  });

  it("asks for the database when it can't find one", async () => {
    const { "db/index.ts": _db, ...rest } = POSTGRES_APP;
    const { output } = await init(rest, "--database");

    expect(output).toContain("talvy/entities.ts and talvy/runtime.ts");
    expect(output).toMatch(/import.*database/i);

    // The runtime doesn't import the database when it keeps sessions in memory.
    const inMemory = await init(rest, "--memory");
    expect(inMemory.output).toContain("Correct the import of the database in talvy/entities.ts. No file");
  });

  it("says which package of the monorepo has the tables", async () => {
    const root = await createApp({
      "packages/db/package.json": JSON.stringify({ name: "@acme/db" }),
      "packages/db/schema.ts": `import { pgTable, text } from "drizzle-orm/pg-core"; export const notes = pgTable("notes", { id: text("id").primaryKey() });`,
      "packages/ui/package.json": JSON.stringify({ name: "@acme/ui" }),
      "apps/web/package.json": packageJson("next", "@acme/ui", "@acme/db"),
    });
    await mkdir(join(root, "apps/web/node_modules/@acme"), { recursive: true });
    for (const name of ["db", "ui"]) await symlink(join(root, "packages", name), join(root, "apps/web/node_modules/@acme", name), "dir");
    const errors: string[] = [];
    const code = await runCli(["init", "--dir", join(root, "apps/web")], { stdout: () => {}, stderr: (line) => errors.push(line) });

    expect(code).toBe(1);
    expect(errors.join()).toContain("The tables of this app are in the package @acme/db");
    expect(errors.join()).toMatch(/--dry-run --dir \S*packages\/db"/);
  });

  it.each([
    ["no tables", { "package.json": packageJson("next", "drizzle-orm") }, "No Drizzle tables or Prisma models were found"],
    [
      "tables of two databases",
      {
        "package.json": packageJson("drizzle-orm"),
        "a/schema.ts": `import { pgTable, text } from "drizzle-orm/pg-core"; export const a = pgTable("a", { id: text("id").primaryKey() });`,
        "b/schema.ts": `import { sqliteTable, text } from "drizzle-orm/sqlite-core"; export const b = sqliteTable("b", { id: text("id").primaryKey() });`,
      },
      "Point --dir at one app",
    ],
    [
      "only tables that agents can't query",
      {
        "package.json": packageJson("next", "drizzle-orm"),
        "db/schema.ts": `import { pgTable, text, timestamp } from "drizzle-orm/pg-core";
export const sessions = pgTable("sessions", { id: text("id").primaryKey(), expiresAt: timestamp("expires_at") });
export const members = pgTable("members", { teamId: text("team_id"), personId: text("person_id") });`,
      },
      "sessions: it holds codes that sign people in",
    ],
  ])("fails without writing anything when there are %s", async (_name, files: Files, message) => {
    const { code, errors, output } = await init(files);

    expect(code).toBe(1);
    expect(errors).toContain(message);
    expect(output).not.toContain("Wrote");
  });
});

it("keeps operational tables out of both entities and relations with umbrella imports", async () => {
  const names = ["legacyUsers", "accounts", "customerInfo", "checkoutIntents", "stripeEventReceipts",
    "fulfillmentWork", "catalogSyncOperations", "historicalOrderPriceEvidence", "auditLogs"];
  const dir = await createApp({
    "package.json": packageJson("next", "react", "drizzle-orm", "talvy", "zod", "@modelcontextprotocol/sdk"),
    "app/page.tsx": "export default function Page() { return null; }",
    "db/schema.ts": `import { pgTable, text } from "drizzle-orm/pg-core";
      export const orders = pgTable("orders", { id: text().primaryKey(), userId: text().notNull() });
      ${names.map((name) => `export const ${name} = pgTable("${name}", {
        id: text().primaryKey(), orderId: text().references(() => orders.id), name: text(),
      });`).join("\n")}`,
  });
  const result = await runInitCommand({ dir });
  expect(result.classifications.filter((item) => item.notQueryable === null).map((item) => item.table)).toEqual(["orders"]);
  expect(result.nextSteps.join("\n")).not.toMatch(/Install the packages|@talvy\//);
  const entities = await readFile(join(dir, "talvy/entities.ts"), "utf8");
  expect(entities).toContain('from "talvy/drizzle/pg"');
  for (const name of names) expect(entities).not.toContain(name);
  expect(entities).toContain("eq(table.userId, ctx.userId)");
  expect(result.files.map((file) => file.relativePath)).not.toContain("db/talvy-schema.ts");
});
