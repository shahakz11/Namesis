/**
 * Background CacheStorage warmer & readiness checker for the Solo + Daily
 * offline asset pack (`offline-pack.json` -> `namesis-offline-pack-v1`).
 */

import { getLoadedNamesDb, getLoadedNamesTable } from "@/data/namesStore";
import { DEFAULT_COUNTRY_CODE, type GameCountry } from "@/types";
import { databaseLoader } from "../loaders/engineLoaders";

export const OFFLINE_PACK_CACHE_NAME = "namesis-offline-pack-v1";
const OFFLINE_PACK_CACHE_PREFIX = "namesis-offline-pack-";
export const OFFLINE_PACK_MANIFEST_URL = "/offline-pack.json";
export const US_NAMES_DB_CACHE_NAME = "namesis-names-db-us-v1";

const US_NAMES_DB_CHUNK_PATTERN = /\/assets\/names-db-us-[^/]+\.js$/i;
const US_NAMES_DB_BINARY_PATTERN = /\/assets\/names-db-us-[^/]+\.bin$/i;

const WARM_BATCH_CONCURRENCY = 4;

export type OfflinePackReadinessByCountry = Readonly<Record<GameCountry, boolean>>;

interface OfflinePackManifest {
  readonly version: number;
  readonly cacheName: string;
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
  readonly cacheName?: string;
  readonly usCacheName?: string;
  readonly isUsDatasetLoaded?: () => boolean;
}

interface OfflinePackReadinessDeps
  extends Pick<
    OfflinePackRuntimeDeps,
    "cacheStorage" | "manifestUrl" | "cacheName" | "usCacheName" | "isUsDatasetLoaded"
  > {
  readonly country?: GameCountry;
}

export function isSaveDataEnabled(): boolean {
  try {
    return (
      typeof navigator !== "undefined" &&
      (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData ===
        true
    );
  } catch {
    // benign-catch: ignore unsupported navigator.connection
    return false;
  }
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

function parseOfflinePackManifest(
  raw: unknown,
  fallbackCacheName: string,
): OfflinePackManifest | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as { version?: unknown; cacheName?: unknown; urls?: unknown };
  if (!Array.isArray(candidate.urls) || candidate.urls.length === 0) return null;
  const urls: string[] = [];
  for (const entry of candidate.urls) {
    if (typeof entry !== "string" || !entry.startsWith("/")) {
      return null;
    }
    urls.push(entry);
  }
  const cacheName =
    typeof candidate.cacheName === "string" &&
    candidate.cacheName.startsWith(OFFLINE_PACK_CACHE_PREFIX)
      ? candidate.cacheName
      : fallbackCacheName;
  const version = typeof candidate.version === "number" ? candidate.version : 1;
  return { version, cacheName, urls };
}

async function waitForServiceWorkerActivation(
  swContainer: ServiceWorkerContainer | null,
  isDisposed: () => boolean,
): Promise<boolean> {
  if (!swContainer) return true;
  try {
    const registration = await swContainer.ready;
    if (isDisposed()) return false;
    const active = registration?.active;
    if (active && active.state !== "activated") {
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
    return !isDisposed();
  } catch {
    // benign-catch: SW may be unavailable or disabled
    return false;
  }
}

export async function purgeOutdatedOfflinePackCaches(
  activeCacheName = OFFLINE_PACK_CACHE_NAME,
  cacheStorage: CacheStorage | null = getDefaultCacheStorage(),
): Promise<string[]> {
  if (!cacheStorage) return [];
  const deleted: string[] = [];
  try {
    const keys = await cacheStorage.keys();
    for (const key of keys) {
      if (key.startsWith(OFFLINE_PACK_CACHE_PREFIX) && key !== activeCacheName) {
        const removed = await cacheStorage.delete(key);
        if (removed) deleted.push(key);
      }
    }
  } catch {
    // benign-catch: ignore CacheStorage cleanup errors
  }
  return deleted;
}

function isUsDatasetLoadedInMemory(): boolean {
  return Boolean(
    getLoadedNamesDb("US") ||
      getLoadedNamesTable("US") ||
      databaseLoader.get()?.getLoadedNameDatabase("US"),
  );
}

async function isBaseOfflinePackReady(
  cacheStorage: CacheStorage,
  cacheName: string,
  manifestUrl: string,
): Promise<boolean> {
  try {
    const cacheNames = await cacheStorage.keys();
    if (!cacheNames.includes(cacheName)) {
      return false;
    }
    const cache = await cacheStorage.open(cacheName);
    const manifestRes = await cache.match(manifestUrl);
    if (!manifestRes?.ok) {
      return false;
    }
    const manifest = parseOfflinePackManifest(await manifestRes.json(), cacheName);
    if (!manifest || manifest.urls.length === 0) {
      return false;
    }
    const cachedRequests = await cache.keys();
    const cachedPaths = new Set(cachedRequests.map((req) => toPathname(req.url)));
    return manifest.urls.every((url) => cachedPaths.has(toPathname(url)));
  } catch {
    // benign-catch: treat unreadable CacheStorage as not yet ready
    return false;
  }
}

async function isUsDatasetCachedInStorage(
  cacheStorage: CacheStorage,
  usCacheName: string,
): Promise<boolean> {
  try {
    const cacheNames = await cacheStorage.keys();
    if (!cacheNames.includes(usCacheName)) {
      return false;
    }
    const cache = await cacheStorage.open(usCacheName);
    const cachedRequests = await cache.keys();
    let hasChunk = false;
    let hasBinary = false;
    for (const req of cachedRequests) {
      const path = toPathname(req.url);
      if (!hasChunk && US_NAMES_DB_CHUNK_PATTERN.test(path)) {
        hasChunk = true;
      }
      if (!hasBinary && US_NAMES_DB_BINARY_PATTERN.test(path)) {
        hasBinary = true;
      }
      if (hasChunk && hasBinary) {
        return true;
      }
    }
    return false;
  } catch {
    // benign-catch: treat unreadable US dataset cache as not yet ready
    return false;
  }
}

export async function checkOfflinePackReadinessByCountry(
  deps: Omit<OfflinePackReadinessDeps, "country"> = {},
): Promise<OfflinePackReadinessByCountry> {
  const cacheStorage =
    deps.cacheStorage === undefined ? getDefaultCacheStorage() : deps.cacheStorage;
  if (!cacheStorage) {
    return { IL: false, US: false };
  }
  const cacheName = deps.cacheName ?? OFFLINE_PACK_CACHE_NAME;
  const manifestUrl = deps.manifestUrl ?? OFFLINE_PACK_MANIFEST_URL;
  const baseReady = await isBaseOfflinePackReady(cacheStorage, cacheName, manifestUrl);
  if (!baseReady) {
    return { IL: false, US: false };
  }

  const checkUsInMemory = deps.isUsDatasetLoaded ?? isUsDatasetLoadedInMemory;
  const usCacheName = deps.usCacheName ?? US_NAMES_DB_CACHE_NAME;
  const usReady =
    checkUsInMemory() || (await isUsDatasetCachedInStorage(cacheStorage, usCacheName));

  return { IL: true, US: usReady };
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
  const cacheName = deps.cacheName ?? OFFLINE_PACK_CACHE_NAME;
  const manifestUrl = deps.manifestUrl ?? OFFLINE_PACK_MANIFEST_URL;

  const baseReady = await isBaseOfflinePackReady(cacheStorage, cacheName, manifestUrl);
  if (!baseReady) return false;
  if (country === "IL") return true;

  const checkUsInMemory = deps.isUsDatasetLoaded ?? isUsDatasetLoadedInMemory;
  if (checkUsInMemory()) return true;

  const usCacheName = deps.usCacheName ?? US_NAMES_DB_CACHE_NAME;
  return isUsDatasetCachedInStorage(cacheStorage, usCacheName);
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
  const defaultCacheName = deps.cacheName ?? OFFLINE_PACK_CACHE_NAME;

  if (isDisposed() || !isOnline() || checkSaveData() || !cacheStorage || !fetchFn) {
    return { ready: false, skipped: true, fetchedCount: 0, failedCount: 0 };
  }

  const swReady = await waitForServiceWorkerActivation(swContainer, isDisposed);
  if (!swReady || isDisposed() || !isOnline() || checkSaveData()) {
    return { ready: false, skipped: true, fetchedCount: 0, failedCount: 0 };
  }

  let manifest: OfflinePackManifest | null = null;
  try {
    const manifestRes = await fetchFn(manifestUrl, { cache: "no-cache" });
    if (!manifestRes.ok) {
      return { ready: false, skipped: false, fetchedCount: 0, failedCount: 1 };
    }
    manifest = parseOfflinePackManifest(await manifestRes.json(), defaultCacheName);
  } catch {
    // benign-catch: retry manifest fetch on next online idle window
    return { ready: false, skipped: false, fetchedCount: 0, failedCount: 1 };
  }

  if (!manifest) {
    return { ready: false, skipped: false, fetchedCount: 0, failedCount: 1 };
  }

  await purgeOutdatedOfflinePackCaches(manifest.cacheName, cacheStorage);
  if (isDisposed() || !isOnline() || checkSaveData()) {
    return { ready: false, skipped: true, fetchedCount: 0, failedCount: 0 };
  }

  let cache: Cache;
  try {
    cache = await cacheStorage.open(manifest.cacheName);
  } catch {
    // benign-catch: CacheStorage may be quota-exceeded or unavailable
    return { ready: false, skipped: false, fetchedCount: 0, failedCount: 1 };
  }

  let existingPaths = new Set<string>();
  try {
    const existingKeys = await cache.keys();
    existingPaths = new Set(existingKeys.map((req) => toPathname(req.url)));
  } catch {
    // benign-catch: proceed assuming empty cache if keys() fails
  }

  const missingUrls = manifest.urls.filter((url) => !existingPaths.has(toPathname(url)));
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
          await cache.put(url, response.clone());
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

  try {
    const manifestMarker = new Response(JSON.stringify(manifest), {
      status: 200,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
    await cache.put(manifestUrl, manifestMarker);

    const allowedPaths = new Set<string>([
      toPathname(manifestUrl),
      ...manifest.urls.map((url) => toPathname(url)),
    ]);
    const currentKeys = await cache.keys();
    for (const req of currentKeys) {
      if (!allowedPaths.has(toPathname(req.url))) {
        await cache.delete(req);
      }
    }
  } catch {
    // benign-catch: ignore marker/prune error and retry on next idle window
    return { ready: false, skipped: false, fetchedCount, failedCount: 1 };
  }

  return { ready: true, skipped: false, fetchedCount, failedCount: 0 };
}
