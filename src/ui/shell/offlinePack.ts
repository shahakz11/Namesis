/**
 * Background Workbox cache warmer & readiness checker for the Solo + Daily
 * offline asset pack (`offline-pack.json` -> Workbox runtime caches).
 */

import {
  COUNTRY_DATASET_LIST,
  COUNTRY_DATASET_MANIFEST,
  getCountryDatasetAssetMatchers,
  getCountryDatasetCacheName,
} from "@/data/countryDatasetManifest";
import { getLoadedNamesDb, getLoadedNamesTable } from "@/data/namesStore";
import { getLocale, type UiLocale } from "@/i18n";
import { DEFAULT_COUNTRY_CODE, GAME_COUNTRIES, type GameCountry } from "@/types";
import { databaseLoader } from "../loaders/engineLoaders";
import { isSaveDataEnabled } from "./saveData";

const OFFLINE_PACK_CACHE_PREFIX = "namesis-offline-pack-";
export const OFFLINE_PACK_MANIFEST_URL = "/offline-pack.json";
export const US_NAMES_DB_CACHE_NAME = getCountryDatasetCacheName("US");

const DEFERRED_HE_CHUNK_PATTERN = /\/assets\/deferredHe-[^/]+\.js$/i;
const DEFERRED_EN_CHUNK_PATTERN = /\/assets\/deferredEn-[^/]+\.js$/i;
const BUNDLED_DATASET_MATCHERS = COUNTRY_DATASET_LIST.filter(
  (entry) => entry.offlinePackPolicy === "default",
).map((entry) => ({
  code: entry.code,
  matchers: getCountryDatasetAssetMatchers(entry),
}));

const WARM_BATCH_CONCURRENCY = 4;
const SW_CONTROLLER_WAIT_TIMEOUT_MS = 2_000;

export type OfflinePackReadinessByCountry = Readonly<Record<GameCountry, boolean>>;

interface OfflinePackContext {
  readonly locale: UiLocale;
  readonly country: GameCountry;
}

interface OfflinePackManifest {
  readonly version: number;
  readonly urls: readonly string[];
}

interface OfflinePackWarmResult {
  readonly ready: boolean;
  readonly skipped: boolean;
  readonly fetchedCount: number;
  readonly failedCount: number;
}

interface OfflinePackRuntimeDeps {
  readonly isOnline?: () => boolean;
  readonly isDisposed?: () => boolean;
  readonly isSaveData?: () => boolean;
  readonly fetchFn?: typeof fetch;
  readonly cacheStorage?: CacheStorage | null;
  readonly serviceWorker?: ServiceWorkerContainer | null;
  readonly manifestUrl?: string;
  readonly locale?: UiLocale;
  readonly country?: GameCountry;
  readonly countryCacheNames?: Readonly<Partial<Record<GameCountry, string>>>;
  readonly isCountryDatasetLoaded?: (country: GameCountry) => boolean;
}

interface OfflinePackReadinessDeps
  extends Pick<
    OfflinePackRuntimeDeps,
    "cacheStorage" | "manifestUrl" | "locale" | "countryCacheNames" | "isCountryDatasetLoaded"
  > {
  readonly country?: GameCountry;
}

function getDefaultCacheStorage(): CacheStorage | null {
  try {
    return typeof caches !== "undefined" ? caches : null;
  } catch {
    // benign-catch: CacheStorage may throw in restricted contexts
    return null;
  }
}

function getDefaultServiceWorker(): ServiceWorkerContainer | null {
  try {
    return typeof navigator !== "undefined" && "serviceWorker" in navigator
      ? navigator.serviceWorker
      : null;
  } catch {
    // benign-catch: ignore restricted navigator.serviceWorker access
    return null;
  }
}

function toPathname(urlOrPath: string): string {
  if (urlOrPath.startsWith("/")) {
    const qIdx = urlOrPath.indexOf("?");
    return qIdx === -1 ? urlOrPath : urlOrPath.slice(0, qIdx);
  }
  try {
    return new URL(urlOrPath).pathname;
  } catch {
    // benign-catch: fallback to raw string if URL parsing fails
    return urlOrPath;
  }
}

function isBundledDatasetPathname(pathname: string): boolean {
  return BUNDLED_DATASET_MATCHERS.some(({ matchers }) => matchers.anyAssetPattern.test(pathname));
}

function filterBaseOfflinePackUrls(urls: readonly string[], locale: UiLocale): string[] {
  return urls.filter((url) => {
    const pathname = toPathname(url);
    if (locale === "en" && DEFERRED_HE_CHUNK_PATTERN.test(pathname)) {
      return false;
    }
    if (locale === "he" && DEFERRED_EN_CHUNK_PATTERN.test(pathname)) {
      return false;
    }
    return !isBundledDatasetPathname(pathname);
  });
}

export function filterOfflinePackUrls(
  urls: readonly string[],
  context: OfflinePackContext,
): string[] {
  const countryEntry = COUNTRY_DATASET_MANIFEST[context.country];
  const ownBundledMatchers =
    countryEntry.offlinePackPolicy === "default"
      ? getCountryDatasetAssetMatchers(countryEntry)
      : null;
  return urls.filter((url) => {
    const pathname = toPathname(url);
    if (context.locale === "en" && DEFERRED_HE_CHUNK_PATTERN.test(pathname)) {
      return false;
    }
    if (context.locale === "he" && DEFERRED_EN_CHUNK_PATTERN.test(pathname)) {
      return false;
    }
    if (isBundledDatasetPathname(pathname)) {
      return Boolean(ownBundledMatchers?.anyAssetPattern.test(pathname));
    }
    return true;
  });
}

function parseOfflinePackManifest(raw: unknown): OfflinePackManifest | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as { version?: unknown; urls?: unknown };
  if (!Array.isArray(candidate.urls) || candidate.urls.length === 0) return null;
  const urls: string[] = [];
  for (const entry of candidate.urls) {
    if (typeof entry !== "string" || !entry.startsWith("/")) {
      return null;
    }
    urls.push(entry);
  }
  const version = typeof candidate.version === "number" ? candidate.version : 1;
  return { version, urls };
}

function isUsableCachedResponse(response: Response | undefined): boolean {
  return Boolean(response && (response.ok || response.type === "opaque"));
}

async function waitForServiceWorkerControl(
  swContainer: ServiceWorkerContainer | null,
  isDisposed: () => boolean,
): Promise<boolean> {
  if (!swContainer) return false;
  try {
    const registration = await swContainer.ready;
    if (isDisposed()) return false;
    const active = registration?.active;
    if (!active) return false;
    if (active.state !== "activated") {
      await new Promise<void>((resolveReady) => {
        const onStateChange = (): void => {
          if (active.state === "activated" || active.state === "redundant" || isDisposed()) {
            active.removeEventListener("statechange", onStateChange);
            resolveReady();
          }
        };
        active.addEventListener("statechange", onStateChange);
        onStateChange();
      });
    }
    if (isDisposed() || active.state !== "activated") return false;
    if (swContainer.controller) return true;

    // Give clients.claim() a brief window to attach the controller on first activation
    if (typeof swContainer.addEventListener === "function") {
      await new Promise<void>((resolveControl) => {
        let settled = false;
        const finish = (): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timerId);
          swContainer.removeEventListener?.("controllerchange", finish);
          resolveControl();
        };
        const timerId = setTimeout(finish, SW_CONTROLLER_WAIT_TIMEOUT_MS);
        swContainer.addEventListener("controllerchange", finish);
        if (swContainer.controller || isDisposed()) {
          finish();
        }
      });
    }
    return !isDisposed() && Boolean(swContainer.controller);
  } catch {
    // benign-catch: SW may be unavailable or disabled
    return false;
  }
}

export async function purgeOutdatedOfflinePackCaches(
  cacheStorage: CacheStorage | null = getDefaultCacheStorage(),
): Promise<string[]> {
  if (!cacheStorage) return [];
  const deleted: string[] = [];
  try {
    const keys = await cacheStorage.keys();
    for (const key of keys) {
      if (key.startsWith(OFFLINE_PACK_CACHE_PREFIX)) {
        const removed = await cacheStorage.delete(key);
        if (removed) deleted.push(key);
      }
    }
  } catch {
    // benign-catch: ignore CacheStorage cleanup errors
  }
  return deleted;
}

function isDatasetLoadedInMemory(country: GameCountry): boolean {
  return Boolean(
    getLoadedNamesDb(country) ||
      getLoadedNamesTable(country) ||
      databaseLoader.get()?.getLoadedNameDatabase(country),
  );
}

async function readCachedOfflinePackManifest(
  cacheStorage: CacheStorage,
  manifestUrl: string,
): Promise<OfflinePackManifest | null> {
  try {
    const manifestRes = await cacheStorage.match(manifestUrl);
    if (!manifestRes?.ok) {
      return null;
    }
    return parseOfflinePackManifest(await manifestRes.json());
  } catch {
    // benign-catch: treat unreadable cached manifest as not yet ready
    return null;
  }
}

async function areUrlsCachedInWorkbox(
  cacheStorage: CacheStorage,
  urls: readonly string[],
): Promise<boolean> {
  if (urls.length === 0) return true;
  try {
    const matches = await Promise.all(urls.map((url) => cacheStorage.match(url)));
    return matches.every((res) => isUsableCachedResponse(res));
  } catch {
    // benign-catch: treat unreadable CacheStorage as not yet ready
    return false;
  }
}

function createOfflinePackReadiness(defaultValue = false): OfflinePackReadinessByCountry {
  return Object.fromEntries(
    GAME_COUNTRIES.map((code) => [code, defaultValue]),
  ) as OfflinePackReadinessByCountry;
}

const EMPTY_OFFLINE_PACK_READINESS: OfflinePackReadinessByCountry =
  createOfflinePackReadiness(false);

async function isOnDemandDatasetCachedInStorage(
  cacheStorage: CacheStorage,
  country: GameCountry,
  cacheNameOverride?: string,
): Promise<boolean> {
  const cacheName = cacheNameOverride ?? getCountryDatasetCacheName(country);
  const matchers = getCountryDatasetAssetMatchers(COUNTRY_DATASET_MANIFEST[country]);
  const chunkPattern = matchers.chunkPattern;
  const binaryPattern = matchers.binaryPattern ?? matchers.chunkPattern;
  try {
    const cacheNames = await cacheStorage.keys();
    if (!cacheNames.includes(cacheName)) {
      return false;
    }
    const cache = await cacheStorage.open(cacheName);
    const cachedRequests = await cache.keys();
    let hasChunk = false;
    let hasBinary = false;
    for (const req of cachedRequests) {
      const path = toPathname(req.url);
      if (!hasChunk && chunkPattern.test(path)) {
        hasChunk = true;
      }
      if (!hasBinary && binaryPattern.test(path)) {
        hasBinary = true;
      }
      if (hasChunk && hasBinary) {
        return true;
      }
    }
    return false;
  } catch {
    // benign-catch: treat unreadable dataset cache as not yet ready
    return false;
  }
}

export async function checkOfflinePackReadinessByCountry(
  deps: Omit<OfflinePackReadinessDeps, "country"> = {},
): Promise<OfflinePackReadinessByCountry> {
  const cacheStorage =
    deps.cacheStorage === undefined ? getDefaultCacheStorage() : deps.cacheStorage;
  if (!cacheStorage) {
    return EMPTY_OFFLINE_PACK_READINESS;
  }
  const manifestUrl = deps.manifestUrl ?? OFFLINE_PACK_MANIFEST_URL;
  const locale = deps.locale ?? getLocale();
  const manifest = await readCachedOfflinePackManifest(cacheStorage, manifestUrl);
  if (!manifest || manifest.urls.length === 0) {
    return EMPTY_OFFLINE_PACK_READINESS;
  }

  const baseUrls = filterBaseOfflinePackUrls(manifest.urls, locale);
  const baseReady = baseUrls.length > 0 && (await areUrlsCachedInWorkbox(cacheStorage, baseUrls));
  if (!baseReady) {
    return EMPTY_OFFLINE_PACK_READINESS;
  }

  const checkDatasetInMemory = deps.isCountryDatasetLoaded ?? isDatasetLoadedInMemory;
  const entries = await Promise.all(
    COUNTRY_DATASET_LIST.map(async (entry): Promise<readonly [GameCountry, boolean]> => {
      const code = entry.code;
      if (entry.offlinePackPolicy === "default") {
        const matchers = getCountryDatasetAssetMatchers(entry);
        const datasetUrls = manifest.urls.filter((url) =>
          matchers.anyAssetPattern.test(toPathname(url)),
        );
        const ready = await areUrlsCachedInWorkbox(cacheStorage, datasetUrls);
        return [code, ready];
      }
      if (checkDatasetInMemory(code)) {
        return [code, true];
      }
      const cacheName = deps.countryCacheNames?.[code];
      const ready = await isOnDemandDatasetCachedInStorage(cacheStorage, code, cacheName);
      return [code, ready];
    }),
  );

  return Object.fromEntries(entries) as OfflinePackReadinessByCountry;
}

export async function checkOfflinePackReadiness(
  countryOrDeps: GameCountry | OfflinePackReadinessDeps = DEFAULT_COUNTRY_CODE,
  maybeDeps?: OfflinePackReadinessDeps,
): Promise<boolean> {
  const country: GameCountry =
    typeof countryOrDeps === "string"
      ? countryOrDeps
      : (countryOrDeps.country ?? DEFAULT_COUNTRY_CODE);
  const deps: OfflinePackReadinessDeps =
    typeof countryOrDeps === "string" ? (maybeDeps ?? {}) : countryOrDeps;

  const cacheStorage =
    deps.cacheStorage === undefined ? getDefaultCacheStorage() : deps.cacheStorage;
  if (!cacheStorage) return false;
  const manifestUrl = deps.manifestUrl ?? OFFLINE_PACK_MANIFEST_URL;
  const locale = deps.locale ?? getLocale();
  const manifest = await readCachedOfflinePackManifest(cacheStorage, manifestUrl);
  if (!manifest || manifest.urls.length === 0) return false;

  const requiredUrls = filterOfflinePackUrls(manifest.urls, { locale, country });
  if (requiredUrls.length === 0) return false;
  const coreReady = await areUrlsCachedInWorkbox(cacheStorage, requiredUrls);
  if (!coreReady) return false;
  if (COUNTRY_DATASET_MANIFEST[country].offlinePackPolicy === "default") return true;

  const checkDatasetInMemory = deps.isCountryDatasetLoaded ?? isDatasetLoadedInMemory;
  if (checkDatasetInMemory(country)) return true;
  return isOnDemandDatasetCachedInStorage(cacheStorage, country, deps.countryCacheNames?.[country]);
}

export async function warmOfflinePack(
  deps: OfflinePackRuntimeDeps = {},
): Promise<OfflinePackWarmResult> {
  const isOnline =
    deps.isOnline ?? (() => (typeof navigator === "undefined" ? true : navigator.onLine !== false));
  const isDisposed = deps.isDisposed ?? (() => false);
  const checkSaveData = deps.isSaveData ?? isSaveDataEnabled;
  const cacheStorage =
    deps.cacheStorage === undefined ? getDefaultCacheStorage() : deps.cacheStorage;
  const swContainer =
    deps.serviceWorker === undefined ? getDefaultServiceWorker() : deps.serviceWorker;
  const fetchFn = deps.fetchFn ?? (typeof fetch === "function" ? fetch.bind(globalThis) : null);
  const manifestUrl = deps.manifestUrl ?? OFFLINE_PACK_MANIFEST_URL;
  const locale = deps.locale ?? getLocale();
  const country = deps.country ?? DEFAULT_COUNTRY_CODE;

  if (isDisposed() || !isOnline() || checkSaveData() || !cacheStorage || !fetchFn) {
    return { ready: false, skipped: true, fetchedCount: 0, failedCount: 0 };
  }

  const swControlling = await waitForServiceWorkerControl(swContainer, isDisposed);
  if (!swControlling || isDisposed() || !isOnline() || checkSaveData()) {
    return { ready: false, skipped: true, fetchedCount: 0, failedCount: 0 };
  }

  await purgeOutdatedOfflinePackCaches(cacheStorage);
  if (isDisposed() || !isOnline() || checkSaveData()) {
    return { ready: false, skipped: true, fetchedCount: 0, failedCount: 0 };
  }

  let manifest: OfflinePackManifest | null = null;
  try {
    const manifestRes = await fetchFn(manifestUrl, { cache: "no-cache" });
    if (!manifestRes.ok) {
      return { ready: false, skipped: false, fetchedCount: 0, failedCount: 1 };
    }
    manifest = parseOfflinePackManifest(await manifestRes.json());
  } catch {
    // benign-catch: retry manifest fetch on next online idle window
    return { ready: false, skipped: false, fetchedCount: 0, failedCount: 1 };
  }

  if (!manifest) {
    return { ready: false, skipped: false, fetchedCount: 0, failedCount: 1 };
  }

  const requiredUrls = filterOfflinePackUrls(manifest.urls, { locale, country });
  const missingUrls: string[] = [];
  for (const url of requiredUrls) {
    try {
      const cached = await cacheStorage.match(url);
      if (!isUsableCachedResponse(cached)) {
        missingUrls.push(url);
      }
    } catch {
      // benign-catch: treat failed lookup as uncached so fetchFn populates Workbox
      missingUrls.push(url);
    }
  }

  let fetchedCount = 0;
  let failedCount = 0;

  for (let i = 0; i < missingUrls.length; i += WARM_BATCH_CONCURRENCY) {
    if (isDisposed() || !isOnline() || checkSaveData()) {
      return { ready: false, skipped: true, fetchedCount, failedCount };
    }
    const batch = missingUrls.slice(i, i + WARM_BATCH_CONCURRENCY);
    await Promise.all(
      batch.map(async (url) => {
        if (isDisposed() || !isOnline() || checkSaveData()) {
          failedCount += 1;
          return;
        }
        try {
          const response = await fetchFn(url);
          if (!response.ok) {
            failedCount += 1;
            return;
          }
          if (typeof response.arrayBuffer === "function") {
            await response.arrayBuffer();
          }
          fetchedCount += 1;
        } catch {
          // benign-catch: single failed asset retries on next online idle window
          failedCount += 1;
        }
      }),
    );
  }

  if (failedCount > 0 || isDisposed()) {
    return { ready: false, skipped: false, fetchedCount, failedCount };
  }

  return { ready: true, skipped: false, fetchedCount, failedCount: 0 };
}
