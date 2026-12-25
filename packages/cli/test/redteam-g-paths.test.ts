import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runAuditCommand, runInitCommand } from "../src/index.js";

const folders: string[] = [];

afterEach(async () => {
  await Promise.all(folders.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeFolder(files: Readonly<Record<string, string>> = {}): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "talvy-redteam-g-")));
  folders.push(dir);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), content, "utf8");
  }
  return dir;
}

const APP = {
  "package.json": JSON.stringify({ name: "shop", dependencies: { next: "*" } }),
  "app/page.tsx": "export default function Page() { return null; }",
  "db/schema.ts": `
    import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
    export const products = sqliteTable("products", { id: integer("id").primaryKey(), name: text("name") });
  `,
};

describe("a repository with symlinks", () => {
  it("can't make init create a file outside of it through a dangling link", async () => {
    const outside = await makeFolder();
    const dir = await makeFolder(APP);
    await mkdir(join(dir, "talvy"));
    await symlink(join(outside, "startup.ts"), join(dir, "talvy/context.ts"));

    await runInitCommand({ dir }).catch(() => undefined);
    expect(existsSync(join(outside, "startup.ts"))).toBe(false);
  });

  it("can't make init write into a folder outside of it", async () => {
    const outside = await makeFolder();
    const dir = await makeFolder(APP);
    await symlink(outside, join(dir, "talvy"), "dir");

    await runInitCommand({ dir }).catch(() => undefined);
    expect(await readdir(outside)).toEqual([]);
  });

  it("can't make init --yes replace a file outside of it", async () => {
    const outside = await makeFolder({ "notes.txt": "keep me" });
    const dir = await makeFolder(APP);
    await mkdir(join(dir, "talvy"));
    await symlink(join(outside, "notes.txt"), join(dir, "talvy/context.ts"));

    await runInitCommand({ dir, yes: true }).catch(() => undefined);
    expect(await readFile(join(outside, "notes.txt"), "utf8")).toBe("keep me");
  });

  it("can't make the reports of audit replace files outside of it", async () => {
    const outside = await makeFolder({ "a.txt": "keep me", "b.txt": "keep me" });
    const dir = await makeFolder(APP);
    await symlink(join(outside, "a.txt"), join(dir, "audit.html"));
    await symlink(join(outside, "b.txt"), join(dir, "audit.json"));

    await runAuditCommand({ cwd: dir, htmlPath: "audit.html", jsonPath: "audit.json" }).catch(() => undefined);
    expect(await readFile(join(outside, "a.txt"), "utf8")).toBe("keep me");
    expect(await readFile(join(outside, "b.txt"), "utf8")).toBe("keep me");
  });

  it("can't make init or audit read files outside of it", async () => {
    const outside = await makeFolder({ "schema.ts": APP["db/schema.ts"].replaceAll("products", "stolen") });
    const dir = await makeFolder(APP);
    await symlink(outside, join(dir, "linked"), "dir");
    await symlink(join(outside, "schema.ts"), join(dir, "db/linked.ts"));
    const { tables } = await runInitCommand({ dir, dryRun: true });
    expect(tables.map((table) => table.exportName)).toEqual(["products"]);
  });
});
