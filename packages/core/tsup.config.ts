import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    client: "src/client.ts",
    http: "src/http.ts",
  },
  format: ["esm"],
  dts: true,
  sourcemap: true,
  clean: true,
});
