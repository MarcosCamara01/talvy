import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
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
    throw new Error('Invalid --target value: path cannot be empty.');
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

  const writtenFiles: string[] = [];
  const skippedExisting: string[] = [];

  for (const entry of entries) {
    const destAbs = join(targetDir, entry.relPath);
    if (!overwrite && existsSync(destAbs)) {
      skippedExisting.push(destAbs);
      continue;
    }
    await mkdir(dirname(destAbs), { recursive: true });
    await writeFile(destAbs, entry.content, "utf8");
    writtenFiles.push(destAbs);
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
