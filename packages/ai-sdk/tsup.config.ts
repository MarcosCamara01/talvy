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
    external: ["ai", "@ai-sdk/react", "react", "react-dom"],
  },
  {
    entry: {
      client: "src/client.tsx",
    },
    format: ["esm"],
    dts: true,
    sourcemap: true,
    clean: false,
    target: "es2023",
    external: ["ai", "@ai-sdk/react", "react", "react-dom"],
    banner: {
      js: '"use client";',
    },
  },
]);
