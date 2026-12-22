import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  workers: 4,
  retries: 0,
  timeout: 30_000,
  use: {
    baseURL: "http://127.0.0.1:3201",
    trace: "retain-on-failure",
    ...devices["Desktop Chrome"],
    channel: "chrome",
    viewport: { width: 1440, height: 900 },
    launchOptions: { args: ["--enable-unsafe-webgpu"] },
  },
  webServer: {
    command: "pnpm exec next start -p 3201",
    url: "http://127.0.0.1:3201",
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
