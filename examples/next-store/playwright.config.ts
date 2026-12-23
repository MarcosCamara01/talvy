import { defineConfig, devices } from "@playwright/test";

// `e2e/benchmark-store.spec.ts` loads the benchmark config, which reads where the store is from here.
process.env["TALVY_BENCHMARK_URL"] = "http://127.0.0.1:3101";
process.env["TALVY_BENCHMARK_DB"] = new URL("./data/e2e-benchmark.db", import.meta.url).href;

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 45_000,
  use: {
    baseURL: "http://127.0.0.1:3100",
    trace: "retain-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
  webServer: [
    {
      command: "TALVY_MOCK_LLM=1 TALVY_DB_URL=file:./data/e2e.db pnpm start",
      url: "http://127.0.0.1:3100",
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      command: "TALVY_SEED_PROFILE=benchmark TALVY_DB_URL=file:./data/e2e-benchmark.db pnpm exec next start -p 3101",
      url: "http://127.0.0.1:3101/store",
      reuseExistingServer: false,
      timeout: 60_000,
    },
  ],
});
