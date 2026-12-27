import { defineConfig, devices } from "@playwright/test";

const webGpuArgs =
  process.platform === "linux"
    ? [
        "--enable-unsafe-webgpu",
        "--enable-features=Vulkan",
        "--use-vulkan=swiftshader",
        "--enable-unsafe-swiftshader",
        "--ignore-gpu-blocklist",
        "--disable-gpu-sandbox",
      ]
    : ["--enable-unsafe-webgpu"];

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  workers: process.env.CI ? 2 : 4,
  retries: 0,
  timeout: process.env.CI ? 45_000 : 30_000,
  use: {
    baseURL: "http://127.0.0.1:3201",
    trace: "retain-on-failure",
    ...devices["Desktop Chrome"],
    channel: "chrome",
    viewport: { width: 1440, height: 900 },
    launchOptions: { args: webGpuArgs },
  },
  webServer: {
    command: "pnpm exec next start -p 3201",
    url: "http://127.0.0.1:3201",
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
