import { existsSync } from "node:fs";
import { chromium, defineConfig, devices } from "@playwright/test";

const parsedPort = Number(process.env["E2E_PORT"]);
const e2ePort =
  Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 4173;
const baseURL = `http://127.0.0.1:${e2ePort}`;
const isCi = Boolean(process.env["CI"]);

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
  outputDir: "test-results",
  fullyParallel: true,
  forbidOnly: isCi,
  retries: isCi ? 2 : 0,
  workers: isCi ? 2 : undefined,
  timeout: 60_000,
  reporter: [
    ["list"],
    ["html", { outputFolder: "playwright-report", open: "never" }],
    ["json", { outputFile: "test-results/playwright-results.json" }],
  ],
  snapshotPathTemplate:
    "{testDir}/{testFileDir}/{testFileName}-snapshots/{arg}-{projectName}-{platform}{ext}",
  expect: {
    timeout: 15_000,
    toHaveScreenshot: {
      animations: "disabled",
      maxDiffPixelRatio: 0.015,
    },
  },
  use: {
    baseURL,
    serviceWorkers: "block",
    reducedMotion: "reduce",
    locale: "he-IL",
    timezoneId: "UTC",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        launchOptions: {
          ...(executablePath ? { executablePath } : {}),
          args: ["--no-sandbox"],
        },
      },
    },
    {
      name: "mobile-webkit",
      testMatch: [
        "**/smoke.spec.ts",
        "**/rtl-ltr-and-mobile-input.spec.ts",
        "**/focus-accessibility.spec.ts",
        "**/narrow-viewport-reflow.spec.ts",
        "**/solo-vs-bots.spec.ts",
        "**/daily-challenge-archive.spec.ts",
      ],
      use: {
        ...devices["iPhone 14"],
        hasTouch: true,
        isMobile: true,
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
