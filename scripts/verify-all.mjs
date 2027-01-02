#!/usr/bin/env node
import { execSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative } from "node:path";

const ROOT = process.cwd();
const INCLUDE_EXT = new Set([".ts", ".tsx", ".js", ".mjs", ".md", ".json", ".html"]);
const IGNORE_DIRS = new Set([
  "node_modules",
  "dist",
  ".next",
  ".git",
  "generated",
  "playwright-report",
  "test-results",
]);

const SPANISH_PATTERNS = [
  /[¿¡]/,
  /\b(carrito|favoritos|proveedores|pedidos|confirmar pedido|añadir al carrito|búsqueda|usuario)\b/i,
];
const NARRATING_COMMENT = /^\s*\/\/\s*(?:Phase|Step)\s+\d+\s*:/;
const LOCAL_HOME_PATH = /(?:\/Users\/|\/home\/)[A-Za-z0-9._-]+/;
const TRACKED_ENV_FILE = /(?:^|\/)\.env(?:\.(?!example$|sample$)[^/]+)?$/;

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    if (IGNORE_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, out);
    else if (INCLUDE_EXT.has(extname(entry))) out.push(full);
  }
  return out;
}

function checkHygiene() {
  const folders = ["apps", "docs", "examples", "packages", "scripts", "skills"];
  const rootFiles = ["README.md", "AGENTS.md", "CONTRIBUTING.md", "CHANGELOG.md"]
    .map((name) => join(ROOT, name))
    .filter((file) => existsSync(file));
  const files = [...rootFiles, ...folders.flatMap((dir) => walk(join(ROOT, dir)))];
  const violations = [];
  try {
    const tracked = execSync("git ls-files", { cwd: ROOT, encoding: "utf8" })
      .split("\n")
      .filter(Boolean);
    for (const rel of tracked) {
      if (TRACKED_ENV_FILE.test(rel)) {
        violations.push(`${rel}: tracked .env file detected`);
      }
    }
  } catch {
    // Skip git-only check outside a git checkout.
  }
  for (const file of files) {
    const rel = relative(ROOT, file).replaceAll("\\", "/");
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((line, idx) => {
      // Skip Spanish regex literals defined in this script; still check narrating comments and home paths.
      if (rel !== "scripts/verify-all.mjs") {
        for (const re of SPANISH_PATTERNS) {
          if (re.test(line)) {
            violations.push(`${rel}:${idx + 1}: non-English text detected`);
          }
        }
      }
      if (NARRATING_COMMENT.test(line)) {
        violations.push(`${rel}:${idx + 1}: narrating phase/step comment detected`);
      }
      if (LOCAL_HOME_PATH.test(line)) {
        violations.push(`${rel}:${idx + 1}: local machine home path detected`);
      }
    });
  }
  if (violations.length > 0) {
    console.error("Hygiene check failed:\n" + violations.join("\n"));
    process.exit(1);
  }
  console.log(`Hygiene check passed (${files.length} files scanned).`);
}

function run(cmd) {
  console.log(`\n> ${cmd}`);
  execSync(cmd, { stdio: "inherit", cwd: ROOT });
}

checkHygiene();

const hasPackages =
  existsSync(join(ROOT, "packages")) &&
  readdirSync(join(ROOT, "packages")).some((d) =>
    existsSync(join(ROOT, "packages", d, "package.json")),
  );

if (hasPackages) {
  run("pnpm build");
  run("pnpm typecheck");
  run("pnpm test");
  run("pnpm --filter @talvy/example-hono-prisma --filter @talvy/example-express-drizzle test");
  if (existsSync(join(ROOT, "packages", "cli", "dist", "cli.js"))) {
    run("node scripts/bump-version.mjs --check");
    run("node packages/cli/dist/cli.js --version");
    run("node packages/cli/dist/cli.js init --dir examples/next-store --dry-run");
    run("node packages/cli/dist/cli.js audit --dir examples/next-store --fail-under 100");
    run("node packages/cli/dist/cli.js audit --dir examples/static-blog");
    run("node packages/cli/dist/cli.js audit --dir examples/static-calculator --fail-under 100");
    run("node packages/cli/dist/cli.js skill print >/dev/null");
  }
  if (existsSync(join(ROOT, "scripts", "compare-freight.mjs"))) {
    run("node scripts/compare-freight.mjs --check");
  }
} else {
  console.log("No packages yet; scaffold check passed.");
}

if (process.argv.includes("--e2e")) {
  run("pnpm --filter @talvy/next-store build");
  run("pnpm --filter @talvy/web build");
  run("pnpm test:e2e");
}

console.log("\nAll verification checks passed.");
