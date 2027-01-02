import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createClient, type Client as LibsqlClient } from "@libsql/client";
import { createTalvyRuntime, type TalvyContext } from "@talvy/core";
import {
  createDrizzleSessionStore,
  drizzleEntity,
  ensureTalvySessionStoreSchema,
} from "@talvy/drizzle";
import { createTalvyMcpHttpHandler } from "@talvy/mcp";
import { drizzle } from "drizzle-orm/libsql";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { runBenchmarkCommand, runInitCommand } from "../src/index.js";

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const testDir = dirname(fileURLToPath(import.meta.url));
const cliPackageDir = resolve(testDir, "..");
const cliBinPath = resolve(cliPackageDir, "dist/cli.js");
const tscBinPath = require.resolve("typescript/bin/tsc");

const tempDirs: string[] = [];
const openClients: LibsqlClient[] = [];
const openServers: Server[] = [];

afterEach(async () => {
  while (openServers.length > 0) {
    const server = openServers.pop();
    if (server !== undefined) {
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      });
    }
  }

  while (openClients.length > 0) {
    openClients.pop()?.close();
  }

  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function readNodeRequestBody(req: IncomingMessage): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

async function startLiveMcpServer(): Promise<{ readonly mcpUrl: string }> {
  const productsTable = sqliteTable("products", {
    id: integer("id").primaryKey(),
    name: text("name").notNull(),
    priceCents: integer("price_cents").notNull(),
  });

  const productSchema = z.object({
    id: z.number().int(),
    name: z.string(),
    priceCents: z.number().int(),
  });

  const client = createClient({ url: ":memory:" });
  openClients.push(client);

  await client.execute(`
    CREATE TABLE products (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      price_cents INTEGER NOT NULL
    )
  `);
  await client.execute(
    `INSERT INTO products (id, name, price_cents) VALUES (1, 'Keyboard', 8900), (2, 'Mouse', 4500)`,
  );
  await ensureTalvySessionStoreSchema(client);

  const db = drizzle(client);
  const store = createDrizzleSessionStore(db);

  const productsEntity = drizzleEntity({
    name: "products",
    db,
    table: productsTable,
    schema: productSchema,
    expose: ["id", "name", "priceCents"],
  });

  const runtime = createTalvyRuntime({
    entities: [productsEntity],
    store,
    optimization: {
      maxResponseTokens: 1200,
      deduplicate: false,
    },
  });

  const ctx: TalvyContext = {
    tenantId: "tenant_cli_test",
    userId: "user_cli_test",
    sessionId: "sess_cli_test",
    roles: ["admin"],
  };

  const mcpHandler = createTalvyMcpHttpHandler({
    name: "cli-test-mcp",
    version: "0.2.0",
    runtime,
    getContext: () => ctx,
  });

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/mcp/error") {
      res.writeHead(400).end(req.headers.authorization ?? req.headers.cookie);
      return;
    }
    if (url.pathname !== "/mcp") {
      res.writeHead(404).end("Not found");
      return;
    }

    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === "string") {
        headers.set(key, value);
      } else if (Array.isArray(value)) {
        for (const item of value) {
          headers.append(key, item);
        }
      }
    }

    const method = req.method ?? "GET";
    const bodyBytes =
      method !== "GET" && method !== "HEAD"
        ? await readNodeRequestBody(req)
        : undefined;

    const webRequest = new Request(url.toString(), {
      method,
      headers,
      ...(bodyBytes !== undefined && bodyBytes.byteLength > 0
        ? { body: Buffer.from(bodyBytes) }
        : {}),
    });

    const webResponse = await mcpHandler(webRequest);
    const outHeaders: Record<string, string> = {};
    webResponse.headers.forEach((value, key) => {
      outHeaders[key] = value;
    });
    const payload = Buffer.from(await webResponse.arrayBuffer());
    res.writeHead(webResponse.status, outHeaders);
    res.end(payload);
  });

  await new Promise<void>((resolveListen) => {
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  openServers.push(server);

  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Failed to resolve ephemeral HTTP server port.");
  }

  return { mcpUrl: `http://127.0.0.1:${address.port}/mcp` };
}

describe("@talvy/cli", () => {
  it("introspects Drizzle + Next.js, excludes sensitive columns, marks 1:N lazy, and compiles generated TS with tsc --noEmit", async () => {
    const dir = await createTempDir("talvy-cli-drizzle-");
    await mkdir(join(dir, "src", "app"), { recursive: true });
    await mkdir(join(dir, "src", "db"), { recursive: true });

    await writeFile(
      join(dir, "package.json"),
      JSON.stringify(
        {
          name: "drizzle-next-fixture",
          type: "module",
          dependencies: {
            next: "^15.0.0",
            react: "^19.0.0",
            "drizzle-orm": "^0.45.4",
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    await writeFile(
      join(dir, "src", "db", "schema.ts"),
      [
        'import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";',
        "",
        'export const suppliers = sqliteTable("suppliers", {',
        '  id: integer("id").primaryKey(),',
        '  name: text("name").notNull(),',
        '  internalMargin: real("internal_margin").notNull(),',
        '  contactEmail: text("contact_email").notNull(),',
        "});",
        "",
        'export const products = sqliteTable("products", {',
        '  id: integer("id").primaryKey(),',
        '  name: text("name").notNull(),',
        '  priceCents: integer("price_cents").notNull(),',
        '  wholesaleCostCents: integer("wholesale_cost_cents").notNull(),',
        '  supplierId: integer("supplier_id")',
        "    .notNull()",
        "    .references(() => suppliers.id),",
        "});",
        "",
        'export const reviews = sqliteTable("reviews", {',
        '  id: integer("id").primaryKey(),',
        '  productId: integer("product_id")',
        "    .notNull()",
        "    .references(() => products.id),",
        '  authorName: text("author_name").notNull(),',
        '  rating: integer("rating").notNull(),',
        '  reviewerEmail: text("reviewer_email").notNull(),',
        '  userId: text("user_id").notNull(),',
        "});",
        "",
        'export const warehouses = sqliteTable("warehouses", {',
        '  id: integer("id").primaryKey(),',
        '  organizationId: text("organization_id").notNull(),',
        "});",
        "",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      join(dir, "src", "db", "index.ts"),
      'import { drizzle } from "drizzle-orm/libsql";\nexport const db = drizzle("file:app.db");\n',
      "utf8",
    );

    const dryResult = await runInitCommand({ dir, dryRun: true });
    expect(dryResult.written).toBe(false);
    expect(dryResult.stack).toEqual({ framework: "nextjs", orm: "drizzle", schemaFiles: ["src/db/schema.ts"] });

    // Verify zero files written on dry run
    for (const file of dryResult.files) {
      expect(existsSync(join(dir, file.relativePath))).toBe(false);
    }

    const suppliersCls = dryResult.classifications.find((c) => c.table === "suppliers");
    const productsCls = dryResult.classifications.find((c) => c.table === "products");
    const reviewsCls = dryResult.classifications.find((c) => c.table === "reviews");

    expect(suppliersCls?.exposed).toEqual(["id", "name"]);
    expect(suppliersCls?.excluded.map((e) => e.column)).toEqual([
      "internalMargin",
      "contactEmail",
    ]);

    expect(productsCls?.exposed).toEqual(["id", "name", "priceCents", "supplierId"]);
    expect(productsCls?.excluded.map((e) => e.column)).toEqual(["wholesaleCostCents"]);

    expect(reviewsCls?.exposed).toEqual([
      "id",
      "productId",
      "authorName",
      "rating",
    ]);
    expect(reviewsCls?.excluded.map((e) => e.column)).toEqual(["reviewerEmail", "userId"]);

    for (const sensitiveCol of [
      "internalMargin",
      "contactEmail",
      "wholesaleCostCents",
      "reviewerEmail",
    ]) {
      expect(dryResult.securityReport).toContain(sensitiveCol);
    }

    const productsTable = dryResult.tables.find((t) => t.exportName === "products");
    const reviewsRel = productsTable?.relations.find((r) => r.name === "reviews");
    const supplierRel = productsTable?.relations.find((r) => r.name === "supplier");
    expect(reviewsRel).toEqual({
      name: "reviews",
      targetTable: "reviews",
      localKey: "id",
      targetKey: "productId",
      cardinality: "many",
      lazy: true,
    });
    expect(supplierRel).toEqual({
      name: "supplier",
      targetTable: "suppliers",
      localKey: "supplierId",
      targetKey: "id",
      cardinality: "one",
      lazy: false,
    });

    const writeResult = await runInitCommand({ dir, dryRun: false });
    expect(writeResult.written).toBe(true);
    expect(writeResult.files.map((f) => f.relativePath)).toEqual([
      "src/talvy/entities.ts",
      "src/talvy/runtime.ts",
      "src/talvy/context.ts",
      "src/talvy/mcp-context.ts",
      "src/talvy/discovery.ts",
      "src/talvy/browser.tsx",
      "src/app/llms.txt/route.ts",
      "src/app/.well-known/mcp/server-card.json/route.ts",
      "src/app/api/talvy/[...talvy]/route.ts",
      "src/app/.well-known/talvy.json/route.ts",
      "src/app/api/mcp/route.ts",
      "src/app/approvals/[id]/page.tsx",
      "src/components/talvy/StarterCard.tsx",
    ]);

    for (const file of writeResult.files) {
      expect(existsSync(join(dir, file.relativePath))).toBe(true);
    }

    const entitiesSource = await readFile(join(dir, "src/talvy/entities.ts"), "utf8");
    expect(entitiesSource).toContain('cardinality: "many"');
    expect(entitiesSource).toContain("lazy: true");
    expect(entitiesSource).toContain("maxItemsPerParent: 10");
    expect(entitiesSource.match(/scope: reviewsScope,/g)).toHaveLength(2);

    // Compile generated TypeScript files with real tsc --noEmit
    await symlink(
      join(cliPackageDir, "node_modules"),
      join(dir, "node_modules"),
      "dir",
    );
    await writeFile(
      join(dir, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2023",
            lib: ["ES2023", "DOM"],
            module: "ESNext",
            moduleResolution: "Bundler",
            strict: true,
            noUncheckedIndexedAccess: true,
            exactOptionalPropertyTypes: true,
            isolatedModules: true,
            verbatimModuleSyntax: true,
            skipLibCheck: true,
            noEmit: true,
          },
          include: ["src/db", "src/talvy"],
        },
        null,
        2,
      ),
      "utf8",
    );

    try {
      execFileSync(process.execPath, [tscBinPath, "-p", join(dir, "tsconfig.json")], {
        encoding: "utf8",
        stdio: "pipe",
      });
    } catch (error) {
      const stdout =
        typeof error === "object" && error !== null && "stdout" in error
          ? String(error.stdout)
          : "";
      const stderr =
        typeof error === "object" && error !== null && "stderr" in error
          ? String(error.stderr)
          : "";
      throw new Error(`tsc --noEmit failed:\n${stdout}\n${stderr}`);
    }
  });

  it("introspects Prisma + Astro, excludes sensitive fields, marks 1:N lazy, and generates <talvy-card> registration", async () => {
    const dir = await createTempDir("talvy-cli-prisma-");
    await mkdir(join(dir, "prisma"), { recursive: true });
    await mkdir(join(dir, "src", "lib"), { recursive: true });
    await writeFile(
      join(dir, "src", "lib", "prisma.ts"),
      'import type { PrismaSessionStoreClient } from "@talvy/prisma";\nexport declare const prisma: PrismaSessionStoreClient;\n',
      "utf8",
    );

    await writeFile(
      join(dir, "package.json"),
      JSON.stringify(
        {
          name: "prisma-astro-fixture",
          type: "module",
          dependencies: {
            astro: "^5.0.0",
            "@prisma/client": "^6.0.0",
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    await writeFile(
      join(dir, "prisma", "schema.prisma"),
      [
        "datasource db {",
        '  provider = "postgresql"',
        '  url      = env("DATABASE_URL")',
        "}",
        "",
        "model Author {",
        "  id           Int    @id @default(autoincrement())",
        "  name         String",
        "  email        String @unique",
        "  passwordHash String",
        "  posts        Post[]",
        "}",
        "",
        "model Post {",
        "  id       Int     @id @default(autoincrement())",
        "  title    String",
        "  body     String?",
        "  authorId Int",
        "  author   Author    @relation(fields: [authorId], references: [id])",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );

    const result = await runInitCommand({ dir, memory: false, dryRun: false });
    expect(result.written).toBe(true);
    expect(result.stack).toEqual({ framework: "astro", orm: "prisma", schemaFiles: ["prisma/schema.prisma"] });

    const userCls = result.classifications.find((c) => c.table === "Author");
    expect(userCls?.exposed).toEqual(["id", "name"]);
    expect(userCls?.excluded.map((e) => e.column)).toEqual(["email", "passwordHash"]);

    const userTable = result.tables.find((t) => t.exportName === "Author");
    expect(userTable?.relations).toEqual([
      {
        name: "posts",
        targetTable: "Post",
        localKey: "id",
        targetKey: "authorId",
        cardinality: "many",
        lazy: true,
      },
    ]);

    const postTable = result.tables.find((t) => t.exportName === "Post");
    expect(postTable?.relations).toEqual([
      {
        name: "author",
        targetTable: "Author",
        localKey: "authorId",
        targetKey: "id",
        cardinality: "one",
        lazy: false,
      },
    ]);

    const generatedPaths = result.files.map((f) => f.relativePath);
    expect(generatedPaths).toEqual([
      "src/talvy/entities.ts",
      "src/talvy/runtime.ts",
      "src/talvy/register-views.ts",
    ]);
    expect(existsSync(join(dir, "src/app/api/talvy/[...talvy]/route.ts"))).toBe(false);
    expect(existsSync(join(dir, "src/app/api/mcp/route.ts"))).toBe(false);

    const viewsSource = await readFile(join(dir, "src/talvy/register-views.ts"), "utf8");
    expect(viewsSource).toContain("defineTalvyCardElement");
    expect(viewsSource).toContain("registerTalvyView");
    expect(viewsSource).toContain('"author"');
    expect(viewsSource).toContain('"post"');

    const entitiesSource = await readFile(join(dir, "src/talvy/entities.ts"), "utf8");
    expect(entitiesSource).toContain("createPrismaEntity");
    expect(entitiesSource).toContain("@talvy/prisma");
    expect(entitiesSource).toContain('cardinality: "many"');
    expect(entitiesSource).toContain("lazy: true");

    const runtimeSource = await readFile(join(dir, "src/talvy/runtime.ts"), "utf8");
    expect(runtimeSource).toContain("createPrismaSessionStore");
    expect(runtimeSource).toContain("@talvy/prisma");

    // Verify Prisma + Astro generated files also compile cleanly with tsc --noEmit
    await symlink(
      join(cliPackageDir, "node_modules"),
      join(dir, "node_modules"),
      "dir",
    );
    await writeFile(
      join(dir, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2023",
            lib: ["ES2023", "DOM", "DOM.Iterable"],
            module: "ESNext",
            moduleResolution: "Bundler",
            strict: true,
            noUncheckedIndexedAccess: true,
            exactOptionalPropertyTypes: true,
            isolatedModules: true,
            verbatimModuleSyntax: true,
            skipLibCheck: true,
            noEmit: true,
          },
          include: ["src/talvy"],
        },
        null,
        2,
      ),
      "utf8",
    );
    execFileSync(process.execPath, [tscBinPath, "-p", join(dir, "tsconfig.json")], {
      encoding: "utf8",
      stdio: "pipe",
    });
  });

  it("executes talvy benchmark end-to-end against a live @talvy/mcp HTTP server, writes artifacts, and enforces --fail-on-regression", async () => {
    expect(existsSync(cliBinPath)).toBe(true);

    const { mcpUrl } = await startLiveMcpServer();
    const dir = await createTempDir("talvy-cli-bench-");
    const outDir = join(dir, "out");
    const passingConfigPath = join(dir, "passing.benchmark.mjs");
    const failingConfigPath = join(dir, "failing.benchmark.mjs");

    await writeFile(
      passingConfigPath,
      [
        "export default {",
        '  name: "CLI Live MCP Benchmark",',
        `  mcpUrl: ${JSON.stringify(mcpUrl)},`,
        '  runners: ["talvy"],',
        "  repetitions: 1,",
        "  provider: {",
        '    kind: "mock",',
        "    async execute({ callTool }) {",
        '      const res = await callTool("talvy_query", { entity: "products", orderBy: "id:asc" });',
        "      return {",
        "        answer: JSON.stringify(res),",
        "        uncachedInputTokens: 250,",
        "        cachedInputTokens: 50,",
        "        outputTokens: 40,",
        "      };",
        "    },",
        "  },",
        "  tasks: [",
        "    {",
        '      id: "list-products",',
        '      prompt: "List all products ordered by id.",',
        "      verify({ answer, toolCalls }) {",
        '        return toolCalls.length === 1 && answer.includes("Keyboard");',
        "      },",
        "    },",
        "  ],",
        "  thresholds: {",
        "    minSuccessRate: 1,",
        "    maxWrongWrites: 0,",
        "  },",
        "};",
        "",
      ].join("\n"),
      "utf8",
    );

    await writeFile(
      failingConfigPath,
      [
        "export const benchmark = {",
        '  name: "CLI Regression Benchmark",',
        `  mcpUrl: ${JSON.stringify(mcpUrl)},`,
        '  runners: ["talvy"],',
        "  repetitions: 1,",
        "  provider: {",
        '    kind: "mock",',
        "    async execute({ callTool }) {",
        '      await callTool("talvy_query", { entity: "products", orderBy: "id:asc" });',
        "      return {",
        '        answer: "wrong answer",',
        "        uncachedInputTokens: 250,",
        "        cachedInputTokens: 50,",
        "        outputTokens: 40,",
        "      };",
        "    },",
        "  },",
        "  tasks: [",
        "    {",
        '      id: "failing-task",',
        '      prompt: "Return expected marker.",',
        "      verify() {",
        '        return { passed: false, reason: "Expected marker missing" };',
        "      },",
        "    },",
        "  ],",
        "  thresholds: {",
        "    minSuccessRate: 1,",
        "  },",
        "};",
        "",
      ].join("\n"),
      "utf8",
    );

    // Run real built CLI binary with --repetitions 2 --out <outDir>
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        cliBinPath,
        "benchmark",
        "--config",
        passingConfigPath,
        "--repetitions",
        "2",
        "--out",
        outDir,
      ],
      { cwd: dir },
    );

    expect(stdout).toContain("Talvy Benchmark: CLI Live MCP Benchmark");
    expect(stdout).toContain("Regression check: PASS");

    const jsonPath = join(outDir, "talvy-benchmark.json");
    const htmlPath = join(outDir, "talvy-benchmark.html");
    expect(existsSync(jsonPath)).toBe(true);
    expect(existsSync(htmlPath)).toBe(true);

    const parsedJson: unknown = JSON.parse(await readFile(jsonPath, "utf8"));
    const reportSchema = z.object({
      name: z.string(),
      repetitions: z.number().int(),
      summaries: z.array(
        z.object({
          runner: z.string(),
          totalRuns: z.number().int(),
          passedRuns: z.number().int(),
          successRate: z.number(),
        }),
      ),
      regression: z.object({
        passed: z.boolean(),
      }),
    });
    const parsedReport = reportSchema.parse(parsedJson);
    expect(parsedReport.repetitions).toBe(2);
    expect(parsedReport.summaries[0]?.totalRuns).toBe(2);
    expect(parsedReport.summaries[0]?.passedRuns).toBe(2);
    expect(parsedReport.summaries[0]?.successRate).toBe(1);
    expect(parsedReport.regression.passed).toBe(true);

    const htmlContent = await readFile(htmlPath, "utf8");
    expect(htmlContent).toContain("<!doctype html>");
    expect(htmlContent).toContain("CLI Live MCP Benchmark");

    // Verify programmatic runBenchmarkCommand works directly too
    const progResult = await runBenchmarkCommand({
      configPath: passingConfigPath,
      repetitions: 1,
    });
    expect(progResult.report.repetitions).toBe(1);
    expect(progResult.table).toContain("CLI Live MCP Benchmark");

    // Verify --fail-on-regression exits non-zero when threshold fails
    let failedExitCode: number | null = null;
    let failedStderr = "";
    try {
      await execFileAsync(
        process.execPath,
        [
          cliBinPath,
          "benchmark",
          "--config",
          failingConfigPath,
          "--repetitions",
          "1",
          "--fail-on-regression",
        ],
        { cwd: dir },
      );
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        typeof error.code === "number"
      ) {
        failedExitCode = error.code;
      }
      if (
        typeof error === "object" &&
        error !== null &&
        "stderr" in error &&
        typeof error.stderr === "string"
      ) {
        failedStderr = error.stderr;
      }
    }

    expect(failedExitCode).toBe(1);
    expect(failedStderr).toContain("Benchmark regression check failed");
  });

  it("scopes tables whose owner column is shared, and warns about columns it cannot read", async () => {
    const dir = await createTempDir("talvy-cli-shared-columns-");
    await mkdir(join(dir, "src/db"), { recursive: true });
    await writeFile(join(dir, "package.json"), JSON.stringify({ dependencies: { "drizzle-orm": "^1.0.0" } }), "utf8");
    await writeFile(
      join(dir, "src/db/columns.ts"),
      `import { text } from "drizzle-orm/sqlite-core";
       export const owned = { tenantId: text("tenant_id").notNull(), apiSecret: text("api_secret") };`,
      "utf8",
    );
    await writeFile(
      join(dir, "src/db/schema.ts"),
      `import { sqliteTable, text } from "drizzle-orm/sqlite-core";
       import { packageColumns, buildColumns } from "@acme/db";
       import { owned } from "./columns";
       import { dated } from "./tenants";
       export const posts = sqliteTable("posts", { id: text("id").primaryKey(), ...owned, ...dated });
       export const notes = sqliteTable("notes", { id: text("id").primaryKey(), ...packageColumns });
       export const blobs = sqliteTable("blobs", buildColumns());`,
      "utf8",
    );

    await writeFile(
      join(dir, "src/db/tenants.ts"),
      `import { sqliteTable, text } from "drizzle-orm/sqlite-core";
       export const dated = { createdAt: text("created_at") };
       export const tenants = sqliteTable("tenants", { id: text("id").primaryKey() });`,
      "utf8",
    );

    const { files, securityReport } = await runInitCommand({ dir, dryRun: true });
    const entities = files.find((file) => file.relativePath.endsWith("entities.ts"))?.content ?? "";

    expect(entities).toContain("typeof posts) =>\n  eq(table.tenantId, ctx.tenantId);");
    expect(entities).toContain('expose: ["id", "createdAt"],');
    expect(securityReport).toContain("Callers can read the rows where tenantId is their tenantId.");
    for (const table of ["notes", "blobs"]) {
      expect(securityReport).toContain(
        `! ${table} has columns in code that init can't follow. Check them for owners and private data.`,
      );
    }
    expect(entities).not.toContain("blobs");
  });

  it.each([
    'const createTable = pgTableCreator((name) => name); export const posts = createTable("posts", { id: text("id") });',
    'const app = pgSchema("app"); export const posts = app.table("posts", { id: text("id") });',
  ])("finds the tables of a file with %s", async (source) => {
    const dir = await createTempDir("talvy-cli-creators-");
    await mkdir(join(dir, "src/data"), { recursive: true });
    await writeFile(join(dir, "src/data/posts.ts"), source, "utf8");

    const { stack, tables } = await runInitCommand({ dir, dryRun: true });

    expect(stack).toMatchObject({ orm: "drizzle", schemaFiles: ["src/data/posts.ts"] });
    expect(tables.map((table) => table.exportName)).toEqual(["posts"]);
  });

  it("generates a React card whose columns are the exposed fields, without the actions of each row", async () => {
    const dir = await createTempDir("talvy-cli-card-");
    await writeFile(join(dir, "package.json"), JSON.stringify({ dependencies: { react: "^19.0.0" } }), "utf8");
    await writeFile(
      join(dir, "schema.ts"),
      `import { sqliteTable, text } from "drizzle-orm/sqlite-core";
       export const products = sqliteTable("products", { id: text("id").primaryKey(), name: text("name") });`,
      "utf8",
    );
    const { files } = await runInitCommand({ dir, dryRun: true });
    const source = files.find((file) => file.relativePath.endsWith("StarterCard.tsx"))?.content ?? "";
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, jsxFactory: "h" },
    });
    const headers: unknown[] = [];
    const generated: Record<string, unknown> = {};
    new Function("require", "exports", "h", outputText)(
      () => ({ defineEntityView: (_entity: string, render: unknown) => render }),
      generated,
      (tag: string, _props: unknown, ...children: readonly unknown[]) => {
        if (tag === "th") {
          headers.push(...children);
        }
      },
    );
    const { starterCardView } = generated;
    if (typeof starterCardView !== "function") {
      throw new Error("Expected the generated file to export starterCardView");
    }

    starterCardView({
      card: { entity: "products", rows: [{ id: 1, name: "Desk", _actions: [] }], ids: [1], count: 1, totalCount: 1 },
      busy: false,
      error: null,
    });

    expect(headers).toEqual(["id", "name"]);
  });

  it("handles sensitive-column edge cases and Prisma brace defaults, and skips overwriting existing files without --yes", async () => {
    const dir = await createTempDir("talvy-cli-hardening-");
    await mkdir(join(dir, "prisma"), { recursive: true });

    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({
        name: "prisma-hardening-fixture",
        dependencies: { astro: "^5.0.0", "@prisma/client": "^6.0.0" },
      }),
      "utf8",
    );

    await writeFile(
      join(dir, "prisma", "schema.prisma"),
      [
        "model Vendor {",
        "  id          Int     @id",
        '  description String  @default("https://example.com/a")',
        '  metadata    String  @default("{}")',
        "  zip         String",
        "  apiKey      String",
        "  cvv         String",
        "  iban        String",
        "  passwd      String",
        "  tenantId    String",
        "}",
      ].join("\n"),
      "utf8",
    );

    const first = await runInitCommand({ dir, dryRun: false });
    const cls = first.classifications.find((c) => c.table === "Vendor");
    expect(cls?.exposed).toEqual(["id", "description", "metadata", "zip"]);
    expect(cls?.excluded.map((e) => e.column)).toEqual([
      "apiKey",
      "cvv",
      "iban",
      "passwd",
      "tenantId",
    ]);

    const entitiesPath = join(dir, "talvy", "entities.ts");
    await writeFile(entitiesPath, "// my own entities\n", "utf8");

    const second = await runInitCommand({ dir, dryRun: false, yes: false });
    expect(second.skippedExisting).toContain("talvy/entities.ts");
    expect(await readFile(entitiesPath, "utf8")).toBe("// my own entities\n");

    const third = await runInitCommand({ dir, dryRun: false, yes: true });
    expect(third.skippedExisting).toEqual([]);
    expect(third.writtenFiles).toContain("talvy/entities.ts");
    expect(await readFile(entitiesPath, "utf8")).not.toBe("// my own entities\n");
  });
});

it("calls a real MCP endpoint and exits nonzero for tool errors", async () => {
  const { mcpUrl } = await startLiveMcpServer();
  const call = (entity: string) => execFileAsync(process.execPath, [
    cliBinPath, "call", "talvy_query", JSON.stringify({ entity, limit: 1 }), "--url", mcpUrl,
  ]);
  const { stdout } = await call("products");
  expect(JSON.parse(stdout)).toMatchObject({ entity: "products", count: 1 });
  await expect(call("unregistered")).rejects.toMatchObject({ code: 1 });
}, 20_000);

it("installs the bundled skill unless disabled and prints a Markdown audit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "talvy-commands-"));
  tempDirs.push(dir);
  await writeFile(join(dir, "package.json"), '{"name":"example","dependencies":{"next":"latest"}}');
  const cli = (...args: string[]) => execFileAsync(process.execPath, [cliBinPath, ...args, "--dir", dir]);
  const skill = join(dir, ".agents/skills/talvy/SKILL.md");
  await cli("init", "--source", "--no-skill");
  expect(existsSync(skill)).toBe(false);
  await cli("init", "--source", "--dry-run");
  expect(existsSync(skill)).toBe(false);
  await cli("init", "--source");
  expect(await readFile(skill, "utf8")).toContain("name: talvy");
  const { stdout } = await cli("audit", "--format", "markdown");
  expect(stdout).toContain("## Talvy audit");
  expect(stdout).toContain("| Category | Score |");
}, 20_000);

it("rejects malformed calls before contacting MCP and never prints credentials", async () => {
  const { mcpUrl } = await startLiveMcpServer();
  const valid = '{"entity":"products"}';
  const secret = "private-session-value";
  for (const [url, input, token, cookie] of [
    ["not a URL", valid, "", ""],
    ["http://example.test/mcp", valid, "", ""],
    [mcpUrl.replace("://", "://user:pass@"), valid, "", ""],
    [mcpUrl + "\n", valid, "", ""],
    [mcpUrl, "[]", "", ""],
    [mcpUrl, secret, "", ""],
    [mcpUrl, valid, secret + "\r\nX-Test: value", ""],
    [mcpUrl, valid, " ", ""],
    [mcpUrl, valid, "", "sid=" + secret + "\n"],
    [mcpUrl, valid, "", "not-a-cookie"],
  ] as const) {
    await expect.soft(execFileAsync(process.execPath, [cliBinPath, "call", "talvy_query", input, "--url", url], {
      env: { ...process.env, TALVY_TOKEN: token, TALVY_COOKIE: cookie },
    })).rejects.toMatchObject({ code: 1, stdout: "", stderr: expect.not.stringContaining(secret) });
  }
}, 20_000);

it("omits credentials echoed by MCP transport and tool errors", async () => {
  const { mcpUrl } = await startLiveMcpServer();
  const secret = "private-session-value";
  for (const url of [mcpUrl, mcpUrl + "/error"]) {
    const input = JSON.stringify({ entity: "products", where: { ["sid=" + secret]: 1 } });
    await expect.soft(execFileAsync(process.execPath, [cliBinPath, "call", "talvy_query", input, "--url", url], {
      env: { ...process.env, TALVY_TOKEN: url === mcpUrl ? "" : secret, TALVY_COOKIE: "sid=" + secret },
    })).rejects.toMatchObject({ code: 1, stdout: "", stderr: expect.not.stringContaining(secret) });
  }
}, 20_000);

it("keeps local skill edits and rejects symlinks even with --yes", async () => {
  const dir = await createTempDir("talvy-init-");
  const outside = await createTempDir("talvy-outside-");
  await writeFile(join(dir, "package.json"), '{"name":"example","dependencies":{"next":"latest"}}');
  const agents = join(dir, ".agents");
  await symlink(outside, agents, "dir");
  const options = { dir, source: true };
  await runInitCommand({ ...options, skill: false });
  await expect(runInitCommand({ ...options, yes: true })).rejects.toThrow(/symlink/);
  expect(existsSync(join(outside, "skills"))).toBe(false);
  await rm(agents);
  await runInitCommand(options);
  const path = ".agents/skills/talvy/SKILL.md";
  const skill = join(dir, path);
  await writeFile(skill, "local edits");
  expect((await runInitCommand(options)).skippedExisting).toContain(path);
  expect(await readFile(skill, "utf8")).toBe("local edits");
  const other = join(outside, "other.md");
  await writeFile(other, "keep");
  await rm(skill);
  await symlink(other, skill);
  await expect(runInitCommand({ ...options, yes: true })).rejects.toThrow(/symlink/);
  expect(await readFile(other, "utf8")).toBe("keep");
});
