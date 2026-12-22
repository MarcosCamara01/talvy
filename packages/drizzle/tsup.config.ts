import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    pg: "src/pg.ts",
    mysql: "src/mysql.ts",
  },
  format: ["esm"],
  dts: true,
  sourcemap: true,
  clean: true,
  target: "es2023",
  external: ["drizzle-orm", "@libsql/client", "@electric-sql/pglite"],
});
