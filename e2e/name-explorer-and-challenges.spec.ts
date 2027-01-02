import {
  advanceInputToResults,
  advanceThroughCountdownToInput,
  expect,
  IL_INSIGHTS_SHARD_PATTERN,
  IL_NAMES_DB_ASSET_PATTERN,
  test,
  US_INSIGHTS_SHARD_PATTERN,
  US_NAMES_DB_BIN_ASSET_PATTERN,
} from "./helpers";

const FIXED_TEST_TIME = new Date("2026-06-15T10:00:00.000Z");

test.describe("Name Explorer, seeded Solo challenges, and Untimed Solo E2E", () => {
  test("Name Explorer searches IL and US datasets, triggers Surprise me, and loads insight shards over HTTP 200", async ({
    page,
    telemetry,
  }) => {
    await page.goto("/?lang=en", { waitUntil: "domcontentloaded" });

    const exploreBtn = page.locator("#btn-explore-names");
    await expect(exploreBtn).toBeVisible();
    await exploreBtn.click();

    const modal = page.locator("#name-explorer-modal");
    await expect(modal).toBeVisible();

    const searchInput = modal.locator("#inp-name-explorer-search");
    const surpriseBtn = modal.locator("#btn-name-explorer-surprise");
    const insightsCard = modal.locator("#name-explorer-insights-card");

    // Wait for default IL dataset suggestions and initial insights card + shard fetch
    await expect(modal.locator("[data-explorer-suggestion]").first()).toBeVisible();
    await expect(insightsCard).toBeVisible();
    await expect
      .poll(() => telemetry.hasHttp200(IL_INSIGHTS_SHARD_PATTERN), {
        message: "Expected IL name-insights shard HTTP 200 fetch on Name Explorer load",
      })
      .toBe(true);

    // Normalized prefix search in IL dataset
    await searchInput.fill("דו");
    const davidSuggestion = modal.locator('[data-explorer-suggestion="דוד"]');
    await expect(davidSuggestion).toBeVisible();
    await davidSuggestion.click();

    await expect(searchInput).toHaveValue("דוד");
    await expect(insightsCard).toBeVisible();
    await expect(insightsCard).toContainText("דוד");

    // Surprise me picks a different IL name and updates search input + insights card
    await expect(surpriseBtn).toBeEnabled();
    await surpriseBtn.click();
    await expect(searchInput).not.toHaveValue("דוד");
    const surprisedIlName = (await searchInput.inputValue()).trim();
    expect(surprisedIlName.length).toBeGreaterThan(0);
    await expect(insightsCard).toBeVisible();
    await expect(insightsCard).toContainText(surprisedIlName);

    // Switch dataset country from IL to US inside #name-explorer-country-toggle
    const countryToggle = modal.locator("#name-explorer-country-toggle");
    await expect(countryToggle).toBeVisible();
    const countryTrigger = countryToggle.locator("#btn-name-explorer-country-trigger");
    await expect(countryTrigger).toBeVisible();
    await countryTrigger.click();

    const usOption = modal.locator("#btn-name-explorer-country-US");
    await expect(usOption).toBeVisible();
    await usOption.click();
    await expect(countryTrigger).toHaveAttribute("data-explorer-country", "US");

    // Cross-script Hebrew query stays visible and renders empty state with one-click Clear
    await expect(searchInput).toHaveValue(surprisedIlName);
    await expect(modal.locator("#name-explorer-empty-state")).toBeVisible();
    await modal.locator("#btn-name-explorer-empty-clear").click();

    // Verify US binary dataset and US insight shard load over HTTP 200
    await expect(modal.locator("[data-explorer-suggestion]").first()).toBeVisible();
    await expect
      .poll(
        () =>
          telemetry.hasHttp200(US_NAMES_DB_BIN_ASSET_PATTERN) &&
          telemetry.hasHttp200(US_INSIGHTS_SHARD_PATTERN),
        {
          message: "Expected US names-db-us.bin and US insights shard HTTP 200 fetches",
        },
      )
      .toBe(true);

    // Search US name with case-insensitive prefix and select match
    await searchInput.fill("lia");
    const liamSuggestion = modal.locator('[data-explorer-suggestion="Liam"]');
    await expect(liamSuggestion).toBeVisible();
    await liamSuggestion.click();
    await expect(searchInput).toHaveValue("Liam");
    await expect(insightsCard).toContainText("Liam");

    // Add a second name via + Compare name and verify multi-series SVG + summary table
    await modal.locator("#btn-name-explorer-compare-add").click();
    await searchInput.fill("Olivia");
    await modal.locator('[data-explorer-suggestion="Olivia"]').click();
    await expect(modal.locator("[data-compare-chip]")).toHaveCount(2);
    await expect(modal.locator("svg[data-multi-series-chart='true']")).toBeVisible();
    await expect(modal.locator("[data-comparison-table='true']")).toBeVisible();

    // Remove comparison chip to return cleanly to single-name mode
    await modal.locator('[data-compare-remove="Olivia"]').click();
    await expect(modal.locator("[data-compare-chip]")).toHaveCount(1);
    await expect(modal.locator("[data-comparison-table='true']")).toHaveCount(0);

    // Surprise me updates to a different US name
    await surpriseBtn.click();
    await expect(searchInput).not.toHaveValue("Liam");
    const surprisedUsName = (await searchInput.inputValue()).trim();
    expect(surprisedUsName.length).toBeGreaterThan(0);

    telemetry.expectHttp200(IL_NAMES_DB_ASSET_PATTERN, "IL names-db chunk");
    telemetry.expectHttp200(IL_INSIGHTS_SHARD_PATTERN, "IL name-insights shard");
    telemetry.expectHttp200(US_NAMES_DB_BIN_ASSET_PATTERN, "US names-db-us.bin binary");
    telemetry.expectHttp200(US_INSIGHTS_SHARD_PATTERN, "US name-insights shard");
  });

  test("?solo= deep-link banner supports dismiss and accept flows and renders Podium comparison cards", async ({
    page,
  }) => {
    await page.clock.install({ time: FIXED_TEST_TIME });

    const challengeUrl = "/?solo=K7M4P2&c=IL&r=3&m=none&target=250&by=Dana&lang=en";

    // 1. Dismiss flow
    await page.goto(challengeUrl, { waitUntil: "domcontentloaded" });
    const banner = page.locator("#home-solo-challenge-banner");
    await expect(banner).toBeVisible();
    await expect(banner).toHaveAttribute("data-solo-seed", "K7M4P2");
    await expect(page.locator("#home-solo-challenge-heading")).toContainText("Dana");
    await expect(page.locator("#home-solo-challenge-target")).toContainText("250");

    await page.locator("#btn-dismiss-solo-challenge").click();
    await expect(banner).toBeHidden();

    // 2. Accept flow -> complete 3 seeded rounds -> verify Podium comparison and share cards
    await page.goto(challengeUrl, { waitUntil: "domcontentloaded" });
    await expect(banner).toBeVisible();

    await page.locator("#btn-accept-solo-challenge").click();

    const hebrewNames = ["דוד", "נועה", "עומר"];
    for (let roundIndex = 0; roundIndex < hebrewNames.length; roundIndex += 1) {
      const nameToSubmit = hebrewNames[roundIndex];
      expect(nameToSubmit).toBeTruthy();

      await advanceThroughCountdownToInput(page);
      await page.locator("#inp-guess").fill(nameToSubmit ?? "דוד");
      await page.locator("#btn-submit-guess").click();

      await advanceInputToResults(page);
      await expect(page.locator("#btn-next-round")).toBeVisible();
      await page.locator("#btn-next-round").click();
    }

    await expect(page.locator("#podium-grid")).toBeVisible();

    const comparisonCard = page.locator("#podium-solo-challenge-comparison");
    await expect(comparisonCard).toBeVisible();
    await expect(comparisonCard).toContainText("Dana");
    await expect(comparisonCard).toContainText("250");

    const challengeShareCard = page.locator("#podium-solo-challenge-card");
    await expect(challengeShareCard).toBeVisible();
    await expect(challengeShareCard).toHaveAttribute("data-solo-seed", "K7M4P2");
    await expect(page.locator("#podium-solo-challenge-meta-pill")).toContainText("#K7M4P2");
  });

  test("Untimed Solo mode renders #timer-pill[data-untimed='true'], never times out, and completes to Results", async ({
    page,
  }) => {
    await page.clock.install({ time: FIXED_TEST_TIME });

    await page.goto("/?lang=en", { waitUntil: "domcontentloaded" });
    await page.locator("#btn-solo-quick-play").click();
    await expect(page.locator("#solo-setup-card")).toBeVisible();

    // Configure 3 rounds, No Constraints, and Untimed (roundDurationSec: 0)
    await page.locator('label:has(input[name="lobby-rounds"][value="3"])').click();
    await page.locator("#btn-mode-none").click();
    await page.locator('label:has(input[name="lobby-timer"][value="0"])').click();

    await page.locator("#btn-start-game").click();
    await advanceThroughCountdownToInput(page);

    // Untimed pill is rendered and countdown bar fill is omitted
    const timerPill = page.locator('#timer-pill[data-untimed="true"]');
    await expect(timerPill).toBeVisible();
    await expect(page.locator("#timer-bar-fill")).toHaveCount(0);

    // Advancing virtual clock well past standard round duration must not end the round
    await page.clock.runFor(60_000);
    await expect(page.locator("#inp-guess")).toBeVisible();
    await expect(timerPill).toBeVisible();

    // Submit a valid Hebrew name and confirm round finishes cleanly to Results
    await page.locator("#inp-guess").fill("דוד");
    await page.locator("#btn-submit-guess").click();

    await advanceInputToResults(page);
    await expect(page.locator("#leaderboard-card")).toBeVisible();
    await expect(page.locator("main")).toContainText("דוד");
  });
});
