// @vitest-environment node
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAppServer } from "../server/index.js";
import {
  buildCountryCodeSplittingGroups,
  buildCountryInsightsWorkboxRuntimeCaching,
  buildCountryOfflinePackRules,
  buildCountryWorkboxGlobIgnores,
  buildCountryWorkboxRuntimeCaching,
  COUNTRY_DATASET_LIST,
  type CountryDatasetManifestEntry,
  computeDatasetCacheMaxEntries,
  computeInsightsCacheMaxEntries,
  computeLazyAssetsCacheMaxEntries,
  DATASET_CACHE_VERSION,
  INSIGHTS_CACHE_VERSION,
  SHARED_DATASET_CACHE_NAME,
  SHARED_INSIGHTS_CACHE_NAME,
} from "../src/data/countryDatasetManifest.js";
import { getDefaultProductionBuildFixture } from "./viteBuildFixtures.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const VERCEL_JSON_PATH = join(REPO_ROOT, "vercel.json");
const MAIN_TS_PATH = join(REPO_ROOT, "src", "main.ts");
const VITE_CONFIG_PATH = join(REPO_ROOT, "vite.config.ts");

async function startTestServer(distDir: string): Promise<{ server: Server; baseUrl: string }> {
  const server = createAppServer({ distDir });
  await new Promise<void>((resolveReady, rejectReady) => {
    server.once("error", rejectReady);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rejectReady);
      resolveReady();
    });
  });
  const address = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

async function stopTestServer(server: Server | null): Promise<void> {
  if (!server) return;
  await new Promise<void>((resolveClosed, rejectClosed) => {
    server.close((err) => {
      if (err) {
        rejectClosed(err);
        return;
      }
      resolveClosed();
    });
  });
}

function extractPrecacheUrls(swSource: string): string[] {
  const match = swSource.match(/precacheAndRoute\(\s*(\[[\s\S]*?\])\s*,/);
  expect(match?.[1], "Expected workbox precacheAndRoute manifest array in sw.js").toBeDefined();
  const entries = JSON.parse(match![1]!) as Array<{ url: string; revision: string | null }>;
  return entries.map((entry) => entry.url);
}

describe("PWA service worker build output and precache manifest", () => {
  let swSource = "";
  let precacheUrls: string[] = [];

  it("emits sw.js with selective precaching, navigation fallback denylist, and bounded runtime shard cache", async () => {
    const fixture = await getDefaultProductionBuildFixture();
    const buildDir = fixture.outDir;

    const swPath = join(buildDir, "sw.js");
    expect(existsSync(swPath), "Expected production build to emit sw.js").toBe(true);
    swSource = readFileSync(swPath, "utf8");

    const workboxFiles = readdirSync(buildDir).filter((file) => /^workbox-[^/]+\.js$/.test(file));
    expect(workboxFiles.length).toBeGreaterThanOrEqual(1);

    // Ensure both manifest.webmanifest and manifest.en.webmanifest from public/ are preserved untouched
    expect(existsSync(join(buildDir, "manifest.webmanifest"))).toBe(true);
    expect(existsSync(join(buildDir, "manifest.en.webmanifest"))).toBe(true);
    const indexHtml = readFileSync(join(buildDir, "index.html"), "utf8");
    expect(indexHtml).not.toContain("vite-plugin-pwa:register-sw");

    precacheUrls = extractPrecacheUrls(swSource);
    expect(precacheUrls).toContain("index.html");
    expect(precacheUrls).toContain("manifest.webmanifest");
    expect(precacheUrls).toContain("manifest.en.webmanifest");
    expect(precacheUrls).toContain("favicon.svg");

    // Critical app shell bundles plus hostStatusBanner (for offline host disconnect recovery)
    const requiredPatterns: ReadonlyArray<{ label: string; pattern: RegExp }> = [
      { label: "assets/index-*.js", pattern: /^assets\/index-[^/]+\.js$/ },
      { label: "assets/index-*.css", pattern: /^assets\/index-[^/]+\.css$/ },
      { label: "assets/types-*.js", pattern: /^assets\/types-[^/]+\.js$/ },
      { label: "assets/bootBridge-*.js", pattern: /^assets\/bootBridge-[^/]+\.js$/ },
      { label: "assets/storageKeys-*.js", pattern: /^assets\/storageKeys-[^/]+\.js$/ },
      { label: "assets/storage-*.js", pattern: /^assets\/storage-[^/]+\.js$/ },
      { label: "assets/dailyRarity-*.js", pattern: /^assets\/dailyRarity-[^/]+\.js$/ },
      { label: "assets/i18n-*.js", pattern: /^assets\/i18n-[^/]+\.js$/ },
      { label: "assets/en-*.js", pattern: /^assets\/en-[^/]+\.js$/ },
      { label: "assets/dom-*.js", pattern: /^assets\/dom-[^/]+\.js$/ },
      { label: "assets/announcer-*.js", pattern: /^assets\/announcer-[^/]+\.js$/ },
      { label: "assets/hostStatusBanner-*.js", pattern: /^assets\/hostStatusBanner-[^/]+\.js$/ },
      { label: "assets/countryPicker-*.js", pattern: /^assets\/countryPicker-[^/]+\.js$/ },
    ];
    for (const { label, pattern } of requiredPatterns) {
      expect(
        precacheUrls.some((url) => pattern.test(url)),
        `Expected precache manifest to include an entry matching "${label}"`,
      ).toBe(true);
    }

    // Every critical-path JS/CSS bundle referenced by built index.html must be precached
    const htmlAssetRefs = [
      ...new Set(
        [...indexHtml.matchAll(/(?:src|href)="\/(assets\/[^"]+\.(?:js|css))"/g)].map(
          (match) => match[1]!,
        ),
      ),
    ];
    expect(htmlAssetRefs.length).toBeGreaterThanOrEqual(8);
    for (const assetRef of htmlAssetRefs) {
      expect(
        precacheUrls,
        `Expected critical-path asset "${assetRef}" from index.html to be precached`,
      ).toContain(assetRef);
    }

    // Regression ceiling: prevent reintroducing broad assets/*.{js,css} precaching
    const viteConfigSource = readFileSync(VITE_CONFIG_PATH, "utf8");
    expect(viteConfigSource).not.toContain('"assets/*.{js,css}"');
    expect(
      precacheUrls.length,
      `Expected scoped precache manifest to stay <= 19 entries, got ${precacheUrls.length}`,
    ).toBeLessThanOrEqual(19);

    const totalPrecacheGzipBytes = precacheUrls.reduce((sum, url) => {
      const content = readFileSync(join(buildDir, url));
      return sum + gzipSync(content).byteLength;
    }, 0);
    // Includes precached countryPicker-*.js (~2.5 KiB gzip) for cold offline Home picker reliability
    expect(
      totalPrecacheGzipBytes,
      `Expected total gzipped precache size to stay under 114 KiB, got ${(totalPrecacheGzipBytes / 1024).toFixed(2)} KiB`,
    ).toBeLessThan(114 * 1024);

    // Strictly exclude PNG icons, Israeli & US name datasets, deferred locale catalogs, and lazy feature chunks
    for (const excludedIcon of ["icon-192.png", "icon-512.png", "apple-touch-icon.png"]) {
      expect(precacheUrls).not.toContain(excludedIcon);
    }
    expect(
      precacheUrls.some((url) => /^assets\/names-db-/i.test(url)),
      "Expected precache manifest to exclude all names-db-* datasets",
    ).toBe(false);

    const excludedLazySubstrings = [
      "assets/names-db-us-",
      "assets/deferredHe-",
      "assets/deferredEn-",
      "assets/lobby-",
      "assets/countdown-",
      "assets/input-",
      "assets/results-",
      "assets/podium-",
      "assets/modals-",
      "assets/howToPlayModal-",
      "assets/iosInstallGuideModal-",
      "assets/hostShortcutsModal-",
      "assets/dailySummaryModal-",
      "assets/statsBackupModal-",
      "assets/dailyHubModal-",
      "assets/roomModals-",
      "assets/avatarPicker-",
      "assets/nameInsightsCard-",
      "assets/nameInsights-",
      "assets/invitePanel-",
      "assets/reactions-",
      "assets/kickPlayerButton-",
      "assets/peerjs-",
      "assets/hostTransport-",
      "assets/qrcode-",
      "assets/clientTransport-",
      "assets/transportHelpers-",
      "assets/web-vitals-",
    ];
    for (const substring of excludedLazySubstrings) {
      expect(
        precacheUrls.some((url) => url.includes(substring)),
        `Expected precache manifest to exclude non-critical chunk matching "${substring}"`,
      ).toBe(false);
    }

    // Strictly exclude all demographic insight shards, US binary dataset, social share OG images, and font binaries
    const builtAssetFiles = readdirSync(join(buildDir, "assets"));
    const ilBinFiles = builtAssetFiles.filter((file) => /^names-db-il-[^/]+\.bin$/i.test(file));
    expect(ilBinFiles).toHaveLength(1);
    const usBinFiles = builtAssetFiles.filter((file) => /^names-db-us-[^/]+\.bin$/i.test(file));
    expect(usBinFiles).toHaveLength(1);
    expect(precacheUrls.some((url) => /\.bin$/i.test(url))).toBe(false);

    const shardEntries = precacheUrls.filter((url) => /name-insights-[a-z]+-shard-\d+/i.test(url));
    expect(shardEntries).toHaveLength(0);
    expect(precacheUrls.some((url) => /og-image\./i.test(url))).toBe(false);
    expect(precacheUrls.some((url) => /\.(?:woff2?|ttf|otf)$/i.test(url))).toBe(false);

    // Self-hosted Rubik variable woff2 font files (Hebrew & Latin subsets only, covering weights 300-900) are emitted under dist/assets/
    const builtWoff2Files = builtAssetFiles.filter((file) => /\.woff2$/i.test(file));
    expect(builtWoff2Files).toHaveLength(2);
    for (const subset of ["hebrew", "latin"]) {
      expect(
        builtWoff2Files.some((file) =>
          new RegExp(`^rubik-${subset}-wght-normal-[^/]+\\.woff2$`, "i").test(file),
        ),
        `Expected dist/assets/ to contain self-hosted Rubik ${subset} variable .woff2`,
      ).toBe(true);
    }
    expect(builtAssetFiles.some((file) => /\.(?:woff|ttf|otf)$/i.test(file))).toBe(false);

    // Navigation fallback to /index.html with denylist excluding /api/, /sitemap.xml, /robots.txt
    expect(swSource).toContain('createHandlerBoundToURL("/index.html")');
    expect(swSource).toContain("denylist:");
    expect(swSource).toMatch(/\/api/);
    expect(swSource).toMatch(/sitemap\\\.xml/);
    expect(swSource).toMatch(/robots\\\.txt/);

    const routeSegments = swSource.split("registerRoute(").slice(1);
    const findRouteSegment = (cacheName: string): string => {
      const segment = routeSegments.find((entry) => entry.includes(`"${cacheName}"`));
      expect(
        segment,
        `Expected registerRoute call for cache "${cacheName}" in sw.js`,
      ).toBeDefined();
      return segment!;
    };
    const extractRouteRegex = (segment: string): RegExp => {
      const match = segment.match(/^\s*(\/[^,\n]+\/[a-z]*)/);
      expect(match?.[1]).toBeDefined();
      const lastSlash = match![1]!.lastIndexOf("/");
      return new RegExp(match![1]!.slice(1, lastSlash), match![1]!.slice(lastSlash + 1));
    };

    // NetworkFirst runtime caching rule for offline-pack.json manifest
    const manifestRoute = findRouteSegment("namesis-offline-manifest-v1");
    const manifestRouteRegex = extractRouteRegex(manifestRoute);
    expect(manifestRouteRegex.test("/offline-pack.json")).toBe(true);
    expect(manifestRouteRegex.test("/assets/index-abc123.js")).toBe(false);
    expect(manifestRoute).toMatch(/NetworkFirst/);
    expect(manifestRoute).toMatch(/maxEntries:\s*1\b/);
    expect(manifestRoute).toMatch(/statuses:\s*\[0,\s*200\]/);

    // Consolidated shared runtime caching rule for demographic shards (1 shared versioned bucket, 100% shard capacity)
    expect(
      routeSegments.some((entry) => entry.includes('"namesis-name-insights-shards-v1"')),
      "Legacy shared namesis-name-insights-shards-v1 route must not be registered",
    ).toBe(false);
    for (const entry of COUNTRY_DATASET_LIST) {
      expect(
        routeSegments.some((seg) => seg.includes(`"namesis-name-insights-${entry.slug}-v1"`)),
        `Superseded per-country insights route for ${entry.slug} must not be registered`,
      ).toBe(false);
      expect(
        routeSegments.some((seg) => seg.includes(`"namesis-names-db-${entry.slug}-v2"`)),
        `Superseded per-country dataset route for ${entry.slug} must not be registered`,
      ).toBe(false);
    }

    expect(SHARED_INSIGHTS_CACHE_NAME).toBe(`namesis-name-insights-${INSIGHTS_CACHE_VERSION}`);
    const sharedInsightsRoute = findRouteSegment(SHARED_INSIGHTS_CACHE_NAME);
    const sharedInsightsRegex = extractRouteRegex(sharedInsightsRoute);
    const expectedInsightsMaxEntries = computeInsightsCacheMaxEntries(COUNTRY_DATASET_LIST);
    for (const entry of COUNTRY_DATASET_LIST) {
      const paddedZero = "0".repeat(entry.insights.shardCount > 99 ? 3 : 2);
      expect(
        sharedInsightsRegex.test(
          `/assets/name-insights-${entry.slug}-shard-${paddedZero}-abc.json`,
        ),
      ).toBe(true);
    }
    expect(sharedInsightsRegex.test("/assets/name-insights-unknown-shard-00-abc.json")).toBe(false);
    expect(sharedInsightsRoute).toMatch(/CacheFirst/);
    expect(sharedInsightsRoute).toMatch(
      new RegExp(`maxEntries:\\s*${expectedInsightsMaxEntries}\\b`),
    );
    expect(sharedInsightsRoute).toMatch(/maxAgeSeconds:\s*2592e3|maxAgeSeconds:\s*2592000\b/);
    expect(sharedInsightsRoute).toMatch(/statuses:\s*\[0,\s*200\]/);

    // Consolidated shared runtime caching rule for all country datasets (.js loaders + .bin data assets)
    expect(SHARED_DATASET_CACHE_NAME).toBe(`namesis-names-db-${DATASET_CACHE_VERSION}`);
    const sharedDatasetRoute = findRouteSegment(SHARED_DATASET_CACHE_NAME);
    const sharedDatasetRegex = extractRouteRegex(sharedDatasetRoute);
    const expectedDatasetMaxEntries = computeDatasetCacheMaxEntries(COUNTRY_DATASET_LIST);
    expect(sharedDatasetRegex.test("/assets/names-db-abc123.js")).toBe(true);
    expect(sharedDatasetRegex.test(`/assets/${ilBinFiles[0]}`)).toBe(true);
    expect(sharedDatasetRegex.test("/assets/names-db-us-abc123.js")).toBe(true);
    expect(sharedDatasetRegex.test(`/assets/${usBinFiles[0]}`)).toBe(true);
    expect(sharedDatasetRegex.test("/assets/names-db-gb-abc123.js")).toBe(true);
    expect(sharedDatasetRegex.test("/assets/names-db-gb-def456.bin")).toBe(true);
    expect(sharedDatasetRegex.test("/assets/names-db-fr-abc123.js")).toBe(true);
    expect(sharedDatasetRegex.test("/assets/names-db-ca-def456.bin")).toBe(true);
    expect(sharedDatasetRegex.test("/assets/names-db-ie-def456.bin")).toBe(true);
    expect(sharedDatasetRegex.test("/assets/lobby-abc123.js")).toBe(false);
    expect(sharedDatasetRoute).toMatch(/CacheFirst/);
    expect(sharedDatasetRoute).toMatch(
      new RegExp(`maxEntries:\\s*${expectedDatasetMaxEntries}\\b`),
    );
    expect(sharedDatasetRoute).toMatch(/maxAgeSeconds:\s*2592e3|maxAgeSeconds:\s*2592000\b/);
    expect(sharedDatasetRoute).toMatch(/statuses:\s*\[0,\s*200\]/);

    // Bounded runtime caching rule for hashed lazy scripts, stylesheets, and self-hosted woff2 fonts
    const lazyAssetsRoute = findRouteSegment("namesis-lazy-assets-v1");
    const lazyAssetsRegex = extractRouteRegex(lazyAssetsRoute);
    const expectedLazyMaxEntries = computeLazyAssetsCacheMaxEntries(COUNTRY_DATASET_LIST);
    expect(lazyAssetsRegex.test("/assets/lobby-abc123.js")).toBe(true);
    expect(lazyAssetsRegex.test("/assets/theme-abc123.css")).toBe(true);
    expect(lazyAssetsRegex.test("/assets/rubik-latin-400-normal-abc123.woff2")).toBe(true);
    expect(lazyAssetsRegex.test("/assets/rubik-hebrew-700-normal-abc123.woff2")).toBe(true);
    expect(lazyAssetsRegex.test("/assets/name-insights-il-shard-0-abc.json")).toBe(false);
    expect(lazyAssetsRoute).toMatch(/CacheFirst/);
    expect(lazyAssetsRoute).toMatch(new RegExp(`maxEntries:\\s*${expectedLazyMaxEntries}\\b`));
    expect(lazyAssetsRoute).toMatch(/maxAgeSeconds:\s*2592e3|maxAgeSeconds:\s*2592000\b/);
    expect(lazyAssetsRoute).toMatch(/statuses:\s*\[0,\s*200\]/);

    // Dedicated insights and dataset caches must precede the generic lazy assets route
    const insightsRouteIdx = routeSegments.indexOf(sharedInsightsRoute);
    const datasetRouteIdx = routeSegments.indexOf(sharedDatasetRoute);
    const lazyRouteIdx = routeSegments.indexOf(lazyAssetsRoute);
    expect(insightsRouteIdx).toBeLessThan(lazyRouteIdx);
    expect(datasetRouteIdx).toBeLessThan(lazyRouteIdx);

    // Bounded runtime caching rule for PWA icons
    const pwaIconsRoute = findRouteSegment("namesis-pwa-icons-v1");
    const pwaIconsRegex = extractRouteRegex(pwaIconsRoute);
    expect(pwaIconsRegex.test("/icon-192.png")).toBe(true);
    expect(pwaIconsRegex.test("/icon-512.png")).toBe(true);
    expect(pwaIconsRegex.test("/apple-touch-icon.png")).toBe(true);
    expect(pwaIconsRegex.test("/og-image.png")).toBe(false);
    expect(pwaIconsRoute).toMatch(/StaleWhileRevalidate/);
    expect(pwaIconsRoute).toMatch(/maxEntries:\s*8\b/);
    expect(pwaIconsRoute).toMatch(/maxAgeSeconds:\s*2592e3|maxAgeSeconds:\s*2592000\b/);
    expect(pwaIconsRoute).toMatch(/statuses:\s*\[0,\s*200\]/);

    // Third-party Google Fonts runtime caching rules must not be registered
    expect(swSource).not.toContain("namesis-google-fonts-stylesheets-v1");
    expect(swSource).not.toContain("namesis-google-fonts-webfonts-v1");
    expect(swSource).not.toContain("fonts.googleapis.com");
    expect(swSource).not.toContain("fonts.gstatic.com");

    // Prompt update mode: supports SKIP_WAITING message without forced auto-skipWaiting,
    // while enabling clientsClaim so first-visit pages are controlled immediately on activation.
    expect(swSource).toContain("SKIP_WAITING");
    expect(swSource).toContain("cleanupOutdatedCaches");
    expect(swSource).toContain("clientsClaim");
    expect(swSource).toContain('importScripts("/sw-offline-pack.js")');

    // Legacy duplicate offline-pack, superseded per-country dataset/insights, and Google Fonts cache cleanup script emitted alongside sw.js
    const swOfflinePackPath = join(buildDir, "sw-offline-pack.js");
    expect(existsSync(swOfflinePackPath)).toBe(true);
    const swOfflinePackSource = readFileSync(swOfflinePackPath, "utf8");
    expect(swOfflinePackSource).toContain("namesis-offline-pack-");
    expect(swOfflinePackSource).not.toContain("namesis-offline-pack-v1");
    expect(swOfflinePackSource).toContain("namesis-google-fonts-stylesheets-v1");
    expect(swOfflinePackSource).toContain("namesis-google-fonts-webfonts-v1");
    expect(swOfflinePackSource).toContain("caches.delete");

    // Execute the emitted activate listener against a mock CacheStorage to verify superseded per-country caches are purged while active shared caches remain
    let activateHandler:
      | ((event: { waitUntil: (promise: Promise<unknown>) => void }) => void)
      | null = null;
    const mockSelf = {
      addEventListener: (
        type: string,
        listener: (event: { waitUntil: (promise: Promise<unknown>) => void }) => void,
      ) => {
        if (type === "activate") {
          activateHandler = listener;
        }
      },
    };
    const simulatedCaches = new Set<string>([
      SHARED_DATASET_CACHE_NAME,
      SHARED_INSIGHTS_CACHE_NAME,
      "namesis-lazy-assets-v1",
      "namesis-offline-manifest-v1",
      "namesis-privacy-page-v1",
      "namesis-pwa-icons-v1",
      "workbox-precache-v2-https://namesis.app/",
      "namesis-offline-pack-v1",
      "namesis-names-db-il-v1",
      "namesis-names-db-us-v1",
      "namesis-names-db-il-v2",
      "namesis-names-db-us-v2",
      "namesis-names-db-gb-v2",
      "namesis-name-insights-shards-v1",
      "namesis-name-insights-il-v1",
      "namesis-name-insights-us-v1",
      "namesis-name-insights-gb-v1",
      "namesis-google-fonts-stylesheets-v1",
      "namesis-google-fonts-webfonts-v1",
    ]);
    const mockCaches = {
      keys: async () => [...simulatedCaches],
      delete: async (name: string) => simulatedCaches.delete(name),
    };
    const runCleanupScript = new Function("self", "caches", swOfflinePackSource);
    runCleanupScript(mockSelf, mockCaches);
    expect(activateHandler).not.toBeNull();
    let cleanupPromise: Promise<unknown> = Promise.resolve();
    activateHandler!({
      waitUntil: (promise) => {
        cleanupPromise = promise;
      },
    });
    await cleanupPromise;
    expect([...simulatedCaches].sort()).toEqual(
      [
        SHARED_DATASET_CACHE_NAME,
        SHARED_INSIGHTS_CACHE_NAME,
        "namesis-lazy-assets-v1",
        "namesis-offline-manifest-v1",
        "namesis-privacy-page-v1",
        "namesis-pwa-icons-v1",
        "workbox-precache-v2-https://namesis.app/",
      ].sort(),
    );

    // Build-time offline-pack.json manifest completeness and strict exclusions
    const offlinePackPath = join(buildDir, "offline-pack.json");
    expect(existsSync(offlinePackPath)).toBe(true);
    const offlinePack = JSON.parse(readFileSync(offlinePackPath, "utf8")) as {
      version: number;
      cacheName?: string;
      urls: string[];
    };
    expect(offlinePack.version).toBe(1);
    expect(offlinePack.cacheName).toBeUndefined();
    expect(Array.isArray(offlinePack.urls)).toBe(true);

    // Every listed URL must exist in the production build output
    for (const url of offlinePack.urls) {
      expect(url.startsWith("/")).toBe(true);
      expect(
        existsSync(join(buildDir, url.slice(1))),
        `Expected offline-pack.json entry "${url}" to exist in build output`,
      ).toBe(true);
    }

    // Required Solo, Daily, gameplay engine, Israel dataset, deferred locale, and PNG icon assets
    const requiredOfflinePackPatterns: ReadonlyArray<{ label: string; pattern: RegExp }> = [
      {
        label: "/assets/sessionController-*.js",
        pattern: /^\/assets\/sessionController-[^/]+\.js$/,
      },
      { label: "/assets/lobby-*.js", pattern: /^\/assets\/lobby-[^/]+\.js$/ },
      { label: "/assets/countdown-*.js", pattern: /^\/assets\/countdown-[^/]+\.js$/ },
      { label: "/assets/input-*.js", pattern: /^\/assets\/input-[^/]+\.js$/ },
      { label: "/assets/results-*.js", pattern: /^\/assets\/results-[^/]+\.js$/ },
      { label: "/assets/podium-*.js", pattern: /^\/assets\/podium-[^/]+\.js$/ },
      { label: "/assets/howToPlayModal-*.js", pattern: /^\/assets\/howToPlayModal-[^/]+\.js$/ },
      {
        label: "/assets/iosInstallGuideModal-*.js",
        pattern: /^\/assets\/iosInstallGuideModal-[^/]+\.js$/,
      },
      {
        label: "/assets/hostShortcutsModal-*.js",
        pattern: /^\/assets\/hostShortcutsModal-[^/]+\.js$/,
      },
      {
        label: "/assets/dailySummaryModal-*.js",
        pattern: /^\/assets\/dailySummaryModal-[^/]+\.js$/,
      },
      {
        label: "/assets/statsBackupModal-*.js",
        pattern: /^\/assets\/statsBackupModal-[^/]+\.js$/,
      },
      { label: "/assets/dailyHubModal-*.js", pattern: /^\/assets\/dailyHubModal-[^/]+\.js$/ },
      { label: "/assets/dialog-*.js", pattern: /^\/assets\/dialog-[^/]+\.js$/ },
      { label: "/assets/room-*.js", pattern: /^\/assets\/room-[^/]+\.js$/ },
      { label: "/assets/constraints-*.js", pattern: /^\/assets\/constraints-[^/]+\.js$/ },
      { label: "/assets/scoring-*.js", pattern: /^\/assets\/scoring-[^/]+\.js$/ },
      { label: "/assets/bots-*.js", pattern: /^\/assets\/bots-[^/]+\.js$/ },
      { label: "/assets/database-*.js", pattern: /^\/assets\/database-[^/]+\.js$/ },
      { label: "/assets/daily-*.js", pattern: /^\/assets\/daily-[^/]+\.js$/ },
      { label: "/assets/normalize-*.js", pattern: /^\/assets\/normalize-[^/]+\.js$/ },
      { label: "/assets/names-db-*.js (Israel)", pattern: /^\/assets\/names-db-(?!us-)[^/]+\.js$/ },
      {
        label: "/assets/names-db-il-*.bin (Israel)",
        pattern: /^\/assets\/names-db-il-[^/]+\.bin$/,
      },
      { label: "/assets/deferredHe-*.js", pattern: /^\/assets\/deferredHe-[^/]+\.js$/ },
      { label: "/assets/deferredEn-*.js", pattern: /^\/assets\/deferredEn-[^/]+\.js$/ },
      {
        label: "/assets/rubik-hebrew-wght-normal-*.woff2",
        pattern: /^\/assets\/rubik-hebrew-wght-normal-[^/]+\.woff2$/i,
      },
      {
        label: "/assets/rubik-latin-wght-normal-*.woff2",
        pattern: /^\/assets\/rubik-latin-wght-normal-[^/]+\.woff2$/i,
      },
    ];
    for (const { label, pattern } of requiredOfflinePackPatterns) {
      expect(
        offlinePack.urls.some((url) => pattern.test(url)),
        `Expected offline-pack.json to include an entry matching "${label}"`,
      ).toBe(true);
    }

    // Strictly exclude precached en-*.js, PWA PNG icons, multiplayer, QR code, web-vitals, US dataset, and insight shards
    const excludedOfflinePackSubstrings = [
      "/assets/en-",
      "/icon-192.png",
      "/icon-512.png",
      "/apple-touch-icon.png",
      "/assets/peerjs-",
      "/assets/hostTransport-",
      "/assets/hostTransportBridge-",
      "/assets/clientTransport-",
      "/assets/transportHelpers-",
      "/assets/qrcode-",
      "/assets/web-vitals-",
      "/assets/names-db-us-",
      "name-insights-",
    ];
    for (const substring of excludedOfflinePackSubstrings) {
      expect(
        offlinePack.urls.some((url) => url.includes(substring)),
        `Expected offline-pack.json to exclude "${substring}"`,
      ).toBe(false);
    }
    const offlinePackBinUrls = offlinePack.urls.filter((url) => /\.bin$/i.test(url));
    expect(offlinePackBinUrls).toEqual([`/assets/${ilBinFiles[0]}`]);
    expect(offlinePack.urls.some((url) => /\.map$/i.test(url))).toBe(false);
    expect(precacheUrls).not.toContain("offline-pack.json");
    expect(precacheUrls).not.toContain("sw-offline-pack.js");
  }, 60_000);

  it("derives isolated Workbox routes, cache bounds, globIgnores, codeSplitting groups, and offline-pack exclusions for IL, US, and synthetic third-country slugs (uk, ca)", () => {
    const syntheticDatasets: readonly CountryDatasetManifestEntry<string>[] = [
      ...COUNTRY_DATASET_LIST,
      {
        code: "UK",
        slug: "uk",
        datasetFormat: "binary",
        sourceFilePath: "src/data/uk/namesDbData.bin",
        virtualModuleId: "virtual:names-db-uk",
        binaryAssetName: "names-db-uk.bin",
        chunkName: "names-db-uk",
        chunkModuleMatchers: ["src/data/uk/"],
        offlinePackPolicy: "on-demand",
        idlePrefetchEligible: true,
        fuzzyStrategy: "none",
        insights: {
          ...COUNTRY_DATASET_LIST[1]!.insights,
          shardCount: 128,
          sourceFilePath: "src/data/uk/nameInsightsData.json.br",
        },
      },
      {
        code: "AU",
        slug: "au",
        datasetFormat: "json",
        sourceFilePath: "src/data/au/namesDbData.json",
        virtualModuleId: "virtual:names-db-au",
        binaryAssetName: "names-db-au.bin",
        chunkName: "names-db-au",
        chunkModuleMatchers: ["src/data/au/"],
        offlinePackPolicy: "on-demand",
        idlePrefetchEligible: false,
        fuzzyStrategy: "none",
        insights: {
          ...COUNTRY_DATASET_LIST[1]!.insights,
          shardCount: 64,
          sourceFilePath: "src/data/au/nameInsightsData.json",
          compression: "none",
        },
      },
    ];

    // 1. Rolldown codeSplitting groups isolate every country dataset
    const splitGroups = buildCountryCodeSplittingGroups(syntheticDatasets);
    expect(splitGroups.map((g) => g.name)).toEqual([
      "names-db",
      "names-db-us",
      "names-db-gb",
      "names-db-fr",
      "names-db-ca",
      "names-db-ie",
      "names-db-ch",
      "names-db-at",
      "names-db-uk",
      "names-db-au",
    ]);
    const ukGroup = splitGroups.find((g) => g.name === "names-db-uk")!;
    expect(ukGroup.test.test("src/data/uk/loadUkNamesDb.ts")).toBe(true);
    expect(ukGroup.test.test("virtual:names-db-uk")).toBe(true);
    expect(ukGroup.test.test("src/data/usa/loadUsaNamesDb.ts")).toBe(false);

    // 2. offline-pack.json rules include ONLY default IL assets and exclude on-demand loaders + .bin payloads
    const offlineRules = buildCountryOfflinePackRules(syntheticDatasets);
    const isExcluded = (fileName: string): boolean =>
      offlineRules.excludedPatterns.some((p) => p.test(fileName));
    const isIncludedRoot = (fileName: string): boolean =>
      !isExcluded(fileName) && offlineRules.rootChunkPatterns.some((p) => p.test(fileName));
    const isIncludedAsset = (fileName: string): boolean =>
      !isExcluded(fileName) && offlineRules.assetPatterns.some((p) => p.test(fileName));

    expect(isIncludedRoot("assets/names-db-abc123.js")).toBe(true);
    expect(isIncludedAsset("assets/names-db-il-abc123.bin")).toBe(true);
    for (const onDemandFile of [
      "assets/names-db-us-abc123.js",
      "assets/names-db-us-def456.bin",
      "assets/names-db-ca-abc123.js",
      "assets/names-db-ca-def456.bin",
      "assets/names-db-ie-abc123.js",
      "assets/names-db-ie-def456.bin",
      "assets/names-db-uk-abc123.js",
      "assets/names-db-uk-def456.bin",
      "assets/names-db-au-abc123.js",
      "assets/names-db-au-def456.bin",
    ]) {
      expect(isExcluded(onDemandFile), `Expected ${onDemandFile} to be excluded`).toBe(true);
      expect(isIncludedRoot(onDemandFile)).toBe(false);
      expect(isIncludedAsset(onDemandFile)).toBe(false);
    }

    // 3. Workbox globIgnores excludes every country's .js and .bin assets
    const globIgnores = buildCountryWorkboxGlobIgnores(syntheticDatasets);
    expect(globIgnores).toContain("**/names-db-*.js");
    expect(globIgnores).toContain("**/names-db-il-*.bin");
    expect(globIgnores).toContain("**/names-db-us-*.js");
    expect(globIgnores).toContain("**/names-db-us-*.bin");
    expect(globIgnores).toContain("**/names-db-ca-*.js");
    expect(globIgnores).toContain("**/names-db-ca-*.bin");
    expect(globIgnores).toContain("**/names-db-ie-*.js");
    expect(globIgnores).toContain("**/names-db-ie-*.bin");
    expect(globIgnores).toContain("**/names-db-ch-*.js");
    expect(globIgnores).toContain("**/names-db-ch-*.bin");
    expect(globIgnores).toContain("**/names-db-at-*.js");
    expect(globIgnores).toContain("**/names-db-at-*.bin");
    expect(globIgnores).toContain("**/names-db-uk-*.js");
    expect(globIgnores).toContain("**/names-db-uk-*.bin");
    expect(globIgnores).toContain("**/names-db-au-*.js");
    expect(globIgnores).not.toContain("**/names-db-au-*.bin");

    // 4. Workbox runtimeCaching consolidates all country datasets into 1 shared CacheFirst bucket with dynamic capacity
    const runtimeRules = buildCountryWorkboxRuntimeCaching(syntheticDatasets);
    expect(runtimeRules).toHaveLength(1);
    const sharedDatasetRule = runtimeRules[0]!;
    expect(sharedDatasetRule.options.cacheName).toBe(SHARED_DATASET_CACHE_NAME);
    expect(sharedDatasetRule.options.expiration.maxEntries).toBe(19);

    for (const matchingUrl of [
      "/assets/names-db-abc123.js",
      "/assets/names-db-il-def456.bin",
      "/assets/names-db-us-abc123.js",
      "/assets/names-db-us-def456.bin",
      "/assets/names-db-ca-abc123.js",
      "/assets/names-db-ca-def456.bin",
      "/assets/names-db-ie-abc123.js",
      "/assets/names-db-ie-def456.bin",
      "/assets/names-db-ch-abc123.js",
      "/assets/names-db-ch-def456.bin",
      "/assets/names-db-at-abc123.js",
      "/assets/names-db-at-def456.bin",
      "/assets/names-db-uk-abc123.js",
      "/assets/names-db-uk-def456.bin",
      "/assets/names-db-au-abc123.js",
    ]) {
      expect(
        sharedDatasetRule.urlPattern.test(matchingUrl),
        `Expected shared dataset route to match ${matchingUrl}`,
      ).toBe(true);
    }
    expect(sharedDatasetRule.urlPattern.test("/assets/names-db-au-def456.bin")).toBe(false);
    expect(sharedDatasetRule.urlPattern.test("/assets/lobby-abc123.js")).toBe(false);

    // 5. Workbox insights runtimeCaching consolidates all demographic shards into 1 shared CacheFirst bucket sized for 100% of shards
    const insightsRules = buildCountryInsightsWorkboxRuntimeCaching(syntheticDatasets);
    expect(insightsRules).toHaveLength(1);
    const sharedInsightsRule = insightsRules[0]!;
    expect(sharedInsightsRule.options.cacheName).toBe(SHARED_INSIGHTS_CACHE_NAME);
    expect(sharedInsightsRule.options.expiration.maxEntries).toBe(
      computeInsightsCacheMaxEntries(syntheticDatasets),
    );
    for (const matchingShardUrl of [
      "/assets/name-insights-il-shard-00-abc.json",
      "/assets/name-insights-us-shard-000-abc.json",
      "/assets/name-insights-ca-shard-00-abc.json",
      "/assets/name-insights-ie-shard-00-abc.json",
      "/assets/name-insights-ch-shard-00-abc.json",
      "/assets/name-insights-at-shard-00-abc.json",
      "/assets/name-insights-uk-shard-000-abc.json",
      "/assets/name-insights-au-shard-00-abc.json",
    ]) {
      expect(
        sharedInsightsRule.urlPattern.test(matchingShardUrl),
        `Expected shared insights route to match ${matchingShardUrl}`,
      ).toBe(true);
    }
    expect(sharedInsightsRule.urlPattern.test("/assets/name-insights-zz-shard-00-abc.json")).toBe(
      false,
    );
    expect(buildCountryWorkboxRuntimeCaching([])).toEqual([]);
    expect(buildCountryInsightsWorkboxRuntimeCaching([])).toEqual([]);
    expect(computeLazyAssetsCacheMaxEntries(syntheticDatasets)).toBe(128 + 10 * 8);
  });
});

describe("service worker response headers and routing in server/index.ts and vercel.json", () => {
  let activeServer: Server | null = null;
  const tempDirs: string[] = [];

  afterEach(async () => {
    await stopTestServer(activeServer);
    activeServer = null;
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("serves /sw.js and /workbox-*.js with Cache-Control: no-cache and JS MIME type, and keeps /api/* on no-store", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "namesis-sw-server-"));
    tempDirs.push(tempDir);
    writeFileSync(join(tempDir, "index.html"), "<!DOCTYPE html><html><body>SPA</body></html>");
    writeFileSync(join(tempDir, "sw.js"), "self.addEventListener('fetch', () => {});");
    writeFileSync(
      join(tempDir, "sw-offline-pack.js"),
      "self.addEventListener('activate', () => {});",
    );
    writeFileSync(join(tempDir, "workbox-abc12345.js"), "/* workbox runtime */");
    writeFileSync(
      join(tempDir, "offline-pack.json"),
      JSON.stringify({ version: 1, cacheName: "namesis-offline-pack-v1", urls: ["/icon-192.png"] }),
    );

    const started = await startTestServer(tempDir);
    activeServer = started.server;

    for (const swPath of ["/sw.js", "/sw-offline-pack.js", "/workbox-abc12345.js"]) {
      const res = await fetch(`${started.baseUrl}${swPath}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-cache");
      expect(res.headers.get("content-type")).toBe("application/javascript; charset=utf-8");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(await res.text()).not.toContain("<!DOCTYPE");
    }

    const offlinePackRes = await fetch(`${started.baseUrl}/offline-pack.json`);
    expect(offlinePackRes.status).toBe(200);
    expect(offlinePackRes.headers.get("cache-control")).toBe("no-cache");
    expect(offlinePackRes.headers.get("content-type")).toBe("application/json; charset=utf-8");

    const apiHealth = await fetch(`${started.baseUrl}/api/health`);
    expect(apiHealth.status).toBe(200);
    expect(apiHealth.headers.get("cache-control")).toBe("no-store");

    const apiMissing = await fetch(`${started.baseUrl}/api/unknown`);
    expect(apiMissing.status).toBe(404);
    expect(apiMissing.headers.get("cache-control")).toBe("no-store");

    mkdirSync(join(tempDir, "screenshots"), { recursive: true });
    writeFileSync(join(tempDir, "screenshots", "mobile-home.png"), Buffer.from([137, 80, 78, 71]));
    const screenshotRes = await fetch(`${started.baseUrl}/screenshots/mobile-home.png`);
    expect(screenshotRes.status).toBe(200);
    expect(screenshotRes.headers.get("content-type")).toBe("image/png");
    expect(screenshotRes.headers.get("cache-control")).toBe(
      "public, max-age=86400, stale-while-revalidate=604800",
    );
  });

  it("returns 404 instead of SPA index.html when /sw.js or /workbox-*.js is absent", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "namesis-sw-missing-"));
    tempDirs.push(tempDir);
    writeFileSync(join(tempDir, "index.html"), "<!DOCTYPE html><html><body>SPA</body></html>");

    const started = await startTestServer(tempDir);
    activeServer = started.server;

    for (const missingPath of ["/sw.js", "/workbox-deadbeef.js"]) {
      const res = await fetch(`${started.baseUrl}${missingPath}`);
      expect(res.status).toBe(404);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.text()).not.toContain("<!DOCTYPE");
    }
  });

  it("configures /sw.js and /workbox-*.js no-cache headers, /api/* no-store, and SPA rewrite exclusions in vercel.json", () => {
    const vercelConfig = JSON.parse(readFileSync(VERCEL_JSON_PATH, "utf8")) as {
      headers?: Array<{
        source: string;
        headers: Array<{ key: string; value: string }>;
      }>;
      rewrites?: Array<{ source: string; destination: string }>;
    };

    const findHeader = (source: string, key: string): string | undefined => {
      const rule = vercelConfig.headers?.find((entry) => entry.source === source);
      return rule?.headers.find((header) => header.key.toLowerCase() === key.toLowerCase())?.value;
    };

    expect(findHeader("/manifest.webmanifest", "Content-Type")).toBe(
      "application/manifest+json; charset=utf-8",
    );
    expect(findHeader("/manifest.webmanifest", "Cache-Control")).toBe("public, max-age=3600");
    expect(findHeader("/manifest.en.webmanifest", "Content-Type")).toBe(
      "application/manifest+json; charset=utf-8",
    );
    expect(findHeader("/manifest.en.webmanifest", "Cache-Control")).toBe("public, max-age=3600");
    expect(findHeader("/sw.js", "Cache-Control")).toBe("no-cache");
    expect(findHeader("/sw.js", "Content-Type")).toBe("application/javascript; charset=utf-8");
    expect(findHeader("/sw-offline-pack.js", "Cache-Control")).toBe("no-cache");
    expect(findHeader("/sw-offline-pack.js", "Content-Type")).toBe(
      "application/javascript; charset=utf-8",
    );
    expect(findHeader("/offline-pack.json", "Cache-Control")).toBe("no-cache");
    expect(findHeader("/offline-pack.json", "Content-Type")).toBe(
      "application/json; charset=utf-8",
    );
    expect(findHeader("/workbox-(.*)\\.js", "Cache-Control")).toBe("no-cache");
    expect(findHeader("/api/(.*)", "Cache-Control")).toBe("no-store");
    expect(findHeader("/screenshots/(.*)", "Cache-Control")).toBe(
      "public, max-age=86400, stale-while-revalidate=604800",
    );

    const spaRewrite = vercelConfig.rewrites?.find((rule) => rule.destination === "/index.html");
    expect(spaRewrite).toBeDefined();
    const rewriteRegex = new RegExp(`^${spaRewrite!.source}$`);
    expect(rewriteRegex.test("/sw.js")).toBe(false);
    expect(rewriteRegex.test("/sw-offline-pack.js")).toBe(false);
    expect(rewriteRegex.test("/offline-pack.json")).toBe(false);
    expect(rewriteRegex.test("/workbox-35e397ac.js")).toBe(false);
    expect(rewriteRegex.test("/workbox.js")).toBe(false);
    expect(rewriteRegex.test("/api/health")).toBe(false);
    expect(rewriteRegex.test("/")).toBe(true);
  });
});

describe("src/main.ts service worker registration guards", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("does not register a service worker under Vitest or when navigator.serviceWorker is unavailable", async () => {
    const { canRegisterServiceWorker, registerAppServiceWorker } = await import("../src/main.js");
    expect(canRegisterServiceWorker()).toBe(false);
    await expect(registerAppServiceWorker()).resolves.toBeNull();

    // Even when allowInTest is true, Node has no window/navigator.serviceWorker
    expect(canRegisterServiceWorker({ allowInTest: true })).toBe(false);
    await expect(registerAppServiceWorker({ allowInTest: true })).resolves.toBeNull();
  });

  it("registers /sw.js with updateViaCache: none and delegates preload error activation without direct controllerchange listeners in main.ts", () => {
    const mainSource = readFileSync(MAIN_TS_PATH, "utf8");
    expect(mainSource).toContain('updateViaCache: "none"');
    expect(mainSource).toContain("swUpdate.applyUpdate()");
    expect(mainSource).not.toContain("controllerchange");
  });
});
