import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { classifyTables, introspectDrizzleSource, introspectPrismaSource, runAuditCommand } from "../src/index.js";

const folders: string[] = [];

afterEach(async () => {
  await Promise.all(folders.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const pg = (body: string): string =>
  `import { bigint, integer, jsonb, pgTable, text, timestamp, varchar } from "drizzle-orm/pg-core";\n${body}`;

describe("columns that sign someone in", () => {
  it("leaves out the session table of connect-pg-simple", () => {
    const [sessions] = classifyTables(
      introspectDrizzleSource("schema.ts", pg(`
        export const sessions = pgTable("sessions", {
          sid: varchar("sid").primaryKey(),
          sess: jsonb("sess").notNull(),
          expire: timestamp("expire").notNull(),
        });
      `)),
    );
    expect(sessions).toMatchObject({ exposed: [], notQueryable: "it holds codes that sign people in" });
  });

  it("leaves out the session table of Lucia 2", () => {
    const [sessions] = classifyTables(
      introspectDrizzleSource("schema.ts", pg(`
        export const userSession = pgTable("user_session", {
          id: varchar("id").primaryKey(),
          userId: varchar("user_id").notNull(),
          activeExpires: bigint("active_expires", { mode: "number" }).notNull(),
          idleExpires: bigint("idle_expires", { mode: "number" }).notNull(),
        });
      `)),
    );
    expect(sessions).toMatchObject({ exposed: [], notQueryable: "it holds codes that sign people in" });
  });

  it("leaves out one-time codes on otherwise readable rows", () => {
    const [users] = classifyTables(
      introspectDrizzleSource("schema.ts", pg(`
        export const members = pgTable("members", {
          id: text("id").primaryKey(),
          orgId: text("org_id").notNull(),
          name: text("name").notNull(),
          resetCode: text("reset_code"),
          verificationCode: text("verification_code"),
          otp: text("otp"),
          recoveryCodes: text("recovery_codes"),
        });
      `)),
    );
    expect(users?.exposed).toEqual(["id", "name"]);
  });

  it("reads @map(name: ...) of Prisma", () => {
    const [table] = classifyTables(
      introspectPrismaSource("schema.prisma", `
        model Member {
          id     Int    @id
          tid    String @map(name: "tenant_id")
          digest String @map(name: "password_hash")
          title  String
        }
      `),
    );
    expect(table?.exposed).toEqual(["id", "title"]);
    expect(table?.owners).toHaveLength(1);
  });
});

describe("audit of an entity that everyone can read", () => {
  it.each(["teamId", "organisationId", "companyId", "accountId", "orgId"])("says something about %s", async (owner) => {
    const dir = await mkdtemp(join(tmpdir(), "talvy-redteam-g-"));
    folders.push(dir);
    const files = {
      "db/schema.ts": pg(`export const invoices = pgTable("invoices", {
        id: integer("id").primaryKey(), ${owner}: text("${owner}").notNull(), title: text("title").notNull(),
      });`),
      "talvy/entities.ts": `
        import { createDrizzlePgEntity } from "@talvy/drizzle/pg";
        import { invoices } from "../db/schema";
        export const invoicesEntity = createDrizzlePgEntity({ name: "invoices", table: invoices, expose: ["id", "title"] });
      `,
    };
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(dir, path)), { recursive: true });
      await writeFile(join(dir, path), content, "utf8");
    }
    const { report } = await runAuditCommand({ cwd: dir });
    const messages = [...report.steps.flatMap((step) => step.findings), ...report.notes].map((finding) => finding.message);
    expect(messages.filter((message) => message.includes("scope")).join("\n")).toContain("invoices");
  });
});
