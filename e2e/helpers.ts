import {
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  test as base,
  expect,
  type Page,
  type Response,
} from "@playwright/test";
import type { GameCountry } from "../shared/countries";
import {
  COUNTRY_DATASET_LIST,
  COUNTRY_DATASET_MANIFEST,
  getCountryDatasetAssetMatchers,
} from "../src/data/countryDatasetManifest";
import { HOW_TO_PLAY_SEEN_STORAGE_KEY } from "../src/network/storageKeys";

export { expect };

export function getCountryNamesDbAssetMatchers(country: GameCountry): {
  readonly chunkPattern: RegExp;
  readonly binaryPattern: RegExp;
  readonly anyAssetPattern: RegExp;
} {
  const entry = COUNTRY_DATASET_MANIFEST[country];
  const matchers = getCountryDatasetAssetMatchers(entry, COUNTRY_DATASET_LIST);
  if (!matchers.binaryPattern) {
    throw new Error(`Expected country ${country} to declare a binary dataset asset pattern`);
  }
  return {
    chunkPattern: matchers.chunkPattern,
    binaryPattern: matchers.binaryPattern,
    anyAssetPattern: matchers.anyAssetPattern,
  };
}

export function getCountryInsightsShardPattern(country: GameCountry): RegExp {
  const { slug } = COUNTRY_DATASET_MANIFEST[country];
  return new RegExp(`\\/assets\\/name-insights-${slug}-shard-\\d+(?:-[^./]+)?\\.json$`, "i");
}

const ALL_COUNTRY_SLUGS_PATTERN = [...new Set(COUNTRY_DATASET_LIST.map((entry) => entry.slug))]
  .sort((a, b) => a.localeCompare(b))
  .join("|");

export const IL_NAMES_DB_ASSET_PATTERN = getCountryNamesDbAssetMatchers("IL").chunkPattern;
export const US_NAMES_DB_BIN_ASSET_PATTERN = getCountryNamesDbAssetMatchers("US").binaryPattern;
export const IL_INSIGHTS_SHARD_PATTERN = getCountryInsightsShardPattern("IL");
export const US_INSIGHTS_SHARD_PATTERN = getCountryInsightsShardPattern("US");
export const ANY_INSIGHTS_SHARD_PATTERN = new RegExp(
  `\\/assets\\/name-insights-(?:${ALL_COUNTRY_SLUGS_PATTERN})-shard-\\d+(?:-[^./]+)?\\.json$`,
  "i",
);

export interface RecordedAssetResponse {
  readonly url: string;
  readonly pathname: string;
  readonly status: number;
}

export interface AttachE2eTelemetryOptions {
  /**
   * When `true`, skips pre-seeding `HOW_TO_PLAY_SEEN_STORAGE_KEY` in `localStorage`
   * so tests can verify automatic first-visit onboarding behavior.
   */
  readonly skipMarkHowToPlaySeen?: boolean;
}

export interface PageTelemetry {
  readonly pageErrors: Error[];
  readonly responses: RecordedAssetResponse[];
  hasHttp200(pattern: RegExp): boolean;
  expectHttp200(pattern: RegExp, description: string): void;
  expectNoPageErrors(): void;
}

export interface ContextTelemetry {
  readonly pageErrors: string[];
  expectNoPageErrors(): void;
  setOffline(offline: boolean): Promise<void>;
}

export interface MonitoredContextHandle {
  readonly context: BrowserContext;
  readonly telemetry: ContextTelemetry;
}

const attachedTelemetryByPage = new WeakMap<Page, PageTelemetry>();
const attachedTelemetryByContext = new WeakMap<BrowserContext, ContextTelemetry>();

export function isAllowedLocalE2eUrl(rawUrl: string): boolean {
  if (
    rawUrl.startsWith("http://127.0.0.1:") ||
    rawUrl.startsWith("http://localhost:") ||
    rawUrl.startsWith("data:") ||
    rawUrl.startsWith("blob:")
  ) {
    return true;
  }
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.protocol === "data:" ||
      parsed.protocol === "blob:"
    );
  } catch {
    // benign-catch: malformed URLs are treated as non-local and blocked
    return false;
  }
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
export async function attachE2eTelemetry(
  page: Page,
  options?: AttachE2eTelemetryOptions,
): Promise<PageTelemetry> {
  const existing = attachedTelemetryByPage.get(page);
  if (existing) {
    return existing;
  }

  if (!options?.skipMarkHowToPlaySeen) {
    await markHowToPlaySeen(page);
  }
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
    if (isAllowedLocalE2eUrl(requestUrl)) {
      await route.continue();
      return;
    }
    await route.abort("blockedbyclient");
  });

  const telemetry: PageTelemetry = {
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

  attachedTelemetryByPage.set(page, telemetry);
  return telemetry;
}

/**
 * Attaches shared E2E telemetry to a multi-page `BrowserContext`:
 * - Pre-seeds the How to Play seen flag across every page in the context.
 * - Blocks all non-local (third-party) origins without intercepting local requests or service workers.
 * - Collects uncaught `pageerror` events across all existing and future pages in the context.
 */
export async function attachContextE2eTelemetry(
  context: BrowserContext,
  label?: string,
): Promise<ContextTelemetry> {
  const existing = attachedTelemetryByContext.get(context);
  if (existing) {
    return existing;
  }

  await markHowToPlaySeen(context);

  const pageErrors: string[] = [];
  const monitoredPages = new WeakSet<Page>();
  const prefix = label ? `[${label}] ` : "";

  const trackPage = (page: Page): void => {
    if (monitoredPages.has(page)) {
      return;
    }
    monitoredPages.add(page);
    page.on("pageerror", (error) => {
      pageErrors.push(`${prefix}${error.stack ?? error.message}`);
    });
  };

  for (const existingPage of context.pages()) {
    trackPage(existingPage);
  }
  context.on("page", trackPage);

  const blockExternalPredicate = (url: URL): boolean => !isAllowedLocalE2eUrl(url.href);
  const blockExternalHandler = async (route: { abort(errorCode?: string): Promise<void> }) => {
    await route.abort("blockedbyclient");
  };

  let externalRouteAttached = false;
  const attachExternalRoute = async (): Promise<void> => {
    if (externalRouteAttached) return;
    await context.route(blockExternalPredicate, blockExternalHandler);
    externalRouteAttached = true;
  };
  const detachExternalRoute = async (): Promise<void> => {
    if (!externalRouteAttached) return;
    await context.unroute(blockExternalPredicate, blockExternalHandler);
    externalRouteAttached = false;
  };

  await attachExternalRoute();

  const telemetry: ContextTelemetry = {
    pageErrors,
    expectNoPageErrors(): void {
      expect(
        pageErrors,
        label
          ? `Expected zero uncaught pageerror events in context "${label}"`
          : "Expected zero uncaught pageerror events",
      ).toEqual([]);
    },
    async setOffline(offline: boolean): Promise<void> {
      if (offline) {
        // Detach context route before enabling offline mode so Chromium's CDP Fetch
        // interception does not disrupt Service Worker CacheStorage responses while
        // offline mode itself blocks all external network traffic.
        await detachExternalRoute();
        await context.setOffline(true);
      } else {
        await context.setOffline(false);
        await attachExternalRoute();
      }
    },
  };

  attachedTelemetryByContext.set(context, telemetry);
  return telemetry;
}

/**
 * Creates a `BrowserContext` pre-configured with shared E2E telemetry
 * (How to Play seen flag, third-party origin blocking, and `pageerror` collection).
 */
export async function createMonitoredContext(
  browser: Browser,
  options?: BrowserContextOptions,
  label?: string,
): Promise<MonitoredContextHandle> {
  const context = await browser.newContext(options);
  const telemetry = await attachContextE2eTelemetry(context, label);
  return { context, telemetry };
}

/**
 * Shared Playwright test fixture that automatically attaches `attachE2eTelemetry(page)`
 * whenever a test uses `page` (or `telemetry`) and asserts zero uncaught `pageerror`
 * events on teardown. Pure API (`{ request }`) and multi-context (`{ browser }`) tests
 * remain lightweight without launching an unused page.
 */
export const test = base.extend<{
  telemetry: PageTelemetry;
  skipMarkHowToPlaySeen: boolean;
}>({
  skipMarkHowToPlaySeen: [false, { option: true }],
  page: async ({ page, skipMarkHowToPlaySeen }, use) => {
    const telemetry = await attachE2eTelemetry(page, { skipMarkHowToPlaySeen });
    await use(page);
    telemetry.expectNoPageErrors();
  },
  telemetry: async ({ page, skipMarkHowToPlaySeen }, use) => {
    const telemetry = await attachE2eTelemetry(page, { skipMarkHowToPlaySeen });
    await use(telemetry);
  },
});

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
