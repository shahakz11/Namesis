import type { Page } from "@playwright/test";
import type { GameCountry } from "../shared/countries";
import {
  SHARED_DATASET_CACHE_NAME,
  SHARED_INSIGHTS_CACHE_NAME,
} from "../src/data/countryDatasetManifest";
import {
  createMonitoredContext,
  expect,
  getCountryInsightsShardPattern,
  getCountryNamesDbAssetMatchers,
  IL_NAMES_DB_ASSET_PATTERN,
  test,
} from "./helpers";

const PRIVACY_CACHE_NAME = "namesis-privacy-page-v1";

interface ConsoleErrorTracker {
  readonly consoleErrors: string[];
  setOffline(offline: boolean): void;
  setAllowOfflineHealthError(allow: boolean): void;
}

function attachConsoleErrorTracker(page: Page): ConsoleErrorTracker {
  const consoleErrors: string[] = [];
  let isOffline = false;
  let allowExpectedOfflineHealthConsoleError = false;

  page.on("console", (message) => {
    if (message.type() !== "error") return;
    const text = message.text();
    const locationUrl = message.location().url;
    if (text.startsWith("Failed to load resource:")) {
      if (/\/assets\/name-insights-[a-z]+-shard-\d+/i.test(locationUrl)) {
        return;
      }
      if (isOffline && /\/assets\/nameInsights(?:Card)?-[^/]+\.js$/i.test(locationUrl)) {
        return;
      }
      if (isOffline && /\/assets\/canvas-confetti-[^/]+\.js$/i.test(locationUrl)) {
        return;
      }
      if (isOffline && /\/api\/telemetry(?:[?#]|$)/.test(locationUrl)) {
        return;
      }
      if (
        isOffline &&
        /\/(?:icon-192|icon-512|apple-touch-icon)\.png(?:[?#]|$)/i.test(locationUrl)
      ) {
        return;
      }
      if (allowExpectedOfflineHealthConsoleError && /\/api\/health(?:[?#]|$)/.test(locationUrl)) {
        return;
      }
    }
    consoleErrors.push(locationUrl ? `${text} (${locationUrl})` : text);
  });

  return {
    consoleErrors,
    setOffline(offline: boolean): void {
      isOffline = offline;
    },
    setAllowOfflineHealthError(allow: boolean): void {
      allowExpectedOfflineHealthConsoleError = allow;
    },
  };
}

async function getCacheSnapshot(page: Page): Promise<Record<string, string[]>> {
  return await page.evaluate(async () => {
    const names = await caches.keys();
    const entriesByCache: Record<string, string[]> = {};
    for (const name of names) {
      const cache = await caches.open(name);
      const requests = await cache.keys();
      entriesByCache[name] = requests.map((req) => new URL(req.url).pathname);
    }
    return entriesByCache;
  });
}

async function waitForActivatedControllingServiceWorker(page: Page): Promise<string> {
  const readyState = await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready;
    const active = registration.active;
    if (active && active.state !== "activated") {
      await new Promise<void>((resolveState) => {
        const onStateChange = (): void => {
          if (active.state === "activated" || active.state === "redundant") {
            active.removeEventListener("statechange", onStateChange);
            resolveState();
          }
        };
        active.addEventListener("statechange", onStateChange);
        onStateChange();
      });
    }
    if (!navigator.serviceWorker.controller) {
      await new Promise<void>((resolveCtrl) => {
        const timer = window.setTimeout(resolveCtrl, 5_000);
        const onControllerChange = (): void => {
          window.clearTimeout(timer);
          navigator.serviceWorker.removeEventListener("controllerchange", onControllerChange);
          resolveCtrl();
        };
        navigator.serviceWorker.addEventListener("controllerchange", onControllerChange);
      });
    }
    return {
      activeState: registration.active?.state ?? null,
      activeScriptUrl: registration.active?.scriptURL ?? null,
      controllerScriptUrl: navigator.serviceWorker.controller?.scriptURL ?? null,
    };
  });

  expect(readyState.activeState).toBe("activated");
  expect(readyState.activeScriptUrl).toMatch(/\/sw\.js$/);
  // Workbox is configured with clientsClaim: true, so the first visit becomes
  // controlled immediately on activation without a manual reload.
  expect(readyState.controllerScriptUrl).toMatch(/\/sw\.js$/);
  return readyState.controllerScriptUrl ?? "";
}

async function waitForIdleWindowSettled(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        const finish = (): void => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        };
        if (typeof window.requestIdleCallback === "function") {
          window.requestIdleCallback(finish);
          return;
        }
        finish();
      }),
  );
}

async function waitForOfflinePackWarmed(page: Page): Promise<string[]> {
  await expect
    .poll(
      async () =>
        await page.evaluate(async () => {
          const cacheNames = await caches.keys();
          if (cacheNames.some((name) => name.startsWith("namesis-offline-pack-"))) {
            return false;
          }
          const manifestRes = await caches.match("/offline-pack.json");
          if (!manifestRes?.ok) return false;
          const manifest = (await manifestRes.json()) as { urls?: string[] };
          if (!Array.isArray(manifest.urls) || manifest.urls.length === 0) return false;
          const locale = document.documentElement.lang === "en" ? "en" : "he";
          const requiredUrls = manifest.urls.filter((url) => {
            if (locale === "en" && /\/assets\/deferredHe-[^/]+\.js$/i.test(url)) return false;
            if (locale === "he" && /\/assets\/deferredEn-[^/]+\.js$/i.test(url)) return false;
            return true;
          });
          const matches = await Promise.all(requiredUrls.map((url) => caches.match(url)));
          return matches.every((res) => Boolean(res?.ok));
        }),
      { timeout: 30_000, intervals: [250, 500, 1_000] },
    )
    .toBe(true);

  return await page.evaluate(async () => {
    const manifestRes = await caches.match("/offline-pack.json");
    if (!manifestRes?.ok) return [];
    const manifest = (await manifestRes.json()) as { urls?: string[] };
    const locale = document.documentElement.lang === "en" ? "en" : "he";
    return (manifest.urls ?? []).filter((url) => {
      if (locale === "en" && /\/assets\/deferredHe-[^/]+\.js$/i.test(url)) return false;
      if (locale === "he" && /\/assets\/deferredEn-[^/]+\.js$/i.test(url)) return false;
      return true;
    });
  });
}

async function selectHomeCountry(page: Page, country: GameCountry): Promise<void> {
  const trigger = page.locator("#btn-home-country-trigger");
  await expect(trigger).toBeVisible();
  await trigger.click();
  const option = page.locator(`#btn-home-country-${country}`);
  await expect(option).toBeVisible();
  await option.click();
  await expect(trigger).toHaveAttribute("data-home-country", country);
}

async function waitForCountryDatasetCached(page: Page, country: GameCountry): Promise<void> {
  const matchers = getCountryNamesDbAssetMatchers(country);
  await expect
    .poll(
      async () => {
        const snapshot = await getCacheSnapshot(page);
        const datasetPaths = snapshot[SHARED_DATASET_CACHE_NAME] ?? [];
        return (
          datasetPaths.some((pathname) => matchers.chunkPattern.test(pathname)) &&
          datasetPaths.some((pathname) => matchers.binaryPattern.test(pathname))
        );
      },
      { timeout: 30_000, intervals: [250, 500, 1_000] },
    )
    .toBe(true);
}

async function waitForCountryInsightsShardCached(page: Page, country: GameCountry): Promise<void> {
  const shardPattern = getCountryInsightsShardPattern(country);
  await expect
    .poll(
      async () => {
        const snapshot = await getCacheSnapshot(page);
        const insightPaths = snapshot[SHARED_INSIGHTS_CACHE_NAME] ?? [];
        return insightPaths.some((pathname) => shardPattern.test(pathname));
      },
      { timeout: 25_000, intervals: [250, 500, 1_000] },
    )
    .toBe(true);
}

async function exitGameToHome(page: Page): Promise<void> {
  await page.locator("#btn-exit-room").click();
  await expect(page.locator("#modal-exit-confirm")).toBeVisible();
  await page.locator("#btn-confirm-exit").click();
  await expect(page.locator("#modal-exit-confirm")).toBeHidden();
  await expect(page.locator("#btn-solo-quick-play")).toBeVisible();
}

async function playAndCompleteSoloRound(page: Page, guessName: string): Promise<void> {
  await page.locator("#btn-solo-quick-play").click();
  await expect(page.locator("#btn-start-game")).toBeVisible();
  await page.locator("#btn-mode-none").click();
  await page.locator("#btn-start-game").click();

  const guessInput = page.locator("#inp-guess");
  await expect(guessInput).toBeVisible();
  await guessInput.fill(guessName);
  await page.locator("#btn-submit-guess").click();

  await expect(page.locator("#post-reveal-sections")).toBeVisible({ timeout: 25_000 });
  await expect(page.locator("#btn-next-round")).toBeVisible({ timeout: 25_000 });
  await expect(page.locator("main")).toContainText(guessName);
  await expect(page.locator("#post-reveal-sections")).toContainText(/\d+/);
}

async function playAndCompleteDailyRound(page: Page, guessName: string): Promise<void> {
  await page.locator("#btn-daily-challenge").click();

  const guessInput = page.locator("#inp-guess");
  await expect(guessInput).toBeVisible();
  await expect(page.locator("#input-daily-badge")).toBeVisible();
  await guessInput.fill(guessName);
  await page.locator("#btn-submit-guess").click();

  await expect(page.locator("#post-reveal-sections")).toBeVisible({ timeout: 25_000 });
  await expect(page.locator("#btn-next-round")).toBeVisible({ timeout: 25_000 });
  await expect(page.locator("main")).toContainText(guessName);
  await expect(page.locator("#post-reveal-sections")).toContainText(/\d+/);
}

async function fetchHealthFromPage(page: Page): Promise<{
  ok: boolean;
  status: number;
  contentType: string;
  body: Record<string, unknown>;
}> {
  return await page.evaluate(async () => {
    const response = await fetch("/api/health", { cache: "no-store" });
    const contentType = response.headers.get("content-type") ?? "";
    const body = (await response.json()) as Record<string, unknown>;
    return {
      ok: response.ok,
      status: response.status,
      contentType,
      body,
    };
  });
}

test.describe("Offline PWA reload E2E", () => {
  test.describe.configure({ timeout: 90_000 });

  test("activates service worker, warms caches, reloads offline for Solo & Daily, and never intercepts /api/health", async ({
    browser,
    baseURL,
  }) => {
    const { context, telemetry } = await createMonitoredContext(
      browser,
      {
        baseURL,
        serviceWorkers: "allow",
      },
      "offline-pwa-reload",
    );
    const page = await context.newPage();
    const consoleTracker = attachConsoleErrorTracker(page);

    try {
      // 1. Load production app on the shared Playwright server and verify online /api/health
      await page.goto("/", { waitUntil: "load" });
      await expect(page.locator("#btn-solo-quick-play")).toBeVisible();
      await expect(page.locator("#btn-daily-challenge")).toBeVisible();

      const onlineHealth = await fetchHealthFromPage(page);
      expect(onlineHealth.status).toBe(200);
      expect(onlineHealth.ok).toBe(true);
      expect(onlineHealth.contentType.toLowerCase()).toContain("application/json");
      expect(onlineHealth.body["ok"]).toBe(true);
      expect(onlineHealth.body["status"]).toBe("ok");

      // 2. Wait explicitly for deferred SW registration, activation, and immediate first-visit control (clientsClaim: true)
      await waitForActivatedControllingServiceWorker(page);
      await expect(page.locator("#header-offline-pill")).toBeHidden();
      await expect(page.locator("#header-offline-pill")).toHaveAttribute("data-offline", "false");

      // 3. Wait for idle background warming of the Solo + Daily offline pack WITHOUT prior online play
      const warmedPackUrls = await waitForOfflinePackWarmed(page);
      expect(warmedPackUrls.some((pathname) => IL_NAMES_DB_ASSET_PATTERN.test(pathname))).toBe(
        true,
      );
      expect(
        warmedPackUrls.some((pathname) => /\/assets\/sessionController-[^/]+\.js$/i.test(pathname)),
      ).toBe(true);

      // 4. Inspect real CacheStorage before going offline
      const cacheSnapshot = await getCacheSnapshot(page);
      const cacheNames = Object.keys(cacheSnapshot);
      expect(cacheNames.some((name) => name.startsWith("namesis-offline-pack-"))).toBe(false);

      // Verify zero duplicate warmed URLs across Workbox caches
      const seenByCache = new Map<string, string[]>();
      for (const [cacheName, paths] of Object.entries(cacheSnapshot)) {
        for (const pathname of paths) {
          const owners = seenByCache.get(pathname) ?? [];
          owners.push(cacheName);
          seenByCache.set(pathname, owners);
        }
      }
      for (const warmedUrl of warmedPackUrls) {
        expect(
          seenByCache.get(warmedUrl),
          `Expected warmed URL ${warmedUrl} to exist in exactly one Workbox cache`,
        ).toHaveLength(1);
      }

      const precacheName = cacheNames.find((name) => name.startsWith("workbox-precache-"));
      expect(precacheName).toBeDefined();
      const precacheUrls = precacheName ? (cacheSnapshot[precacheName] ?? []) : [];
      expect(precacheUrls.some((pathname) => pathname.endsWith("/index.html"))).toBe(true);
      expect(precacheUrls.some((pathname) => /\/assets\/index-[^/]+\.js$/i.test(pathname))).toBe(
        true,
      );

      const ilNamesCacheUrls = cacheSnapshot[SHARED_DATASET_CACHE_NAME] ?? [];
      expect(ilNamesCacheUrls.some((pathname) => IL_NAMES_DB_ASSET_PATTERN.test(pathname))).toBe(
        true,
      );

      const lazyAssetsUrls = cacheSnapshot["namesis-lazy-assets-v1"] ?? [];
      expect(lazyAssetsUrls.length).toBeGreaterThan(0);
      expect(lazyAssetsUrls.some((pathname) => /\/assets\/[^/]+\.js$/i.test(pathname))).toBe(true);
      expect(
        lazyAssetsUrls.some((pathname) => /\/assets\/rubik-[^/]+\.woff2$/i.test(pathname)),
      ).toBe(true);

      // 5. Switch browser context offline and execute a full page reload
      consoleTracker.setOffline(true);
      await telemetry.setOffline(true);
      await page.reload({ waitUntil: "load" });

      // 6. Verify clean offline boot, controlling SW, and ready offline status UI
      await expect(page.locator("#btn-solo-quick-play")).toBeVisible();
      await expect(page.locator("#btn-daily-challenge")).toBeVisible();

      const offlineController = await page.evaluate(
        () => navigator.serviceWorker.controller?.scriptURL ?? null,
      );
      expect(offlineController).toMatch(/\/sw\.js$/);

      await expect(page.locator("#header-offline-pill")).toBeVisible();
      await expect(page.locator("#header-offline-pill")).toHaveAttribute("data-offline", "true");
      await expect(page.locator("#home-join-offline-notice")).toBeVisible();
      await expect(page.locator("#home-party-offline-notice")).toBeVisible();
      await expect(page.locator("#home-party-offline-notice")).toHaveAttribute(
        "data-offline-pack-ready",
        "true",
      );

      // 7. Play and score a Solo round completely offline (zero prior online play)
      await playAndCompleteSoloRound(page, "דניאל");
      await exitGameToHome(page);

      // 8. Play and score a Daily round completely offline (zero prior online play)
      await playAndCompleteDailyRound(page, "נועה");
      await exitGameToHome(page);

      // 8b. Verify PWA shortcut launches /?mode=solo and /?mode=daily work completely offline
      await page.goto("/?mode=solo", { waitUntil: "load" });
      await expect(page.locator("#btn-start-game")).toBeVisible({ timeout: 25_000 });
      await page.locator("#btn-exit-room").click();
      await expect(page.locator("#btn-solo-quick-play")).toBeVisible();

      await page.goto("/?mode=daily", { waitUntil: "load" });
      await expect(page.locator("#inp-guess")).toBeVisible({ timeout: 25_000 });
      await expect(page.locator("#input-daily-badge")).toBeVisible();
      await exitGameToHome(page);

      telemetry.expectNoPageErrors();
      expect(consoleTracker.consoleErrors).toEqual([]);

      // 9. Verify /api/health fails as a network error offline (never intercepted by navigateFallback)
      consoleTracker.setAllowOfflineHealthError(true);
      const offlineHealthResult = await page.evaluate(async () => {
        try {
          const response = await fetch("/api/health", { cache: "no-store" });
          const text = await response.text();
          return {
            rejected: false,
            status: response.status,
            contentType: response.headers.get("content-type") ?? "",
            bodyPrefix: text.slice(0, 120),
          };
        } catch (err) {
          return {
            rejected: true,
            errorName: err instanceof Error ? err.name : typeof err,
            errorMessage: err instanceof Error ? err.message : String(err),
          };
        }
      });
      expect(offlineHealthResult.rejected).toBe(true);

      // Also confirm direct navigation to /api/health while offline fails instead of returning index.html
      const healthNavPage = await context.newPage();
      try {
        let navigationFailed = false;
        try {
          await healthNavPage.goto("/api/health", {
            waitUntil: "domcontentloaded",
          });
        } catch {
          // benign-catch: navigation to /api/health offline is expected to fail with a network error
          navigationFailed = true;
        }
        expect(navigationFailed).toBe(true);
      } finally {
        await healthNavPage.close();
      }
      consoleTracker.setAllowOfflineHealthError(false);

      // 10. Return online and verify offline UI clears and /api/health recovers
      consoleTracker.setOffline(false);
      await telemetry.setOffline(false);
      await expect(page.locator("#header-offline-pill")).toBeHidden();
      await expect(page.locator("#header-offline-pill")).toHaveAttribute("data-offline", "false");
      await expect(page.locator("#home-join-offline-notice")).toBeHidden();
      await expect(page.locator("#home-party-offline-notice")).toBeHidden();

      const recoveredHealth = await fetchHealthFromPage(page);
      expect(recoveredHealth.status).toBe(200);
      expect(recoveredHealth.ok).toBe(true);
      expect(recoveredHealth.contentType.toLowerCase()).toContain("application/json");
      expect(recoveredHealth.body["ok"]).toBe(true);
      expect(recoveredHealth.body["status"]).toBe("ok");

      telemetry.expectNoPageErrors();
      expect(consoleTracker.consoleErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test("suppresses automatic offline pack warming when saveData is true and shows incomplete banner copy in Hebrew and English", async ({
    browser,
    baseURL,
  }) => {
    for (const { lang, locale, expectedFragment } of [
      {
        lang: "he",
        locale: "he-IL",
        expectedFragment: "ביקור קצר אונליין כדי להשלים הורדה",
      },
      {
        lang: "en",
        locale: "en-US",
        expectedFragment: "need a brief online visit to finish downloading",
      },
    ]) {
      const { context, telemetry } = await createMonitoredContext(
        browser,
        {
          baseURL,
          serviceWorkers: "allow",
          locale,
        },
        `save-data-${lang}`,
      );
      await context.addInitScript(() => {
        Object.defineProperty(navigator, "connection", {
          configurable: true,
          value: { saveData: true },
        });
      });
      const page = await context.newPage();
      const offlinePackRequests: string[] = [];
      page.on("request", (req) => {
        if (new URL(req.url()).pathname === "/offline-pack.json") {
          offlinePackRequests.push(req.url());
        }
      });

      try {
        await page.goto(`/?lang=${lang}`, { waitUntil: "load" });
        await expect(page.locator("#btn-solo-quick-play")).toBeVisible();
        await waitForActivatedControllingServiceWorker(page);
        await waitForIdleWindowSettled(page);

        expect(offlinePackRequests).toEqual([]);
        const cacheState = await page.evaluate(async () => {
          const keys = await caches.keys();
          const manifestCached = Boolean(await caches.match("/offline-pack.json"));
          return {
            hasLegacyOfflinePackCache: keys.includes("namesis-offline-pack-v1"),
            manifestCached,
          };
        });
        expect(cacheState.hasLegacyOfflinePackCache).toBe(false);
        expect(cacheState.manifestCached).toBe(false);

        await telemetry.setOffline(true);
        const notice = page.locator("#home-party-offline-notice");
        await expect(notice).toBeVisible();
        await expect(notice).toHaveAttribute("data-offline-pack-ready", "false");
        await expect(notice).toContainText(expectedFragment);
        telemetry.expectNoPageErrors();
      } finally {
        await context.close();
      }
    }
  });

  test("launches English PWA (/?lang=en) offline in LTR English after a single online visit", async ({
    browser,
    baseURL,
  }) => {
    const { context, telemetry } = await createMonitoredContext(
      browser,
      {
        baseURL,
        serviceWorkers: "allow",
        locale: "en-US",
      },
      "offline-pwa-en",
    );
    const page = await context.newPage();
    const consoleTracker = attachConsoleErrorTracker(page);

    try {
      // 1. Visit /?lang=en online and wait for sw.js activation without a controlled reload
      await page.goto("/?lang=en", { waitUntil: "load" });
      await expect(page.locator("#btn-solo-quick-play")).toBeVisible();
      await waitForActivatedControllingServiceWorker(page);

      // 2. Confirm assets/en-*.js is present in Workbox precache immediately on activation
      const precacheUrls = await page.evaluate(async () => {
        const names = await caches.keys();
        const precacheName = names.find((name) => name.startsWith("workbox-precache-"));
        if (!precacheName) return [];
        const cache = await caches.open(precacheName);
        const requests = await cache.keys();
        return requests.map((req) => new URL(req.url).pathname);
      });
      expect(precacheUrls.some((pathname) => /\/assets\/en-[^/]+\.js$/i.test(pathname))).toBe(true);

      // 3. Go offline and navigate to /?lang=en (English PWA start_url)
      consoleTracker.setOffline(true);
      await telemetry.setOffline(true);
      await page.goto("/?lang=en", { waitUntil: "load" });
      await expect(page.locator("#btn-solo-quick-play")).toBeVisible();
      await expect(page.locator("#btn-daily-challenge")).toBeVisible();

      // 4. Verify LTR English locale, English home copy, and zero console/page errors
      const docLocale = await page.evaluate(() => ({
        lang: document.documentElement.lang,
        dir: document.documentElement.dir,
      }));
      expect(docLocale).toEqual({ lang: "en", dir: "ltr" });
      await expect(page.locator("#btn-solo-quick-play")).toContainText("Play Solo vs. Bots");
      await expect(page.locator("#btn-daily-challenge")).toContainText("Play Daily Challenge");
      await expect(page.locator("#header-offline-pill")).toBeVisible();
      await expect(page.locator("#header-offline-pill")).toHaveAttribute("data-offline", "true");

      telemetry.expectNoPageErrors();
      expect(consoleTracker.consoleErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test("downloads FR dataset and insight shards on demand and plays Solo offline with accented input", async ({
    browser,
    baseURL,
  }) => {
    const { context, telemetry } = await createMonitoredContext(
      browser,
      {
        baseURL,
        serviceWorkers: "allow",
        locale: "en-US",
      },
      "offline-pwa-fr",
    );
    const page = await context.newPage();
    const consoleTracker = attachConsoleErrorTracker(page);

    try {
      await page.goto("/?lang=en", { waitUntil: "load" });
      await expect(page.locator("#btn-solo-quick-play")).toBeVisible();
      await waitForActivatedControllingServiceWorker(page);
      await waitForOfflinePackWarmed(page);

      // Switch to France (FR) online and play a round so both the FR binary pack and insight shard cache
      await selectHomeCountry(page, "FR");
      await playAndCompleteSoloRound(page, "Chloé");
      await expect(page.locator("#winner-insights-card")).toBeVisible();

      await waitForCountryDatasetCached(page, "FR");
      await waitForCountryInsightsShardCached(page, "FR");
      await exitGameToHome(page);

      // Reload offline and play a Solo round in FR with accented input
      consoleTracker.setOffline(true);
      await telemetry.setOffline(true);
      await page.reload({ waitUntil: "load" });

      await expect(page.locator("#btn-home-country-trigger")).toHaveAttribute(
        "data-home-country",
        "FR",
      );
      await expect(page.locator("#header-offline-pill")).toBeVisible();
      await expect(page.locator("#header-offline-pill")).toHaveAttribute("data-offline", "true");
      await expect(page.locator("#home-party-offline-notice")).toBeVisible();
      await expect(page.locator("#home-party-offline-notice")).toHaveAttribute(
        "data-offline-pack-ready",
        "true",
      );

      await playAndCompleteSoloRound(page, "Chloé");
      await exitGameToHome(page);

      telemetry.expectNoPageErrors();
      expect(consoleTracker.consoleErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test("switches to GB, CA, and IE online, caches each binary pack, and enters Solo offline", async ({
    browser,
    baseURL,
  }) => {
    const smokeCountries: readonly GameCountry[] = ["GB", "CA", "IE"];

    for (const country of smokeCountries) {
      const { context, telemetry } = await createMonitoredContext(
        browser,
        {
          baseURL,
          serviceWorkers: "allow",
          locale: "en-US",
        },
        `offline-smoke-${country}`,
      );
      const page = await context.newPage();
      const consoleTracker = attachConsoleErrorTracker(page);

      try {
        await page.goto("/?lang=en", { waitUntil: "load" });
        await expect(page.locator("#btn-solo-quick-play")).toBeVisible();
        await waitForActivatedControllingServiceWorker(page);
        await waitForOfflinePackWarmed(page);

        await selectHomeCountry(page, country);
        await waitForCountryDatasetCached(page, country);

        consoleTracker.setOffline(true);
        await telemetry.setOffline(true);
        await page.reload({ waitUntil: "load" });

        await expect(page.locator("#btn-home-country-trigger")).toHaveAttribute(
          "data-home-country",
          country,
        );
        await expect(page.locator("#home-party-offline-notice")).toBeVisible();
        await expect(page.locator("#home-party-offline-notice")).toHaveAttribute(
          "data-offline-pack-ready",
          "true",
        );

        await page.locator("#btn-solo-quick-play").click();
        await expect(page.locator("#btn-start-game")).toBeVisible({ timeout: 25_000 });

        telemetry.expectNoPageErrors();
        expect(consoleTracker.consoleErrors).toEqual([]);
      } finally {
        await context.close();
      }
    }
  });

  test("recovers from selecting an uncached country offline via #btn-home-offline-switch-country", async ({
    browser,
    baseURL,
  }) => {
    const { context, telemetry } = await createMonitoredContext(
      browser,
      {
        baseURL,
        serviceWorkers: "allow",
        locale: "en-US",
      },
      "offline-uncached-recovery",
    );
    const page = await context.newPage();
    const consoleTracker = attachConsoleErrorTracker(page);

    try {
      await page.goto("/?lang=en", { waitUntil: "load" });
      await expect(page.locator("#btn-solo-quick-play")).toBeVisible();
      await waitForActivatedControllingServiceWorker(page);
      await waitForOfflinePackWarmed(page);

      consoleTracker.setOffline(true);
      await telemetry.setOffline(true);
      await page.reload({ waitUntil: "load" });

      const countryTrigger = page.locator("#btn-home-country-trigger");
      const notice = page.locator("#home-party-offline-notice");
      const switchBtn = page.locator("#btn-home-offline-switch-country");

      await expect(countryTrigger).toHaveAttribute("data-home-country", "IL");
      await expect(notice).toBeVisible();
      await expect(notice).toHaveAttribute("data-offline-pack-ready", "true");
      await expect(switchBtn).toBeHidden();

      // Switch to an uncached on-demand country (IE) while offline
      await selectHomeCountry(page, "IE");

      await expect(notice).toHaveAttribute("data-offline-pack-ready", "false");
      await expect(switchBtn).toBeVisible();
      await expect(switchBtn).toHaveAttribute("data-fallback-country", "IL");

      // One-click recovery switches back to cached IL and restores playable Solo state
      await switchBtn.click();

      await expect(countryTrigger).toHaveAttribute("data-home-country", "IL");
      await expect(notice).toHaveAttribute("data-offline-pack-ready", "true");
      await expect(switchBtn).toBeHidden();

      await page.locator("#btn-solo-quick-play").click();
      await expect(page.locator("#btn-start-game")).toBeVisible({ timeout: 25_000 });

      telemetry.expectNoPageErrors();
      expect(consoleTracker.consoleErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test("caches /privacy in namesis-privacy-page-v1 and serves it offline without SPA fallback", async ({
    browser,
    baseURL,
  }) => {
    const { context, telemetry } = await createMonitoredContext(
      browser,
      {
        baseURL,
        serviceWorkers: "allow",
        locale: "en-US",
      },
      "offline-privacy-page",
    );
    const page = await context.newPage();
    const consoleTracker = attachConsoleErrorTracker(page);

    try {
      await page.goto("/", { waitUntil: "load" });
      await expect(page.locator("#btn-solo-quick-play")).toBeVisible();
      await waitForActivatedControllingServiceWorker(page);

      // Visit /privacy online so Workbox NetworkFirst caches it in namesis-privacy-page-v1
      await page.goto("/privacy", { waitUntil: "load" });
      await expect(page).toHaveTitle(/Privacy & Data Notice/i);
      await expect(page.locator("#btn-solo-quick-play")).toHaveCount(0);

      await expect
        .poll(
          async () => {
            const snapshot = await getCacheSnapshot(page);
            const privacyEntries = snapshot[PRIVACY_CACHE_NAME] ?? [];
            return privacyEntries.some((pathname) => pathname === "/privacy");
          },
          { timeout: 15_000, intervals: [200, 500] },
        )
        .toBe(true);

      // Go offline and reload /privacy — must serve cached privacy document, not /index.html
      consoleTracker.setOffline(true);
      await telemetry.setOffline(true);
      await page.reload({ waitUntil: "load" });

      await expect(page).toHaveTitle(/Privacy & Data Notice/i);
      await expect(page.locator("h1").first()).toBeVisible();
      await expect(page.locator("#btn-solo-quick-play")).toHaveCount(0);

      telemetry.expectNoPageErrors();
      expect(consoleTracker.consoleErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test("suppresses sw-update toast during active gameplay, resurfaces on home, and reloads once via SKIP_WAITING", async ({
    browser,
    baseURL,
  }) => {
    const { context, telemetry } = await createMonitoredContext(
      browser,
      {
        baseURL,
        serviceWorkers: "allow",
        locale: "en-US",
      },
      "sw-update-flow",
    );
    const page = await context.newPage();
    const consoleTracker = attachConsoleErrorTracker(page);

    let serveUpdatedSw = false;
    let updatedSwFetchCount = 0;
    await context.route("**/sw.js*", async (route) => {
      if (!serveUpdatedSw) {
        await route.continue();
        return;
      }
      updatedSwFetchCount += 1;
      const upstream = await route.fetch();
      const body = await upstream.text();
      await route.fulfill({
        status: upstream.status(),
        headers: {
          ...upstream.headers(),
          "content-type": "application/javascript; charset=utf-8",
          "cache-control": "no-store",
        },
        body: `${body}\n// namesis-e2e-sw-update-v2\n`,
      });
    });

    try {
      await page.goto("/?lang=en", { waitUntil: "load" });
      await expect(page.locator("#btn-solo-quick-play")).toBeVisible();
      await waitForActivatedControllingServiceWorker(page);

      // Enter Solo gameplay (active input phase)
      await page.locator("#btn-solo-quick-play").click();
      await expect(page.locator("#btn-start-game")).toBeVisible();
      await page.locator("#btn-mode-none").click();
      await page.locator("#btn-start-game").click();

      const guessInput = page.locator("#inp-guess");
      await expect(guessInput).toBeVisible();

      // Serve a byte-different /sw.js and trigger an update on the same scope during active input phase
      serveUpdatedSw = true;
      await page.evaluate(async () => {
        await navigator.serviceWorker.register("/sw.js?e2e-update=2", {
          scope: "/",
          updateViaCache: "none",
        });
      });

      await expect
        .poll(
          async () =>
            await page.evaluate(async () => {
              const registration = await navigator.serviceWorker.ready;
              return registration.waiting?.state ?? null;
            }),
          { timeout: 20_000, intervals: [200, 500] },
        )
        .toBe("installed");
      expect(updatedSwFetchCount).toBeGreaterThan(0);

      // Verify sw-update toast stays suppressed during active input phase
      const swUpdateToast = page.locator('#toast-banner[data-toast-tag="sw-update"]');
      await waitForIdleWindowSettled(page);
      await expect(swUpdateToast).toBeHidden();

      // Finish the round to enter safe results phase -> sw-update toast appears
      await guessInput.fill("דניאל");
      await page.locator("#btn-submit-guess").click();
      await expect(page.locator("#post-reveal-sections")).toBeVisible({ timeout: 25_000 });
      await expect(swUpdateToast).toBeVisible();

      // Dismiss the update toast on results, then advance to round 2 (countdown -> input)
      await swUpdateToast.locator('button[data-toast-dismiss="true"]').click();
      await expect(swUpdateToast).toBeHidden();

      await page.locator("#btn-next-round").click();
      await expect(page.locator("#countdown-number")).toBeVisible();
      await expect(swUpdateToast).toBeHidden();
      await expect(guessInput).toBeVisible();
      await expect(swUpdateToast).toBeHidden();

      // Return to home -> dismissed update prompt resurfaces on home
      await exitGameToHome(page);
      await expect(swUpdateToast).toBeVisible();
      const updateActionBtn = swUpdateToast.locator('button[data-toast-action="true"]');
      await expect(updateActionBtn).toBeVisible();

      // Click Update -> posts SKIP_WAITING, activates waiting worker, and reloads exactly once
      let reloadCount = 0;
      page.on("load", () => {
        reloadCount += 1;
      });

      const reloadPromise = page.waitForEvent("load", { timeout: 20_000 });
      await updateActionBtn.click();
      await reloadPromise;

      await expect(page.locator("#btn-solo-quick-play")).toBeVisible();
      await waitForIdleWindowSettled(page);

      const postReloadState = await page.evaluate(async () => {
        const registration = await navigator.serviceWorker.ready;
        return {
          activeState: registration.active?.state ?? null,
          controllerScriptUrl: navigator.serviceWorker.controller?.scriptURL ?? null,
        };
      });
      expect(postReloadState.activeState).toBe("activated");
      expect(postReloadState.controllerScriptUrl).toMatch(/\/sw\.js\?e2e-update=2$/);
      expect(reloadCount).toBe(1);

      telemetry.expectNoPageErrors();
      expect(consoleTracker.consoleErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });
});
