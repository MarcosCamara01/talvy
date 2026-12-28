import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { PageInspection } from "@talvy/benchmark";
import { TALVY_PRISMA_SESSION_SCHEMA } from "@talvy/prisma";
import { afterEach, describe, expect, it } from "vitest";
import type { AuditCheckId } from "../src/audit/rubric.js";
import { scoreAudit, type ScoreContext } from "../src/audit/score.js";
import { readProjectFiles } from "../src/source.js";
import { parseCliArgs, runCli } from "../src/cli.js";
import {
  classifyColumnRisk,
  classifyTables,
  formatAuditHtml,
  formatAuditMarkdown,
  introspectDrizzleSource,
  isOwnerColumn,
  runAuditCommand,
  runInitCommand,
  type AuditReport,
  type IntrospectedColumn,
} from "../src/index.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

type Files = Readonly<Record<string, string>>;

async function writeFiles(dir: string, files: Files): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    const target = join(dir, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
  }
}

async function createProject(files: Files): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "talvy-audit-"));
  tempDirs.push(dir);
  await writeFiles(dir, files);
  return dir;
}

async function audit(files: Files): Promise<AuditReport> {
  return (await runAuditCommand({ dir: await createProject(files) })).report;
}

function readCheck(report: AuditReport, id: string) {
  const check = report.categories.flatMap((category) => category.checks).find((item) => item.id === id);
  const findings = [...report.steps.flatMap((step) => step.findings), ...report.notes]
    .filter((finding) => finding.check === id)
    .map((finding) => `${finding.severity}: ${finding.message}`);
  const units =
    check === undefined
      ? null
      : `${check.passed}/${check.total}${check.notJudged === 0 ? "" : `, ${check.notJudged} not judged`}`;
  return { units, findings };
}

function column(
  name: string,
  overrides: Partial<Pick<IntrospectedColumn, "sqlName" | "kind">> = {},
): IntrospectedColumn {
  return { name, sqlName: name, kind: "string", isPrimaryKey: false, nullable: false, ...overrides };
}

describe("column risk", () => {
  it.each([
    "password",
    "passwordHash",
    "password_hash",
    "apiKey",
    "stripeSecretKey",
    "clientSecret",
    "refreshToken",
    "session_token",
    "customerSSN",
    "cardNumber",
    "iban",
    "pin",
  ])("treats %s as a credential", (name) => {
    expect(classifyColumnRisk(column(name))).toBe("credential");
  });

  it.each([
    "email",
    "phoneNumber",
    "shippingAddress",
    "birthDate",
    "wholesaleCostCents",
    "internalMargin",
    "token",
    "lastLoginIp",
  ])("treats %s as sensitive", (name) => {
    expect(classifyColumnRisk(column(name))).toBe("sensitive");
  });

  it.each([
    column("name"),
    column("businessName"),
    column("classNumber"),
    column("shippingStatus"),
    column("emailVerified", { kind: "boolean" }),
    column("creditorName"),
    column("isPrivate", { kind: "boolean" }),
    column("tokenCount", { kind: "integer" }),
    column("maxTokens", { kind: "integer" }),
    column("passwordChangedAt"),
    column("resetTokenExpiresAt", { kind: "integer" }),
  ])("does not flag $name ($kind)", (safe) => {
    expect(classifyColumnRisk(safe)).toBeNull();
  });

  it("reads the SQL name too, because the property can hide it", () => {
    expect(classifyColumnRisk(column("digest", { sqlName: "password_digest" }))).toBe("credential");
  });

  it("never flags a column that talvy init would expose", () => {
    const tables = introspectDrizzleSource(
      "schema.ts",
      `export const suppliers = pgTable("suppliers", {
        id: serial("id").primaryKey(),
        businessName: text("business_name"),
        lastLoginIp: text("last_seen_from"),
        customerSSN: text("customer_number"),
        email: text("email"),
      });`,
    );

    const exposed = classifyTables(tables).flatMap((item) => item.exposed);

    expect(exposed).toEqual(["id", "businessName"]);
    expect(
      tables.flatMap((table) => table.columns).filter((item) => exposed.includes(item.name) && classifyColumnRisk(item) !== null),
    ).toEqual([]);
  });

  it.each(["tenantId", "tenant_id", "orgId", "organizationId", "workspaceId", "userId", "ownerId"])(
    "treats %s as an owner column",
    (name) => {
      expect(isOwnerColumn(column(name))).toBe(true);
    },
  );

  it.each(["id", "productId", "userName", "ownerIdea"])("does not treat %s as an owner column", (name) => {
    expect(isOwnerColumn(column(name))).toBe(false);
  });
});

const BARE_SHOP: Files = {
  "package.json": JSON.stringify({
    name: "corner-shop",
    dependencies: { next: "^16.0.0", "drizzle-orm": "^0.45.4" },
  }),
  "db/schema.ts": `
    import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
    export const users = sqliteTable("users", {
      id: integer("id").primaryKey(),
      name: text("name").notNull(),
      email: text("email").notNull(),
      passwordHash: text("password_hash").notNull(),
    });
    export const products = sqliteTable("products", {
      id: integer("id").primaryKey(),
      name: text("name").notNull(),
    });
    export const orders = sqliteTable("orders", {
      id: integer("id").primaryKey(),
      tenantId: text("tenant_id").notNull(),
      userId: integer("user_id").notNull().references(() => users.id),
      productId: integer("product_id").notNull().references(() => products.id),
    });
  `,
  "app/api/users/route.ts": `
    import { db } from "../../../db/client";
    import { users } from "../../../db/schema";
    export async function GET() {
      return Response.json(await db.select().from(users));
    }
  `,
  "app/(shop)/api/orders/route.ts": `
    import { db } from "../../../../db/client";
    import { orders } from "../../../../db/schema";
    export async function GET() {
      return Response.json(await db.select().from(orders));
    }
  `,
};

describe("talvy audit --dir", () => {
  it("takes an app from its first audit through talvy init to a full score", async () => {
    const dir = await createProject(BARE_SHOP);

    const { report: before } = await runAuditCommand({ dir });

    expect(before.project).toMatchObject({
      name: "corner-shop",
      framework: "Next.js",
      tables: 3,
      entities: 0,
      routes: 2,
    });
    expect(readCheck(before, "exposure-allowlists")).toEqual({
      units: "2/3",
      findings: ["warning: Raw rows of users let agents read passwordHash and email."],
    });
    expect(readCheck(before, "exposure-routes")).toEqual({
      units: "0/1",
      findings: ["warning: This query reads every column of users, with passwordHash and email."],
    });
    expect(readCheck(before, "isolation-scope")).toEqual({
      units: "0/2",
      findings: [
        "warning: users has a row for each person, team or project (id). Without a scope, an agent reads the rows of every owner.",
        "warning: orders has rows with an owner (tenantId and userId). Without a scope, an agent reads the rows of every owner.",
      ],
    });
    expect(readCheck(before, "context-relations").units).toBe("0/2");
    // Exposure is (3 * 2/3 + 1 * 0) / 4 = 1/2, isolation 0, context (3 * 0 + 2 * 1) / 5 = 2/5, discovery 0.
    expect(before.categories.map((category) => category.score)).toEqual([50, 0, 40, 0]);
    expect(before.score).toBe(23);
    expect(before.steps[0]?.example).toBe("npx @talvy/cli init");
    // Entities come first, because the other steps need them. The rest is sorted by points, and all add up to 77.
    expect(before.steps.map((step) => [step.check, step.points])).toEqual([
      ["discovery-entities", 5],
      ["isolation-scope", 30],
      ["context-relations", 12],
      ["exposure-allowlists", 7.5],
      ["exposure-routes", 7.5],
      ["discovery-manifest", 5],
      ["discovery-mcp", 5],
      ["discovery-actions", 5],
    ]);
    expect(before.steps[1]?.example).toBe("scope: (ctx, table) => eq(table.id, Number(ctx.userId)),");

    await runInitCommand({ dir });
    const { report: afterInit } = await runAuditCommand({ dir });

    expect(afterInit.steps.map((step) => step.check)).toEqual(["isolation-scope", "exposure-routes", "discovery-actions"]);
    expect(readCheck(afterInit, "isolation-scope").findings.join(" ")).toContain("products denies every read");

    const entities = await readFile(join(dir, "talvy/entities.ts"), "utf8");
    await writeFiles(dir, {
      // This catalog is public. Remove its deny-all scope on direct and related reads.
      "talvy/entities.ts": entities.replaceAll("scope: productsScope,", "").replace(
        'name: "products",',
        'name: "products",\n  actions: { archive: archiveProduct },',
      ),
      "app/api/users/route.ts": (BARE_SHOP["app/api/users/route.ts"] ?? "").replace(
        "select()",
        "select({ id: users.id, name: users.name })",
      ),
    });
    const { report: complete } = await runAuditCommand({ dir });

    expect(complete.steps).toEqual([]);
    expect(complete.score).toBe(100);
  });
});

const SHOP_SCHEMA = `
  import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
  export const products = sqliteTable("products", {
    id: integer("id").primaryKey(),
    name: text("name").notNull(),
    costCents: integer("cost_cents").notNull(),
    apiKey: text("api_key"),
  });
  export const orders = sqliteTable("orders", {
    id: integer("id").primaryKey(),
    productId: integer("product_id").references(() => products.id),
    tenantId: text("tenant_id").notNull(),
    userId: text("user_id").notNull(),
    status: text("status").notNull(),
  });
  export const lines = sqliteTable("lines", {
    id: integer("id").primaryKey(),
    orderId: integer("order_id").references(() => orders.id),
    tenantId: text("tenant_id").notNull(),
  });
  export const invoices = sqliteTable("invoices", {
    id: integer("id").primaryKey(),
    orderId: integer("order_id").references(() => orders.id),
    orgId: text("org_id").notNull(),
  });
`;

const ENTITY_IMPORTS = `
  import { and, eq, inArray, sql } from "drizzle-orm";
  import { drizzleEntity } from "@talvy/drizzle";
  import { lines, invoices, orders, products } from "../db/schema";
`;

async function auditEntity(config: string, files: Files = {}): Promise<AuditReport> {
  return audit({
    "src/db/schema.ts": SHOP_SCHEMA,
    "src/talvy/entities.ts": `${ENTITY_IMPORTS}\nexport const entity = drizzleEntity({ ${config} });`,
    ...files,
  });
}

/** An app whose code the audit could read in full. */
const SEEN: ScoreContext = {
  coverage: {
    tables: { found: 10, judged: 10 },
    entities: { found: 10, judged: 10 },
    routes: { found: 10, judged: 10 },
    handlers: { found: 0, judged: 0 },
    scopes: { found: 10, judged: 10 },
    packages: [],
    gaps: [],
  },
  project: { hasSignIn: false },
};

describe("the score", () => {
  it("does not lose a point to floating point", () => {
    const checks: ReadonlyArray<readonly [id: AuditCheckId, passed: number, total: number]> = [
      ["exposure-allowlists", 2, 3],
      ["isolation-scope", 2, 5],
      ["context-rows", 1, 1],
      ["discovery-entities", 1, 1],
      ["discovery-manifest", 0, 1],
      ["discovery-mcp", 0, 1],
      ["discovery-actions", 0, 1],
    ];
    // 30 * 2/3 + 30 * 2/5 + 20 + 20 * 1/4 is exactly 57. In floating point it is a bit less.
    expect(
      scoreAudit(
        checks.map(([id, passed, total]) => ({ id, passed, total, notJudged: 0, findings: [] })),
        SEEN,
      ).score,
    ).toBe(57);
  });

  it("puts critical findings first and keeps what is only worth knowing out of the steps", async () => {
    const report = await auditEntity("", {
      "src/talvy/entities.ts": `${ENTITY_IMPORTS}
        drizzleEntity({ name: "costs", table: products, expose: ["id", "costCents"] });
        drizzleEntity({ name: "shared", table: products, expose: packageFields });
        drizzleEntity({ name: "leak", table: products, expose: ["id", "apiKey"] });`,
    });
    const step = report.steps.find((item) => item.check === "exposure-allowlists");
    expect(step?.severity).toBe("critical");
    expect(step?.findings.map((finding) => finding.message)).toEqual([
      "leak lets agents read apiKey.",
      "costs exposes data that looks private (costCents).",
    ]);
    expect(report.notes.map((finding) => finding.message)).toEqual([
      "shared takes expose from code this scan cannot follow. Check that list by hand.",
      "The size of a row of shared is unknown, because this scan cannot follow all its fields.",
    ]);
  });
});

const OWN_ROWS = "and(eq(table.tenantId, ctx.tenantId), eq(table.userId, ctx.userId))";
const OWNERS = "tenantId and userId";
const DENIED_WITHOUT_OWNER =
  "denies every read, because its scope lets no row through. Remove scope if every caller may read these rows.";

describe("row-level isolation", () => {
  it.each<readonly [title: string, scope: string, files: Files]>([
    ["an inline filter", `scope: (ctx, table) => ${OWN_ROWS},`, {}],
    ["a method", `scope(ctx, table) { const own = ${OWN_ROWS}; return own; },`, {}],
    ["raw SQL", "scope: (ctx) => sql`tenant_id = ${ctx.tenantId} AND user_id = ${ctx.userId}`,", {}],
    [
      "columns taken out of the table",
      "scope: (ctx, { tenantId, userId: owner }) => and(eq(tenantId, ctx.tenantId), eq(owner, ctx.userId)),",
      {},
    ],
    [
      "columns read by a quoted name",
      'scope: (ctx, table) => and(eq(table["tenantId"], ctx.tenantId), eq(table["userId"], ctx.userId)),',
      {},
    ],
    [
      "a filter with a function inside that returns nothing",
      `scope: (ctx, table) => { const trace = () => { return undefined; }; trace(); return ${OWN_ROWS}; },`,
      {},
    ],
    [
      "a filter that calls itself",
      "",
      {
        "src/talvy/entities.ts": `${ENTITY_IMPORTS}
          function ownRows(ctx, table) { return ctx.parent ? ownRows(ctx.parent, table) : ${OWN_ROWS}; }
          export const entity = drizzleEntity({ name: "orders", table: orders, expose: ["id"], scope: ownRows });`,
      },
    ],
    [
      "a filter from another file under another name",
      "scope: onlyMine,",
      {
        "src/talvy/entities.ts": `${ENTITY_IMPORTS}
          import { ownRows as onlyMine } from "./scopes";
          export const entity = drizzleEntity({ name: "orders", table: orders, expose: ["id"], scope: onlyMine });`,
        "src/talvy/scopes.ts": `export function ownRows(ctx, table) { return ${OWN_ROWS}; }`,
      },
    ],
    [
      "a filter that calls a helper",
      "",
      {
        "src/talvy/entities.ts": `${ENTITY_IMPORTS}
          const ownRows = (caller, rows) => and(eq(rows.tenantId, caller.tenantId), eq(rows.userId, caller.userId));
          export const entity = drizzleEntity({
            name: "orders", table: orders, expose: ["id"], scope: (ctx, table) => ownRows(ctx, table),
          });`,
      },
    ],
    [
      "options shared through a spread",
      "",
      {
        "src/talvy/entities.ts": `${ENTITY_IMPORTS}
          const owned = { scope: (ctx, table) => ${OWN_ROWS} };
          export const entity = drizzleEntity({ ...owned, name: "orders", table: orders, expose: ["id"] });`,
      },
    ],
    [
      "a condition kept in a constant",
      "",
      {
        "src/talvy/entities.ts": `${ENTITY_IMPORTS}
          const systemRows = and(eq(orders.tenantId, "main"), eq(orders.userId, "system"));
          export const entity = drizzleEntity({ name: "orders", table: orders, expose: ["id"], scope: () => systemRows });`,
      },
    ],
    [
      "conditions collected in a list",
      `scope: (ctx, table) => { const all = []; all.push(${OWN_ROWS}); return and(...all); },`,
      {},
    ],
    ["every row for some callers and their own rows for the others", `scope: (ctx, table) => (isAdmin(ctx) ? sql\`1 = 1\` : ${OWN_ROWS}),`, {}],
  ])("accepts %s", async (_title, scope, files) => {
    const report = await auditEntity(`name: "orders", table: orders, expose: ["id"], ${scope}`, files);
    expect(readCheck(report, "isolation-scope")).toEqual({ units: "1/1", findings: [] });
  });

  it.each<readonly [title: string, scope: string, units: string | null, finding: string]>([
    [
      "no scope at all",
      "",
      "0/1",
      `critical: orders has no scope, so every caller reads the rows of all owners (${OWNERS}).`,
    ],
    [
      "a scope set to undefined",
      "scope: undefined,",
      "0/1",
      `critical: orders has no scope, so every caller reads the rows of all owners (${OWNERS}).`,
    ],
    [
      "raw SQL on another column",
      "scope: () => sql`status = 'open'`,",
      "0/1",
      `warning: orders has a scope that does not use its owner (${OWNERS}), so callers can read the rows of others.`,
    ],
    [
      "only a check on who can read",
      "authorizeRead: ({ roles }) => roles.includes('admin'),",
      "0/1",
      `warning: orders has no scope. Every caller that authorizeRead lets in reads the rows of all owners (${OWNERS}).`,
    ],
    [
      "a scope that never returns a condition",
      "scope: () => undefined,",
      "0/1",
      "warning: orders denies every read, because its scope lets no row through.",
    ],
    [
      "a scope that is never true",
      "scope: () => sql`1 = 0`,",
      "0/1",
      "warning: orders denies every read, because its scope lets no row through.",
    ],
    [
      "a filter on another column",
      "scope: (ctx, table) => eq(table.status, ctx.status),",
      "0/1",
      `warning: orders has a scope that does not use its owner (${OWNERS}), so callers can read the rows of others.`,
    ],
    [
      "a filter that mentions the owner only through the caller",
      "scope: (ctx, table) => { log(ctx.tenantId, ctx.userId); return eq(table.status, 'open'); },",
      "0/1",
      `warning: orders has a scope that does not use its owner (${OWNERS}), so callers can read the rows of others.`,
    ],
    [
      "a filter on one owner of two",
      "scope: (ctx, table) => eq(table.tenantId, ctx.tenantId),",
      "1/1",
      "info: orders filters by tenantId but not by userId. Check that you want that.",
    ],
    [
      "a filter on another column after a check of the caller",
      "scope: (ctx, table) => { assertSignedIn(ctx); return eq(table.status, 'open'); },",
      "0/1",
      `warning: orders has a scope that does not use its owner (${OWNERS}), so callers can read the rows of others.`,
    ],
    [
      "a filter on another column with a value taken out of the caller",
      "scope: ({ tenantId, userId }, table) => eq(table.status, tenantId + userId),",
      "0/1",
      `warning: orders has a scope that does not use its owner (${OWNERS}), so callers can read the rows of others.`,
    ],
    [
      "a filter on another column with a value the scan can follow",
      "scope: (ctx, table) => eq(table.status, String(ctx.status)),",
      "0/1",
      `warning: orders has a scope that does not use its owner (${OWNERS}), so callers can read the rows of others.`,
    ],
    [
      "and() without conditions, which Drizzle turns into undefined",
      "scope: () => and(),",
      "0/1",
      "warning: orders denies every read, because its scope lets no row through.",
    ],
    [
      "every row allowed on purpose",
      "scope: () => sql`1 = 1`,",
      "1/1",
      `info: orders allows every row on purpose, although its rows have an owner (${OWNERS}).`,
    ],
    [
      "every row allowed to admins and none to the others",
      "scope: (ctx) => (isAdmin(ctx) ? sql`true` : sql`1 = 0`),",
      "1/1",
      `info: orders allows every row on purpose, although its rows have an owner (${OWNERS}).`,
    ],
    [
      "nothing returned for some callers",
      `scope: (ctx, table) => ctx.roles.includes("admin") ? undefined : ${OWN_ROWS},`,
      "1/1",
      "info: orders returns no condition for some callers. Talvy answers them with FORBIDDEN.",
    ],
    [
      "an empty return for some callers",
      `scope: (ctx, table) => { if (ctx.isGuest) return; return ${OWN_ROWS}; },`,
      "1/1",
      "info: orders returns no condition for some callers. Talvy answers them with FORBIDDEN.",
    ],
    [
      "null for some callers",
      `scope: (ctx, table) => (ctx.isGuest ? null : ${OWN_ROWS}),`,
      "1/1",
      "info: orders returns no condition for some callers. Talvy answers them with FORBIDDEN.",
    ],
    [
      "a filter that a package makes without arguments",
      "scope: () => currentRows(),",
      "0/1, 1 not judged",
      `info: orders filters its rows with code this scan cannot follow. Check that it uses ${OWNERS}.`,
    ],
    [
      "a condition from a package",
      "scope: () => openRows,",
      "0/1, 1 not judged",
      `info: orders filters its rows with code this scan cannot follow. Check that it uses ${OWNERS}.`,
    ],
    [
      "a condition that the caller brings along",
      "scope: (ctx) => ctx.filter,",
      "0/1, 1 not judged",
      `info: orders filters its rows with code this scan cannot follow. Check that it uses ${OWNERS}.`,
    ],
    [
      "a condition that the caller may bring along",
      "scope: (ctx) => ctx.filter ?? sql`1 = 0`,",
      "0/1, 1 not judged",
      `info: orders filters its rows with code this scan cannot follow. Check that it uses ${OWNERS}.`,
    ],
    [
      "a list of conditions from a package",
      "scope: () => and(...sharedRules),",
      "0/1, 1 not judged",
      `info: orders filters its rows with code this scan cannot follow. Check that it uses ${OWNERS}.`,
    ],
    [
      "a condition that changes along the way",
      "scope: (ctx, table) => { let filter = eq(table.status, 'open'); filter = narrow(filter); return filter; },",
      "0/1, 1 not judged",
      `info: orders filters its rows with code this scan cannot follow. Check that it uses ${OWNERS}.`,
    ],
    [
      "a filter from a package next to one on another column",
      "scope: (ctx, table) => and(eq(table.status, 'open'), currentRows()),",
      "0/1, 1 not judged",
      `info: orders filters its rows with code this scan cannot follow. Check that it uses ${OWNERS}.`,
    ],
    [
      "a policy from a package",
      "scope: (ctx, table) => policies.visible(ctx, table),",
      "0/1, 1 not judged",
      `info: orders filters its rows with code this scan cannot follow. Check that it uses ${OWNERS}.`,
    ],
    [
      "a helper function from a package",
      "scope: (ctx, table) => visibleRows(ctx, table),",
      "0/1, 1 not judged",
      `info: orders filters its rows with code this scan cannot follow. Check that it uses ${OWNERS}.`,
    ],
    [
      "a scope built by a package",
      "scope: tenantScope('tenantId'),",
      "0/1, 1 not judged",
      `info: orders filters its rows with code this scan cannot follow. Check that it uses ${OWNERS}.`,
    ],
    [
      "options spread from a package",
      "...sharedOptions,",
      "0/1, 1 not judged",
      `info: orders filters its rows with code this scan cannot follow. Check that it uses ${OWNERS}.`,
    ],
  ])("judges %s", async (_title, scope, units, finding) => {
    const report = await auditEntity(`name: "orders", table: orders, expose: ["id"], ${scope}`);
    expect(readCheck(report, "isolation-scope")).toEqual({ units, findings: [finding] });
  });

  it.each<readonly [title: string, code: string, units: string | null, findings: readonly string[]]>([
    [
      "a constant that filters by another column",
      'const openRows = eq(orders.status, "open"); const scope = () => openRows;',
      "0/1",
      [
        `warning: orders has a scope that does not use its owner (${OWNERS}), so callers can read the rows of others.`,
      ],
    ],
    [
      "a constant that allows every row",
      "const everyRow = sql`1 = 1`; const scope = () => everyRow;",
      "1/1",
      [`info: orders allows every row on purpose, although its rows have an owner (${OWNERS}).`],
    ],
    [
      "a helper that allows every row or denies the read",
      "const staffOnly = (caller) => (caller.isStaff ? sql`1 = 1` : undefined); const scope = (ctx) => staffOnly(ctx);",
      "1/1",
      [
        `info: orders allows every row on purpose, although its rows have an owner (${OWNERS}).`,
        "info: orders returns no condition for some callers. Talvy answers them with FORBIDDEN.",
      ],
    ],
    [
      "a filter that is only narrower for some callers",
      `const scope = (ctx, table) => and(ctx.region ? eq(table.region, ctx.region) : undefined, ${OWN_ROWS});`,
      "1/1",
      [],
    ],
    [
      "ids that a package picks for the caller",
      'import { visibleIds } from "@acme/policies"; const scope = (ctx, table) => inArray(table.id, visibleIds(ctx.userId));',
      "0/1, 1 not judged",
      [`info: orders filters its rows with code this scan cannot follow. Check that it uses ${OWNERS}.`],
    ],
    [
      "ids that a package picks inside raw SQL",
      'import { visibleIds } from "@acme/policies"; const scope = (ctx, table) => sql`${table.id} in ${visibleIds(ctx)}`;',
      "0/1, 1 not judged",
      [`info: orders filters its rows with code this scan cannot follow. Check that it uses ${OWNERS}.`],
    ],
    [
      "ids that an authorization service sends",
      `const scope = async (ctx, table) => {
         const { objects } = await fga.listObjects({ user: ctx.userId, relation: "viewer", type: "order" });
         return inArray(table.id, objects);
       };`,
      "0/1, 1 not judged",
      [`info: orders filters its rows with code this scan cannot follow. Check that it uses ${OWNERS}.`],
    ],
    [
      "ids that the scopes of one request share",
      `const listOrders = async (ctx) => (await fga.listObjects({ user: ctx.userId, type: "order" })).objects;
       const scope = async (ctx, table, request) => inArray(table.id, await request.once(listOrders));`,
      "0/1, 1 not judged",
      [`info: orders filters its rows with code this scan cannot follow. Check that it uses ${OWNERS}.`],
    ],
    [
      "an owner filter next to ids that the scopes of one request share",
      `const listOrders = async (ctx) => (await fga.listObjects({ user: ctx.userId, type: "order" })).objects;
       const scope = async (ctx, table, request) => and(${OWN_ROWS}, inArray(table.id, await request.once(listOrders)));`,
      "1/1",
      [],
    ],
    [
      "an async scope that filters by its owners",
      `const ownRows = async (ctx, table) => { await audit(ctx); return ${OWN_ROWS}; };
       const scope = async (ctx, table) => await ownRows(ctx, table);`,
      "1/1",
      [],
    ],
    [
      "an async scope that never returns a condition",
      "const scope = async (ctx) => { await audit(ctx); };",
      "0/1",
      ["warning: orders denies every read, because its scope lets no row through."],
    ],
    [
      "ids from a helper that calls itself",
      `const idsOf = (caller) => (caller.parent ? idsOf(caller.parent) : [caller.id]);
       const scope = (ctx, table) => inArray(table.id, idsOf(ctx));`,
      "0/1",
      [
        `warning: orders has a scope that does not use its owner (${OWNERS}), so callers can read the rows of others.`,
      ],
    ],
    [
      "a constant that mentions itself",
      'const openRows = and(openRows, eq(orders.status, "open")); const scope = () => openRows;',
      "0/1",
      [
        `warning: orders has a scope that does not use its owner (${OWNERS}), so callers can read the rows of others.`,
      ],
    ],
    [
      "ids that a package picks behind a helper",
      `import { visibleIds } from "@acme/policies"; const idsOf = (caller) => visibleIds(caller.userId);
       const scope = (ctx, table) => inArray(table.id, idsOf(ctx));`,
      "0/1, 1 not judged",
      [`info: orders filters its rows with code this scan cannot follow. Check that it uses ${OWNERS}.`],
    ],
  ])("follows %s", async (_title, code, units, findings) => {
    const report = await auditEntity("", {
      "src/talvy/entities.ts": `${ENTITY_IMPORTS}\n${code}
        drizzleEntity({ name: "orders", table: orders, expose: ["id"], scope });`,
    });
    expect(readCheck(report, "isolation-scope")).toEqual({ units, findings });
  });

  it("does not take the caller of a helper for a column", async () => {
    const report = await auditEntity("", {
      "src/talvy/entities.ts": `${ENTITY_IMPORTS}
        const sameStatus = (caller, rows) => {
          const rule = eq(rows.status, caller.tenantId + caller.userId);
          return rule;
        };
        drizzleEntity({ name: "orders", table: orders, expose: ["id"], scope: (ctx, table) => sameStatus(ctx, table) });`,
    });
    expect(readCheck(report, "isolation-scope")).toEqual({
      units: "0/1",
      findings: [
        `warning: orders has a scope that does not use its owner (${OWNERS}), so callers can read the rows of others.`,
      ],
    });
  });

  it("follows a many-to-many target for its exposure and scope, and recognizes the default cap", async () => {
    const report = await auditEntity("", {
      "src/talvy/entities.ts": `${ENTITY_IMPORTS}
        const target = drizzleEntity({
          name: "orders", table: orders, expose: ["id"],
          scope: (ctx, table) => and(eq(table.tenantId, ctx.tenantId), eq(table.userId, ctx.userId)),
        });
        drizzleEntity({
          name: "products", table: products, expose: ["id"],
          relations: { orders: {
            kind: "manyToMany", target, through: productOrders, sourceKey: "productId", targetKey: "orderId",
            scope: (ctx, link) => eq(link.accountId, ctx.tenantId),
          } },
        });`,
    });
    expect(readCheck(report, "context-relations")).toEqual({ units: "1/1", findings: [] });
    expect(readCheck(report, "exposure-allowlists")).toEqual({ units: "3/3", findings: [] });
    expect(readCheck(report, "isolation-scope").findings).toEqual([]);
  });

  it("leaves the filters of a custom adapter and of an unknown table to the reader", async () => {
    const report = await auditEntity("", {
      "src/talvy/entities.ts": `${ENTITY_IMPORTS}
        import { defineEntity } from "@talvy/core";
        defineEntity({
          name: "orders", adapter, expose: ["id"],
          relations: { lines: { cardinality: "many", lazy: true, maxItemsPerParent: 5, expose: ["id"] } },
        });
        drizzleEntity({ name: "archive", table: pickTable(), expose: ["id"] });`,
    });
    expect(readCheck(report, "isolation-scope")).toEqual({
      units: "0/3, 3 not judged",
      findings: [
        `info: orders filters its rows with code this scan cannot follow. Check that it uses ${OWNERS}.`,
        "info: orders.lines filters its rows with code this scan cannot follow. Check that it uses tenantId.",
        "info: No table was found for archive, so its row-level scope was not checked.",
      ],
    });
  });

  it("points out rows that belong to someone through another table, unless the parent leads to them", async () => {
    const relation = (name: string, table: string, targetKey: string): string =>
      `${name}: { table: ${table}, localKey: "id", targetKey: "${targetKey}", cardinality: "many", maxItemsPerParent: 5, expose: ["id"] },`;
    const report = await audit({
      "src/db/schema.ts": `
        import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
        export const members = sqliteTable("members", { id: text("id").primaryKey() });
        export const products = sqliteTable("products", { id: integer("id").primaryKey() });
        export const orders = sqliteTable("orders", {
          id: integer("id").primaryKey(),
          userId: text("user_id").notNull().references(() => members.id),
        });
        export const lines = sqliteTable("lines", {
          id: integer("id").primaryKey(),
          orderId: integer("order_id").notNull().references(() => orders.id),
          productId: integer("product_id").notNull().references(() => products.id),
        });
        export const reviews = sqliteTable("reviews", {
          id: integer("id").primaryKey(),
          authorId: text("author_id").notNull().references(() => members.id),
        });
      `,
      "src/talvy/entities.ts": `
        import { eq } from "drizzle-orm";
        import { drizzleEntity } from "@talvy/drizzle";
        import { lines, members, orders, products, reviews } from "../db/schema";
        drizzleEntity({ name: "products", table: products, expose: ["id"], relations: { ${relation("lines", "lines", "productId")} } });
        drizzleEntity({
          name: "orders", table: orders, expose: ["id"], scope: (ctx, table) => eq(table.userId, ctx.userId),
          relations: { ${relation("lines", "lines", "orderId")} },
        });
        drizzleEntity({
          name: "members", table: members, expose: ["id"], scope: (ctx, table) => eq(table.id, ctx.userId),
          relations: { ${relation("reviews", "reviews", "authorId")} },
        });
        drizzleEntity({ name: "reviews", table: reviews, expose: ["id"] });
      `,
    });

    expect(readCheck(report, "isolation-scope")).toEqual({
      units: "2/5",
      findings: [
        "warning: products.lines has no scope, so every caller reads the rows of all owners (orderId) through products.",
        "warning: members.reviews has no scope of its own. Only the filter of members keeps out other owners (authorId).",
        "warning: reviews has no scope, so every caller reads the rows of all owners (authorId).",
      ],
    });
  });

  const relation = (name: string, scope = ""): string =>
    `relations: { ${name}: { table: ${name}, localKey: "id", targetKey: "orderId", cardinality: "many", maxItemsPerParent: 5, expose: ["id"], ${scope} } },`;

  it.each<readonly [title: string, config: string, units: string | null, findings: readonly string[]]>([
    [
      "a relation behind a policy from a package",
      `name: "orders", table: orders, expose: ["id"], scope: (ctx, table) => policies.visible(ctx, table), ${relation("lines")}`,
      "0/2, 2 not judged",
      [
        `info: orders filters its rows with code this scan cannot follow. Check that it uses ${OWNERS}.`,
        "info: orders.lines has no scope of its own, and this scan cannot follow the one of orders.",
      ],
    ],
    [
      "a relation behind a scope built by a package",
      `name: "orders", table: orders, expose: ["id"], scope: tenantScope("tenantId"), ${relation("lines")}`,
      "0/2, 2 not judged",
      [
        `info: orders filters its rows with code this scan cannot follow. Check that it uses ${OWNERS}.`,
        "info: orders.lines has no scope of its own, and this scan cannot follow the one of orders.",
      ],
    ],
    [
      "a relation of a filtered table it cannot find",
      `name: "orders", table: pickTable(), expose: ["id"], scope: (ctx, table) => ${OWN_ROWS}, ${relation("lines")}`,
      "0/2, 2 not judged",
      [
        "info: No table was found for orders, so its row-level scope was not checked.",
        "info: orders.lines has no scope of its own, and this scan cannot follow the one of orders.",
      ],
    ],
    [
      "a relation that nobody reaches, because its parent denies every read",
      `name: "orders", table: orders, expose: ["id"], scope: () => undefined, ${relation("lines")}`,
      "0/1",
      ["warning: orders denies every read, because its scope lets no row through."],
    ],
    [
      "a relation that shares the owner of its parent",
      `name: "orders", table: orders, expose: ["id"], scope: (ctx, table) => ${OWN_ROWS}, ${relation("lines")}`,
      "2/2",
      [],
    ],
    [
      "a relation with an owner its parent does not have",
      `name: "orders", table: orders, expose: ["id"], scope: (ctx, table) => ${OWN_ROWS}, ${relation("invoices")}`,
      "1/2",
      [
        "warning: orders.invoices has no scope of its own. Only the filter of orders keeps out other owners (orgId).",
      ],
    ],
    [
      "a relation with its own filter",
      `name: "products", table: products, expose: ["id"], ${relation("orders", `scope: (ctx, table) => ${OWN_ROWS}`)}`,
      "1/1",
      [],
    ],
    [
      "owned rows behind a public parent",
      `name: "products", table: products, expose: ["id"], ${relation("orders")}`,
      "0/1",
      [
        `critical: products.orders has no scope, so every caller reads the rows of all owners (${OWNERS}) through products.`,
      ],
    ],
    [
      "owned rows behind a parent that allows every row on purpose",
      `name: "products", table: products, expose: ["id"], scope: () => sql\`1 = 1\`, ${relation("orders")}`,
      "0/1",
      [
        `critical: products.orders has no scope, so every caller reads the rows of all owners (${OWNERS}) through products.`,
      ],
    ],
    [
      "owned rows behind a parent that only some callers can read",
      `name: "products", table: products, expose: ["id"], authorizeRead: isStaff, ${relation("orders")}`,
      "0/1",
      [
        `warning: products.orders has no scope. Every caller that authorizeRead lets in reads the rows of all owners (${OWNERS}) through products.`,
      ],
    ],
    [
      "a scope that denies every read of rows without an owner",
      `name: "products", table: products, expose: ["id"], scope: (_ctx, _table) => undefined,`,
      "0/1",
      [`warning: products ${DENIED_WITHOUT_OWNER}`],
    ],
    [
      "a relation that denies every read of rows without an owner",
      `name: "orders", table: orders, expose: ["id"], scope: (ctx, table) => ${OWN_ROWS}, ${relation("products", "scope: (_ctx, _table) => undefined")}`,
      "1/2",
      [`warning: orders.products ${DENIED_WITHOUT_OWNER}`],
    ],
    [
      "a scope that denies every read of a table it cannot find",
      `name: "archive", table: pickTable(), expose: ["id"], scope: () => undefined,`,
      "0/1",
      ["warning: archive denies every read, because its scope lets no row through."],
    ],
    [
      "a filter on rows without an owner",
      `name: "products", table: products, expose: ["id"], scope: (_ctx, table) => eq(table.isPublic, true),`,
      null,
      [],
    ],
  ])("judges %s", async (_title, config, units, findings) => {
    expect(readCheck(await auditEntity(config), "isolation-scope")).toEqual({ units, findings });
  });
});

describe("exposure hygiene", () => {
  it("caps the score while an agent can read a credential, and says what it would be without it", async () => {
    const report = await auditEntity(
      'name: "products", table: products, expose: ["id", "name", "costCents", "apiKey"],',
    );

    expect(readCheck(report, "exposure-allowlists")).toEqual({
      units: "0/1",
      findings: ["critical: products lets agents read apiKey and costCents."],
    });
    expect(report.steps[0]).toMatchObject({
      check: "exposure-allowlists",
      severity: "critical",
      example: 'expose: ["id", "name"],',
      findings: [{ location: { file: "src/talvy/entities.ts", line: 6 } }],
    });
    // Nothing has an owner here, so exposure (30), context (20) and discovery (20) share the score.
    expect(report.categories.map((category) => category.score)).toEqual([0, null, 100, 25]);
    expect(report.uncappedScore).toBe(35);
    expect(report.score).toBe(35);

    const mostlyFine = await auditEntity("", {
      "src/talvy/entities.ts": `${ENTITY_IMPORTS}
        drizzleEntity({ name: "a", table: products, expose: ["id", "apiKey"] });
        drizzleEntity({ name: "b", table: products, expose: ["id"] });
        drizzleEntity({ name: "c", table: products, expose: ["id"] });
        drizzleEntity({ name: "d", table: products, expose: ["id"], actions: {} });`,
    });
    // (30 * 3/4 + 20 * 1 + 20 * 1/2) / 70 = 75.
    expect(mostlyFine.uncappedScore).toBe(75);
    expect(mostlyFine.score).toBe(49);
  });

  it.each<readonly [title: string, expose: string, units: string | null, findings: readonly string[]]>([
    ["a list with a type assertion", '["id", "name"] as const satisfies readonly string[]', "1/1", []],
    ["a constant from the same file", "PUBLIC_FIELDS", "1/1", []],
    ["a list that spreads a constant", '[...PUBLIC_FIELDS, "costCents"]', "0/1", ["warning: products exposes data that looks private (costCents)."]],
    ["a member of a constant object", "FIELDS.products", "0/1", ["critical: products lets agents read apiKey."]],
    ["a constant from another file", "SHARED_FIELDS", "0/1", ["critical: products lets agents read apiKey."]],
    [
      "a list built from the schema",
      "Object.keys(productSchema.shape)",
      "0/1",
      ["warning: products builds expose with code, so a new column reaches agents without a review."],
    ],
    [
      "a list with a field that code picks",
      '["id", pickField()]',
      "0/1",
      ["warning: products builds expose with code, so a new column reaches agents without a review."],
    ],
    [
      "a list with a field from a package",
      '["id", packageFields]',
      "0/1, 1 not judged",
      ["info: products takes expose from code this scan cannot follow. Check that list by hand."],
    ],
    [
      "a list from a package",
      "packageFields",
      "0/1, 1 not judged",
      ["info: products takes expose from code this scan cannot follow. Check that list by hand."],
    ],
  ])("reads %s", async (_title, expose, units, findings) => {
    const report = await auditEntity("", {
      "src/talvy/fields.ts": 'export const SHARED_FIELDS = ["id", "apiKey"];',
      "src/talvy/entities.ts": `${ENTITY_IMPORTS}
        import { SHARED_FIELDS } from "./fields.js";
        import { packageFields } from "some-package";
        const PUBLIC_FIELDS = ["id", "name"] as const;
        const FIELDS = { products: ["id", "apiKey"] };
        export const entity = drizzleEntity({ name: "products", table: products, expose: ${expose} });`,
    });
    expect(readCheck(report, "exposure-allowlists")).toEqual({ units, findings });
  });

  it("names the first six private columns and counts the others", async () => {
    const fields = ["email", "phone", "street", "birthDate", "password", "salary_cost", "margin", "homeAddress"];
    const report = await audit({
      "src/schema.ts": `import { pgTable, text } from "drizzle-orm/pg-core";
        export const people = pgTable("people", { ${fields.map((name) => `${name}: text("${name}")`).join(", ")} });`,
    });
    expect(readCheck(report, "exposure-allowlists").findings).toEqual([
      "warning: Raw rows of people let agents read password, email, phone, street, birthDate, salary_cost and 2 more.",
    ]);
  });

  it.each<readonly [title: string, expose: string, example: string]>([
    ["the key first, because Talvy needs it", "Object.keys(accounts)", 'expose: ["id", "a", "b", "c", "d", "e"],'],
    ["the key when nothing else is left", '["password"]', 'expose: ["id"],'],
  ])("suggests a list that Talvy accepts, with %s", async (_title, expose, example) => {
    const report = await audit({
      "src/schema.ts": `import { pgTable, text } from "drizzle-orm/pg-core";
        export const accounts = pgTable("accounts", { ${["a", "b", "c", "d", "e", "f", "password"]
          .map((name) => `${name}: text("${name}")`)
          .join(", ")}, id: text("id").primaryKey() });`,
      "src/entities.ts": `import { drizzleEntity } from "@talvy/drizzle"; import { accounts } from "./schema";
        drizzleEntity({ name: "accounts", table: accounts, expose: ${expose} });`,
    });
    expect(report.steps.find((step) => step.check === "exposure-allowlists")?.example).toBe(example);
  });

  it("does not mistake another library's defineEntity for Talvy's", async () => {
    const report = await audit({
      "src/db/schema.ts": SHOP_SCHEMA,
      "src/entities.ts": 'import { defineEntity } from "@mikro-orm/core"; defineEntity({ name: "User" });',
    });
    expect(report.project?.entities).toBe(0);
  });

  it("ignores tests, generated folders and Talvy's own session tables", async () => {
    const leak = `${ENTITY_IMPORTS} drizzleEntity({ name: "products", table: products, expose: ["apiKey"] });`;
    const report = await audit({
      "src/db/schema.ts": `${SHOP_SCHEMA}
        export const sessions = sqliteTable("talvy_sessions", { id: text("id"), tenantId: text("tenant_id"), token: text("token") });`,
      "src/entities.test.ts": leak,
      "tests/entities.ts": leak,
      "dist/entities.ts": leak,
      "node_modules/some-package/index.ts": leak,
      ".next/server/entities.js": leak,
    });
    expect(report.project).toMatchObject({ entities: 0, tables: 4 });
    expect(readCheck(report, "exposure-allowlists").units).toBe("3/4");
  });

  it.each(["schema.ts", "schema-pg.ts", "schema-mysql.ts"])(
    "skips every session table that @talvy/drizzle defines in %s",
    async (file) => {
      const source = await readFile(new URL(`../../drizzle/src/${file}`, import.meta.url), "utf8");
      expect(introspectDrizzleSource(file, source)).toHaveLength(6);

      const dir = await createProject({
        "src/db/schema.ts": source,
        "src/db/notes.ts": source.replace(/export const \w+Refs\b/, "export const notes").replace('"talvy_refs"', '"notes"'),
      });
      const { tables } = await runInitCommand({ dir, dryRun: true });
      expect(tables.map((table) => table.exportName)).toEqual(["notes"]);
    },
  );

  it("audits an app's own table even if its name starts with talvy_", async () => {
    const report = await audit({
      "src/db/schema.ts": `import { sqliteTable, text } from "drizzle-orm/sqlite-core";
        export const customers = sqliteTable("talvy_customers", { id: text("id").primaryKey(), password: text("password") });`,
    });
    expect(readCheck(report, "exposure-allowlists").findings).toEqual([
      "warning: Raw rows of customers let agents read password.",
    ]);
  });
});

describe("how the scan follows names", () => {
  const LEAK = "critical: products lets agents read apiKey.";
  const UNKNOWN = "info: products takes expose from code this scan cannot follow. Check that list by hand.";
  const entity = (expose: string): string => `drizzleEntity({ name: "products", table: products, ${expose} })`;

  it.each<readonly [title: string, code: string, finding: string]>([
    ["a shorthand property", `const expose = ["id", "apiKey"]; ${entity("expose")};`, LEAK],
    ["a member of a module", `import * as lists from "./fields"; ${entity("expose: lists.LEAKY")};`, LEAK],
    [
      "the constant of its own function",
      `function first() { const fields = ["id"]; return fields; }
       function second() { const fields = ["id", "apiKey"]; return ${entity("expose: fields")}; }`,
      LEAK,
    ],
    [
      "an inner constant instead of the outer one it hides",
      `const fields = ["id"]; function make() { const fields = ["id", "apiKey"]; return ${entity("expose: fields")}; }`,
      LEAK,
    ],
    [
      "nothing behind a parameter that hides a constant",
      `const fields = ["id"]; const make = (fields) => ${entity("expose: fields")};`,
      UNKNOWN,
    ],
    [
      "nothing behind a destructured parameter that hides a constant",
      `const fields = ["id"]; const make = ({ options: [fields] }) => ${entity("expose: fields")};`,
      UNKNOWN,
    ],
    [
      "nothing behind a destructured variable that hides a constant",
      `const fields = ["id"]; function make(options) { const { fields } = options; return ${entity("expose: fields")}; }`,
      UNKNOWN,
    ],
    [
      "nothing behind a loop variable that hides a constant",
      `const fields = ["id"]; for (const fields of lists) { ${entity("expose: fields")}; }`,
      UNKNOWN,
    ],
    ["nothing behind a member of a parameter", `const make = (options) => ${entity("expose: options.LEAKY")};`, UNKNOWN],
    ["nothing behind a variable that can change", `let fields = ["id"]; ${entity("expose: fields")};`, UNKNOWN],
    ["nothing behind constants that point at each other", `const one = two; const two = one; ${entity("expose: one")};`, UNKNOWN],
    [
      "the file that an import names, when two files export the name",
      `import { TWICE } from "../other/fields"; ${entity("expose: TWICE")};`,
      LEAK,
    ],
    [
      "nothing behind a name that two files export when the import leads to neither",
      `import { TWICE } from "~/fields"; ${entity("expose: TWICE")};`,
      UNKNOWN,
    ],
  ])("reads %s", async (_title, code, finding) => {
    const report = await auditEntity("", {
      "src/talvy/fields.ts": 'export const LEAKY = ["id", "apiKey"]; export const TWICE = ["id"];',
      "src/other/fields.ts": 'export const TWICE = ["id", "apiKey"];',
      "src/talvy/entities.ts": `${ENTITY_IMPORTS}\n${code}`,
    });
    expect(readCheck(report, "exposure-allowlists").findings).toEqual([finding]);
  });

  it("does not take a parameter for the table with the same name", async () => {
    const report = await auditEntity("", {
      "src/talvy/entities.ts": `${ENTITY_IMPORTS}
        const make = (orders) => drizzleEntity({ name: "any", table: orders, expose: ["id"] });`,
    });
    expect(readCheck(report, "isolation-scope")).toEqual({
      units: "0/1, 1 not judged",
      findings: ["info: No table was found for any, so its row-level scope was not checked."],
    });
  });

  it("does not call a scope missing when a computed key could hold it", async () => {
    const report = await auditEntity('name: "orders", table: orders, expose: ["id"], [ruleName]: rule,');
    expect(readCheck(report, "isolation-scope").findings).toEqual([
      `info: orders filters its rows with code this scan cannot follow. Check that it uses ${OWNERS}.`,
    ]);
  });

  it("pairs entities and routes with the tables of their own app in a monorepo", async () => {
    const app = (name: string, columns: string): Files => ({
      [`apps/${name}/db/schema.ts`]: `import { pgTable, text } from "drizzle-orm/pg-core";
        export const users = pgTable("users", { id: text("id").primaryKey(), ${columns} });`,
      [`apps/${name}/talvy/entities.ts`]: `import { drizzleEntity } from "@talvy/drizzle";
        import { users } from "../db/schema";
        export const ${name} = drizzleEntity({ name: "${name}", table: users, expose: ["id"] });`,
      [`apps/${name}/app/api/users/route.ts`]: `import { users } from "../../../db/schema";
        export const GET = async () => Response.json(await db.select().from(users));`,
    });
    const report = await audit({
      ...app("admin", 'tenantId: text("tenant_id"), email: text("email")'),
      ...app("blog", 'name: text("name")'),
    });

    expect(report.project).toMatchObject({ tables: 2, entities: 2 });
    expect(readCheck(report, "isolation-scope")).toEqual({
      units: "0/2",
      findings: [
        "critical: admin has no scope, so every caller reads the rows of all owners (id and tenantId).",
        "warning: blog has no scope, so every caller reads the rows of all owners (id).",
      ],
    });
    expect(report.steps.find((step) => step.check === "exposure-routes")?.findings).toMatchObject([
      { location: { file: "apps/admin/app/api/users/route.ts", line: 2 } },
    ]);
  });
});

describe("options the scan cannot follow", () => {
  const HIDDEN = "info: orders takes other options from code this scan cannot follow. Check them by hand.";
  const longNames = Array.from({ length: 8 }, (_, index) => `body${index}`);

  async function auditHidden(config: string): Promise<AuditReport> {
    return audit({
      "src/db/schema.ts": `import { sqliteTable, text } from "drizzle-orm/sqlite-core";
        export const orders = sqliteTable("orders", { id: text("id"), ${longNames.map((name) => `${name}: text("${name}")`).join(", ")} });`,
      "src/talvy/entities.ts": `import { drizzleEntity } from "@talvy/drizzle";
        import { orders } from "../db/schema";
        import { limits, makeRelations, sharedOptions } from "@acme/talvy";
        drizzleEntity({ name: "orders", table: orders, expose: ${JSON.stringify(["id", ...longNames])}, ${config} });`,
    });
  }

  const UNKNOWN_ACTIONS =
    "info: Some entities take options from code this scan cannot follow, so their actions are unknown.";
  const UNKNOWN_SIZE =
    "info: The size of a row of orders is unknown, because this scan cannot follow all its fields.";

  it.each<readonly [title: string, config: string]>([
    ["relations that a package builds", "relations: makeRelations(),"],
    ["relations with some from a package", "relations: { ...makeRelations() },"],
  ])("says so about %s, and does not call an action or a preview missing", async (_title, config) => {
    const report = await auditHidden(config);
    const units = "0/1, 1 not judged";

    expect(readCheck(report, "exposure-allowlists")).toEqual({ units: "1/1", findings: [HIDDEN] });
    expect(readCheck(report, "discovery-actions")).toEqual({ units, findings: [UNKNOWN_ACTIONS] });
    expect(readCheck(report, "context-rows")).toEqual({ units, findings: [UNKNOWN_SIZE] });
  });

  it("does not trust a list that options from a package can replace", async () => {
    const replaced = await auditHidden("...sharedOptions,");
    expect(readCheck(replaced, "exposure-allowlists")).toEqual({
      units: "0/1, 1 not judged",
      findings: ["info: orders takes expose from code this scan cannot follow. Check that list by hand."],
    });
  });

  it("does not call a relation unlimited or eager when its options are elsewhere", async () => {
    const relation = (name: string, options: string): string =>
      `${name}: { table: orders, cardinality: "many", expose: ["id"], ${options} },`;
    const report = await auditHidden(
      `relations: {
        ${relation("spread", "...limits")}
        ${relation("flag", "maxItemsPerParent: 5, lazy: limits.lazy")}
        ${relation("eager", "maxItemsPerParent: 5, lazy: false")}
      },`,
    );

    expect(readCheck(report, "context-relations")).toEqual({
      units: "0/3, 2 not judged",
      findings: [
        "warning: orders.eager is not lazy, so every row carries its children.",
        "info: orders.spread takes options from code this scan cannot follow. Check that it is lazy and limited.",
        "info: orders.flag takes options from code this scan cannot follow. Check that it is lazy and limited.",
      ],
    });
    expect(readCheck(report, "exposure-allowlists").findings).toEqual([
      "info: orders.spread takes expose from code this scan cannot follow. Check that list by hand.",
      HIDDEN.replace("orders", "orders.flag"),
    ]);
  });
});

describe("Drizzle schemas written in other ways", () => {
  const PG = 'import { pgSchema, pgTable, pgTableCreator, text, uuid } from "drizzle-orm/pg-core";';
  const OWNED = "warning: posts has rows with an owner (tenantId). Without a scope, an agent reads the rows of every owner.";
  const HIDDEN = "info: posts has columns in code this scan cannot follow. Check them for owners and private data.";

  it.each<readonly [title: string, schema: string, findings: readonly string[]]>([
    [
      "shared columns in a constant",
      `const owned = { tenantId: uuid("tenant_id") }; export const posts = pgTable("posts", { id: uuid("id"), ...owned });`,
      [OWNED],
    ],
    [
      "shared columns in another file",
      `import { sharedColumns as shared } from "./columns"; export const posts = pgTable("posts", { id: uuid("id"), ...shared });`,
      [OWNED],
    ],
    [
      "shared columns from a helper",
      `const owned = () => ({ tenantId: uuid("tenant_id") }); export const posts = pgTable("posts", (t) => ({ id: t.uuid(), ...owned() }));`,
      [OWNED],
    ],
    [
      "a helper that adds columns to the ones it gets",
      `function withTenant(columns) { return { tenantId: uuid("tenant_id"), ...columns }; }
       export const posts = pgTable("posts", withTenant({ id: uuid("id") }));`,
      [OWNED],
    ],
    [
      "a helper with two answers",
      `const owned = (all) => { if (all) { return { tenantId: uuid("tenant_id") }; } return {}; };
       export const posts = pgTable("posts", { id: uuid("id"), ...owned(false) });`,
      [HIDDEN],
    ],
    [
      "a helper that calls itself",
      `const owned = () => owned(); export const posts = pgTable("posts", { id: uuid("id"), ...owned() });`,
      [HIDDEN],
    ],
    [
      "all columns in a constant",
      `const columns = { id: uuid("id"), tenantId: uuid("tenant_id") }; export const posts = pgTable("posts", columns);`,
      [OWNED],
    ],
    [
      "a column in a constant",
      `const tenantId = uuid("tenant_id"); export const posts = pgTable("posts", { id: uuid("id"), tenantId });`,
      [OWNED],
    ],
    [
      "a column from a package",
      `import { tenantColumn } from "@acme/db"; export const posts = pgTable("posts", { id: uuid("id"), tenantId: tenantColumn });`,
      [OWNED],
    ],
    [
      "a table creator, as in create-t3-app",
      "export const createTable = pgTableCreator((name) => `shop_${name}`); export const posts = createTable('post', (d) => ({ id: d.uuid(), tenantId: d.uuid() }));",
      [OWNED],
    ],
    [
      "a table creator in another file",
      `import { makeTable as createTable } from "./columns"; export const posts = createTable("post", { id: uuid("id"), tenantId: uuid("tenant_id") });`,
      [OWNED],
    ],
    [
      "a table in a PostgreSQL schema",
      `const app = pgSchema("app"); export const posts = app.table("posts", { id: uuid("id"), tenantId: uuid("tenant_id") });`,
      [OWNED],
    ],
    [
      "columns from a package",
      `import { packageColumns } from "@acme/db"; export const posts = pgTable("posts", { id: uuid("id"), ...packageColumns });`,
      [HIDDEN],
    ],
    [
      "columns that a package builds",
      `import { buildColumns } from "@acme/db"; export const posts = pgTable("posts", buildColumns());`,
      [HIDDEN],
    ],
  ])("reads %s", async (_title, schema, findings) => {
    const report = await audit({
      "src/db/schema.ts": `${PG}\n${schema}`,
      "src/db/columns.ts": `${PG}
        export const sharedColumns = { tenantId: uuid("tenant_id") };
        export const makeTable = pgTableCreator((name) => "shop_" + name);`,
    });

    expect(report.project?.tables).toBe(1);
    expect([...readCheck(report, "isolation-scope").findings].sort()).toEqual(findings);
    // Nobody can say that a table with hidden columns holds nothing private, or how long its rows are.
    const units = findings.includes(HIDDEN) ? "0/1, 1 not judged" : "1/1";
    expect(readCheck(report, "exposure-allowlists").units).toBe(units);
    expect(readCheck(report, "context-rows").units).toBe(units);
  });

  it.each<readonly [maker: string, dialect: string]>([
    ['sqliteTableCreator((name) => name)', "sqlite"],
    ['mysqlTableCreator((name) => name)', "mysql"],
    ['pgTableCreator((name) => name)', "postgresql"],
  ])("knows the dialect of a table made with %s", (maker, dialect) => {
    const source = `const table = ${maker}; export const posts = table("posts", { id: text("id") });`;
    expect(introspectDrizzleSource("schema.ts", source)).toMatchObject([{ exportName: "posts", dialect }]);
  });

  it.each<readonly [maker: string, dialect: string]>([
    ['mysqlSchema("app")', "mysql"],
    ['pgSchema("app")', "postgresql"],
  ])("knows the dialect of a table in %s", (maker, dialect) => {
    const source = `const app = ${maker}; export const posts = app.table("posts", { id: text("id") });`;
    expect(introspectDrizzleSource("schema.ts", source)).toMatchObject([{ exportName: "posts", dialect }]);
  });

  it("reads names and columns behind constants, and keeps what it can of the others", () => {
    const tables = introspectDrizzleSource(
      "schema.ts",
      `import { OTHER_NAME, secretColumn } from "@acme/db";
       const NAME = "blog_posts";
       const author = integer("author_ref").notNull();
       export const posts = pgTable(NAME, { author });
       export const notes = pgTable(OTHER_NAME, { password: secretColumn });`,
    );
    expect(tables).toMatchObject([
      { sqlName: "blog_posts", columns: [{ name: "author", sqlName: "author_ref", kind: "integer", nullable: false }] },
      { sqlName: "notes", columns: [{ name: "password", sqlName: "password", kind: "opaque", nullable: true }] },
    ]);
  });

  it("does not estimate the rows of a table whose columns it cannot see", async () => {
    const report = await audit({
      "src/db/schema.ts": `${PG}
        import { buildColumns } from "@acme/db";
        export const posts = pgTable("posts", buildColumns());`,
    });
    expect(report.project).toMatchObject({ tables: 1, tokens: [] });
  });

  it("does not take the table() of another library for one of Drizzle", async () => {
    const report = await audit({
      "src/db/schema.ts": `${PG}
        export const posts = pgTable("posts", { id: uuid("id") });
        const app = pgSchema("app");
        export const role = app.enum("role", ["admin", "member"]);
        export const grid = console.table("posts", { id: 1 });
        export const other = knex.table("posts", { id: 1 });`,
    });
    expect(report.project?.tables).toBe(1);
  });
});

describe("reading a project", () => {
  it("audits the current folder when it gets neither a folder nor a page", async () => {
    const cwd = await createProject(BARE_SHOP);
    expect((await runAuditCommand({ cwd })).report).toMatchObject({ score: 23, page: null });
  });

  it("skips files that are too large to be source code", async () => {
    const leak = `${ENTITY_IMPORTS} drizzleEntity({ name: "products", table: products, expose: ["apiKey"] });`;
    const report = await audit({
      "src/db/schema.ts": SHOP_SCHEMA,
      "public/bundle.js": `${leak}\n//${"x".repeat(5_000_000)}`,
    });
    expect(report.project?.entities).toBe(0);
  });

  it("skips folders it may not read, such as the volume of a database", async () => {
    const dir = await createProject({ "src/db/schema.ts": SHOP_SCHEMA, "data/postgres/PG_VERSION": "18" });
    await chmod(join(dir, "data/postgres"), 0o000);
    try {
      expect((await runAuditCommand({ dir })).report.project?.tables).toBe(4);
    } finally {
      await chmod(join(dir, "data/postgres"), 0o700);
    }
  });

  it("refuses a folder with more code than one app has", async () => {
    const dir = await createProject({ "a.ts": "", "b.ts": "", "c.md": "" });
    expect(readProjectFiles(dir, 2).code).toHaveLength(2);
    expect(() => readProjectFiles(dir, 1)).toThrow(
      "Found more than 1 source files. Point --dir at one app instead.",
    );
  });

  it("names the project after its folder when package.json is broken", async () => {
    const dir = await createProject({ "package.json": "{ name", "src/db/schema.ts": SHOP_SCHEMA });
    const { report } = await runAuditCommand({ dir });
    expect(report.project?.name).toBe(basename(dir));
  });

  it.each([
    'defineEntity({ name: "orders", adapter, expose: ["id", "total"] });',
    'createSourceEntity({ name: "orders", scope, source, expose: ["id", "total"] });',
  ])("audits entities whose tables it cannot see, without inventing their size: %s", async (entity) => {
    const report = await audit({
      "server.js": 'import express from "express"; export const app = express();',
      "package.json": JSON.stringify({ name: "erp", dependencies: { next: "^16.0.0", express: "^5.0.0" } }),
      "talvy.ts": `import { createSourceEntity, defineEntity } from "@talvy/core";
        ${entity}`,
    });
    expect(report.project).toMatchObject({ framework: "Next.js", tables: 0, entities: 1, tokens: [] });
    expect(readCheck(report, "context-rows").units).toBe("0/1, 1 not judged");

    const unknownFields = await auditEntity('name: "products", table: products, expose: packageFields,');
    expect(unknownFields.project?.tokens).toEqual([]);
  });
});

describe("the umbrella package", () => {
  const entityFrom = (module: string) => ({
    "src/talvy/entities.ts": `${ENTITY_IMPORTS.replace("@talvy/drizzle", module)}
      export const entity = drizzleEntity({
        name: "products", table: products, expose: ["id", "name"],
        relations: { lines: { table: lines, cardinality: "many", lazy: true, maxItemsPerParent: 5, expose: ["id"] } },
      });`,
  });

  it.each(["talvy", "talvy/drizzle"])("scores entities from %s like those from @talvy/drizzle", async (module) => {
    const scoped = await auditEntity("", entityFrom("@talvy/drizzle"));
    const umbrella = await auditEntity("", entityFrom(module));

    expect(umbrella.project?.entities).toBe(1);
    expect(umbrella.score).toBe(scoped.score);
    expect(umbrella.categories).toEqual(scoped.categories);
  });

  it.each(["talvy-drizzle", "talvyx", "@talvyx/drizzle", "./talvy/drizzle"])(
    "does not take drizzleEntity from %s for a Talvy factory",
    async (module) => {
      expect((await auditEntity("", entityFrom(module))).project?.entities).toBe(0);
    },
  );
});

describe("standalone actions", () => {
  it.each(["@talvy/core", "talvy"])("count as actions when they come from %s", async (module) => {
    const config = 'name: "products", table: products, expose: ["id", "name"],';
    expect(readCheck(await auditEntity(config), "discovery-actions").units).toBe("0/1");

    const report = await auditEntity(config, {
      "src/talvy/runtime.ts": `import { createTalvyRuntime, defineStandaloneAction } from "${module}";
        export const runtime = createTalvyRuntime({ entities, store, actions: { sync: defineStandaloneAction(options) } });`,
    });
    expect(readCheck(report, "discovery-actions").units).toBe("1/1");
  });
});

describe("context efficiency", () => {
  it("asks for lazy one-to-many relations with an explicit limit", async () => {
    const report = await auditEntity("", {
      "src/talvy/entities.ts": `
        import { defineEntity } from "@talvy/core";
        import { drizzleEntity } from "@talvy/drizzle";
        import { lines, orders, products } from "../db/schema";
        const many = "many";
        drizzleEntity({
          name: "products", table: products, expose: ["id"],
          relations: {
            limited: { table: orders, cardinality: many, maxItemsPerParent: 5, expose: ["id"] },
            unlimited: { table: orders, cardinality: "many", lazy: true, expose: ["id"] },
            supplier: { table: products, expose: ["id"] },
          },
        });
        defineEntity({
          name: "orders", adapter, expose: ["id"],
          relations: { lines: { cardinality: "many", maxItemsPerParent: 5, expose: ["id"] } },
        });`,
    });
    expect(readCheck(report, "context-relations")).toEqual({
      units: "1/3",
      findings: [
        "warning: products.unlimited does not set maxItemsPerParent, so it relies on the default of 10.",
        "warning: orders.lines is not lazy, so every row carries its children.",
      ],
    });
  });

  it("does not size rows whose fields it does not know", async () => {
    const report = await auditEntity('name: "products", table: products, expose: packageFields,');
    expect(readCheck(report, "context-rows").units).toBe("0/1, 1 not judged");
  });

  it("asks for shorter rows only when nothing shortens them", async () => {
    const texts = Array.from({ length: 8 }, (_, index) => `body${index}`);
    const files = (extra: string): Files => ({
      "src/schema.ts": `import { pgTable, serial, text } from "drizzle-orm/pg-core";
        export const articles = pgTable("articles", { id: serial("id").primaryKey(), ${texts
          .map((name) => `${name}: text("${name}")`)
          .join(", ")} });`,
      "src/entities.ts": `import { createDrizzlePgEntity } from "@talvy/drizzle/pg";
        import * as schema from "./schema";
        createDrizzlePgEntity({ name: "articles", table: schema.articles, expose: ${JSON.stringify(["id", ...texts])}, ${extra} });`,
    });

    expect(readCheck(await audit(files("")), "context-rows")).toEqual({
      units: "0/1",
      findings: [expect.stringMatching(/^warning: articles costs about 2\d\d tokens per row\.$/)],
    });
    expect(readCheck(await audit(files("compactPreview: ({ id }) => ({ id }),")), "context-rows").units).toBe("1/1");
  });
});

const PRISMA_APP: Files = {
  "package.json": JSON.stringify({ name: "billing", dependencies: { "@prisma/client": "^6.0.0" } }),
  "prisma/schema/base.prisma": `
    datasource db { provider = "postgresql" }
    ${TALVY_PRISMA_SESSION_SCHEMA}
  `,
  "prisma/schema/tenant.prisma": `
    model Tenant {
      id       String    @id
      name     String
      invoices Invoice[]
    }`,
  "prisma/schema/invoice.prisma": `
    model Invoice {
      id        String   @id
      tenantId  String
      tenant    Tenant   @relation(fields: [tenantId], references: [id])
      total     Int
      iban      String
      createdAt DateTime
    }`,
};

function prismaEntity(config: string): Files {
  return {
    ...PRISMA_APP,
    "src/entities.ts": `import { createPrismaEntity } from "@talvy/prisma";
      import { currentTenant, tenantRows, visibleIds } from "@acme/policies";
      export const invoices = createPrismaEntity({ name: "invoices", model: "invoice", prisma, ${config} });`,
  };
}

describe("Prisma projects", () => {
  it("reads a schema split over several files and leaves Talvy's session models out", async () => {
    const dir = await createProject(PRISMA_APP);
    const { report } = await runAuditCommand({ dir });

    expect(report.project).toMatchObject({ name: "billing", tables: 2, entities: 0 });
    expect(readCheck(report, "exposure-allowlists")).toEqual({
      units: "1/2",
      findings: ["warning: Raw rows of Invoice let agents read iban."],
    });
    expect(readCheck(report, "context-relations").findings).toEqual([
      expect.stringMatching(/^warning: Tenant has many Invoice\. 20 rows with all their children cost about [\d,]+ tokens\.$/),
    ]);
    const scope = report.steps.find((step) => step.check === "isolation-scope");
    expect(scope?.example).toBe("scope: (ctx) => ({ tenantId: ctx.tenantId }),");
    expect(scope?.findings[0]?.location).toEqual({ file: "prisma/schema/invoice.prisma" });
  });

  it("does not turn Talvy's session models into entities during init", async () => {
    const dir = await createProject({
      "package.json": PRISMA_APP["package.json"] ?? "",
      "prisma/schema.prisma": `${TALVY_PRISMA_SESSION_SCHEMA}\nmodel Note { id String @id }`,
    });
    const { tables } = await runInitCommand({ dir, dryRun: true });
    expect(tables.map((table) => table.exportName)).toEqual(["Note"]);
  });

  it("knows Talvy's session models by name when they have no @@map or another one", async () => {
    const renamed = TALVY_PRISMA_SESSION_SCHEMA.replace('@@map("talvy_sessions")', '@@map("chat_sessions")').replace(
      /@@map\("talvy_\w+"\)/g,
      "",
    );
    expect(renamed.match(/@@map\(.*\)/g)).toEqual(['@@map("chat_sessions")']);
    const dir = await createProject({
      "package.json": PRISMA_APP["package.json"] ?? "",
      "prisma/schema.prisma": `${renamed}\nmodel Note { id String @id }`,
    });

    const { tables } = await runInitCommand({ dir, dryRun: true });
    expect(tables.map((table) => table.exportName)).toEqual(["Note"]);
    expect((await runAuditCommand({ dir })).report.project?.tables).toBe(1);
  });

  it.each<readonly [title: string, scope: string, units: string | null, findings: readonly string[]]>([
    ["the owner column", "scope: (ctx) => ({ tenantId: ctx.tenantId }),", "1/1", []],
    ["a destructured caller", "scope: ({ tenantId }) => ({ AND: [{ tenantId }] }),", "1/1", []],
    ["the relation that holds the owner", "scope: (ctx) => ({ tenant: { is: { id: ctx.tenantId } } }),", "1/1", []],
    [
      "another field",
      "scope: (ctx) => ({ total: { gt: ctx.minimum } }),",
      "0/1",
      ["warning: invoices has a scope that does not use its owner (tenantId), so callers can read the rows of others."],
    ],
    [
      "no condition, on purpose",
      "scope: () => ({}),",
      "1/1",
      ["info: invoices allows every row on purpose, although its rows have an owner (tenantId)."],
    ],
    [
      "the owner column and, for some callers, another field",
      "scope: (ctx) => ({ tenantId: ctx.tenantId, ...(ctx.minimum ? { total: { gt: ctx.minimum } } : undefined) }),",
      "1/1",
      [],
    ],
    [
      "a list with a constant from a package",
      "scope: () => ({ AND: [{ total: { gt: 0 } }, tenantRows] }),",
      "0/1, 1 not judged",
      ["info: invoices filters its rows with code this scan cannot follow. Check that it uses tenantId."],
    ],
    [
      "an empty list of conditions",
      "scope: () => ({ AND: [] }),",
      "0/1",
      ["warning: invoices has a scope that does not use its owner (tenantId), so callers can read the rows of others."],
    ],
    [
      "a condition from a package next to another field",
      "scope: () => ({ ...currentTenant(), total: { gt: 0 } }),",
      "0/1, 1 not judged",
      ["info: invoices filters its rows with code this scan cannot follow. Check that it uses tenantId."],
    ],
    [
      "a list with a condition from a package",
      "scope: () => ({ AND: [{ total: { gt: 0 } }, currentTenant()] }),",
      "0/1, 1 not judged",
      ["info: invoices filters its rows with code this scan cannot follow. Check that it uses tenantId."],
    ],
    [
      "ids that a package picks for the caller",
      "scope: (ctx) => ({ id: { in: visibleIds(ctx) } }),",
      "0/1, 1 not judged",
      ["info: invoices filters its rows with code this scan cannot follow. Check that it uses tenantId."],
    ],
  ])("judges a scope that filters by %s", async (_title, scope, units, findings) => {
    const report = await audit(prismaEntity(`expose: ["id", "total"], ${scope}`));
    expect(readCheck(report, "isolation-scope")).toEqual({ units, findings });
  });

  it("keeps Prisma models apart from Drizzle tables with the same name", async () => {
    const report = await audit({
      ...prismaEntity('expose: ["id"], scope: (ctx) => ({ tenantId: ctx.tenantId }),'),
      "src/db/schema.ts": `import { pgTable, text } from "drizzle-orm/pg-core";
        export const invoice = pgTable("invoice", { id: text("id"), orgId: text("org_id") });`,
    });
    expect(readCheck(report, "isolation-scope")).toEqual({ units: "1/1", findings: [] });
  });

  it("finds credentials in the allowlist of a model", async () => {
    const report = await audit(prismaEntity('expose: ["id", "iban"], scope: (ctx) => ({ tenantId: ctx.tenantId }),'));
    expect(readCheck(report, "exposure-allowlists").findings).toEqual(["critical: invoices lets agents read iban."]);
  });
});

describe("routes", () => {
  it("finds the queries, the manifest and the MCP endpoint of an Express app", async () => {
    const report = await audit({
      "package.json": JSON.stringify({ name: "api", dependencies: { express: "^5.0.0" } }),
      "prisma/schema.prisma": `
        model User { id String @id \n email String }
        model Tag { id String @id \n name String }`,
      "src/server.ts": `
        import express from "express";
        import { prisma } from "./db";
        const app = express();
        async function listUsers(_req, res) { res.json(await prisma.user.findMany({ where: { active: true } })); }
        app.get("/users", listUsers);
        app.get("/users/:id", async (req, res) => {
          res.json(await prisma.user.findUnique({ where: { id: req.params.id }, select: { id: true } }));
        });
        app.get("/tags", async (_req, res) => res.json(await prisma.tag.findMany()));
        app.get("/.well-known/talvy.json", (_req, res) => res.json(manifest));
        app.all("/api/mcp", handleMcp);
        app.get("etag");
      `,
    });

    expect(report.project).toMatchObject({ framework: "Express", routes: 5 });
    expect(readCheck(report, "exposure-routes")).toEqual({
      units: "1/2",
      findings: ["warning: This query reads every column of User, with email."],
    });
    expect(readCheck(report, "discovery-manifest").units).toBe("1/1");
    expect(readCheck(report, "discovery-mcp").units).toBe("1/1");
  });

  it("reads Drizzle's relational queries and the pages router", async () => {
    const report = await audit({
      "src/db/schema.ts": SHOP_SCHEMA,
      "pages/api/products/index.ts": `
        import { db } from "../../../src/db";
        import { orders, products } from "../../../src/db/schema";
        export default async (_req, res) => {
          await db.update(orders).set({ status: "open" }).from(products);
          res.json([
            await db.query.products.findMany({ limit: 5 }),
            await db.query.products.findMany({ columns: { id: true } }),
          ]);
        };`,
      "pages/api/mcp/index.ts": "export default handleMcp;",
      "public/.well-known/talvy.json": "{}",
    });
    expect(report.project?.routes).toBe(2);
    expect(readCheck(report, "exposure-routes").units).toBe("1/3, 1 not judged");
    expect(readCheck(report, "discovery-manifest").units).toBe("1/1");
    expect(readCheck(report, "discovery-mcp").units).toBe("1/1");
  });

  it.each<readonly [query: string, units: string | null]>([
    ["findMany()", "0/1"],
    ["findMany({ where: { active: true } })", "0/1"],
    ["findMany({ select: { id: true } })", "1/1"],
    ["findMany({ omit: { email: true } })", "1/1"],
    ["findMany({ ...shared, select: { id: true } })", "1/1"],
    ["findMany({ ...shared })", "0/1, 1 not judged"],
    ["findMany(buildOptions(req))", "0/1, 1 not judged"],
  ])("judges user.%s by the columns it reads", async (query, units) => {
    const report = await audit({
      "prisma/schema.prisma": "model User { id String @id \n email String }",
      "app/api/users/route.ts": `export const GET = async (req) => Response.json(await prisma.user.${query});`,
    });
    expect(readCheck(report, "exposure-routes").units).toBe(units);
  });

  it("finds an MCP endpoint that another library serves", async () => {
    const report = await audit({
      "src/db/schema.ts": SHOP_SCHEMA,
      "app/api/[transport]/route.ts": `import { createMcpHandler } from "mcp-handler";
        const handler = createMcpHandler((server) => registerTools(server));
        export { handler as GET, handler as POST };`,
    });
    expect(readCheck(report, "discovery-mcp").units).toBe("1/1");
  });

  it("finds a manifest and an MCP server that are not written with a Talvy route handler", async () => {
    const report = await audit({
      "src/db/schema.ts": SHOP_SCHEMA,
      "app/(public)/.well-known/talvy.json/route.ts": "export const GET = () => Response.json(manifest);",
      "src/mcp.ts": `
        import { startTalvyMcpStdio } from "@talvy/mcp";
        import { products } from "./db/schema";
        await startTalvyMcpStdio({ name: "shop", version: "1.0.0", runtime, context });
        console.log(await db.select().from(products));`,
    });
    expect(readCheck(report, "discovery-manifest").units).toBe("1/1");
    expect(readCheck(report, "discovery-mcp").units).toBe("1/1");
    // The query is not in a route.
    expect(readCheck(report, "exposure-routes").units).toBeNull();
  });
});

const TERMINAL_CONTROLS = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202e]/;

function createPage(overrides: Partial<PageInspection> = {}): PageInspection {
  return {
    url: "https://shop.example/products",
    title: "Corner shop",
    htmlBytes: 204_800,
    snapshotChars: 12_000,
    interactiveControls: 84,
    webMcpTools: ["products_select"],
    manifest: {
      name: "Corner shop",
      mcpEndpoint: "/api/mcp",
      entities: [{ name: "products", exposedFields: ["id", "name"] }],
    },
    ...overrides,
  };
}

const NO_TOOLS: Partial<PageInspection> = { manifest: null, webMcpTools: [] };

async function auditPage(overrides: Partial<PageInspection> = {}) {
  return runAuditCommand({ url: "https://shop.example/products", inspect: async () => createPage(overrides) });
}

describe("talvy audit --url", () => {
  it("scores a live page by what it costs and what it offers", async () => {
    const { report, text } = await auditPage(NO_TOOLS);

    expect(report.project).toBeNull();
    expect(report.page).toMatchObject({ snapshotTokens: 3_000, talvyTokens: 247, interactiveControls: 84 });
    // Half of the points for 3,000 tokens, and none for discovery.
    expect(report.categories.map((category) => category.score)).toEqual([null, null, 50, 0]);
    expect(report.score).toBeNull();
    expect(text).toContain("Agent Readiness Score: not judged");
    expect(text).toContain("The page is cheap to read or offers typed tools: 50%");
    expect(text).toContain("One Talvy answer costs about 247 tokens, 91% less than reading this page once.");
  });

  it.each<readonly [offer: string, overrides: Partial<PageInspection>]>([
    ["WebMCP tools", { manifest: null }],
    ["an MCP endpoint", { webMcpTools: [] }],
  ])("gives the points of a cheap page to a heavy one with %s, as its advice promises", async (_offer, overrides) => {
    const { report } = await auditPage(overrides);
    expect(readCheck(report, "context-page")).toEqual({ units: "1/1", findings: [] });
  });

  it("has nothing left to say about a page with both", async () => {
    const { report } = await auditPage();
    expect(report.steps).toEqual([]);
    expect(report.categories.map((category) => category.score)).toEqual([100, null, 100, 100]);
  });

  it("gives no total to a page alone, because a page does not show whose rows an agent reads", async () => {
    const { report } = await auditPage();
    expect(report).toMatchObject({ score: null, uncappedScore: null });
    expect(report.notJudged).toEqual([
      "Only a page was read, and no code. A page doesn't show whose rows an agent can read. Add --dir for that.",
    ]);
    expect(report.categories.find((category) => category.id === "isolation")?.verdict).toBe("notJudged");
  });

  it.each([
    [4_000, 1],
    [4_001, 0.75],
    [10_000, 0.75],
    [20_000, 0.5],
    [40_000, 0.25],
    [40_001, 0],
  ])("gives a snapshot of %i characters %d of the check", async (snapshotChars, passed) => {
    const { report } = await auditPage({ ...NO_TOOLS, snapshotChars });
    expect(readCheck(report, "context-page").units).toBe(`${passed}/1`);
  });

  it("never claims a saving on a page that is smaller than an answer", async () => {
    const { text } = await auditPage({ snapshotChars: 400 });
    expect(text).toContain("This page is so small that reading it costs no more.");
    expect(text).not.toMatch(/-\d+%/);
  });

  it("reports a missing manifest and missing tools, and treats a credential in the manifest as critical", async () => {
    const bare = await auditPage(NO_TOOLS);
    expect(readCheck(bare.report, "discovery-page-manifest").findings).toEqual([
      "warning: https://shop.example does not serve /.well-known/talvy.json.",
    ]);
    expect(readCheck(bare.report, "discovery-page-webmcp").units).toBe("0/1");
    expect(readCheck(bare.report, "exposure-page").units).toBeNull();

    const leaking = await auditPage({
      snapshotChars: 400,
      manifest: {
        name: "Shop",
        mcpEndpoint: null,
        entities: [
          { name: "users", exposedFields: ["id", "passwordHash"] },
          { name: "products", exposedFields: ["id"] },
        ],
      },
    });
    expect(readCheck(leaking.report, "exposure-page")).toEqual({
      units: "1/2",
      findings: ["critical: users offers passwordHash to every agent that reads the manifest."],
    });
    expect(leaking.report.steps[0]).toMatchObject({ check: "exposure-page", severity: "critical", points: null });
    expect(leaking.report.score).toBeNull();
  });

  it("warns about fields in the manifest that look private", async () => {
    const { report } = await auditPage({
      manifest: { name: "Shop", mcpEndpoint: null, entities: [{ name: "users", exposedFields: ["id", "email"] }] },
    });
    expect(readCheck(report, "exposure-page")).toEqual({
      units: "0/1",
      findings: ["warning: users offers email to every agent that reads the manifest."],
    });
  });

  it("does not judge tools that the installed browser cannot list", async () => {
    const { report } = await auditPage({ webMcpTools: null });
    expect(readCheck(report, "discovery-page-webmcp")).toEqual({
      units: "0/1, 1 not judged",
      findings: [
        "info: The installed Chromium has no WebMCP, so the tools of the page were not checked. Update Playwright.",
      ],
    });
  });

  it("keeps a page from controlling the terminal or filling the report", async () => {
    const { report, text } = await auditPage({
      title: "Shop\u001b[2J\u202e",
      webMcpTools: ["a\u001b]0;owned\u0007b", "x".repeat(5_000)],
      manifest: {
        name: `\u202e${"n".repeat(5_000)}`,
        mcpEndpoint: `\u001b[2J/${"m".repeat(5_000)}`,
        entities: [{ name: `users\u0007${"e".repeat(5_000)}`, exposedFields: [`password\u0007${"f".repeat(5_000)}`] }],
      },
    });
    expect(text).not.toMatch(TERMINAL_CONTROLS);
    expect(report.page?.title).toBe("Shop [2J");
    expect(report.page?.webMcpTools).toEqual(["a ]0;owned b", `${"x".repeat(79)}…`]);
    const json = JSON.stringify(report);
    expect(json).not.toMatch(/\\u00[01]|\u202e/);
    expect(json).not.toMatch(/(.)\1{80}/);
  });

  it("only hands web addresses to the inspector", async () => {
    let inspected = 0;
    const inspect = async () => {
      inspected += 1;
      return createPage();
    };
    await expect(runAuditCommand({ url: "file:///etc/passwd", inspect })).rejects.toThrow("Invalid page address");
    expect(inspected).toBe(0);
  });

  it("puts code and page into one report and compares the page with the app's own answers", async () => {
    const dir = await createProject(BARE_SHOP);
    const { report } = await runAuditCommand({
      dir,
      url: "https://shop.example/",
      inspect: async () => createPage(),
    });
    expect(report.project?.name).toBe("corner-shop");
    expect(report.page?.url).toBe("https://shop.example/products");
    const answers = report.project?.tokens.map((item) => item.talvyTokens) ?? [];
    expect(report.page?.talvyTokens).toBe(Math.max(247, ...answers));
    expect(report.categories.find((category) => category.id === "discovery")?.checks).toHaveLength(6);
  });
});

describe("the text report", () => {
  it("shows the first five findings of a step and says how many are left", async () => {
    const dir = await createProject({
      "src/db/schema.ts": SHOP_SCHEMA,
      "src/entities.ts": `${ENTITY_IMPORTS}
        ${Array.from({ length: 7 }, (_, index) => `drizzleEntity({ name: "leak${index}", table: products, expose: ["apiKey"] });`).join("\n")}
        ${Array.from({ length: 20 }, (_, index) => `drizzleEntity({ name: "fine${index}", table: products, expose: ["id"], actions: {} });`).join("\n")}`,
    });
    const { text } = await runAuditCommand({ dir });
    // (30 * 20/27 + 20 + 20 * 1/2) / 70 = 74.6.
    expect(text).toContain("Agent Readiness Score: 49 of 100");
    expect(text).toContain("A critical finding keeps the score at 49 or less. Without it the score would be 74.");
    expect(text).toContain("1. CRITICAL: Leave sensitive columns out of what agents read");
    expect(text).toContain("   - leak4 lets agents read apiKey. (src/entities.ts:10)\n   - 2 more in the --json and --html reports.");
    expect(text).not.toContain("- leak5");
  });

  it("keeps the names in the audited code from controlling the terminal", async () => {
    const dir = await createProject({
      "package.json": JSON.stringify({ name: "shop\u001b[2J" }),
      "src/db/schema.ts": SHOP_SCHEMA,
      "src/entities.ts": `${ENTITY_IMPORTS}
        drizzleEntity({ name: "orders\\u001b]0;owned\\u0007\\u202e", table: orders, expose: ["id"] });`,
    });

    const { text } = await runAuditCommand({ dir });

    expect(text).toContain("Talvy audit: shop [2J");
    expect(text).toContain("orders ]0;owned");
    expect(text).not.toMatch(TERMINAL_CONTROLS);
  });
});

describe("the HTML report", () => {
  it("shows the same facts as the text report without running or loading anything", async () => {
    const dir = await createProject(BARE_SHOP);
    const { report } = await runAuditCommand({
      dir,
      url: "https://shop.example/",
      inspect: async () => createPage(),
      now: () => new Date("2026-12-23T10:00:00Z"),
    });

    const html = formatAuditHtml(report);

    expect(html).toContain("<title>Talvy audit: corner-shop</title>");
    expect(html).toContain(`<span class="score">${report.score}</span> of 100`);
    expect(html).toContain("2026-12-23");
    for (const step of report.steps) {
      expect(html).toContain(step.title);
      expect(html).toContain(`+${step.points} points`);
    }
    expect(html).toContain("about 3,000 tokens");
    expect(html).toContain("default-src 'none'");
    expect(html).not.toMatch(/<script|<link|<img|src=|url\(|@import/i);
  });

  it("escapes everything that comes from the project or from the page", async () => {
    const attack = '"><img src=x onerror=alert(1)>';
    const dir = await createProject({
      "package.json": JSON.stringify({ name: `R&amp;D ${attack}` }),
      "src/db/schema.ts": SHOP_SCHEMA,
      [`src/${attack}.ts`]: `${ENTITY_IMPORTS}
        drizzleEntity({ name: '${attack}', table: products, expose: ["apiKey", '${attack}'] });`,
    });
    const { report } = await runAuditCommand({
      dir,
      url: "https://shop.example/",
      inspect: async () =>
        createPage({
          url: `https://shop.example/${attack}`,
          title: attack,
          webMcpTools: [attack],
          manifest: { name: attack, mcpEndpoint: attack, entities: [{ name: attack, exposedFields: ["password"] }] },
        }),
    });

    const html = formatAuditHtml(report);

    expect(html).not.toContain("<img");
    expect(html).toContain("<h1>Talvy audit: R&amp;amp;D &quot;&gt;&lt;img src=x onerror=alert(1)&gt;</h1>");
  });

  it("draws the eight most expensive lists and puts all of them in the table", async () => {
    const report = await auditEntity("", {
      "src/talvy/entities.ts": `${ENTITY_IMPORTS}
        ${Array.from({ length: 10 }, (_, index) => `drizzleEntity({ name: "list${index}", table: products, expose: ["id"] });`).join("\n")}`,
    });
    const html = formatAuditHtml(report);
    expect(html.match(/class="pair"/g)).toHaveLength(8);
    expect(html.match(/<tr><td>list\d/g)).toHaveLength(10);
  });

  it("explains a capped score", async () => {
    const report = await auditEntity("", {
      "src/talvy/entities.ts": `${ENTITY_IMPORTS}
        drizzleEntity({ name: "leak", table: products, expose: ["id", "apiKey"] });
        for (const name of names) drizzleEntity({ name, table: products, expose: ["id"], actions: {} });
        drizzleEntity({ name: "fine", table: products, expose: ["id"] });`,
    });
    const html = formatAuditHtml(report);
    expect(report.score).toBe(49);
    expect(html).toContain(`Without it the score would be ${report.uncappedScore}.`);
    expect(html).toContain("⚠ Critical");
  });
});

async function runTalvy(argv: readonly string[], cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { stdout: (line) => out.push(line), stderr: (line) => err.push(line), cwd });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("talvy audit on the command line", () => {
  it("audits the current folder by default and writes both reports where it is told", async () => {
    const cwd = await createProject(BARE_SHOP);

    const { code, out, err } = await runTalvy(["audit", "--json", "reports/audit.json", "--html=reports/audit.html"], cwd);

    expect({ code, err }).toEqual({ code: 0, err: "" });
    expect(out).toContain("Talvy audit: corner-shop");
    expect(out).toContain("Agent Readiness Score: 23 of 100");
    expect(out).toContain("1. Define your first entities (+5 points)");
    expect(out).toContain("JSON report: reports/audit.json");
    expect(out).toContain("HTML report: reports/audit.html");
    const json: unknown = JSON.parse(await readFile(join(cwd, "reports/audit.json"), "utf8"));
    expect(json).toMatchObject({ schemaVersion: 2, score: 23, project: { name: "corner-shop" }, page: null });
    expect(JSON.stringify(json)).not.toContain(cwd);
    expect(await readFile(join(cwd, "reports/audit.html"), "utf8")).toContain("corner-shop");
  });

  it("fails below --fail-under and passes at the threshold", async () => {
    const cwd = await createProject(BARE_SHOP);

    const below = await runTalvy(["audit", "--fail-under", "24"], cwd);
    expect(below.code).toBe(1);
    expect(below.err).toBe("The score 23 is below --fail-under 24.");
    expect(below.out).toContain("Agent Readiness Score: 23 of 100");

    expect((await runTalvy(["audit", "--fail-under=23"], cwd)).code).toBe(0);
  });

  it.each<readonly [argv: readonly string[], message: string]>([
    [["--fail-under", "101"], 'Invalid --fail-under value "101": expected a number from 0 to 100.'],
    [["--fail-under", "-1"], 'Invalid --fail-under value "-1": expected a number from 0 to 100.'],
    [["--fail-under=high"], 'Invalid --fail-under value "high": expected a number from 0 to 100.'],
    [["--fail-under="], "Missing value for flag --fail-under."],
    [["--url", "file:///etc/passwd"], 'Invalid page address "file:///etc/passwd": it must start with http:// or https://.'],
    [["--url=shop.example"], 'Invalid page address "shop.example": it must start with http:// or https://.'],
    [["--json"], "Missing value for flag --json."],
    [["--strict"], 'Unknown option for "talvy audit": --strict'],
    [["--dir", "nowhere"], "There is no folder at nowhere."],
    [["--dir", "package.json"], "There is no folder at package.json."],
    [["--dir", "docs"], "No Drizzle tables, Prisma models or Talvy entities were found in docs. Point --dir at the app, for example --dir apps/web."],
  ])("rejects %j", async (argv, message) => {
    const cwd = await createProject({ ...BARE_SHOP, "docs/index.md": "# Corner shop" });
    expect(await runTalvy(["audit", ...argv], cwd)).toEqual({ code: 1, out: "", err: message });
  });

  it("audits only the page when there is a --url and no --dir", () => {
    expect(parseCliArgs(["audit", "--url", "https://shop.example"])).toEqual({
      kind: "audit",
      url: "https://shop.example",
    });
    expect(parseCliArgs(["audit", "--url", "https://shop.example", "--dir", "shop"])).toMatchObject({ dir: "shop" });
    expect(parseCliArgs(["audit"])).toEqual({ kind: "audit" });
  });

  it("is listed in the help", async () => {
    const { out } = await runTalvy(["--help"], tmpdir());
    expect(out).toContain("npx @talvy/cli audit [--format markdown] [--dir <path>] [--url <http(s)://...>] [--json <path>] [--html <path>] [--fail-under <score>]");
    expect((await runTalvy(["audit", "--help"], tmpdir())).out).toBe(out);
  });
});

interface CommandResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runBuiltCommand(argv: readonly string[], cwd: string): Promise<CommandResult> {
  const command = resolve(import.meta.dirname, "../dist/cli.js");
  return new Promise((finish) => {
    const child = execFile(process.execPath, [command, ...argv], { cwd }, (_error, stdout, stderr) => {
      finish({ code: child.exitCode, stdout, stderr });
    });
  });
}

describe("the built command", () => {
  it("audits an app and its live page, writes both reports and fails the build", async () => {
    const cwd = await createProject(BARE_SHOP);
    const server = createServer((req, res) => {
      const isManifest = req.url === "/.well-known/talvy.json";
      res.writeHead(200, { "content-type": isManifest ? "application/json" : "text/html" });
      res.end(
        isManifest
          ? JSON.stringify({
              name: "Corner shop",
              endpoints: {},
              entities: [{ name: "users", exposedFields: ["id", "passwordHash"] }],
            })
          : "<!doctype html><title>Corner shop</title><button>Buy</button>",
      );
    });
    await new Promise<void>((listening) => {
      server.listen(0, "127.0.0.1", listening);
    });

    try {
      const address = server.address();
      const url = `http://127.0.0.1:${address === null || typeof address === "string" ? "" : address.port}/`;
      const { code, stdout, stderr } = await runBuiltCommand(
        ["audit", "--dir", ".", "--url", url, "--json", "audit.json", "--html", "audit.html", "--fail-under", "50"],
        cwd,
      );

      // Exposure 1/3 of 30, isolation 0, context 5/8 of 20 and discovery 1/6 of 20.
      expect({ code, stderr }).toEqual({ code: 1, stderr: "The score 25 is below --fail-under 50.\n" });
      expect(stdout).toContain("1. CRITICAL: Take sensitive fields out of the entities in the public manifest");
      expect(stdout).toContain(`Live page: ${url}`);
      const json: unknown = JSON.parse(await readFile(join(cwd, "audit.json"), "utf8"));
      expect(json).toMatchObject({
        score: 25,
        project: { name: "corner-shop" },
        page: { url, title: "Corner shop", interactiveControls: 1, webMcpTools: [] },
      });
      expect(await readFile(join(cwd, "audit.html"), "utf8")).toContain(url);
    } finally {
      server.close();
      server.closeAllConnections();
    }
  }, 20_000);
});

it("keeps project text literal in Markdown table cells, headings and findings", async () => {
  const report = await audit({ "src/db/schema.ts": SHOP_SCHEMA });
  const name = "column|\u0060value\u0060\r\n<img>\u2028# title\u2029~~text~~ [link](https://example.test)";
  const markdown = formatAuditMarkdown({
    ...report,
    categories: report.categories.map((row) => ({ ...row, title: name })),
    steps: report.steps.map((step) => ({
      ...step, title: name,
      findings: [{ check: step.check, severity: step.severity, location: { file: "path|" + name }, message: name }],
    })),
  });
  expect(markdown).toContain("path&#124;column&#124;&#96;value&#96; ");
  expect(markdown).toContain("&#60;img&#62;");
  expect(markdown).not.toMatch(/[\r\u2028\u2029]|~~|\[link\]|https:\/\/|<img>|column\||\n# title/);
});
