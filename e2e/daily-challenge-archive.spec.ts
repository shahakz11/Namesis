import { expect, test } from "@playwright/test";
import { getDailyChallengeStorageKey } from "../src/network/storageKeys";
import {
  advanceClockUntil,
  advanceInputToResults,
  advanceThroughCountdownToInput,
  attachE2eTelemetry,
  IL_INSIGHTS_SHARD_PATTERN,
  IL_NAMES_DB_ASSET_PATTERN,
} from "./helpers";

const FIXED_DAILY_DATE_KEY = "2026-06-15";
const ARCHIVE_DATE_KEY = "2026-06-14";
const FIXED_DAILY_TIME = new Date(`${FIXED_DAILY_DATE_KEY}T12:00:00.000Z`);

async function completeFiveRoundDailyMatch(
  page: import("@playwright/test").Page,
  round1Name: string,
): Promise<void> {
  for (let roundNum = 1; roundNum <= 5; roundNum += 1) {
    await advanceThroughCountdownToInput(page);

    // Round 1 of Daily Challenge is always the unconstrained warm-up (`none`),
    // so submitting a known valid name guarantees a scored entry and insights shard fetch.
    if (roundNum === 1) {
      await page.locator("#inp-guess").fill(round1Name);
      await page.locator("#btn-submit-guess").click();
    }

    await advanceInputToResults(page);
    await expect(page.locator("#btn-next-round")).toBeVisible();
    await page.locator("#btn-next-round").click();
  }
}

test.describe("Daily Challenge and Daily Archive E2E against production bundle", () => {
  test("completes fixed-date Daily Challenge, persists completion, filters unplayed archive dates, and chains archive puzzles", async ({
    page,
  }) => {
    const telemetry = await attachE2eTelemetry(page);
    await page.clock.install({ time: FIXED_DAILY_TIME });

    await page.goto("/?lang=en");
    await expect(page.locator("#btn-daily-challenge")).toBeVisible();

    // Launch today's fixed-date Daily Challenge
    await page.locator("#btn-daily-challenge").click();
    await completeFiveRoundDailyMatch(page, "דוד");

    // Verify Daily Challenge Podium summary renders
    await expect(page.locator("#podium-daily-summary-card")).toBeVisible();
    await expect(page.locator("#podium-daily-rarity-grid")).toBeVisible();

    // Verify completion persisted in localStorage under getDailyChallengeStorageKey("IL")
    const storageKey = getDailyChallengeStorageKey("IL");
    const persistedToday = await page.evaluate(
      ({ key, dateKey }) => {
        const raw = window.localStorage.getItem(key);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as {
          history?: Record<string, { dateKey?: string; score?: number; rounds?: string[] }>;
        };
        return parsed.history?.[dateKey] ?? null;
      },
      { key: storageKey, dateKey: FIXED_DAILY_DATE_KEY },
    );
    expect(persistedToday).not.toBeNull();
    expect(persistedToday?.dateKey).toBe(FIXED_DAILY_DATE_KEY);
    expect(persistedToday?.rounds).toHaveLength(5);

    // Open #daily-hub-modal from Podium
    await expect(page.locator("#btn-podium-daily-hub")).toBeVisible();
    await page.locator("#btn-podium-daily-hub").click();
    await expect(page.locator("#daily-hub-modal")).toBeVisible();

    // Switch to Archive tab and toggle #daily-archive-unplayed-toggle
    await page.locator("#daily-hub-tab-archive").click();
    await expect(page.locator("#daily-hub-archive-grid")).toBeVisible();

    const unplayedToggle = page.locator("#daily-archive-unplayed-toggle");
    await expect(unplayedToggle).toBeVisible();
    await expect(unplayedToggle).toHaveAttribute("aria-pressed", "false");
    await unplayedToggle.click();
    await expect(unplayedToggle).toHaveAttribute("aria-pressed", "true");

    // Completed date (2026-06-15) must be dimmed while unplayed date (2026-06-14) stays active
    const completedDayBtn = page.locator(
      `#daily-hub-archive-grid button[data-date-key="${FIXED_DAILY_DATE_KEY}"]`,
    );
    await expect(completedDayBtn).toHaveAttribute("data-archive-dimmed", "true");

    const unplayedArchiveBtn = page.locator(
      `#daily-hub-archive-grid button[data-date-key="${ARCHIVE_DATE_KEY}"][data-archive-status="unplayed"]`,
    );
    await expect(unplayedArchiveBtn).toBeVisible();
    await expect(unplayedArchiveBtn).toHaveAttribute("data-archive-dimmed", "false");

    // Select the unplayed archive date and launch it
    await unplayedArchiveBtn.click();
    const archiveActionBtn = page.locator("#daily-archive-action-btn");
    await expect(archiveActionBtn).toHaveAttribute("data-date-key", ARCHIVE_DATE_KEY);
    await expect(archiveActionBtn).toHaveAttribute("data-action", "play");
    await archiveActionBtn.click();

    // Complete the archive puzzle
    await completeFiveRoundDailyMatch(page, "נועה");

    // Verify archive podium shows archive badge and next-unplayed chain CTA
    await expect(page.locator("#podium-daily-archive-pill")).toBeVisible();
    const playNextUnplayedBtn = page.locator("#btn-podium-play-next-unplayed");
    await expect(playNextUnplayedBtn).toBeVisible();

    // Verify archive puzzle completion persisted in localStorage
    const persistedArchive = await page.evaluate(
      ({ key, dateKey }) => {
        const raw = window.localStorage.getItem(key);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as {
          history?: Record<string, { dateKey?: string; rounds?: string[] }>;
        };
        return parsed.history?.[dateKey] ?? null;
      },
      { key: storageKey, dateKey: ARCHIVE_DATE_KEY },
    );
    expect(persistedArchive).not.toBeNull();
    expect(persistedArchive?.dateKey).toBe(ARCHIVE_DATE_KEY);
    expect(persistedArchive?.rounds).toHaveLength(5);

    // Chain directly into the next unplayed archive puzzle
    await playNextUnplayedBtn.click();
    await advanceThroughCountdownToInput(page);
    await expect(page.locator("#input-daily-badge")).toBeVisible();

    // Ensure at least one IL insights shard HTTP 200 completed
    await advanceClockUntil(page, async () => telemetry.hasHttp200(IL_INSIGHTS_SHARD_PATTERN), {
      stepMs: 500,
      maxSteps: 10,
      description: "IL name-insights shard HTTP 200 fetch",
    });

    telemetry.expectHttp200(IL_NAMES_DB_ASSET_PATTERN, "IL names-db chunk");
    telemetry.expectHttp200(IL_INSIGHTS_SHARD_PATTERN, "IL name-insights shard");
    telemetry.expectNoPageErrors();
  });
});
