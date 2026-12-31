import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig, devices } from "@playwright/test";

const PREVIEW_HOST = "127.0.0.1";
const PREVIEW_PORT = 4173;
const PREVIEW_URL = `http://${PREVIEW_HOST}:${PREVIEW_PORT}`;
const DIST_INDEX_PATH = resolve(import.meta.dirname, "dist/index.html");
const PREVIEW_COMMAND = existsSync(DIST_INDEX_PATH)
  ? `npx vite preview --host ${PREVIEW_HOST} --port ${PREVIEW_PORT} --strictPort`
  : `npm run build && npx vite preview --host ${PREVIEW_HOST} --port ${PREVIEW_PORT} --strictPort`;

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  forbidOnly: Boolean(process.env["CI"]),
  retries: 0,
  workers: process.env["CI"] ? 2 : undefined,
  reporter: [["list"], ["html", { open: "never", outputFolder: "playwright-report" }]],
  snapshotPathTemplate:
    "{testDir}/{testFileDir}/{testFileName}-snapshots/{arg}-{projectName}-{platform}{ext}",
  expect: {
    timeout: 10_000,
    toHaveScreenshot: {
      animations: "disabled",
      maxDiffPixelRatio: 0.015,
    },
  },
  use: {
    baseURL: PREVIEW_URL,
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
      },
    },
  ],
  webServer: {
    command: PREVIEW_COMMAND,
    url: PREVIEW_URL,
    reuseExistingServer: !process.env["CI"],
    timeout: 120_000,
  },
});
