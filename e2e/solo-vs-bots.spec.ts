import { expect, test } from "@playwright/test";
import { getSoloCheckpointStorageKey } from "../src/network/storageKeys";
import {
  advanceClockUntil,
  advanceInputToResults,
  advanceThroughCountdownToInput,
  attachE2eTelemetry,
  IL_INSIGHTS_SHARD_PATTERN,
  IL_NAMES_DB_ASSET_PATTERN,
  US_INSIGHTS_SHARD_PATTERN,
  US_NAMES_DB_BIN_ASSET_PATTERN,
} from "./helpers";

const FIXED_SOLO_TIME = new Date("2026-06-15T10:00:00.000Z");

test.describe("Solo vs Bots E2E against production bundle", () => {
  test("completes full IL Solo match with real mid-round reload checkpoint resume and HTTP asset fetches", async ({
    page,
  }) => {
    const telemetry = await attachE2eTelemetry(page);
    await page.clock.install({ time: FIXED_SOLO_TIME });

    await page.goto("/?lang=en");
    await expect(page.locator("#btn-solo-quick-play")).toBeVisible();

    // Enter Solo vs Bots lobby
    await page.locator("#btn-solo-quick-play").click();
    await expect(page.locator("#solo-setup-card")).toBeVisible();
    await expect(page.locator("#btn-start-game")).toBeVisible();

    // Configure 3 rounds and No Constraints so deterministic names score cleanly on every round
    await page.locator('label:has(input[name="lobby-rounds"][value="3"])').click();
    await page.locator("#btn-mode-none").click();

    // Start match -> verify countdown phase
    await page.locator("#btn-start-game").click();
    await expect(page.locator("#countdown-number")).toBeVisible();

    // Advance countdown into Round 1 input phase
    await advanceThroughCountdownToInput(page);

    // Advance timer by 5s so remaining time drops and checkpoint updates
    const initialTimerSec = Number(await page.locator("#timer-seconds").textContent());
    await page.clock.runFor(5_000);
    const tickedTimerSec = Number(await page.locator("#timer-seconds").textContent());
    expect(tickedTimerSec).toBeLessThan(initialTimerSec);

    // Verify country-scoped Solo checkpoint is persisted in localStorage before reload
    const ilSoloCheckpointKey = getSoloCheckpointStorageKey("IL");
    const checkpointBeforeReload = await page.evaluate(
      (key) => window.localStorage.getItem(key),
      ilSoloCheckpointKey,
    );
    expect(checkpointBeforeReload).not.toBeNull();

    // Real browser reload mid-round -> boots fresh through initAppBootstrap()
    await page.reload();
    await expect(page.locator("#home-solo-resume-strip")).toBeVisible();
    await expect(page.locator("#btn-resume-solo")).toBeVisible();

    // Restore paused checkpoint
    await page.locator("#btn-resume-solo").click();
    await expect(page.locator("#paused-banner")).toBeVisible();
    await expect(page.locator("#btn-resume-paused-round")).toBeVisible();

    // Timer must stay frozen while paused
    const pausedTimerBefore = await page.locator("#timer-seconds").textContent();
    await page.clock.runFor(6_000);
    expect(await page.locator("#timer-seconds").textContent()).toBe(pausedTimerBefore);

    // Resume paused round cleanly
    await page.locator("#btn-resume-paused-round").click();
    await expect(page.locator("#paused-banner")).toBeHidden();

    // Play through all 3 rounds: submit valid Hebrew names and advance through results to podium
    const hebrewNames = ["דוד", "נועה", "עומר"];
    for (let roundIndex = 0; roundIndex < hebrewNames.length; roundIndex += 1) {
      const nameToSubmit = hebrewNames[roundIndex];
      expect(nameToSubmit).toBeTruthy();

      if (roundIndex > 0) {
        await advanceThroughCountdownToInput(page);
      }

      await page.locator("#inp-guess").fill(nameToSubmit ?? "דוד");
      await page.locator("#btn-submit-guess").click();

      await advanceInputToResults(page);

      // Wait for insights card & shard fetch on at least the first results screen
      if (roundIndex === 0) {
        await expect(page.locator("#winner-insights-card")).toBeVisible();
        await advanceClockUntil(page, async () => telemetry.hasHttp200(IL_INSIGHTS_SHARD_PATTERN), {
          stepMs: 500,
          maxSteps: 10,
          description: "IL name-insights shard HTTP 200 fetch",
        });
      }

      await expect(page.locator("#btn-next-round")).toBeVisible();
      await page.locator("#btn-next-round").click();
    }

    // Verify Podium screen renders final standings and solo career stats
    await expect(page.locator("#podium-grid")).toBeVisible();
    await expect(page.locator("#podium-standings-card")).toBeVisible();
    await expect(page.locator("#podium-solo-stats-strip")).toBeVisible();

    // Verify checkpoint was cleared upon match completion
    const checkpointAfterFinish = await page.evaluate(
      (key) => window.localStorage.getItem(key),
      ilSoloCheckpointKey,
    );
    expect(checkpointAfterFinish).toBeNull();

    // Network & error assertions
    telemetry.expectHttp200(IL_NAMES_DB_ASSET_PATTERN, "IL names-db chunk");
    telemetry.expectHttp200(IL_INSIGHTS_SHARD_PATTERN, "IL name-insights shard");
    telemetry.expectNoPageErrors();
  });

  test("switches to the US dataset in production, fetches names-db-us.bin and US insight shards, and scores SSA names", async ({
    page,
  }) => {
    const telemetry = await attachE2eTelemetry(page);
    await page.clock.install({ time: FIXED_SOLO_TIME });

    await page.goto("/?lang=en");
    const countryTrigger = page.locator("#btn-home-country-trigger");
    await expect(countryTrigger).toBeVisible();

    // Switch dataset country to US via the compact 4-country picker
    await countryTrigger.click();
    await expect(page.locator("#btn-home-country-US")).toBeVisible();
    await page.locator("#btn-home-country-US").click();
    await expect(countryTrigger).toHaveAttribute("data-home-country", "US");

    // Start Solo vs Bots in US mode
    await page.locator("#btn-solo-quick-play").click();
    await expect(page.locator("#solo-setup-card")).toBeVisible();
    await page.locator('label:has(input[name="lobby-rounds"][value="3"])').click();
    await page.locator("#btn-mode-none").click();

    await page.locator("#btn-start-game").click();
    await advanceThroughCountdownToInput(page);

    // Submit a valid US SSA name
    await page.locator("#inp-guess").fill("Liam");
    await page.locator("#btn-submit-guess").click();

    await advanceInputToResults(page);

    // Verify US insights card renders and US assets were delivered over HTTP 200
    await expect(page.locator("#winner-insights-card")).toBeVisible();
    await advanceClockUntil(
      page,
      async () =>
        telemetry.hasHttp200(US_NAMES_DB_BIN_ASSET_PATTERN) &&
        telemetry.hasHttp200(US_INSIGHTS_SHARD_PATTERN),
      {
        stepMs: 500,
        maxSteps: 12,
        description: "US names-db-us.bin and US name-insights shard HTTP 200 fetches",
      },
    );

    // Verify submitted US name appears on the round results screen and scored points on the leaderboard
    await expect(page.locator("main")).toContainText("Liam");
    await expect(page.locator("#leaderboard-card")).toContainText("pts");

    telemetry.expectHttp200(US_NAMES_DB_BIN_ASSET_PATTERN, "US names-db-us.bin binary");
    telemetry.expectHttp200(US_INSIGHTS_SHARD_PATTERN, "US name-insights shard");
    telemetry.expectNoPageErrors();
  });
});
