import { existsSync } from "node:fs";
import { chromium, defineConfig } from "@playwright/test";

const E2E_PORT = Number(process.env["E2E_PORT"] ?? 4179);
const BASE_URL = `http://127.0.0.1:${E2E_PORT}`;

function resolveChromiumExecutablePath(): string | undefined {
  const configured = process.env["PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH"];
  if (configured && existsSync(configured)) {
    return configured;
  }

  const playwrightBundled = chromium.executablePath();
  if (existsSync(playwrightBundled)) {
    return undefined;
  }

  const fallbacks = ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
  for (const candidate of fallbacks) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  return undefined;
}

const executablePath = resolveChromiumExecutablePath();

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  forbidOnly: Boolean(process.env["CI"]),
  retries: process.env["CI"] ? 1 : 0,
  workers: 1,
  timeout: 60_000,
  expect: {
    timeout: 15_000,
  },
  reporter: process.env["CI"] ? [["list"], ["html", { open: "never" }]] : [["list"]],
  use: {
    baseURL: BASE_URL,
    headless: true,
    serviceWorkers: "block",
    viewport: { width: 1280, height: 800 },
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    launchOptions: {
      ...(executablePath ? { executablePath } : {}),
      args: ["--no-sandbox"],
    },
  },
  projects: [
    {
      name: "chromium",
      use: {
        browserName: "chromium",
      },
    },
  ],
  webServer: {
    command: "node dist-server/server/index.js",
    url: `${BASE_URL}/api/ready`,
    env: {
      ...process.env,
      PORT: String(E2E_PORT),
    },
    reuseExistingServer: !process.env["CI"],
    timeout: 30_000,
  },
});
