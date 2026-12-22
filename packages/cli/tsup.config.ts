import { defineConfig } from "tsup";

export default defineConfig([
  {
    entry: {
      index: "src/index.ts",
    },
    format: ["esm"],
    dts: true,
    sourcemap: true,
    clean: true,
    target: "es2023",
    external: ["typescript", "@talvy/benchmark"],
  },
  {
    entry: {
      cli: "src/cli.ts",
    },
    format: ["esm"],
    dts: false,
    sourcemap: true,
    clean: false,
    target: "es2023",
    external: ["typescript", "@talvy/benchmark"],
    banner: {
      js: "#!/usr/bin/env node",
    },
  },
]);
