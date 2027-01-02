import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, expectTypeOf, it } from "vitest";
import type * as scopedAiSdk from "@talvy/ai-sdk";
import type * as scopedClient from "@talvy/client";
import type * as scopedCore from "@talvy/core";
import type * as scopedPg from "@talvy/drizzle/pg";
import type * as scopedReact from "@talvy/react";
import type * as root from "talvy";
import type * as aiSdk from "talvy/ai-sdk";
import type * as client from "talvy/client";
import type * as core from "talvy/core";
import type * as pg from "talvy/drizzle/pg";
import type * as react from "talvy/react";

interface Manifest {
  readonly version: string;
  readonly exports: Readonly<Record<string, unknown>>;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
  readonly peerDependenciesMeta?: Readonly<Record<string, { readonly optional?: boolean }>>;
}

const packageDir = fileURLToPath(new URL("..", import.meta.url));
const readManifest = (folder: string): Manifest =>
  JSON.parse(readFileSync(new URL(`../../${folder}/package.json`, import.meta.url), "utf8"));

const manifest = readManifest("talvy");
const libraries = ["core", "drizzle", "prisma", "client", "react", "next", "mcp", "ai-sdk"];
const subpathsOf = (folder: string) => Object.keys(readManifest(folder).exports).map((path) => path.slice(1));

describe("talvy", () => {
  it("has a subpath for every entry point of the libraries, and nothing else", () => {
    const expected = libraries.flatMap((folder) => subpathsOf(folder).map((path) => `./${folder}${path}`));
    expect(Object.keys(manifest.exports).toSorted()).toEqual([".", ...expected].toSorted());
  });

  it("gives the same objects as the scoped packages, so instanceof works across both", () => {
    const pairs = [
      ["talvy", "@talvy/core"],
      ...libraries.flatMap((folder) =>
        subpathsOf(folder).map((path) => [`talvy/${folder}${path}`, `@talvy/${folder}${path}`]),
      ),
    ];
    const script = `
      const broken = [];
      for (const [name, scoped] of ${JSON.stringify(pairs)}) {
        const [a, b] = await Promise.all([import(name), import(scoped)]);
        const keys = Object.keys(b);
        const same = keys.length > 0 && keys.length === Object.keys(a).length && keys.every((key) => a[key] === b[key]);
        if (!same) broken.push(name);
      }
      console.log(JSON.stringify(broken));
    `;
    const output = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: packageDir,
      encoding: "utf8",
    });
    expect(JSON.parse(output)).toEqual([]);
  });

  it("keeps the types", () => {
    expectTypeOf<typeof root.createTalvyRuntime>().toEqualTypeOf<typeof scopedCore.createTalvyRuntime>();
    expectTypeOf<typeof core.defineAction>().toEqualTypeOf<typeof scopedCore.defineAction>();
    expectTypeOf<core.TalvyContext>().toEqualTypeOf<scopedCore.TalvyContext>();
    expectTypeOf<typeof pg.createDrizzlePgEntity>().toEqualTypeOf<typeof scopedPg.createDrizzlePgEntity>();
    expectTypeOf<typeof client.createTalvyClient>().toEqualTypeOf<typeof scopedClient.createTalvyClient>();
    expectTypeOf<typeof react.TalvyProvider>().toEqualTypeOf<typeof scopedReact.TalvyProvider>();
    expectTypeOf<typeof aiSdk.talvyToAiTools>().toEqualTypeOf<typeof scopedAiSdk.talvyToAiTools>();
    expectTypeOf<typeof root.createTalvyRuntime>().not.toBeAny();
  });

  it("asks only for zod, and repeats the peer ranges of the libraries", () => {
    const ranges = Object.assign({}, ...libraries.map((folder) => readManifest(folder).peerDependencies));
    expect(manifest.peerDependencies).toEqual(ranges);
    // npm installs the required peers of a dependency too, so one of these would put Next.js into every app.
    for (const folder of ["talvy", ...libraries]) {
      const { peerDependencies = {}, peerDependenciesMeta = {} } = readManifest(folder);
      const required = Object.keys(peerDependencies).filter((name) => peerDependenciesMeta[name]?.optional !== true);
      expect([folder, required]).toEqual([folder, ["zod"]]);
    }
  });

  it("runs @talvy/cli as its command and passes on the exit code", () => {
    const run = (...args: string[]) =>
      spawnSync(process.execPath, [`${packageDir}/dist/cli.js`, ...args], { encoding: "utf8" });
    expect(run("--version")).toMatchObject({ status: 0, stdout: `${readManifest("cli").version}\n` });
    expect(run("no-such-command").status).toBe(1);
  });

  it("does not export internal WebMCP helpers from talvy/client/webmcp", () => {
    const script = `
      const mod = await import("talvy/client/webmcp");
      console.log(JSON.stringify("registerWebMcpClientActionTools" in mod));
    `;
    const output = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: packageDir,
      encoding: "utf8",
    });
    expect(JSON.parse(output)).toBe(false);
  });
});
