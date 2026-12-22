import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  SKILL_TARGET_PRESETS,
  runSkillInstallCommand,
  runSkillPrintCommand,
} from "../src/index.js";

const execFileAsync = promisify(execFile);
const testDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(testDir, "../../..");
const canonicalSkillPath = resolve(repoRoot, "skills/talvy/SKILL.md");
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

describe("@talvy/cli skill commands", () => {
  it("prints the exact contents of skills/talvy/SKILL.md programmatically and via dist/cli.js from outside the repo", async () => {
    const canonical = await readFile(canonicalSkillPath, "utf8");
    const printed = await runSkillPrintCommand();
    expect(printed).toBe(canonical);

    const externalDir = await makeTempDir();
    const { stdout } = await execFileAsync(
      process.execPath,
      [cliBinPath, "skill", "print"],
      { cwd: externalDir },
    );
    expect(stdout.trimEnd()).toBe(canonical.trimEnd());

    // Verify bundled skill names exact real exports and uses scoped npx @talvy/cli
    expect(stdout).toContain("talvyToAiTools");
    expect(stdout).toContain("buildPromptMessages");
    expect(stdout).toContain("@talvy/ai-sdk/client");
    expect(stdout).toContain("npx @talvy/cli");
    expect(stdout).not.toContain("createTalvyAiSdkTools");
    expect(stdout).not.toContain("buildTalvyPrompt");
    expect(stdout).not.toMatch(/\bnpx talvy\b/);
  });

  it("installs skill files to all named presets and custom paths, respects --dry-run, skips existing without --yes, and overwrites with --yes", async () => {
    const workspace = await makeTempDir();
    const canonical = await readFile(canonicalSkillPath, "utf8");

    const dry = await runSkillInstallCommand({
      dir: workspace,
      target: "claude",
      dryRun: true,
    });
    expect(dry.written).toBe(false);
    expect(dry.plannedFiles).toHaveLength(3);
    expect(existsSync(join(workspace, ".claude/skills/talvy/SKILL.md"))).toBe(false);

    for (const [preset, relPath] of Object.entries(SKILL_TARGET_PRESETS)) {
      const installed = await runSkillInstallCommand({
        dir: workspace,
        target: preset,
      });
      expect(installed.written).toBe(true);
      expect(installed.writtenFiles).toHaveLength(3);
      expect(installed.skippedExisting).toEqual([]);
      expect(
        await readFile(join(workspace, relPath, "SKILL.md"), "utf8"),
      ).toBe(canonical);
      expect(
        existsSync(join(workspace, relPath, "references/patterns.md")),
      ).toBe(true);
      expect(
        existsSync(join(workspace, relPath, "references/security-checklist.md")),
      ).toBe(true);
    }

    const custom = await runSkillInstallCommand({
      dir: workspace,
      target: "custom-agent/skills/talvy",
    });
    expect(custom.writtenFiles).toHaveLength(3);
    const customSkillFile = join(workspace, "custom-agent/skills/talvy/SKILL.md");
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
    expect(await readFile(customSkillFile, "utf8")).toBe(canonical);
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
    expect(existsSync(join(outsideDir, "patterns.md"))).toBe(false);
  });
});
