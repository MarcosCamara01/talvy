#!/usr/bin/env node
/**
 * Synchronizes the shared version across all publishable packages under `packages/`
 * and `CLI_VERSION` in `packages/cli/src/cli.ts`.
 *
 * Usage:
 *   node scripts/bump-version.mjs --check
 *   node scripts/bump-version.mjs 0.8.0 --dry-run
 *   node scripts/bump-version.mjs 0.8.0
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CLI_ENTRY = join(ROOT, "packages", "cli", "src", "cli.ts");
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const CLI_VERSION_PATTERN = /const CLI_VERSION = "([^"]+)";/;

function readPublishablePackages() {
  const packagesDir = join(ROOT, "packages");
  return readdirSync(packagesDir)
    .sort()
    .map((dir) => join(packagesDir, dir, "package.json"))
    .filter((file) => existsSync(file))
    .map((file) => {
      const raw = readFileSync(file, "utf8");
      const manifest = JSON.parse(raw);
      return { file, raw, manifest };
    })
    .filter(({ manifest }) => manifest.private !== true);
}

function main() {
  const args = process.argv.slice(2);
  const checkOnly = args.includes("--check");
  const dryRun = args.includes("--dry-run");
  const positional = args.filter((arg) => !arg.startsWith("--"));

  const packages = readPublishablePackages();
  if (packages.length === 0) {
    console.error("No publishable packages found under packages/.");
    process.exit(1);
  }

  const cliRaw = readFileSync(CLI_ENTRY, "utf8");
  const cliMatch = CLI_VERSION_PATTERN.exec(cliRaw);
  if (cliMatch === null) {
    console.error(`Could not find CLI_VERSION in ${CLI_ENTRY}`);
    process.exit(1);
  }
  const cliVersion = cliMatch[1];
  const skill = join(ROOT, "skills/talvy/SKILL.md");
  const source = readFileSync(skill, "utf8");
  const heading = /^# Talvy v(\S+)$/m;
  const skillVersion = heading.exec(source)?.[1];
  if (!skillVersion) throw new Error("Missing Talvy skill version");

  if (checkOnly) {
    const versions = [...new Set([...packages.map(({ manifest }) => manifest.version), cliVersion, skillVersion])];
    if (versions.length !== 1 || !SEMVER_PATTERN.test(versions[0])) {
      console.error(`Expected one valid shared semver version (including CLI_VERSION=${cliVersion} and skill=${skillVersion}), found: ${versions.join(", ")}`);
      process.exit(1);
    }
    console.log(`Shared version verified across ${packages.length} packages + CLI: ${versions[0]}`);
    for (const { manifest } of packages) {
      console.log(`  - ${manifest.name}@${manifest.version}`);
    }
    return;
  }

  const nextVersion = positional[0];
  if (nextVersion === undefined || !SEMVER_PATTERN.test(nextVersion)) {
    console.error("Usage: node scripts/bump-version.mjs <semver> [--dry-run] | --check");
    process.exit(1);
  }

  for (const { file, raw, manifest } of packages) {
    const updated = raw.replace(/"version":\s*"[^"]+"/, `"version": "${nextVersion}"`);
    if (updated === raw && manifest.version !== nextVersion) {
      console.error(`Failed to update version field in ${file}`);
      process.exit(1);
    }
    if (!dryRun) {
      writeFileSync(file, updated, "utf8");
    }
    console.log(`${dryRun ? "[dry-run] " : ""}${manifest.name}: ${manifest.version} -> ${nextVersion}`);
  }

  const nextCliRaw = cliRaw.replace(CLI_VERSION_PATTERN, `const CLI_VERSION = "${nextVersion}";`);
  if (!dryRun) {
    writeFileSync(CLI_ENTRY, nextCliRaw, "utf8");
    writeFileSync(skill, source.replace(heading, `# Talvy v${nextVersion}`), "utf8");
  }
  console.log(`${dryRun ? "[dry-run] " : ""}packages/cli/src/cli.ts CLI_VERSION: ${cliVersion} -> ${nextVersion}`);
}

main();
