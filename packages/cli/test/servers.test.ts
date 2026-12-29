import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseCliArgs, runCli } from "../src/cli.js";
import { runAuditCommand, runInitCommand, scanProject } from "../src/index.js";

const projects: string[] = [];
afterEach(async () => {
  await Promise.all(projects.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function project(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "talvy-servers-"));
  projects.push(dir);
  for (const [file, text] of Object.entries(files)) {
    await mkdir(dirname(join(dir, file)), { recursive: true });
    await writeFile(join(dir, file), text);
  }
  return dir;
}

const schemas = {
  drizzle: {
    "src/db/schema.ts": `import { sqliteTable, text } from "drizzle-orm/sqlite-core";
      export const tasks = sqliteTable("tasks", {
        id: text("id").primaryKey(), tenantId: text("tenant_id").notNull(), title: text("title"), pin: text("pin"),
      });`,
  },
  prisma: {
    "prisma/schema.prisma": "model Task {\n id String @id\n tenantId String\n title String\n pin String\n}",
  },
};

describe.each(["hono", "express"])("init with %s", (framework) => {
  it.each(["drizzle", "prisma"] as const)("previews and writes closed %s routes", async (orm) => {
    const dir = await project({
      "package.json": JSON.stringify({ name: "tasks", dependencies: { [framework]: "*", react: "*" } }),
      "tsconfig.json": JSON.stringify({ compilerOptions: { module: "NodeNext" } }),
      ...schemas[orm],
    });
    const base = orm === "drizzle" ? "src/talvy" : "talvy";
    const output: string[] = [];
    const args = ["init", "--dir", dir, "--no-skill"];
    const io = { stdout: (line: string) => output.push(line) };
    expect(await runCli([...args, "--dry-run"], io)).toBe(0);
    const preview = output.join("\n");
    expect(preview).toContain(`${base}/routes.ts`);
    expect(preview).toContain("401");
    expect(preview).toContain(framework === "hono" ? 'app.route("/", talvyRoutes)' : "app.use(talvyRoutes)");
    expect(preview).not.toContain("@talvy/next");
    await expect(readdir(join(dir, base))).rejects.toMatchObject({ code: "ENOENT" });

    expect(await runCli(args, io)).toBe(0);
    const read = (file: string) => readFile(join(dir, base, file), "utf8");
    const files = await readdir(join(dir, base));
    for (const file of files) expect(preview).toContain(`${base}/${file}`);
    expect((await Promise.all(files.map(read))).join("\n")).not.toMatch(/@talvy\/(next|react)|from "next/);
    expect(await read("context.ts")).toContain("async () => null");
    expect(await read("register-views.ts")).toContain("defineTalvyCardElement");
    const routes = await read("routes.ts");
    expect(routes).toContain('from "./runtime.js"');
    expect(routes).toContain("createTalvyFetchHandler");
    expect(routes).toContain("createTalvyWellKnownFetchHandler");
    expect(routes).toContain("createTalvyMcpHttpHandler");
    expect(routes).toContain("approvalUrl");
    expect(routes).toContain("405");
    expect(routes).toContain(framework === "hono" ? "c.req.raw" : "getRequestListener");
    const approvals = await read("approvals.ts");
    expect(approvals).toContain("validateOrigin(");
    expect(approvals).toContain("frame-ancestors 'none'");
    expect(approvals).toContain("no-store");
    expect(approvals).toContain('value="approve"');
    expect(approvals).toContain('value="refuse"');
    expect(approvals).toContain("talvyRuntime.confirmAction(");
    expect(approvals).toContain("talvyRuntime.cancelConfirmation(");
  });
});

it("defaults to Next.js in a mixed project and validates explicit server choices", async () => {
  const dir = await project({ "package.json": JSON.stringify({ dependencies: { hono: "*", next: "*" } }) });
  expect((await runInitCommand({ dir, source: true, dryRun: true })).stack.framework).toBe("nextjs");
  const command = parseCliArgs(["init", "--source", "--framework", "express"], dir);
  if (command.kind !== "init") throw new Error("Expected init");
  const plan = await runInitCommand({ ...command, dryRun: true });
  expect(plan.stack.framework).toBe("express");
  expect(plan.nextSteps.join("\n")).toContain("@hono/node-server");
  expect(parseCliArgs(["init", "--framework=next"], dir)).toMatchObject({ framework: "nextjs" });
  expect(() => parseCliArgs(["init", "--framework", "unknown"], dir)).toThrow(/--framework/);
});

it("resolves models, enums and relations across Prisma files and reports the declaring file", async () => {
  const dir = await project({
    "prisma/schema/base.prisma": `datasource db { provider = "postgresql" }
      // model Task { ... } moved to tasks.prisma
      enum State {
        OPEN
        DONE
      }`,
    "prisma/schema/tasks.prisma": `model Task {
      id String @id
      state State
      tenantId String
      tenant Tenant @relation(fields: [tenantId], references: [id])
      pin String
    }`,
    "prisma/schema/tenants.prisma": "model Tenant { id String @id\n tasks Task[] }",
  });
  const { scan, coverage } = scanProject(dir);
  expect(coverage.tables).toEqual({ found: 2, judged: 2 });
  const task = scan.tables.find((table) => table.exportName === "Task");
  expect(task).toMatchObject({ prismaProvider: "postgresql", sourceFile: "prisma/schema/tasks.prisma" });
  expect(task?.columns.find((column) => column.name === "state")?.values).toEqual(["OPEN", "DONE"]);
  expect(task?.relations[0]?.targetTable).toBe("Tenant");
  const { report } = await runAuditCommand({ dir });
  expect(report.steps.find((step) => step.check === "exposure-allowlists")?.findings[0]?.location)
    .toEqual({ file: "prisma/schema/tasks.prisma" });
});

describe.each(["hono", "express"])("audit with %s", (framework) => {
  const app = {
    "package.json": JSON.stringify({ dependencies: { [framework]: "*" } }),
    "src/app.ts": framework === "hono"
      ? 'import { Hono } from "hono"; export const app = new Hono();'
      : 'import { Router } from "express"; export const app = Router();',
  };

  it.each(["drizzle", "prisma"] as const)("judges %s queries in registered handlers independently", async (orm) => {
    const leak = orm === "prisma" ? "prisma.task.findMany()" : "db.select().from(tasks)";
    const scoped = orm === "prisma"
      ? "prisma.task.findMany({ where: { tenantId: ctx.tenantId }, select: { id: true } })"
      : "db.select({ id: tasks.id }).from(tasks).where(eq(tasks.tenantId, ctx.tenantId))";
    const audit = async (query: string) => {
      const dir = await project({
        ...app,
        ...schemas[orm],
        "src/routes.ts": `import { app as router } from "./app";
          import { tasks } from "./db/schema";
          import { list } from "./list";
          router.get("/tasks", list);
          router.post("/tasks", async (ctx) => ${query});
          router.put("/tasks/:id", async () => {});
          router.delete("/tasks/:id", async () => {});
          const unused = () => ${leak};`,
        "src/list.ts": `import { tasks } from "./db/schema";
          export async function list(ctx) { return ${query}; }`,
      });
      const { report } = await runAuditCommand({ dir });
      expect(report.schemaVersion).toBe(2);
      expect(report.project?.framework).toBe(framework === "hono" ? "Hono" : "Express");
      expect(report.coverage.routes).toEqual({ found: 4, judged: 4 });
      return report;
    };
    const leaking = await audit(leak);
    for (const check of ["exposure-routes", "isolation-scope"]) {
      expect(leaking.steps.find((step) => step.check === check)?.findings.map((item) => item.location?.file).sort())
        .toEqual(["src/list.ts", "src/routes.ts"]);
    }
    const clean = await audit(scoped);
    for (const id of ["exposure-routes", "isolation-scope"]) {
      expect(clean.categories.flatMap((category) => category.checks).find((check) => check.id === id))
        .toMatchObject({ passed: 2, total: 2, notJudged: 0 });
    }
    expect(clean.steps.some((step) => /^(exposure|isolation)/.test(step.check))).toBe(false);
  });

  it.each([3, 4])("counts %i readable registrations beside one unknown handler", async (count) => {
    const dir = await project({
      ...app,
      ...schemas.prisma,
      "src/routes.ts": `import { app } from "./app";
        import { serve } from "unavailable";
        app.get("/unknown", serve);
        ${Array.from({ length: count }, (_, n) => `app.get("/${n}", () => null);`).join("\n")}
        cache.get("/unrelated");`,
    });
    const { report } = await runAuditCommand({ dir });
    expect(report.coverage.routes).toEqual({ found: count + 1, judged: count });
    expect(report.score === null).toBe(count < 4);
    expect(report.categories.flatMap((category) => category.checks).find((check) => check.id === "exposure-routes"))
      .toMatchObject({ passed: 0, notJudged: 1 });
  });

  it.each(["drizzle", "prisma"] as const)("distinguishes request input, scoped detail routes and dynamic %s options", async (orm) => {
    const idOnly = orm === "prisma"
      ? 'prisma.task.findFirst({ where: { id: c.req.param("id") }, select: { id: true } })'
      : "db.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, req.params.id))";
    const untrustedOwner = orm === "prisma"
      ? "prisma.task.findMany({ where: { tenantId: req.query.tenantId }, select: { id: true } })"
      : "db.select({ id: tasks.id }).from(tasks).where(eq(tasks.tenantId, req.query.tenantId))";
    const scopedDetail = orm === "prisma"
      ? 'prisma.task.findFirst({ where: { id: c.req.param("id"), tenantId: ctx.tenantId }, select: { id: true } })'
      : "db.select({ id: tasks.id }).from(tasks).where(and(eq(tasks.id, req.params.id), eq(tasks.tenantId, ctx.tenantId)))";
    const dynamic = orm === "prisma"
      ? "prisma.task.findMany(opts)"
      : "db.select(cols).from(tasks).where(filter)";

    const dir = await project({
      ...app,
      ...schemas[orm],
      "src/routes.ts": `import { app } from "./app";
        import { tasks } from "./db/schema";
        app.get("/by-id/:id", async (c, req) => ${idOnly});
        app.get("/untrusted", async (req) => ${untrustedOwner});
        app.get("/scoped/:id", async (c, req, ctx) => ${scopedDetail});
        app.get("/dynamic", async (opts, cols, filter) => ${dynamic});`,
    });
    const { report } = await runAuditCommand({ dir });
    const checks = report.categories.flatMap((category) => category.checks);
    expect(checks.find((check) => check.id === "exposure-routes")).toMatchObject({ passed: 3, total: 4, notJudged: 1 });
    expect(checks.find((check) => check.id === "isolation-scope")).toMatchObject({ passed: 1, total: 4, notJudged: 1 });
    expect(report.steps.find((step) => step.check === "isolation-scope")?.findings.map((item) => item.message)).toEqual([
      expect.stringContaining("/by-id/:id"),
      expect.stringContaining("/untrusted"),
    ]);
    expect(report.notes.filter((item) => item.check === "isolation-scope").map((item) => item.message)).toEqual([
      expect.stringContaining("/dynamic"),
    ]);
    expect(report.score).toBeNull();
  });

  it("audits routes generated by talvy init without unread handlers", async () => {
    const dir = await project({
      "package.json": JSON.stringify({ name: "tasks", dependencies: { [framework]: "*" } }),
      ...schemas.prisma,
    });
    await runInitCommand({ dir, skill: false });
    const { report } = await runAuditCommand({ dir });
    expect(report.project?.framework).toBe(framework === "hono" ? "Hono" : "Express");
    expect(report.coverage.routes.found).toBeGreaterThanOrEqual(4);
    expect(report.coverage.routes.judged).toBe(report.coverage.routes.found);
    expect(report.score).not.toBeNull();
  });
});

it("blocks the total score when a split Prisma schema file is skipped", async () => {
  const dir = await project({
    "prisma/schema/tasks.prisma": "model Task {\n id String @id\n tenantId String\n title String\n}",
    "prisma/schema/huge.prisma": `// ${"x".repeat(5_000_005)}\nmodel Secret { id String @id }`,
  });
  const { report } = await runAuditCommand({ dir });
  expect(report.score).toBeNull();
  expect(report.coverage.gaps).toContainEqual(
    expect.objectContaining({ area: "tables", blocksTotal: true, message: expect.stringContaining("prisma/schema/huge.prisma") }),
  );
});

it.each([
  ["express", 'app.route("/tasks").get(list).post(list)', 2],
  ["hono", 'app.on("GET", "/tasks", list)', 1],
] as const)("follows %s route handlers when the path is outside the first argument", async (framework, route, count) => {
  const dir = await project({
    "package.json": JSON.stringify({ dependencies: { [framework]: "*" } }),
    ...schemas.prisma,
    "src/app.ts": `${framework === "hono"
      ? 'import { Hono } from "hono"; const app = new Hono();'
      : 'import express from "express"; const app = express();'}
      const list = () => prisma.task.findMany();
      ${route};`,
  });
  const { report } = await runAuditCommand({ dir });
  expect(report.coverage.routes).toEqual({ found: count, judged: count });
  expect(report.steps.find((step) => step.check === "isolation-scope")?.findings[0]?.message).toContain("/tasks");
});

it("does not count an unsigned Express cookie as a trusted tenant scope", async () => {
  const dir = await project({
    ...schemas.prisma,
    "src/app.ts": `import express from "express";
      const app = express();
      app.get("/tasks", (req) => prisma.task.findMany({ where: { tenantId: req.cookies.tenantId } }));`,
  });
  const { report } = await runAuditCommand({ dir });
  expect(report.steps.find((step) => step.check === "isolation-scope")?.findings[0]?.message).toContain("/tasks");
});

it("documents the audit formats and route coverage requirement", async () => {
  const guide = await readFile(new URL("../../../docs/audit-in-ci.md", import.meta.url), "utf8");
  const formats = guide.match(/--format <([^>]+)>/)?.[1]?.split("\\|");
  expect(formats).toBeDefined();
  for (const format of formats ?? []) {
    expect(parseCliArgs(["audit", "--format", format], process.cwd()).kind).toBe("audit");
  }
  expect(guide).not.toContain("score < score");
  for (const file of ["README.md", "docs/audit-in-ci.md", "docs/launch-notes.md"]) {
    const text = await readFile(new URL("../../../" + file, import.meta.url), "utf8");
    expect(text).toMatch(/80%[^.\n]*routes/);
  }
});

it("explains MCP card delivery without initialization and computed SQL inputs", async () => {
  for (const file of ["README.md", "skills/talvy/SKILL.md", "skills/talvy/references/mcp-webmcp.md"]) {
    const text = await readFile(new URL("../../../" + file, import.meta.url), "utf8");
    expect(text).toMatch(/unknown capabilities|capabilities are unknown/i);
    expect(text).not.toContain("Fields left out never reach the SQL");
  }
});
