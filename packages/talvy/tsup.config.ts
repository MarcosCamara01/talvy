import { defineConfig } from "tsup";

export default defineConfig([
  {
    entry: ["src/**/*.ts", "!src/cli.ts"],
    format: ["esm"],
    dts: true,
    clean: true,
    target: "es2023",
  },
  {
    entry: { cli: "src/cli.ts" },
    format: ["esm"],
    dts: false,
    clean: false,
    target: "es2023",
    banner: {
      js: "#!/usr/bin/env node",
    },
  },
]);
