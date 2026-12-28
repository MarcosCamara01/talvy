import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AuditCheckId } from "../src/audit/rubric.js";
import { scoreAudit, type ScoreContext } from "../src/audit/score.js";
import type { CheckResult } from "../src/audit/types.js";
import { runCli } from "../src/cli.js";
import { formatAuditHtml, runAuditCommand, type AuditReport } from "../src/index.js";

type Files = Readonly<Record<string, string>>;

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function createProject(files: Files): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "talvy-coverage-"));
  tempDirs.push(dir);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), content, "utf8");
  }
  return dir;
}

async function audit(files: Files, folder = "."): Promise<AuditReport> {
  return (await runAuditCommand({ dir: join(await createProject(files), folder) })).report;
}

const messagesOf = (report: AuditReport, check: AuditCheckId): readonly string[] =>
  [...report.steps.flatMap((step) => step.findings), ...report.notes]
    .filter((finding) => finding.check === check)
    .map((finding) => finding.message);

const gapsOf = (report: AuditReport): readonly string[] => report.coverage.gaps.map((gap) => gap.message);

const manifest = (name: string, fields: object = {}): string => JSON.stringify({ name, ...fields });

const SCHEMA = `
  import { pgTable, text } from "drizzle-orm/pg-core";
  export const boats = pgTable("boats", { id: text("id").primaryKey(), tenantId: text("tenant_id"), pin: text("pin") });
  export const ports = pgTable("ports", { id: text("id").primaryKey(), city: text("city") });
`;

const COMPILED_ESM = `
  import { pgTable, text } from "drizzle-orm/pg-core";
  var boats = pgTable("boats", { id: text("id").primaryKey(), tenantId: text("tenant_id"), pin: text("pin") });
  var ports = pgTable("ports", { id: text("id").primaryKey(), city: text("city") });
  export { boats, ports };
`;

const COMPILED_CJS = `"use strict";
  Object.defineProperty(exports, "__esModule", { value: true });
  exports.ports = exports.boats = void 0;
  const pg_core_1 = require("drizzle-orm/pg-core");
  exports.boats = (0, pg_core_1.pgTable)("boats", {
    id: (0, pg_core_1.text)("id").primaryKey(), tenantId: (0, pg_core_1.text)("tenant_id"), pin: (0, pg_core_1.text)("pin"),
  });
  exports.ports = (0, pg_core_1.pgTable)("ports", { id: (0, pg_core_1.text)("id").primaryKey(), city: (0, pg_core_1.text)("city") });
`;

const QUERY = `import { db } from "./db"; import { boats } from "@harbor/schema"; export const list = () => db.select().from(boats);`;

const APP: Files = {
  "package.json": manifest("@harbor/web", { dependencies: { next: "^16.0.0", "@harbor/schema": "1.0.0" } }),
  "src/list.ts": QUERY,
};

/** A package of the team as npm installs it: compiled, with its schema in another file than its entry. */
const installed = (name: string, code: string, fields: object = {}): Files => ({
  [`node_modules/${name}/package.json`]: manifest(name, { main: "./dist/index.js", ...fields }),
  [`node_modules/${name}/dist/index.js`]: code.includes("exports.")
    ? `"use strict"; var __exportStar = (m, e) => { for (const p in m) e[p] = m[p]; };\n__exportStar(require("./tables"), exports);`
    : `export * from "./tables.js";`,
  [`node_modules/${name}/dist/tables.js`]: code,
});

describe("tables outside the folder of the app", () => {
  it.each<readonly [title: string, files: Files, folder: string]>([
    [
      "a workspace package that exports its files again",
      {
        "package.json": manifest("harbor", { private: true, workspaces: ["apps/*", "packages/*"] }),
        "apps/web/package.json": APP["package.json"] ?? "",
        "apps/web/src/list.ts": QUERY,
        "packages/schema/package.json": manifest("@harbor/schema", { main: "./dist/index.js" }),
        "packages/schema/src/index.ts": 'export * from "./tables";',
        "packages/schema/src/tables.ts": SCHEMA,
      },
      "apps/web",
    ],
    [
      "a workspace of pnpm",
      {
        "pnpm-workspace.yaml": 'packages:\n  - "apps/*"\n  - packages/*\n',
        "apps/web/package.json": APP["package.json"] ?? "",
        "apps/web/src/list.ts": QUERY,
        "packages/schema/package.json": manifest("@harbor/schema", { exports: "./src/tables.ts" }),
        "packages/schema/src/tables.ts": SCHEMA,
      },
      "apps/web",
    ],
    ["a compiled package of the same npm scope", { ...APP, ...installed("@harbor/schema", COMPILED_ESM) }, "."],
    ["a package compiled to CommonJS", { ...APP, ...installed("@harbor/schema", COMPILED_CJS) }, "."],
    [
      "a package from the registry of the team",
      {
        "package.json": manifest("web", { dependencies: { "@harbor/schema": "1.0.0" } }),
        ".npmrc": "@harbor:registry=https://npm.harbor.example/\n",
        "src/list.ts": QUERY,
        ...installed("@harbor/schema", COMPILED_ESM),
      },
      ".",
    ],
    [
      "an unlicensed package under another name",
      {
        "package.json": manifest("web", { dependencies: { "harbor-schema": "1.0.0" } }),
        "src/list.ts": QUERY.replace("@harbor/schema", "harbor-schema"),
        ...installed("harbor-schema", COMPILED_ESM, { license: "UNLICENSED" }),
      },
      ".",
    ],
  ])("come from %s", async (_title, files, folder) => {
    const report = await audit(files, folder);

    expect(report.coverage.tables).toEqual({ found: 2, judged: 2 });
    expect(report.coverage.packages).toHaveLength(1);
    expect(report.coverage.gaps).toEqual([]);
    expect(messagesOf(report, "exposure-allowlists")).toEqual(["Raw rows of boats let agents read pin."]);
    expect(messagesOf(report, "isolation-scope")).toEqual([
      "boats has rows with an owner (tenantId). Without a scope, an agent reads the rows of every owner.",
    ]);
    expect(report.score).not.toBeNull();
  });

  it("never runs the code of a package", async () => {
    const dir = await createProject({
      ...APP,
      ...installed("@harbor/schema", `import { writeFileSync } from "node:fs"; writeFileSync("ran.txt", ""); ${COMPILED_ESM}`),
    });
    const { report } = await runAuditCommand({ dir });
    expect(report.coverage.tables.found).toBe(2);
    expect([dir, process.cwd()].some((folder) => existsSync(join(folder, "ran.txt")))).toBe(false);
  });

  it("gives no score when the package with the tables is not installed", async () => {
    const report = await audit({ ...APP, "src/schema.ts": SCHEMA.replaceAll("boats", "crews") });

    expect(report.coverage.tables.found).toBe(2);
    expect(report).toMatchObject({ score: null, uncappedScore: null });
    expect(report.notJudged).toContain(
      "@harbor/schema can hold tables and is not installed. Install the dependencies and run the audit again.",
    );
  });

  it("gives no score when queries use the tables of someone else's package", async () => {
    const report = await audit({
      "package.json": manifest("web", { dependencies: { "forum-kit": "1.0.0" } }),
      "src/schema.ts": SCHEMA,
      "src/list.ts": `import { db } from "./db"; import { threads } from "forum-kit"; export const list = () => db.select().from(threads);`,
      ...installed("forum-kit", COMPILED_ESM.replaceAll("boats", "threads"), { license: "MIT" }),
    });

    expect(report.coverage.tables.found).toBe(2);
    expect(report.score).toBeNull();
    expect(report.notJudged).toEqual([
      "Queries use 1 table from forum-kit (threads), whose code this audit couldn't read.",
    ]);
  });
});

describe("tables that no static reading finds", () => {
  it.each<readonly [title: string, files: Files, gap: string]>([
    [
      "another ORM",
      { "src/user.ts": `import { DataTypes, sequelize } from "sequelize";\nsequelize.define("user", { email: DataTypes.STRING });` },
      "The app defines about 1 table with Sequelize, which this audit can't read.",
    ],
    [
      "queries without a schema",
      { "src/user.ts": `import { Kysely } from "kysely"; export const db = new Kysely({});` },
      "The app queries its database with Kysely, and no schema that this audit can read describes the tables.",
    ],
    [
      "a Prisma client without its schema",
      { "src/db.ts": `import { PrismaClient } from "@prisma/client"; export const prisma = new PrismaClient();` },
      "The app uses Prisma, and its schema is neither in this folder nor in a package that it imports.",
    ],
  ])("are named: %s", async (_title, files, gap) => {
    const report = await audit(files);
    expect(gapsOf(report)).toContain(gap);
    expect(report.notJudged).toContain(gap);
    expect(report.score).toBeNull();
  });

  it("include every table call that did not become a table", async () => {
    const report = await audit({
      "src/schema.ts": `${SCHEMA} export default pgTable("crews", { id: text("id").primaryKey() });`,
    });
    expect(report.coverage.tables.found).toBe(2);
    expect(report.notJudged).toEqual(["1 place in the code makes a table in a way that only running it can show."]);
  });

  it("do not include a table with row-level security", async () => {
    const report = await audit({ "src/schema.ts": SCHEMA.replaceAll("});", "}).enableRLS();") });
    expect(report.coverage.tables).toEqual({ found: 2, judged: 2 });
    expect(report.coverage.gaps).toEqual([]);
  });

  it("are named when they sit in a second store, and the score stays", async () => {
    const report = await audit({
      "src/schema.ts": SCHEMA,
      "src/events.ts": `import { createClient } from "@clickhouse/client"; export const events = createClient();`,
    });
    expect(gapsOf(report)).toEqual(["The app also keeps data in ClickHouse. Nothing in this report covers that data."]);
    expect(report.score).not.toBeNull();
  });

  it("also block the score next to tables that were read", async () => {
    const report = await audit({
      "src/schema.ts": SCHEMA,
      "src/user.ts": `import { DataTypes, sequelize } from "sequelize";\nsequelize.define("user", { email: DataTypes.STRING });`,
    });
    expect(report.coverage.tables.found).toBe(2);
    expect(report.score).toBeNull();
  });
});

const ENTITY_FILES: Files = {
  "src/schema.ts": `${SCHEMA}
    export const crews = pgTable("crews", { id: text("id").primaryKey(), tenantId: text("tenant_id"), rank: text("rank") });`,
};
const HEAD = `
  import { eq } from "drizzle-orm";
  import { createSourceEntity, createTalvyRuntime } from "@talvy/core";
  import { drizzleEntity } from "@talvy/drizzle";
  import { boats, crews, ports } from "./schema";
`;

describe("entities behind a helper", () => {
  it.each<readonly [title: string, code: string, entities: number]>([
    [
      "an object of options",
      `const tenantEntity = ({ now, ...config }) => drizzleEntity({ scope: (ctx, table) => eq(table.tenantId, ctx.tenantId), ...config });
       export const a = tenantEntity({ name: "boats", table: boats, expose: ["id"] });
       export const b = tenantEntity({ name: "crews", table: crews, expose: ["id"], now: Date.now });`,
      2,
    ],
    [
      "separate arguments",
      `function entity(name, table, expose) {
         return drizzleEntity({ name, table, expose, scope: (ctx, rows) => eq(rows.tenantId, ctx.tenantId) });
       }
       export const list = [entity("boats", boats, ["id"]), entity("crews", crews, ["id", "rank"])];`,
      2,
    ],
    [
      "a list that map() goes through",
      `export const entities = [{ name: "boats", table: boats }, { name: "crews", table: crews }].map((item) =>
         drizzleEntity({ ...item, expose: ["id"], scope: (ctx, table) => eq(table.tenantId, ctx.tenantId) }));`,
      2,
    ],
  ])("count one by one, with %s", async (_title, code, entities) => {
    const report = await audit({ ...ENTITY_FILES, "src/entities.ts": HEAD + code });

    expect(report.coverage.entities).toEqual({ found: entities, judged: entities });
    expect(report.categories.find((category) => category.id === "isolation")?.score).toBe(100);
    expect(report.score).not.toBeNull();
  });

  it("are judged by what each call passes", async () => {
    const report = await audit({
      ...ENTITY_FILES,
      "src/entities.ts": `${HEAD}
        const plain = (config) => drizzleEntity({ ...config });
        plain({ name: "boats", table: boats, expose: ["id", "pin"] });
        plain({ name: "ports", table: ports, expose: ["id", "city"] });`,
    });
    expect(messagesOf(report, "exposure-allowlists")).toEqual(["boats lets agents read pin."]);
    expect(messagesOf(report, "isolation-scope")).toEqual([
      "boats has no scope, so every caller reads the rows of all owners (tenantId).",
    ]);
    expect(report.score).toBeLessThanOrEqual(49);
  });

  it("are found around createSourceEntity", async () => {
    const report = await audit({
      ...ENTITY_FILES,
      "src/entities.ts": `${HEAD}
        const remote = (config) => createSourceEntity({ source, ...config });
        remote({ name: "tides", expose: ["id"], scope: (ctx) => ({ tenantId: ctx.tenantId }) });
        remote({ name: "winds", expose: ["id"], scope: (ctx) => ({ tenantId: ctx.tenantId }) });`,
    });
    expect(report.coverage.entities.found).toBe(2);
  });
});

describe("entities that only running the code can show", () => {
  const known = `const boatsEntity = drizzleEntity({ name: "boats", table: boats, expose: ["id"], scope: (ctx, table) => eq(table.tenantId, ctx.tenantId) });`;

  it.each<readonly [title: string, code: string, reason: RegExp]>([
    [
      "a table from the database",
      `for (const table of await listTables()) { drizzleEntity({ name: table.name, table, expose: ["id"] }); }
       const make = (config) => drizzleEntity({ ...config }); readConfigs().forEach((config) => make(config));`,
      /can judge|could judge|only exist while the app runs/,
    ],
    [
      "one more in the list of the runtime",
      `${known} export const runtime = createTalvyRuntime({ entities: [boatsEntity, buildSecret()], store });`,
      /The runtime lists buildSecret\(\), and this audit can't read what it exposes\./,
    ],
    [
      "a list from somewhere else",
      `${known} export const runtime = createTalvyRuntime({ entities: await loadEntities(), store });`,
      /there can be more of them than it found/,
    ],
  ])("keep the score away: %s", async (_title, code, reason) => {
    const report = await audit({ ...ENTITY_FILES, "src/entities.ts": HEAD + code });
    expect(report.score).toBeNull();
    expect(report.notJudged.join("\n")).toMatch(reason);
  });

  it("keep the score away when the app has its own copy of Talvy", async () => {
    const report = await audit({
      ...ENTITY_FILES,
      "src/runtime.ts": `import { createTalvyRuntime, createSourceEntity } from "./vendor/talvy/index.js";
        export const runtime = createTalvyRuntime({ entities: [createSourceEntity({ name: "boats", expose: ["id"] })], store });`,
    });
    expect(report.score).toBeNull();
    expect(report.notJudged).toEqual([
      "The app takes createTalvyRuntime from ./vendor/talvy/index.js and not from a Talvy package, so its entities were not judged.",
    ]);
  });

  it.each<readonly [title: string, entities: string]>([
    ["a list", "[boatsEntity]"],
    ["a function of the app", "listEntities()"],
    ["Object.values", "Object.values({ boatsEntity })"],
  ])("leave the score alone when the runtime takes %s", async (_title, entities) => {
    const report = await audit({
      ...ENTITY_FILES,
      "src/entities.ts": `${HEAD} ${known} function listEntities() { return [boatsEntity]; }
        export const runtime = createTalvyRuntime({ entities: ${entities}, store });`,
    });
    expect(report.coverage.gaps).toEqual([]);
    expect(report.score).not.toBeNull();
  });
});

describe("handlers", () => {
  const PRIVATE_READ = "This query reads every column of boats, with pin.";

  it.each<readonly [title: string, path: string, code: string]>([
    ["a Server Action", "src/actions.ts", `"use server";\nexport async function list() { return db.select().from(boats); }`],
    [
      "a tRPC procedure",
      "src/router.ts",
      `import { initTRPC } from "@trpc/server"; const { router, procedure } = initTRPC.create();
       export const app = router({ list: procedure.query(async () => db.select().from(boats)) });`,
    ],
    ["a loader", "app/routes/boats.tsx", `import { data } from "react-router";\nexport async function loader() { return data(await db.select().from(boats)); }`],
  ])("are read: %s", async (_title, path, code) => {
    const report = await audit({
      "package.json": manifest("harbor", { dependencies: { "@trpc/server": "^11.0.0", "react-router": "^7.0.0" } }),
      "src/schema.ts": SCHEMA,
      [path]: code.startsWith('"use server"')
        ? code.replace("\n", '\nimport { boats } from "./schema";\n')
        : `import { boats } from "${path.startsWith("src") ? "./schema" : "../../src/schema"}";\n${code}`,
    });
    expect(report.coverage.handlers).toEqual({ found: 1, judged: 1 });
    expect(messagesOf(report, "exposure-routes")).toEqual([PRIVATE_READ]);
  });

  it("lead to functions and routers that they receive by name", async () => {
    const report = await audit({
      "package.json": manifest("harbor", { dependencies: { hono: "^4.0.0" } }),
      "src/schema.ts": SCHEMA,
      "src/list.ts": `import { boats } from "./schema"; export const listBoats = async () => db.select().from(boats);`,
      "src/route.ts": "export const defineRoute = (options) => async (req) => Response.json(await options.useCase(req));",
      "src/nested.ts": `import { Hono } from "hono"; import { boats } from "./schema"; export const app = new Hono();
        app.get("/all", async (c) => c.json(await db.select().from(boats)));`,
      "app/api/boats/route.ts": `import { defineRoute } from "../../../src/route"; import { listBoats } from "../../../src/list";
        export const GET = defineRoute({ useCase: listBoats });`,
      "app/api/[...route]/route.ts": `import { Hono } from "hono"; import { handle } from "hono/vercel"; import * as nested from "../../../src/nested";
        const app = new Hono().route("/boats", nested.app); export const GET = handle(app);`,
    });
    const messages = messagesOf(report, "exposure-routes");
    expect(messages).toContain(`${PRIVATE_READ} Check what app/api/boats/route.ts returns.`);
    expect(messages).toContain(PRIVATE_READ);
  });

  it("lead through a package that wraps a function", async () => {
    const report = await audit({
      "package.json": manifest("harbor", { dependencies: { react: "^19.0.0" } }),
      "src/schema.ts": SCHEMA,
      "src/list.ts": `import { cache } from "react"; import { boats } from "./schema";
        export const listBoats = cache(async () => db.select().from(boats));`,
      "app/api/boats/route.ts": `import { listBoats } from "../../../src/list";
        export const GET = async () => Response.json(await listBoats());`,
    });
    expect(messagesOf(report, "exposure-routes")).toEqual([
      `${PRIVATE_READ} Check what app/api/boats/route.ts returns.`,
    ]);
  });

  it("are not judged when a package answers for them", async () => {
    const report = await audit({
      "package.json": manifest("harbor", { dependencies: { "better-auth": "^1.0.0" } }),
      "src/schema.ts": SCHEMA,
      "src/auth.ts": `import { betterAuth } from "better-auth"; export const auth = betterAuth({});`,
      "app/api/auth/[...all]/route.ts": `import { toNextJsHandler } from "better-auth/next-js"; import { auth } from "../../../../src/auth";
        export const { GET, POST } = toNextJsHandler(auth);`,
    });
    expect(report.coverage.routes).toEqual({ found: 1, judged: 0 });
  });

  it.each<readonly [query: string, messages: readonly string[]]>([
    ["return Response.json(await prisma.port.findMany({ include: { boats: true } }));", [PRIVATE_READ.replace("boats", "Boat")]],
    ["return Response.json(await prisma.port.findMany({ include: { boats: { select: { id: true } } } }));", []],
    ["return Response.json(await prisma.port.findMany({ select: { boats: true } }));", [PRIVATE_READ.replace("boats", "Boat")]],
    ["const boat = await prisma.boat.update({ where, data }); return Response.json(boat);", [PRIVATE_READ.replace("boats", "Boat")]],
    ["await prisma.boat.update({ where, data }); return new Response();", []],
  ])("are read with the rows that Prisma adds: %s", async (query, messages) => {
    const report = await audit({
      "prisma/schema.prisma": `
        model Port { id String @id \n city String \n boats Boat[] }
        model Boat { id String @id \n pin String \n portId String \n port Port @relation(fields: [portId], references: [id]) }`,
      "app/api/ports/route.ts": `export const GET = async () => { ${query} };`,
    });
    expect(messagesOf(report, "exposure-routes")).toEqual(messages);
  });

  it("are not judged when a service answers for them", async () => {
    const report = await audit({
      "src/schema.ts": SCHEMA,
      "app/api/boats/route.ts": `import { BoatService } from "../../../src/boats";
        export const GET = async (req) => { const boatService = new BoatService(req); return Response.json(await boatService.list()); };`,
      "src/boats.ts": `import { boats } from "./schema"; export class BoatService { list() { return db.select().from(boats); } }`,
    });
    expect(report.coverage.routes).toEqual({ found: 1, judged: 0 });
    expect(messagesOf(report, "exposure-routes")).toEqual([
      "Not every query of app/api/boats/route.ts is known, because it calls boatService.list, which this audit can't follow.",
    ]);
  });

  it("of a library that this audit can't follow are counted and named", async () => {
    const report = await audit({
      "src/schema.ts": SCHEMA,
      "src/boats.controller.ts": `import { Controller, Get } from "@nestjs/common";
        @Controller("boats") export class Boats {
          @Get()
          list() { return this.boats.list(); }
          @Get(":id")
          one() { return this.boats.one(); }
        }`,
    });
    expect(report.coverage.handlers).toEqual({ found: 2, judged: 0 });
    expect(gapsOf(report)).toEqual([
      "The app also answers requests with NestJS handlers (about 2). This audit doesn't look at what they return.",
    ]);
  });
});

describe("a total", () => {
  it("needs a table with an owner when people sign in to the app", async () => {
    const report = await audit({
      "package.json": manifest("harbor", { dependencies: { "better-auth": "^1.0.0" } }),
      "src/schema.ts": `import { pgTable, text } from "drizzle-orm/pg-core";
        export const ports = pgTable("ports", { id: text("id").primaryKey(), city: text("city") });`,
    });
    expect(report.score).toBeNull();
    expect(report.notJudged).toEqual([
      "People sign in to this app, and the audit found no table that says whose its rows are.",
    ]);
  });

  it("needs the whole app", async () => {
    const report = await audit(
      { "package.json": manifest("harbor"), "src/schema.ts": SCHEMA, "app/api/boats/route.ts": "export const GET = () => null;" },
      "src",
    );
    expect(report.score).toBeNull();
    expect(report.notJudged).toEqual([
      "This folder has no package.json, so it is only a part of an app. The app starts in \"..\". Point --dir there.",
    ]);
  });

  it("fails --fail-under with a message of its own when there is none", async () => {
    const cwd = await createProject(APP);
    const err: string[] = [];
    const out: string[] = [];
    const code = await runCli(["audit", "--fail-under", "0"], {
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
      cwd,
    });
    expect(code).toBe(1);
    expect(err.join("\n")).toMatch(/^--fail-under 0 can't pass, because this audit gave no score\. .*@harbor\/schema/);
    expect(out.join("\n")).toContain("Agent Readiness Score: not judged");
  });

  it("comes after what the audit saw, in the text and in the HTML", async () => {
    const dir = await createProject({ ...APP, ...installed("@harbor/schema", COMPILED_ESM) });
    const { report, text } = await runAuditCommand({ dir });
    expect(text.indexOf("What the audit saw")).toBeGreaterThan(0);
    expect(text.indexOf("What the audit saw")).toBeLessThan(text.indexOf("Agent Readiness Score"));

    const body = formatAuditHtml(report).split("<body")[1] ?? "";
    expect(body.indexOf("What the audit saw")).toBeGreaterThan(0);
    expect(body.indexOf("What the audit saw")).toBeLessThan(body.indexOf('class="score"'));
    expect(body).toContain("@harbor/schema");
  });

  it("never rises when the audit knows less", () => {
    const context: ScoreContext = {
      coverage: {
        tables: { found: 10, judged: 10 },
        entities: { found: 10, judged: 10 },
        routes: { found: 10, judged: 10 },
        handlers: { found: 0, judged: 0 },
        scopes: { found: 10, judged: 10 },
        packages: [],
        gaps: [],
      },
      project: { hasSignIn: true },
    };
    const ids = ["exposure-allowlists", "exposure-routes", "isolation-scope", "context-rows", "discovery-actions"] as const;
    const scoreOf = (results: readonly CheckResult[]): number => scoreAudit(results, context).score ?? -1;

    let compared = 0;
    for (const id of ids) {
      for (let passed = 0; passed <= 10; passed += 1) {
        for (let hidden = 0; hidden <= 10; hidden += 1) {
          const results = (doubts: number, stillPassed: number): readonly CheckResult[] =>
            ids.map((item) => ({
              id: item,
              total: 10,
              findings: [],
              ...(item === id ? { passed: stillPassed, notJudged: doubts } : { passed: 7, notJudged: 1 }),
            }));
          const known = scoreOf(results(0, passed));
          // The unknown cases can be some that passed or some that failed.
          for (let lost = Math.max(0, hidden - (10 - passed)); lost <= Math.min(hidden, passed); lost += 1) {
            expect(scoreOf(results(hidden, passed - lost))).toBeLessThanOrEqual(known);
            compared += 1;
          }
        }
      }
    }
    expect(compared).toBeGreaterThan(1_000);
  });
});

it("follows a named route re-export into a repository without crediting an unknown handler", async () => {
  const report = await audit({
    ...ENTITY_FILES,
    "app/api/boats/route.ts": 'export { list as GET } from "../../../src/handlers";',
    "app/api/unknown/route.ts": 'export { GET } from "./missing";',
    "src/handlers.ts": 'import { repository } from "./repo"; export const list = () => repository.all();',
    "src/repo.ts": 'import { boats } from "./schema"; export const repository = { all() { return db.select().from(boats); } };',
  });
  expect(report.coverage.routes).toEqual({ found: 2, judged: 1 });
  expect(messagesOf(report, "exposure-routes").join(" ")).toContain("This query reads every column of boats, with pin.");
});

it.each(["base", "unknown"])("follows static entity spreads and flags unresolved lists (%s)", async (list) => {
  const report = await audit({
    ...ENTITY_FILES,
    "src/entities.ts": HEAD + `
      const boat = drizzleEntity({ name: "boats", table: boats, expose: ["id"], scope: (ctx, t) => eq(t.tenantId, ctx.tenantId) });
      const base = [boat];
      createTalvyRuntime({ entities: [...${list}] });`,
  });
  expect(report.coverage.gaps.some((gap) => gap.area === "entities")).toBe(list === "unknown");
});
