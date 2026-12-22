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
    external: [
      "playwright",
      "@ai-sdk/anthropic",
      "@ai-sdk/openai",
      "@ai-sdk/openai-compatible",
      "@modelcontextprotocol/sdk",
      "ai",
    ],
  },
  {
    entry: {
      "browser-mcp-stdio": "src/browser-mcp-stdio.ts",
    },
    format: ["esm"],
    dts: false,
    sourcemap: true,
    clean: false,
    target: "es2023",
    external: [
      "playwright",
      "@ai-sdk/anthropic",
      "@ai-sdk/openai",
      "@ai-sdk/openai-compatible",
      "@modelcontextprotocol/sdk",
      "ai",
    ],
  },
]);
