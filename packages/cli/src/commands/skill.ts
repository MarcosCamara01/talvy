import { existsSync } from "node:fs";
import { lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const SKILL_TARGET_PRESETS = {
  claude: ".claude/skills/talvy",
  codex: ".codex/skills/talvy",
  cursor: ".cursor/skills/talvy",
  agents: ".agents/skills/talvy",
} as const;

export type SkillTargetPreset = keyof typeof SKILL_TARGET_PRESETS;

export const TALVY_SKILL_FILES = [
  "SKILL.md",
  "references/patterns.md",
  "references/security-checklist.md",
] as const;

export interface RunSkillInstallOptions {
  readonly target?: string;
  readonly dir?: string;
  readonly dryRun?: boolean;
  readonly yes?: boolean;
}

export interface RunSkillInstallResult {
  readonly targetDir: string;
  readonly targetLabel: string;
  readonly written: boolean;
  readonly plannedFiles: readonly string[];
  readonly writtenFiles: readonly string[];
  readonly skippedExisting: readonly string[];
}

function isSkillTargetPreset(value: string): value is SkillTargetPreset {
  return Object.prototype.hasOwnProperty.call(SKILL_TARGET_PRESETS, value);
}

function isNodeErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === "object" && error !== null && "code" in error;
}

function isContainedIn(childRealPath: string, rootRealPath: string): boolean {
  if (childRealPath === rootRealPath) {
    return true;
  }
  const prefix = rootRealPath.endsWith(sep) ? rootRealPath : `${rootRealPath}${sep}`;
  return childRealPath.startsWith(prefix);
}

async function assertNoSymlinkAlongRelativePath(
  rootDir: string,
  targetPath: string,
): Promise<void> {
  const rel = relative(rootDir, targetPath);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    return;
  }
  const parts = rel.split(/[\\/]+/).filter((part) => part.length > 0 && part !== ".");
  let current = rootDir;
  for (const part of parts) {
    current = join(current, part);
    try {
      const stat = await lstat(current);
      if (stat.isSymbolicLink()) {
        throw new Error(
          `Refusing to install skill through symlink directory "${current}".`,
        );
      }
      if (!stat.isDirectory()) {
        throw new Error(
          `Expected directory at "${current}" while installing skill.`,
        );
      }
    } catch (error) {
      if (isNodeErrnoException(error) && error.code === "ENOENT") {
        // Remaining segments do not exist yet and will be created safely.
        return;
      }
      throw error;
    }
  }
}

async function ensureSafeParentDirectory(
  targetRootRealPath: string,
  parentDirAbs: string,
): Promise<void> {
  await assertNoSymlinkAlongRelativePath(targetRootRealPath, parentDirAbs);
  await mkdir(parentDirAbs, { recursive: true });
  const realParent = await realpath(parentDirAbs);
  if (!isContainedIn(realParent, targetRootRealPath)) {
    throw new Error(
      `Refusing to install skill outside target directory: "${parentDirAbs}" resolves to "${realParent}".`,
    );
  }
}

export function resolveSkillSourceDir(): string {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(moduleDir, "skills/talvy"),
    resolve(moduleDir, "../skills/talvy"),
    resolve(moduleDir, "../dist/skills/talvy"),
    resolve(moduleDir, "../../../skills/talvy"),
    resolve(moduleDir, "../../../../skills/talvy"),
  ];

  for (const candidate of candidates) {
    if (existsSync(join(candidate, "SKILL.md"))) {
      return candidate;
    }
  }

  throw new Error(
    "Unable to locate bundled Talvy skill files (SKILL.md). Rebuild @talvy/cli.",
  );
}

export function resolveSkillTargetDir(
  rawTarget: string | undefined,
  baseDir: string,
): { readonly targetDir: string; readonly targetLabel: string } {
  const targetInput = (rawTarget ?? "agents").trim();
  if (targetInput.length === 0) {
    throw new Error("Invalid --target value: path cannot be empty.");
  }
  if (/[\0\r\n\t]/.test(targetInput)) {
    throw new Error(
      "Invalid --target value: path must not contain null bytes or control characters.",
    );
  }

  if (isSkillTargetPreset(targetInput)) {
    const presetRel = SKILL_TARGET_PRESETS[targetInput];
    return {
      targetDir: resolve(baseDir, presetRel),
      targetLabel: `${targetInput} (${presetRel})`,
    };
  }

  const segments = targetInput.split(/[\\/]+/).filter((seg) => seg.length > 0);
  if (segments.includes("..")) {
    throw new Error(
      `Invalid --target path "${targetInput}": parent traversal ("..") is not allowed.`,
    );
  }

  const targetDir = isAbsolute(targetInput)
    ? resolve(targetInput)
    : resolve(baseDir, targetInput);
  return {
    targetDir,
    targetLabel: targetInput,
  };
}

export async function runSkillPrintCommand(): Promise<string> {
  const sourceDir = resolveSkillSourceDir();
  return readFile(join(sourceDir, "SKILL.md"), "utf8");
}

export async function runSkillInstallCommand(
  options: RunSkillInstallOptions = {},
): Promise<RunSkillInstallResult> {
  const baseDir = resolve(options.dir ?? process.cwd());
  const dryRun = options.dryRun === true;
  const overwrite = options.yes === true;

  const sourceDir = resolveSkillSourceDir();
  const { targetDir, targetLabel } = resolveSkillTargetDir(options.target, baseDir);

  const entries: Array<{ readonly relPath: string; readonly content: string }> = [];
  for (const relPath of TALVY_SKILL_FILES) {
    const content = await readFile(join(sourceDir, relPath), "utf8");
    entries.push({ relPath, content });
  }

  const plannedFiles = entries.map((entry) => join(targetDir, entry.relPath));

  if (dryRun) {
    return {
      targetDir,
      targetLabel,
      written: false,
      plannedFiles,
      writtenFiles: [],
      skippedExisting: [],
    };
  }

  // Reject symlink segments inside baseDir leading to targetDir before creating targetDir.
  if (existsSync(baseDir)) {
    await assertNoSymlinkAlongRelativePath(baseDir, targetDir);
  }
  await mkdir(targetDir, { recursive: true });
  const targetRootRealPath = await realpath(targetDir);

  const writtenFiles: string[] = [];
  const skippedExisting: string[] = [];

  for (const entry of entries) {
    const destAbs = join(targetRootRealPath, entry.relPath);
    const parentDirAbs = dirname(destAbs);
    await ensureSafeParentDirectory(targetRootRealPath, parentDirAbs);

    let existingStat: Awaited<ReturnType<typeof lstat>> | null = null;
    try {
      existingStat = await lstat(destAbs);
    } catch (error) {
      if (!isNodeErrnoException(error) || error.code !== "ENOENT") {
        throw error;
      }
    }

    if (existingStat !== null) {
      if (existingStat.isSymbolicLink()) {
        throw new Error(
          `Refusing to write skill file through symlink "${destAbs}".`,
        );
      }
      if (!existingStat.isFile()) {
        throw new Error(
          `Refusing to overwrite non-file destination "${destAbs}".`,
        );
      }
      if (!overwrite) {
        skippedExisting.push(join(targetDir, entry.relPath));
        continue;
      }
      await writeFile(destAbs, entry.content, "utf8");
      writtenFiles.push(join(targetDir, entry.relPath));
      continue;
    }

    try {
      await writeFile(destAbs, entry.content, { encoding: "utf8", flag: "wx" });
      writtenFiles.push(join(targetDir, entry.relPath));
    } catch (error) {
      if (isNodeErrnoException(error) && error.code === "EEXIST" && !overwrite) {
        skippedExisting.push(join(targetDir, entry.relPath));
        continue;
      }
      throw error;
    }
  }

  return {
    targetDir,
    targetLabel,
    written: true,
    plannedFiles,
    writtenFiles,
    skippedExisting,
  };
}
