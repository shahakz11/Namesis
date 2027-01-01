import { type BrowserContext, expect, type Page, type Response } from "@playwright/test";
import { HOW_TO_PLAY_SEEN_STORAGE_KEY } from "../src/network/storageKeys";

export const IL_NAMES_DB_ASSET_PATTERN = /\/assets\/names-db-(?!us-)[^/]+\.js$/i;
export const US_NAMES_DB_BIN_ASSET_PATTERN = /\/assets\/names-db-us-[^/]+\.bin$/i;
export const IL_INSIGHTS_SHARD_PATTERN = /\/assets\/name-insights-il-shard-\d+-[^/]+\.json$/i;
export const US_INSIGHTS_SHARD_PATTERN = /\/assets\/name-insights-us-shard-\d+-[^/]+\.json$/i;
export const ANY_INSIGHTS_SHARD_PATTERN =
  /\/assets\/name-insights-(?:il|us)-shard-\d+-[^/]+\.json$/i;

export interface RecordedAssetResponse {
  readonly url: string;
  readonly pathname: string;
  readonly status: number;
}

export interface PageTelemetry {
  readonly pageErrors: Error[];
  readonly responses: RecordedAssetResponse[];
  hasHttp200(pattern: RegExp): boolean;
  expectHttp200(pattern: RegExp, description: string): void;
  expectNoPageErrors(): void;
}

/**
 * Pre-seeds the How to Play onboarding seen flag in `localStorage` so E2E suites
 * that focus on other flows land directly on an interactive Home screen.
 */
export async function markHowToPlaySeen(target: Page | BrowserContext): Promise<void> {
  await target.addInitScript((storageKey: string) => {
    try {
      window.localStorage.setItem(storageKey, "1");
    } catch {
      // benign-catch: ignore restricted storage contexts
    }
  }, HOW_TO_PLAY_SEEN_STORAGE_KEY);
}

/**
 * Attaches deterministic offline-safe network guards and response/error recorders to a page:
 * - Blocks all non-local (third-party) origins so CI runs never depend on external services.
 * - Captures every same-origin HTTP response for production asset assertions.
 * - Captures every uncaught `pageerror` event.
 */
export async function attachE2eTelemetry(page: Page): Promise<PageTelemetry> {
  await markHowToPlaySeen(page);
  const pageErrors: Error[] = [];
  const responses: RecordedAssetResponse[] = [];

  page.on("pageerror", (error) => {
    pageErrors.push(error);
  });

  page.on("response", (response: Response) => {
    let pathname = "";
    try {
      pathname = new URL(response.url()).pathname;
    } catch {
      // benign-catch: ignore non-standard URLs such as data: or blob:
      return;
    }
    responses.push({
      url: response.url(),
      pathname,
      status: response.status(),
    });
  });

  await page.route("**/*", async (route) => {
    const requestUrl = route.request().url();
    if (
      requestUrl.startsWith("http://127.0.0.1:") ||
      requestUrl.startsWith("http://localhost:") ||
      requestUrl.startsWith("data:") ||
      requestUrl.startsWith("blob:")
    ) {
      await route.continue();
      return;
    }
    await route.abort("blockedbyclient");
  });

  return {
    pageErrors,
    responses,
    hasHttp200(pattern: RegExp): boolean {
      return responses.some((entry) => entry.status === 200 && pattern.test(entry.pathname));
    },
    expectHttp200(pattern: RegExp, description: string): void {
      const matched = responses.filter(
        (entry) => entry.status === 200 && pattern.test(entry.pathname),
      );
      expect(
        matched.length,
        `Expected at least one HTTP 200 response for ${description} matching ${String(pattern)}. Recorded assets: ${responses
          .filter((entry) => entry.pathname.startsWith("/assets/"))
          .map((entry) => `${entry.status} ${entry.pathname}`)
          .join(", ")}`,
      ).toBeGreaterThan(0);
    },
    expectNoPageErrors(): void {
      expect(
        pageErrors.map((err) => err.stack ?? err.message),
        "Expected zero uncaught pageerror events",
      ).toEqual([]);
    },
  };
}

/**
 * Advances the Playwright fake clock in bounded steps until `predicate` passes or throws on timeout.
 * Avoids real wall-clock waits (`waitForTimeout`) while allowing async chunk fetches and DOM updates
 * to settle between timer steps.
 */
export async function advanceClockUntil(
  page: Page,
  predicate: () => Promise<boolean>,
  options: {
    readonly stepMs: number;
    readonly maxSteps: number;
    readonly description: string;
  },
): Promise<void> {
  if (await predicate()) {
    return;
  }
  for (let step = 0; step < options.maxSteps; step += 1) {
    await page.clock.runFor(options.stepMs);
    if (await predicate()) {
      return;
    }
  }
  throw new Error(
    `Timed out after ${options.maxSteps * options.stepMs}ms of virtual clock time waiting for: ${options.description}`,
  );
}

/**
 * Waits for the 3-second countdown screen to transition into the input phase (`#inp-guess`).
 */
export async function advanceThroughCountdownToInput(page: Page): Promise<void> {
  const guessInput = page.locator("#inp-guess");
  await advanceClockUntil(page, () => guessInput.isVisible(), {
    stepMs: 1_000,
    maxSteps: 10,
    description: "countdown to finish and show #inp-guess",
  });
  await expect(guessInput).toBeVisible();
}

/**
 * Advances the round timer until the Results screen (`#leaderboard-card`) is visible,
 * then reveals results immediately if `#btn-skip-reveal` is visible.
 */
export async function advanceInputToResults(page: Page): Promise<void> {
  const leaderboardCard = page.locator("#leaderboard-card");
  await advanceClockUntil(page, () => leaderboardCard.isVisible(), {
    stepMs: 2_000,
    maxSteps: 30,
    description: "input phase to finish and show #leaderboard-card",
  });
  await expect(leaderboardCard).toBeVisible();

  const skipRevealBtn = page.locator("#btn-skip-reveal");
  if (await skipRevealBtn.isVisible()) {
    await skipRevealBtn.click();
  }
}
