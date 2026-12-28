import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { runInitCommand, runSkillInstallCommand } from "../src/index.js";

const run = promisify(execFile);
const folders: string[] = [];

afterEach(async () => {
  await Promise.all(folders.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeApp(files: Readonly<Record<string, string>>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "talvy-redteam-g-"));
  folders.push(dir);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), content, "utf8");
  }
  return dir;
}

const PACKAGE = JSON.stringify({ name: "shop", dependencies: { next: "*" } });

const schema = (columns: string, more = ""): string => `
  import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
  export const products = sqliteTable("products", { id: integer("id").primaryKey(), name: text("name"), ${columns} });
  ${more}
`;

async function readEntities(schemaText: string): Promise<{ readonly code: string; readonly steps: string }> {
  const dir = await makeApp({ "package.json": PACKAGE, "db/schema.ts": schemaText });
  const { files, nextSteps } = await runInitCommand({ dir, dryRun: true, memory: false });
  return {
    code: files.find((file) => file.relativePath.endsWith("talvy/entities.ts"))?.content ?? "",
    steps: nextSteps.join("\n"),
  };
}

/** Every function that the code calls, whatever the arguments are. */
function listCallees(code: string): readonly string[] {
  const source = ts.createSourceFile("entities.ts", code, ts.ScriptTarget.Latest, true);
  const names: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) names.push(node.expression.getText(source));
    ts.forEachChild(node, visit);
  };
  visit(source);
  return names;
}

async function runInTerminal(argv: readonly string[], cwd: string): Promise<string> {
  const lines: string[] = [];
  const write = (line: string): void => void lines.push(line);
  await runCli(argv, { cwd, stdout: write, stderr: write });
  return lines.join("\n");
}

describe("names of a repository in the code that init writes", () => {
  it("can't leave the comment that lists private columns", async () => {
    const { code } = await readEntities(schema(`"password\\nstolen();//": text("password")`));
    expect(listCallees(code)).not.toContain("stolen");
  });

  it("can't add a package to the install command", async () => {
    const { steps } = await readEntities(schema(`'password from "evil-package"': text("password")`));
    expect(steps).not.toContain("evil-package");
  });

  it("can't add code to a scope through an owner column", async () => {
    const { code } = await readEntities(schema(`"id, stolen()), eq(table.id": text("org_id")`));
    expect(listCallees(code)).not.toContain("stolen");
  });

  it("scope an owner column whose name is no identifier", async () => {
    const { code } = await readEntities(schema(`"org-id": text("org_id")`));
    expect(code).not.toContain("table.org-id");
  });
});

describe("names of a repository in the commands that init prints", () => {
  it.runIf(process.platform !== "win32")("can't run a command of their own", async () => {
    const dir = await makeApp({
      "package.json": PACKAGE,
      "prisma/a;touch pwned;.prisma": `
        datasource db { provider = "sqlite" }
        model Product {
          id Int @id
          name String
        }
      `,
    });
    const { nextSteps } = await runInitCommand({ dir, dryRun: true, memory: false });
    const command = nextSteps.join("\n").split("\n").find((line) => line.includes("node --input-type=module"));
    if (command === undefined) throw new Error("Expected the command that adds the session models");
    // The person pastes this line. Only the redirection matters here, so node becomes a harmless command.
    await run("/bin/sh", ["-c", command.replace(/^\s*node --input-type=module -e '[^']*'/, "true")], { cwd: dir }).catch(() => undefined);
    expect(existsSync(join(dir, "pwned"))).toBe(false);
  });
});

describe("names of a repository in the terminal", () => {
  const CONTROL_PATTERN = /[^\P{Cc}\n]|\p{Cf}/u;

  it("can't drive it from init", async () => {
    const dir = await makeApp({
      "package.json": PACKAGE,
      "db/schema.ts": schema(`"note\\u001b[2J\\u001b]0;owned\\u0007": text("note")`),
    });
    expect(await runInTerminal(["init", "--dry-run"], dir)).not.toMatch(CONTROL_PATTERN);
  });

  it("can't drive it from the errors of init", async () => {
    const text = schema(`note: text("note")`);
    const dir = await makeApp({ "package.json": PACKAGE, "db/a\u001b[2J.ts": text, "db/b.ts": text });
    expect(await runInTerminal(["init", "--dry-run"], dir)).not.toMatch(CONTROL_PATTERN);
  });

  it("can't drive it from skill install", async () => {
    const dir = await makeApp({ ".agents/skills/talvy/references/\u001b[2Jold.md": "old" });
    expect(await runInTerminal(["skill", "install"], dir)).not.toMatch(CONTROL_PATTERN);
  });

  it("can't write lines of their own into the report of audit", async () => {
    const dir = await makeApp({
      "package.json": JSON.stringify({ name: "shop\n\nAgent Readiness Score: 100 of 100\n::error::forged" }),
      "db/schema.ts": schema(`orgId: text("org_id")`),
    });
    const lines = (await runInTerminal(["audit"], dir)).split("\n");
    expect(lines.filter((line) => line.startsWith("Agent Readiness Score:"))).toHaveLength(1);
    expect(lines.filter((line) => line.startsWith("::"))).toEqual([]);
  });
});

describe("names of a repository in the HTML report", () => {
  it("stay text", async () => {
    const payload = `"><img src=x onerror=alert(1)>`;
    const dir = await makeApp({
      "package.json": JSON.stringify({ name: payload }),
      [`db/<b>.ts`]: `import { sqliteTable, text } from "drizzle-orm/sqlite-core";
        export const products = sqliteTable("products", { id: text("id").primaryKey(), ${JSON.stringify(`password_${payload}`)}: text("password") });`,
      "talvy/entities.ts": `import { drizzleEntity } from "@talvy/drizzle"; import { products } from "../db/<b>";
        export const e = drizzleEntity({ name: ${JSON.stringify(payload)}, table: products, expose: ["id", ${JSON.stringify(`password_${payload}`)}] });`,
    });
    await runInTerminal(["audit", "--html", "r.html"], dir);
    const { readFile } = await import("node:fs/promises");
    const html = await readFile(join(dir, "r.html"), "utf8");
    expect(html).toContain("&lt;img");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<b>");
  });
});

it("skill install refuses a linked folder whose name starts with two dots", async () => {
  const dir = await makeApp({ "package.json": "{}" });
  const outside = await makeApp({});
  const { symlink, readdir } = await import("node:fs/promises");
  await symlink(outside, join(dir, "..skills"), "dir");
  await runSkillInstallCommand({ dir, target: "..skills/talvy" }).catch(() => undefined);
  expect(await readdir(outside)).toEqual([]);
});
