import { existsSync, readFileSync, readdirSync } from "node:fs";
import { isBuiltin } from "node:module";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { findMissingExports, readDocumentedExports, readManifest, repoRoot } from "./documented-exports.js";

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

describe("packages on npm", () => {
  it("are ten and share one version", () => {
    expect(packages.map(({ manifest }) => manifest.name)).toHaveLength(10);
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

  it.each(packages)("$manifest.name declares exactly the packages that its build imports", ({ dir, manifest }) => {
    const declared = Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies });
    expect([...findImportedPackages(join(dir, "dist"))].sort()).toEqual(declared.sort());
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
    // npm resolves relative links only for packages with a repository address.
    expect(readme).not.toMatch(/\]\((?!https:\/\/|#)/);
    expect(findMissingExports(readDocumentedExports(readme))).toEqual([]);
  });
});
