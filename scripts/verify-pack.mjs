#!/usr/bin/env node
/**
 * Installs the packages the way a user gets them, from tarballs in an empty project outside this repository, and runs
 * them there. `--keep` leaves the projects on disk, `--skip-build` packs the current dist folders.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { builtinModules, createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import ts from "typescript";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const KEEP = process.argv.includes("--keep");
const SKIP_BUILD = process.argv.includes("--skip-build");
const run = promisify(execFile);
const started = performance.now();
const work = realpathSync(mkdtempSync(join(tmpdir(), "talvy-pack-smoke-")));

process.on("exit", () => {
  if (KEEP) console.log(`Kept ${work}`);
  else rmSync(work, { recursive: true, force: true });
});
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => process.exit(130));

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const log = (text) => console.log(`[${((performance.now() - started) / 1000).toFixed(1).padStart(5)} s] ${text}`);
const check = (condition, message) => {
  if (!condition) throw new Error(message);
};

/** Waits for all, so one run reports every broken package and not only the first. */
async function allOrExit(promises) {
  const results = await Promise.allSettled(promises);
  const failures = results.flatMap((result) => (result.status === "rejected" ? [result.reason.message] : []));
  if (failures.length > 0) {
    console.error(`\nverify-pack failed\n\n${failures.join("\n\n")}`);
    process.exit(1);
  }
  return results.map((result) => result.value);
}

async function exec(cwd, command, args) {
  try {
    return await run(command, args, { cwd, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, CI: "1" } });
  } catch (error) {
    throw new Error(`${command} ${args.join(" ")} failed in ${cwd}\n${error.stdout ?? ""}${error.stderr ?? ""}`, {
      cause: error,
    });
  }
}

async function execExpectFailure(cwd, command, args, options = {}) {
  let result;
  try {
    result = await run(command, args, {
      cwd,
      maxBuffer: 32 * 1024 * 1024,
      timeout: 15_000,
      env: { ...process.env, CI: "1" },
      ...options,
    });
  } catch (error) {
    return {
      code: error.code,
      killed: Boolean(error.killed),
      signal: error.signal ?? null,
      stdout: String(error.stdout ?? ""),
      stderr: String(error.stderr ?? ""),
    };
  }
  throw new Error(
    `Expected ${command} ${args.join(" ")} to fail in ${cwd}, but it exited 0\n${result.stdout}${result.stderr}`,
  );
}

function canResolveFrom(fromFile, specifier) {
  try {
    createRequire(fromFile).resolve(specifier);
    return true;
  } catch {
    return false;
  }
}

/** The paths that a tarball must hold for its package.json to be true. */
const entryFiles = ({ exports = {}, bin = {} }) => [
  ...Object.values(exports).flatMap((entry) => Object.values(entry)),
  ...Object.values(bin),
];

/** Checks what is inside a tarball, before any install can hide a problem. */
async function checkTarball({ tarball, name }) {
  const dir = join(work, "unpacked", name);
  mkdirSync(dir, { recursive: true });
  await exec(dir, "tar", ["-xzf", tarball, "--strip-components=1"]);
  const files = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1));
  const problems = [];

  const manifestText = readFileSync(join(dir, "package.json"), "utf8");
  if (manifestText.includes("workspace:")) problems.push("package.json still has a workspace: range");
  for (const file of ["README.md", "LICENSE"]) if (!files.includes(file)) problems.push(`${file} is missing`);
  const stray = files.filter((file) => !/^(?:dist\/|package\.json$|README\.md$|LICENSE$)/.test(file));
  if (stray.length > 0) problems.push(`ships ${stray.join(", ")}`);

  const manifest = JSON.parse(manifestText);
  for (const file of entryFiles(manifest)) {
    if (!files.includes(file.replace("./", ""))) problems.push(`package.json points to ${file}, which is missing`);
  }
  if (name === "@talvy/cli") {
    for (const requiredAsset of [
      "dist/static/browser.js",
      "dist/static/runtime.js",
      "dist/skills/talvy/SKILL.md",
    ]) {
      if (!files.includes(requiredAsset)) {
        problems.push(`@talvy/cli tarball is missing ${requiredAsset}`);
      }
    }
  }

  const declared = { ...manifest.dependencies, ...manifest.peerDependencies };
  for (const file of files.filter((path) => /\.(?:js|d\.ts)$/.test(path))) {
    for (const { fileName } of ts.preProcessFile(readFileSync(join(dir, file), "utf8")).importedFiles) {
      if (fileName.startsWith(".")) {
        const target = join(dir, dirname(file), fileName);
        const wanted = file.endsWith(".d.ts") ? target.replace(/\.js$/, ".d.ts") : target;
        if (!existsSync(wanted)) problems.push(`${file} imports ${fileName}, which is missing`);
        continue;
      }
      const packageName = fileName.split("/").slice(0, fileName.startsWith("@") ? 2 : 1).join("/");
      if (fileName.startsWith("node:") || builtinModules.includes(packageName) || packageName in declared) continue;
      problems.push(`${file} imports ${packageName}, which package.json doesn't declare`);
    }
  }
  check(problems.length === 0, `${name}:\n  ${[...new Set(problems)].join("\n  ")}`);
  return files.length;
}

/** Imports every entry point by name, and fails to compile when one has no types. */
const importEverything = (entries) => `
type IsAny<T> = 0 extends 1 & T ? true : false;
type HasExports<T> = IsAny<T> extends true ? false : [keyof T] extends [never] ? false : true;

${entries.map((entry, i) => `import * as m${i} from "${entry}";`).join("\n")}

${entries.map((_, i) => `const t${i}: HasExports<typeof m${i}> = true;`).join("\n")}

const typed = [${entries.map((_, i) => `t${i}`).join(", ")}];
const loaded = [${entries.map((entry, i) => `["${entry}", m${i}]`).join(", ")}] as const;
const empty = loaded.filter(([, module]) => Object.keys(module).length === 0).map(([entry]) => entry);
if (empty.length > 0 || typed.length !== loaded.length) throw new Error("No exports at runtime: " + empty.join(", "));
console.log(loaded.length + " entry points ok");
`;

const entriesOf = ({ name, manifest }) => Object.keys(manifest.exports).map((path) => name + path.slice(1));

const tsconfig = (options) => ({
  compilerOptions: { target: "ES2023", strict: true, skipLibCheck: true, types: ["node"], jsx: "react-jsx", ...options },
  include: ["src"],
});

/**
 * One project of a user. `scoped` imports from @talvy/*, `umbrella` from talvy/*, and otherwise they are the same.
 */
async function checkConsumer({ title, client, install, entries, umbrella, absent = [] }, packed) {
  const dir = join(work, title);
  mkdirSync(join(dir, "src"), { recursive: true });
  const tarballs = Object.fromEntries(packed.map(({ name, tarball }) => [name, `file:${tarball}`]));
  const direct = Object.fromEntries(
    Object.entries(install).map(([name, range]) => [name, tarballs[name] ?? range]),
  );
  // Nothing is on the registry yet, so the packages behind the direct ones need their tarball too.
  const overrides = Object.fromEntries(Object.entries(tarballs).filter(([name]) => !(name in direct)));
  const manifest = { name: "consumer", private: true, type: "module", dependencies: direct };
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify(client === "pnpm" ? { ...manifest, pnpm: { overrides } } : { ...manifest, overrides }, null, 2),
  );
  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify(tsconfig({ module: "NodeNext", moduleResolution: "NodeNext", rootDir: "src", outDir: "out" })),
  );
  writeFileSync(
    join(dir, "tsconfig.bundler.json"),
    JSON.stringify(tsconfig({ module: "ESNext", moduleResolution: "Bundler", noEmit: true })),
  );
  for (const file of ["app.ts", "schema.ts"]) {
    const source = readFileSync(join(ROOT, "scripts/pack-consumer", file), "utf8");
    writeFileSync(join(dir, "src", file), umbrella ? source.replaceAll('"@talvy/', '"talvy/') : source);
  }
  writeFileSync(join(dir, "src/entries.ts"), importEverything(entries));

  await (client === "pnpm"
    ? exec(dir, "pnpm", ["install", "--prefer-offline", "--strict-peer-dependencies", "--ignore-workspace"])
    : exec(dir, "npm", ["install", "--prefer-offline", "--strict-peer-deps", "--no-audit", "--no-fund"]));
  log(`${title}: installed with ${client}`);

  for (const name of Object.keys(direct).filter((name) => name in tarballs)) {
    const real = realpathSync(join(dir, "node_modules", name));
    check(real.startsWith(`${work}/`), `${title}: ${name} resolves outside the consumer, to ${real}`);
  }
  const unwanted = absent.filter((name) => existsSync(join(dir, "node_modules", name)));
  check(unwanted.length === 0, `${title}: the install pulled in ${unwanted.join(", ")}`);

  const tsc = join(dir, "node_modules/typescript/bin/tsc");
  const talvy = (...args) => exec(dir, join(dir, "node_modules/.bin/talvy"), args);
  if (title === "pnpm-next-adoption") {
    const app = join(dir, "store");
    mkdirSync(join(app, "src/app"), { recursive: true });
    writeFileSync(join(app, "package.json"), JSON.stringify(manifest));
    writeFileSync(join(app, "tsconfig.json"), JSON.stringify(tsconfig({ module: "ESNext", moduleResolution: "Bundler", noEmit: true })));
    writeFileSync(join(app, "src/app/page.tsx"), "export default function Page() { return null; }");
    writeFileSync(join(app, "src/schema.ts"), readFileSync(join(dir, "src/schema.ts"), "utf8") + `
export const legacyUsers = sqliteTable("users", { id: integer().primaryKey(), name: text() });
export const payments = sqliteTable("payments", { id: integer().primaryKey(), amount: integer() });`);
    writeFileSync(join(app, "src/db.ts"), `import { drizzle } from "drizzle-orm/libsql";
import { createClient } from "@libsql/client";
export const db = drizzle(createClient({ url: ":memory:" }));`);
    const preview = await talvy("init", "--dir", app, "--dry-run");
    check(!preview.stdout.includes("Install the packages") && !existsSync(join(app, "src/talvy")), "Unexpected install or dry-run write");
    await talvy("init", "--dir", app);
    const read = (file) => readFileSync(join(app, file), "utf8");
    const entities = read("src/talvy/entities.ts");
    check(entities.includes("invoicesEntity") && !/payments|legacyUsers|@talvy\//.test(entities), "Unexpected generated entities or imports");
    check(read("src/talvy/runtime.ts").includes("createMemorySessionStore"), "Missing migration-free runtime");
    check(read(".agents/skills/talvy/SKILL.md").includes(`# Talvy v${readJson(join(dir, "node_modules/talvy/package.json")).version}`), "Stale skill");
    await exec(app, process.execPath, [tsc, "-p", "tsconfig.json"]);
    writeFileSync(join(app, "adoption.mjs"), readFileSync(join(ROOT, "scripts/pack-consumer/adoption.mjs")));
    await exec(app, join(dir, "node_modules/.bin/esbuild"), [
      "adoption.mjs", "--bundle", "--platform=node", "--packages=external", "--format=esm", "--outfile=smoke.mjs",
    ]);
    await exec(app, process.execPath, ["smoke.mjs"]);
    const durable = await talvy("init", "--dir", app, "--database", "--dry-run");
    check(durable.stdout.includes("talvy-schema.ts"), "Missing persistent store schema");
    log("Isolated Next.js adoption from the umbrella tarball passed");
    return;
  }
  const [, , version, audit] = await Promise.all([
    exec(dir, process.execPath, [tsc, "--noEmit", "-p", "tsconfig.bundler.json"]),
    exec(dir, process.execPath, [tsc, "-p", "tsconfig.json"]),
    talvy("--version"),
    talvy("audit", "--dir", ".", "--json", "audit.json"),
  ]);
  const expected = packed.find(({ name }) => name === "@talvy/cli").manifest.version;
  check(version.stdout.trim() === expected, `${title}: talvy --version printed ${version.stdout.trim()}, not ${expected}`);
  check(/Agent Readiness Score: \d+ of 100/.test(audit.stdout), `${title}: talvy audit printed no score`);
  const { project } = readJson(join(dir, "audit.json"));
  check(project.tables === 1, `${title}: talvy audit found ${project.tables} tables, not 1`);
  check(project.entities === 1, `${title}: talvy audit found ${project.entities} entities, not 1`);

  const [appRun, entriesRun] = await Promise.all(
    ["app", "entries"].map((file) => exec(dir, process.execPath, [`out/${file}.js`])),
  );
  log(`${title}: tsc (NodeNext and Bundler), ${appRun.stdout.trim()}, ${entriesRun.stdout.trim()}, talvy ${expected}`);
}

/**
 * Installs only @talvy/cli without @modelcontextprotocol/sdk (disabling pnpm's internal hoisting so
 * @talvy/benchmark's private MCP SDK dependency cannot leak into @talvy/mcp or the consumer root),
 * then verifies core CLI commands succeed and `talvy mcp --static` fails with an install hint.
 */
async function checkCliWithoutMcpSdk(packed) {
  const title = "pnpm-cli-without-mcp-sdk";
  const dir = join(work, title);
  mkdirSync(dir, { recursive: true });

  const tarballs = Object.fromEntries(packed.map(({ name, tarball }) => [name, `file:${tarball}`]));
  const direct = { "@talvy/cli": tarballs["@talvy/cli"] };
  const overrides = Object.fromEntries(Object.entries(tarballs).filter(([name]) => !(name in direct)));
  const manifest = {
    name: "consumer-cli-only",
    private: true,
    type: "module",
    dependencies: direct,
    pnpm: { overrides },
  };
  writeFileSync(join(dir, "package.json"), JSON.stringify(manifest, null, 2));
  writeFileSync(
    join(dir, ".npmrc"),
    "auto-install-peers=false\nhoist=false\nstrict-peer-dependencies=true\n",
  );

  await exec(dir, "pnpm", [
    "install",
    "--prefer-offline",
    "--ignore-workspace",
  ]);
  log(`${title}: installed with pnpm (no hoist, without @modelcontextprotocol/sdk)`);

  // @talvy/benchmark declares @modelcontextprotocol/sdk directly, so pnpm's transitive peer resolver
  // opportunistically links it into @talvy/mcp's optional peer slot. Remove that optional peer link
  // to enforce strict peer isolation (matching Yarn PnP or installs where @talvy/mcp has no MCP SDK).
  const pnpmStoreDir = join(dir, "node_modules/.pnpm");
  if (existsSync(pnpmStoreDir)) {
    for (const entry of readdirSync(pnpmStoreDir)) {
      if (!entry.startsWith("@talvy+mcp@")) continue;
      const optionalPeerDir = join(pnpmStoreDir, entry, "node_modules/@modelcontextprotocol");
      if (existsSync(optionalPeerDir)) {
        rmSync(optionalPeerDir, { recursive: true, force: true });
      }
    }
  }

  const cliReal = realpathSync(join(dir, "node_modules/@talvy/cli"));
  check(cliReal.startsWith(`${work}/`), `${title}: @talvy/cli resolves outside the consumer, to ${cliReal}`);

  check(
    !existsSync(join(dir, "node_modules/@modelcontextprotocol/sdk")),
    `${title}: root node_modules unexpectedly contains @modelcontextprotocol/sdk`,
  );
  check(
    !existsSync(join(dir, "node_modules/.pnpm/node_modules/@modelcontextprotocol/sdk")),
    `${title}: hoisted .pnpm/node_modules unexpectedly contains @modelcontextprotocol/sdk`,
  );

  const consumerPkg = join(dir, "package.json");
  const cliPkg = join(cliReal, "package.json");
  const mcpEntry = createRequire(cliPkg).resolve("@talvy/mcp");
  for (const [label, fromFile] of [
    ["consumer root", consumerPkg],
    ["@talvy/cli", cliPkg],
    ["@talvy/mcp", mcpEntry],
  ]) {
    check(
      !canResolveFrom(fromFile, "@modelcontextprotocol/sdk/server/mcp.js") &&
        !canResolveFrom(fromFile, "@modelcontextprotocol/sdk"),
      `${title}: @modelcontextprotocol/sdk must not be resolvable from ${label}`,
    );
  }

  const talvyBin = join(dir, "node_modules/.bin/talvy");
  const talvy = (...args) => exec(dir, talvyBin, args);

  const [help, version] = await Promise.all([talvy("--help"), talvy("--version")]);
  check(
    help.stdout.includes("build") && help.stdout.includes("audit"),
    `${title}: talvy --help must mention build and audit`,
  );
  const expected = packed.find(({ name }) => name === "@talvy/cli").manifest.version;
  check(
    version.stdout.trim() === expected,
    `${title}: talvy --version printed ${version.stdout.trim()}, not ${expected}`,
  );

  const siteDir = join(dir, "site");
  const outDir = join(dir, "out");
  mkdirSync(siteDir, { recursive: true });
  writeFileSync(
    join(siteDir, "index.html"),
    [
      "<!doctype html>",
      '<html lang="en">',
      "<head>",
      '  <meta charset="utf-8" />',
      "  <title>Pack Smoke Site</title>",
      '  <meta name="description" content="Isolated static site fixture for verify-pack." />',
      "</head>",
      "<body>",
      "  <main>",
      "    <h1>Pack Smoke Site</h1>",
      "    <p>This static page verifies that @talvy/cli builds and audits without @modelcontextprotocol/sdk.</p>",
      "  </main>",
      "</body>",
      "</html>",
      "",
    ].join("\n"),
  );

  await talvy("build", "--static", siteDir, "--out", outDir);
  for (const artifact of [
    "index.md",
    "llms.txt",
    ".well-known/talvy.json",
    "talvy/index.json",
    "talvy/browser.js",
    "talvy/runtime.js",
  ]) {
    const artifactPath = join(outDir, artifact);
    check(
      existsSync(artifactPath) && statSync(artifactPath).size > 0,
      `${title}: talvy build --static did not produce non-empty ${artifact}`,
    );
  }

  const audit = await talvy("audit", "--dir", outDir);
  check(
    /Agent Readiness Score: \d+ of 100/.test(audit.stdout),
    `${title}: talvy audit --dir printed no numeric Agent Readiness Score:\n${audit.stdout}`,
  );

  const mcpFailure = await execExpectFailure(dir, talvyBin, ["mcp", "--static", outDir]);
  check(
    !mcpFailure.killed && mcpFailure.signal === null,
    `${title}: talvy mcp --static timed out or was killed instead of exiting with an install error`,
  );
  check(
    typeof mcpFailure.code === "number" && mcpFailure.code !== 0,
    `${title}: expected non-zero exit code from talvy mcp --static, got ${String(mcpFailure.code)}`,
  );
  check(
    mcpFailure.stderr.includes("@modelcontextprotocol/sdk") && /install\b/i.test(mcpFailure.stderr),
    `${title}: expected talvy mcp --static stderr to instruct installing @modelcontextprotocol/sdk, got:\n${mcpFailure.stderr}`,
  );

  log(`${title}: talvy ${expected} (--help, --version, build --static, audit --dir, mcp --static error)`);
}

if (!SKIP_BUILD) {
  await allOrExit([exec(ROOT, "pnpm", ["build"])]);
  log("built");
}

const packages = readdirSync(join(ROOT, "packages"))
  .map((folder) => join(ROOT, "packages", folder))
  .filter((dir) => existsSync(join(dir, "package.json")))
  .map((dir) => ({ dir, manifest: readJson(join(dir, "package.json")) }))
  .filter(({ manifest }) => manifest.private !== true)
  .map(({ dir, manifest }) => ({ dir, manifest, name: manifest.name }));

mkdirSync(join(work, "tarballs"));
const packed = await allOrExit(
  packages.map(async (entry) => {
    const tarball = join(work, "tarballs", `${entry.name.replace("@", "").replace("/", "-")}.tgz`);
    await exec(entry.dir, "pnpm", ["pack", "--out", tarball]);
    return { ...entry, tarball };
  }),
);
const fileCounts = await allOrExit(packed.map(checkTarball));
log(`packed ${packed.length} packages, ${fileCounts.reduce((a, b) => a + b, 0)} files, no broken paths`);

const devRange = (name) => {
  const owner = packages.find(({ manifest }) => name in (manifest.devDependencies ?? {}));
  check(owner !== undefined, `No package declares ${name}`);
  return owner.manifest.devDependencies[name];
};
const ranges = (...names) => Object.fromEntries(names.map((name) => [name, devRange(name)]));
const tools = readJson(join(ROOT, "package.json")).devDependencies;
const base = {
  ...ranges("zod", "drizzle-orm", "@libsql/client", "@modelcontextprotocol/sdk"),
  typescript: tools.typescript,
  "@types/node": tools["@types/node"],
};
const web = ranges("next", "react", "ai", "@types/react");

const scoped = packed.filter(({ name }) => name !== "talvy");
const umbrella = packed.filter(({ name }) => name === "talvy");
const all = (list) => Object.fromEntries(list.map(({ name }) => [name, "*"]));
const withoutWeb = umbrella.flatMap(entriesOf).filter((entry) => !/^talvy\/(?:react|next|ai-sdk)/.test(entry));

await allOrExit([
  checkCliWithoutMcpSdk(packed),
  checkConsumer({
    title: "pnpm-next-adoption", client: "pnpm", install: { ...all(umbrella), ...base, ...web, esbuild: "^0.28.2" },
    entries: [], umbrella: true,
  }, packed),
  checkConsumer(
    {
      title: "npm-everything",
      client: "npm",
      install: { ...all(packed), ...base, ...web },
      entries: packed.flatMap(entriesOf),
      umbrella: false,
    },
    packed,
  ),
  checkConsumer(
    {
      title: "npm-umbrella",
      client: "npm",
      install: { ...all(umbrella), ...base },
      entries: withoutWeb,
      umbrella: true,
      absent: ["next", "react", "@prisma/client"],
    },
    packed,
  ),
  checkConsumer(
    {
      title: "pnpm-umbrella",
      client: "pnpm",
      install: { ...all(umbrella), ...base },
      entries: withoutWeb,
      umbrella: true,
      absent: ["next", "react", "@prisma/client", ...scoped.map(({ name }) => name)],
    },
    packed,
  ),
]);
log("All packages install and run outside the repository.");
