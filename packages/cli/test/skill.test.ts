import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import {
  SKILL_TARGET_PRESETS,
  listSkillFiles,
  runSkillInstallCommand,
  runSkillPrintCommand,
} from "../src/index.js";

const execFileAsync = promisify(execFile);
const testDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(testDir, "../../..");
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
    const withoutCode = (markdown: string) => markdown.replace(/^```[\s\S]*?^```/gm, "");
    const anchorsOf = (markdown: string) =>
      [...withoutCode(markdown).matchAll(/^#+ (.+)$/gm)].map(([, title = ""]) =>
        title.toLowerCase().replace(/[^\w\s-]/g, "").replace(/\s/g, "-"),
      );

    const broken: string[] = [];
    const linkedFromMain = new Set<string>();
    for (const [file, markdown] of Object.entries(tree)) {
      for (const [link, path = "", anchor] of withoutCode(markdown).matchAll(
        /\]\((?!https?:)([^)#]*)(?:#([^)]*))?\)/g,
      )) {
        const target = path === "" ? file : join(dirname(file), path);
        const content = tree[target];
        if (content === undefined || (anchor !== undefined && !anchorsOf(content).includes(anchor))) {
          broken.push(`${file}: ${link}`);
        }
        if (file === "SKILL.md") linkedFromMain.add(target);
      }
    }
    expect(broken).toEqual([]);
    expect([...linkedFromMain].sort()).toEqual(
      Object.keys(tree).filter((file) => file !== "SKILL.md").sort(),
    );
  });

  it("names only packages, entry points and exports that exist", async () => {
    const text = Object.values(await readTree(canonicalSkillDir)).join("\n");
    // An unscoped "npx talvy" would download somebody else's package.
    expect(text).not.toMatch(/\bnpx talvy\b/);

    const namesByEntry = new Map<string, Set<string>>();
    const add = (entry: string, name: string) => {
      namesByEntry.set(entry, (namesByEntry.get(entry) ?? new Set()).add(name));
    };
    for (const [, names = "", entry = ""] of text.matchAll(
      /import (?:type )?\{([^}]*)\} from "(@talvy\/[^"]+)"/g,
    )) {
      for (const name of names.split(",")) {
        const exported = name.trim().replace(/^type /, "").split(" as ")[0];
        if (exported) add(entry, exported);
      }
    }
    for (const [, name = "", entry = ""] of text.matchAll(/`(\w+)` from `(@talvy\/[^`]+)`/g)) {
      add(entry, name);
    }
    expect(namesByEntry.get("@talvy/ai-sdk")).toContain("talvyToAiTools");

    const typesFiles = new Map([...namesByEntry.keys()].map((entry) => [entry, resolveTypesFile(entry)]));
    const program = ts.createProgram([...typesFiles.values()], {
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      skipLibCheck: true,
    });
    const checker = program.getTypeChecker();
    const missing: string[] = [];
    for (const [entry, names] of namesByEntry) {
      const source = program.getSourceFile(typesFiles.get(entry) ?? "");
      const module = source === undefined ? undefined : checker.getSymbolAtLocation(source);
      const exported = module === undefined ? [] : checker.getExportsOfModule(module).map(({ name }) => name);
      missing.push(...[...names].filter((name) => !exported.includes(name)).map((name) => `${name} from ${entry}`));
    }
    expect(missing).toEqual([]);
  });
});

/** Built type definitions behind an import path such as "@talvy/drizzle/pg", according to its package.json. */
function resolveTypesFile(entry: string): string {
  const [, packageName = "", ...subpath] = entry.split("/");
  const packageDir = join(repoRoot, "packages", packageName);
  const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")) as {
    readonly exports: Readonly<Record<string, { readonly types: string } | undefined>>;
  };
  const target = manifest.exports[[".", ...subpath].join("/")];
  if (target === undefined) throw new Error(`${entry} is not an entry point of its package.`);
  return join(packageDir, target.types);
}
