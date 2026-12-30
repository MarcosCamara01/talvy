import { cpSync, existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig } from "tsup";

function copyBundledSkill(): void {
  const sourceDir = resolve(process.cwd(), "../../skills/talvy");
  const destDir = resolve(process.cwd(), "dist/skills/talvy");
  if (!existsSync(sourceDir)) {
    throw new Error(`Expected official Talvy skill at ${sourceDir}`);
  }
  mkdirSync(destDir, { recursive: true });
  cpSync(sourceDir, destDir, { recursive: true });
}

export default defineConfig([
  {
    entry: {
      index: "src/index.ts",
    },
    format: ["esm"],
    dts: true,
    sourcemap: true,
    target: "es2023",
    external: ["typescript", "@talvy/benchmark", "@talvy/core", "@talvy/mcp"],
    onSuccess: async () => {
      copyBundledSkill();
    },
  },
  {
    entry: {
      cli: "src/cli.ts",
    },
    format: ["esm"],
    dts: false,
    sourcemap: true,
    target: "es2023",
    external: ["typescript", "@talvy/benchmark", "@talvy/core", "@talvy/mcp"],
    banner: {
      js: "#!/usr/bin/env node",
    },
  },
  {
    entry: {
      "static/browser": "src/static/browser-loader.ts",
      "static/runtime": "src/static/browser-entry.ts",
    },
    format: ["iife"],
    platform: "browser",
    target: "es2022",
    noExternal: [/.*/],
    treeshake: true,
    minify: true,
    dts: false,
    sourcemap: false,
    outExtension: () => ({ js: ".js" }),
  },
]);
