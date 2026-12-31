import { defineConfig, devices } from "@playwright/test";

const parsedPort = Number(process.env["E2E_PORT"]);
const e2ePort =
  Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 4173;
const baseURL = `http://127.0.0.1:${e2ePort}`;
const isCi = Boolean(process.env["CI"]);

export default defineConfig({
  testDir: "./e2e",
  outputDir: "test-results",
  fullyParallel: false,
  workers: 1,
  forbidOnly: isCi,
  retries: isCi ? 2 : 0,
  timeout: 60_000,
  expect: {
    timeout: 15_000,
  },
  reporter: [["list"], ["html", { outputFolder: "playwright-report", open: "never" }]],
  use: {
    baseURL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        launchOptions: {
          args: ["--no-sandbox"],
        },
      },
    },
  ],
  webServer: {
    command: "node dist-server/server/index.js",
    url: `${baseURL}/api/ready`,
    env: {
      PORT: String(e2ePort),
    },
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
