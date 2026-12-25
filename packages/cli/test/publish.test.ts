import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { isBuiltin } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import {
  SCRIPT_WITHOUT_AWAIT,
  findMissingExports,
  readDocumentedExports,
  readLinks,
  readManifest,
  repoRoot,
  type PackageManifest,
} from "./documented-exports.js";

const packages = readdirSync(join(repoRoot, "packages")).map((folder) => {
  const dir = join(repoRoot, "packages", folder);
  return { dir, manifest: readManifest(dir) };
});

/** The packages that the build of a package imports, in its code and in its types. */
function findImportedPackages(distDir: string): readonly string[] {
  const imported = new Set<string>();
  for (const file of readdirSync(distDir, { recursive: true, encoding: "utf8" })) {
    if (!/\.(?:js|d\.ts)$/.test(file)) continue;
    for (const { fileName } of ts.preProcessFile(readFileSync(join(distDir, file), "utf8")).importedFiles) {
      if (fileName.startsWith(".") || isBuiltin(fileName)) continue;
      imported.add(fileName.split("/").slice(0, fileName.startsWith("@") ? 2 : 1).join("/"));
    }
  }
  return [...imported];
}

/** What the app has to install for the Talvy packages behind this one. Yarn hides a peer that isn't repeated. */
function findInheritedPeers({ dependencies = {} }: PackageManifest): readonly string[] {
  return packages
    .filter(({ manifest }) => manifest.name in dependencies)
    .flatMap(({ manifest: { peerDependencies = {}, peerDependenciesMeta = {} } }) =>
      Object.keys(peerDependencies).filter((name) => peerDependenciesMeta[name]?.optional !== true),
    );
}

describe("packages on npm", () => {
  it("are eleven and share one version", () => {
    expect(packages.map(({ manifest }) => manifest.name)).toHaveLength(11);
    expect(new Set(packages.map(({ manifest }) => manifest.version)).size).toBe(1);
  });

  it.each(packages)("$manifest.name says what it is and ships only its build", ({ dir, manifest }) => {
    expect(manifest).toMatchObject({
      description: expect.stringMatching(/\.$/),
      license: "MIT",
      keywords: expect.arrayContaining(["talvy"]),
      type: "module",
      files: ["dist"],
      engines: { node: ">=22.12.0" },
      publishConfig: { access: "public" },
    });
    const targets = [
      ...Object.values(manifest.exports).flatMap((entry) => [entry.types, entry.default]),
      ...Object.values(manifest.bin ?? {}),
    ];
    expect(targets.filter((target) => !existsSync(join(dir, target)))).toEqual([]);
  });

  it.each(packages)("$manifest.name declares exactly the packages that it needs", ({ dir, manifest }) => {
    const declared = Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies });
    const needed = new Set([...findImportedPackages(join(dir, "dist")), ...findInheritedPeers(manifest)]);
    // The umbrella finds the command through import.meta.resolve and repeats the optional peers of the libraries.
    if (manifest.name === "talvy") {
      needed.add("@talvy/cli");
      for (const name of Object.keys(manifest.peerDependenciesMeta ?? {})) needed.add(name);
    }
    expect(declared.sort()).toEqual([...needed].sort());
  });

  it("use the Zod of the app", () => {
    // The app's schemas go through these packages. With a second version of Zod, tsc compares the types of both until
    // it runs out of memory. The two command line tools never see a schema of the app.
    const tools = ["@talvy/benchmark", "@talvy/cli"];
    const libraries = packages.filter(({ manifest }) => !tools.includes(manifest.name));
    expect(libraries.map(({ manifest }) => [manifest.name, manifest.peerDependencies?.["zod"]])).toEqual(
      libraries.map(({ manifest }) => [manifest.name, "^4.5.0"]),
    );
  });

  it("load in plain Node.js, where a bundler doesn't correct their imports", () => {
    const entries = packages.flatMap(({ dir, manifest }) =>
      Object.values(manifest.exports).map((entry) => pathToFileURL(join(dir, entry.default)).href),
    );
    const script = `
      const results = await Promise.allSettled(${JSON.stringify(entries)}.map((entry) => import(entry)));
      console.log(JSON.stringify(results.flatMap(({ reason }) => (reason === undefined ? [] : [String(reason)]))));
    `;
    const output = execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
    expect(JSON.parse(output)).toEqual([]);
  });

  it.each(packages)("$manifest.name accepts any compatible version of the other Talvy packages", ({ manifest }) => {
    // An exact version would install a second copy of @talvy/core after a partial upgrade, and isTalvyError would miss
    // the errors of the other copy.
    const ranges = Object.entries({ ...manifest.dependencies, ...manifest.peerDependencies })
      .filter(([name]) => name.startsWith("@talvy/"))
      .map(([, range]) => range);
    expect(ranges.filter((range) => range !== "workspace:^")).toEqual([]);
  });

  it.each(packages)("$manifest.name has a README whose code uses real exports", ({ dir, manifest }) => {
    const readme = readFileSync(join(dir, "README.md"), "utf8");
    expect(readme.startsWith(`# ${manifest.name}\n`)).toBe(true);
    expect(readme).toMatch(manifest.bin === undefined ? /^npm install .*@talvy\//m : /^npx @talvy\/cli /m);
    // An unscoped "npx talvy" would download somebody else's package.
    expect(readme).not.toMatch(/\bnpx talvy\b/);
    expect(readme).not.toMatch(SCRIPT_WITHOUT_AWAIT);
    // npm resolves relative links only for packages with a repository address.
    expect(readme).not.toMatch(/\]\((?!https:\/\/|#)/);
    expect(findMissingExports(readDocumentedExports(readme))).toEqual([]);
  });
});

describe("the guides", () => {
  const guides = Object.fromEntries(
    ["README.md", ...readdirSync(join(repoRoot, "docs")).map((file) => `docs/${file}`)].map((file) => [
      file,
      readFileSync(join(repoRoot, file), "utf8"),
    ]),
  );

  it("are linked from the README and have no broken links", () => {
    const links = readLinks(guides, (path) => existsSync(join(repoRoot, path)));
    expect(links.filter((link) => link.isBroken)).toEqual([]);
    expect(links.filter((link) => link.from === "README.md").map((link) => link.target)).toEqual(
      expect.arrayContaining(Object.keys(guides).filter((file) => file.startsWith("docs/"))),
    );
  });

  it.each(Object.entries(guides))("%s names only commands and exports that exist", (_file, text) => {
    expect(text).not.toMatch(/\bnpx talvy\b/);
    expect(text).not.toMatch(SCRIPT_WITHOUT_AWAIT);
    expect(findMissingExports(readDocumentedExports(text))).toEqual([]);
  });
});

describe("the website", () => {
  it("shows the command of this package and what it prints today", async () => {
    const section = readFileSync(join(repoRoot, "apps/web/src/sections/Start.tsx"), "utf8");
    const printed: string[] = [];
    const io = { stdout: (line: string) => void printed.push(line), stderr: (line: string) => void printed.push(line) };

    expect(await runCli(["init", "--dir", join(repoRoot, "apps/web"), "--dry-run"], io)).toBe(0);
    expect(printed.join("\n")).toContain(/const OUTPUT = `([^`]+)`/.exec(section)?.[1]);
    expect(section).toContain('command="npx @talvy/cli init --dry-run"');
  });
});
