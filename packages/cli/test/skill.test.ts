import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { PGlite } from "@electric-sql/pglite";
import { createMemorySessionStore, createTalvyRuntime, type ComputedFieldConfig } from "@talvy/core";
import { createDrizzlePgEntity } from "@talvy/drizzle/pg";
import { pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import { afterEach, describe, expect, it } from "vitest";
import {
  SKILL_TARGET_PRESETS,
  listSkillFiles,
  runSkillInstallCommand,
  runSkillPrintCommand,
} from "../src/index.js";
import {
  SCRIPT_WITHOUT_AWAIT,
  findMissingExports,
  readDocumentedExports,
  readLinks,
  repoRoot,
} from "./documented-exports.js";

const execFileAsync = promisify(execFile);
const testDir = dirname(fileURLToPath(import.meta.url));
const canonicalSkillDir = resolve(repoRoot, "skills/talvy");
const canonicalSkillPath = join(canonicalSkillDir, "SKILL.md");
const cliBinPath = resolve(testDir, "../dist/cli.js");

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "talvy-skill-test-"));
  tempDirs.push(dir);
  return dir;
}

/** Content of every file below a folder, keyed by its path inside that folder. */
async function readTree(root: string): Promise<Record<string, string>> {
  const tree: Record<string, string> = {};
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || entry.name.startsWith(".")) continue;
    const file = join(entry.parentPath, entry.name);
    tree[relative(root, file)] = await readFile(file, "utf8");
  }
  return tree;
}

describe("@talvy/cli skill commands", () => {
  it("prints SKILL.md by default and any reference by name, also via dist/cli.js from outside the repo", async () => {
    const canonical = await readTree(canonicalSkillDir);
    const files = await listSkillFiles();
    expect([...files].sort()).toEqual(Object.keys(canonical).sort());
    expect(files[0]).toBe("SKILL.md");
    expect(await runSkillPrintCommand()).toBe(canonical["SKILL.md"]);
    for (const file of files) {
      expect(await runSkillPrintCommand(file)).toBe(canonical[file]);
    }

    const externalDir = await makeTempDir();
    const print = (...args: readonly string[]) =>
      execFileAsync(process.execPath, [cliBinPath, "skill", "print", ...args], { cwd: externalDir });

    // stdout holds nothing but the file, and stderr says how to open the files that SKILL.md links to.
    const main = await print();
    expect(main.stdout).toBe(canonical["SKILL.md"]);
    for (const file of files.slice(1)) {
      expect(main.stderr).toContain(file);
    }

    const reference = await print("references/nextjs.md");
    expect(reference.stdout).toBe(canonical["references/nextjs.md"]);
    expect(reference.stderr).toBe("");

    await expect(print("references/missing.md")).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("references/nextjs.md"),
    });
  });

  it("refuses to print anything that isn't a skill file", async () => {
    for (const file of ["", "references", "../../package.json", "references/../SKILL.md", canonicalSkillPath]) {
      await expect(runSkillPrintCommand(file)).rejects.toThrow(/Unknown skill file/);
    }
  });

  it("bundles every file of skills/talvy, so dist/cli.js installs the same tree outside the repo", async () => {
    const externalDir = await makeTempDir();
    await execFileAsync(process.execPath, [cliBinPath, "skill", "install", "--target", "claude"], {
      cwd: externalDir,
    });
    expect(await readTree(join(externalDir, SKILL_TARGET_PRESETS.claude))).toEqual(
      await readTree(canonicalSkillDir),
    );
  });

  it("installs skill files to all named presets and custom paths, respects --dry-run, skips existing without --yes, and overwrites with --yes", async () => {
    const workspace = await makeTempDir();
    const canonical = await readTree(canonicalSkillDir);
    const fileCount = Object.keys(canonical).length;

    const dry = await runSkillInstallCommand({
      dir: workspace,
      target: "claude",
      dryRun: true,
    });
    expect(dry.written).toBe(false);
    expect(dry.plannedFiles).toHaveLength(fileCount);
    expect(await readdir(workspace)).toEqual([]);

    for (const [preset, relPath] of Object.entries(SKILL_TARGET_PRESETS)) {
      const installed = await runSkillInstallCommand({
        dir: workspace,
        target: preset,
      });
      expect(installed.written).toBe(true);
      expect(installed.writtenFiles).toHaveLength(fileCount);
      expect(installed.skippedExisting).toEqual([]);
      expect(await readTree(join(workspace, relPath))).toEqual(canonical);
    }

    const customDir = join(workspace, "custom-agent/skills/talvy");
    const custom = await runSkillInstallCommand({
      dir: workspace,
      target: "custom-agent/skills/talvy",
    });
    expect(custom.writtenFiles).toHaveLength(fileCount);
    const customSkillFile = join(customDir, "SKILL.md");
    await writeFile(customSkillFile, "# custom user edits\n", "utf8");

    const second = await runSkillInstallCommand({
      dir: workspace,
      target: "custom-agent/skills/talvy",
      yes: false,
    });
    expect(second.skippedExisting).toContain(customSkillFile);
    expect(await readFile(customSkillFile, "utf8")).toBe("# custom user edits\n");

    const third = await runSkillInstallCommand({
      dir: workspace,
      target: "custom-agent/skills/talvy",
      yes: true,
    });
    expect(third.skippedExisting).toEqual([]);
    expect(third.leftoverFiles).toEqual([]);
    expect(await readTree(customDir)).toEqual(canonical);
  });

  it("names references of an older version after an install, but never deletes them", async () => {
    const workspace = await makeTempDir();
    const targetDir = join(workspace, SKILL_TARGET_PRESETS.claude);
    const oldReference = join(targetDir, "references/patterns.md");
    await mkdir(dirname(oldReference), { recursive: true });
    await writeFile(oldReference, "# Older version\n", "utf8");
    // Files next to SKILL.md aren't reported, because a custom target can be any folder.
    await writeFile(join(targetDir, "notes.md"), "# Unrelated\n", "utf8");

    const result = await runSkillInstallCommand({ dir: workspace, target: "claude", yes: true });
    expect(result.leftoverFiles).toEqual([oldReference]);
    expect(await readFile(oldReference, "utf8")).toBe("# Older version\n");

    const { stdout } = await execFileAsync(
      process.execPath,
      [cliBinPath, "skill", "install", "--target", "claude", "--yes"],
      { cwd: workspace },
    );
    expect(stdout).toMatch(/1 file\(s\) that this version doesn't have.*\n.*patterns\.md\n$/);
  });

  it("rejects unsafe target paths (null bytes, parent traversal, empty strings)", async () => {
    const workspace = await makeTempDir();

    await expect(
      runSkillInstallCommand({ dir: workspace, target: "" }),
    ).rejects.toThrow(/cannot be empty/i);

    await expect(
      runSkillInstallCommand({ dir: workspace, target: "bad\0path" }),
    ).rejects.toThrow(/null bytes/i);

    await expect(
      runSkillInstallCommand({ dir: workspace, target: "../escape/skills" }),
    ).rejects.toThrow(/traversal/i);
  });

  it("rejects dangling symlinks and symlinked parent directories even when --yes is passed", async () => {
    const workspace = await makeTempDir();
    const outsideDir = await makeTempDir();

    // Case 1: dangling symlink at destination SKILL.md
    const targetA = join(workspace, "target-a");
    await mkdir(targetA, { recursive: true });
    const outsideFile = join(outsideDir, "pwned-skill.md");
    await symlink(outsideFile, join(targetA, "SKILL.md"));

    await expect(
      runSkillInstallCommand({ dir: workspace, target: "target-a", yes: true }),
    ).rejects.toThrow(/symlink/i);
    expect(existsSync(outsideFile)).toBe(false);

    // Case 2: symlinked parent directory references -> outsideDir
    const targetB = join(workspace, "target-b");
    await mkdir(targetB, { recursive: true });
    await symlink(outsideDir, join(targetB, "references"));

    await expect(
      runSkillInstallCommand({ dir: workspace, target: "target-b", yes: true }),
    ).rejects.toThrow(/symlink/i);
    expect(await readdir(outsideDir)).toEqual([]);
  });
});

describe("skills/talvy content", () => {
  it("filters by date with the helper from databases.md", async () => {
    const guide = await readFile(join(canonicalSkillDir, "references/databases.md"), "utf8");
    const dir = await makeTempDir();
    await symlink(resolve(testDir, "../node_modules"), join(dir, "node_modules"), "dir");
    await writeFile(join(dir, "day.ts"), /```ts\n(\/\/ src\/talvy\/day\.ts\n[\s\S]*?)```/.exec(guide)?.[1] ?? "");
    const { dayOf } = (await import(join(dir, "day.ts"))) as {
      dayOf: (column: string) => ComputedFieldConfig;
    };

    const client = new PGlite();
    await client.exec(`create table notes (id text primary key, created_at timestamptz not null);
      insert into notes values ('before', '2026-12-23T23:59:59Z'), ('first', '2026-12-24T00:00:00Z'),
        ('last', '2026-12-25T23:59:59Z'), ('after', '2026-12-26T00:00:00Z')`);
    const notes = pgTable("notes", { id: text("id").primaryKey(), createdAt: timestamp("created_at", { withTimezone: true }).notNull() });
    const runtime = createTalvyRuntime({
      entities: [
        createDrizzlePgEntity({
          name: "notes",
          db: drizzle(client),
          table: notes,
          expose: ["id"],
          computed: { createdDay: dayOf("createdAt") },
          filters: { createdDay: ["gte", "lte"] },
        }),
      ],
      store: createMemorySessionStore(),
    });
    const ctx = { tenantId: "t", userId: "u", sessionId: "s", roles: [] };
    const { card } = await runtime.query(ctx, "notes", { createdDay_gte: 20261224, createdDay_lte: 20261225, orderBy: "createdDay:asc" });

    expect(card.rows).toMatchObject([
      { id: "first", createdDay: 20261224 },
      { id: "last", createdDay: 20261225 },
    ]);
    await expect(runtime.query(ctx, "notes", { createdDay_gte: 7 })).rejects.toThrow("Write days as 20261224");
    await client.close();
  });

  it("gives out and checks the tokens from mcp-webmcp.md", async () => {
    const guide = await readFile(join(canonicalSkillDir, "references/mcp-webmcp.md"), "utf8");
    const code = /```ts\n(\/\/ src\/lib\/mcp-tokens\.ts\n[\s\S]*?)```/.exec(guide)?.[1] ?? "";
    const dir = await makeTempDir();
    await symlink(resolve(testDir, "../node_modules"), join(dir, "node_modules"), "dir");
    await writeFile(join(dir, "mcp-tokens.ts"), code.replace("@/db/schema", "./app.ts").replace("@/db", "./app.ts"));
    await writeFile(
      join(dir, "app.ts"),
      `import { PGlite } from "@electric-sql/pglite";
import { pgTable, text } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
export const client = new PGlite();
export const db = drizzle(client);
export const members = pgTable("members", { orgId: text("org_id").notNull(), userId: text("user_id").notNull(), role: text("role").notNull() });`,
    );
    const { client } = (await import(join(dir, "app.ts"))) as { client: PGlite };
    const { createMcpToken, findMcpToken, deleteMcpToken } = (await import(join(dir, "mcp-tokens.ts"))) as {
      createMcpToken: (owner: object) => Promise<string>;
      findMcpToken: (token: string) => Promise<object | null>;
      deleteMcpToken: (owner: object, id: string) => Promise<void>;
    };
    await client.exec(`create table members (org_id text not null, user_id text not null, role text not null);
      create table mcp_tokens (id text primary key, session_id text not null, hash text not null unique, org_id text not null, user_id text not null, expires_at timestamptz not null);
      insert into members values ('org_a', 'ana', 'admin'), ('org_b', 'ana', 'viewer'), ('org_a', 'bob', 'viewer')`);
    const ana = { orgId: "org_a", userId: "ana", sessionId: "login-1" };
    const token = await createMcpToken(ana);
    const { rows } = await client.query<{ id: string; hash: string }>("select id, hash from mcp_tokens");

    expect(await findMcpToken(token)).toEqual({ ...ana, role: "admin" });
    expect(await findMcpToken(rows[0]!.hash)).toBeNull();

    await deleteMcpToken({ orgId: "org_a", userId: "bob" }, rows[0]!.id);
    expect(await findMcpToken(token)).not.toBeNull();

    await client.exec("update members set role = 'viewer' where org_id = 'org_a'");
    expect(await findMcpToken(token)).toEqual({ ...ana, role: "viewer" });
    await client.exec("update mcp_tokens set expires_at = now() - interval '1 second'");
    expect(await findMcpToken(token)).toBeNull();
    await client.exec("update mcp_tokens set expires_at = now() + interval '1 day'; delete from members where user_id = 'ana' and org_id = 'org_a'");
    expect(await findMcpToken(token)).toBeNull();

    await client.exec("insert into members values ('org_a', 'ana', 'admin')");
    await deleteMcpToken(ana, rows[0]!.id);
    expect(await findMcpToken(token)).toBeNull();
    await client.close();
  });

  it("has frontmatter that agents can load", async () => {
    const skill = await readFile(canonicalSkillPath, "utf8");
    const description = /^---\nname: talvy\ndescription: (.+)\n---\n/.exec(skill)?.[1] ?? "";
    expect(description).not.toBe("");
    expect(description.length).toBeLessThanOrEqual(1024);
    // ": " and " #" would end the unquoted YAML value, and skill loaders reject angle brackets.
    expect(description).not.toMatch(/: | #|[<>]/);
  });

  it("has no broken links, and SKILL.md links to every reference", async () => {
    const tree = await readTree(canonicalSkillDir);
    const links = readLinks(tree);
    expect(links.filter((link) => link.isBroken)).toEqual([]);
    expect([...new Set(links.filter((link) => link.from === "SKILL.md").map((link) => link.target))].sort()).toEqual(
      Object.keys(tree).filter((file) => file !== "SKILL.md").sort(),
    );
  });

  it("type-checks the discovery examples against the built packages", async () => {
    const dir = await makeTempDir();
    await symlink(resolve(testDir, "../node_modules"), join(dir, "node_modules"), "dir");
    await mkdir(join(dir, "talvy"));
    await writeFile(join(dir, "talvy/runtime.ts"),
      'import type { TalvyContext, TalvyRuntime } from "@talvy/core"; export declare const talvyRuntime: TalvyRuntime<TalvyContext>;');
    await writeFile(join(dir, "talvy/context.ts"),
      'import type { TalvyContext } from "@talvy/core"; export declare function getTalvyContext(req: Request): Promise<TalvyContext | null>;');
    const guide = await readFile(join(repoRoot, "docs/zero-context-discovery.md"), "utf8");
    const snippets = [...guide.matchAll(/```ts\n([\s\S]*?)```/g)];
    expect(snippets).toHaveLength(4);
    for (const [index, match] of snippets.entries()) {
      await writeFile(join(dir, `example-${index}.ts`), match[1] ?? "");
    }
    await writeFile(join(dir, "tsconfig.json"), JSON.stringify({
      extends: join(repoRoot, "tsconfig.base.json"),
      compilerOptions: { paths: { "@/*": ["./*"] } },
    }));
    const tsc = resolve(testDir, "../node_modules/typescript/bin/tsc");
    await execFileAsync(process.execPath, [tsc, "--noEmit"], { cwd: dir });
  }, 30_000);

  it("names only packages, entry points and exports that exist", async () => {
    const text = Object.values(await readTree(canonicalSkillDir)).join("\n");
    // An unscoped "npx talvy" would download somebody else's package.
    expect(text).not.toMatch(/\bnpx talvy\b/);
    expect(text).not.toMatch(SCRIPT_WITHOUT_AWAIT);

    const documented = readDocumentedExports(text);
    expect(documented.get("@talvy/ai-sdk")).toContain("talvyToAiTools");
    expect(findMissingExports(documented)).toEqual([]);
  });
});
