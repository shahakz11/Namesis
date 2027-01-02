import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getCountryBootMeta } from "@/data/countryBootMeta";
import { SHARED_DATASET_CACHE_NAME } from "@/data/countryDatasetManifest";
import { __resetLoadedNamesDbForTests, registerLoadedNamesDb } from "@/data/namesStore";
import { setLocale, t } from "@/i18n";
import { databaseLoader } from "../loaders/engineLoaders";
import { createHomeScreen } from "../screens/home";
import { createIdlePrefetchController } from "./idlePrefetch";
import {
  checkOfflinePackReadiness,
  checkOfflinePackReadinessByCountry,
  filterOfflinePackUrls,
  OFFLINE_PACK_MANIFEST_URL,
  purgeOutdatedOfflinePackCaches,
  warmOfflinePack,
} from "./offlinePack";

const LEGACY_OFFLINE_PACK_CACHE_NAME = "namesis-offline-pack-v1";
const MANIFEST_CACHE_NAME = "namesis-offline-manifest-v1";
const LAZY_ASSETS_CACHE_NAME = "namesis-lazy-assets-v1";

function createFakeCacheStorage(): {
  storage: CacheStorage;
  buckets: Map<string, Map<string, Response>>;
} {
  const buckets = new Map<string, Map<string, Response>>();

  const normalizeKey = (request: RequestInfo | URL): string => {
    const raw =
      typeof request === "string" ? request : request instanceof URL ? request.href : request.url;
    if (raw.startsWith("/")) return raw;
    try {
      return new URL(raw).pathname;
    } catch {
      // benign-catch: test helper falls back to raw string when URL is relative
      return raw;
    }
  };

  const makeCache = (entries: Map<string, Response>): Cache =>
    ({
      match: async (request: RequestInfo | URL) => {
        const found = entries.get(normalizeKey(request));
        return found ? found.clone() : undefined;
      },
      put: async (request: RequestInfo | URL, response: Response) => {
        entries.set(normalizeKey(request), response.clone());
      },
      delete: async (request: RequestInfo | URL) => entries.delete(normalizeKey(request)),
      keys: async () =>
        Array.from(entries.keys()).map(
          (key) => new Request(key.startsWith("http") ? key : `http://localhost${key}`),
        ),
    }) as unknown as Cache;

  const storage = {
    keys: async () => Array.from(buckets.keys()),
    open: async (name: string) => {
      let entries = buckets.get(name);
      if (!entries) {
        entries = new Map();
        buckets.set(name, entries);
      }
      return makeCache(entries);
    },
    delete: async (name: string) => buckets.delete(name),
    has: async (name: string) => buckets.has(name),
    match: async (request: RequestInfo | URL) => {
      const key = normalizeKey(request);
      for (const entries of buckets.values()) {
        const found = entries.get(key);
        if (found) return found.clone();
      }
      return undefined;
    },
  } as unknown as CacheStorage;

  return { storage, buckets };
}

function createControllingServiceWorker(): ServiceWorkerContainer {
  return {
    controller: {} as ServiceWorker,
    ready: Promise.resolve({
      active: {
        state: "activated",
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    } as unknown as ServiceWorkerRegistration),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  } as unknown as ServiceWorkerContainer;
}

function routeUrlToWorkboxBucket(url: string): string {
  if (url === OFFLINE_PACK_MANIFEST_URL) return MANIFEST_CACHE_NAME;
  if (/\/assets\/names-db-[^/]+\.(?:js|bin)$/i.test(url)) return SHARED_DATASET_CACHE_NAME;
  return LAZY_ASSETS_CACHE_NAME;
}

function cacheInBucket(
  buckets: Map<string, Map<string, Response>>,
  bucketName: string,
  url: string,
  response: Response,
): void {
  let entries = buckets.get(bucketName);
  if (!entries) {
    entries = new Map();
    buckets.set(bucketName, entries);
  }
  entries.set(url, response.clone());
}

describe("offlinePack background warming & readiness", () => {
  afterEach(async () => {
    await setLocale("he", { persist: false });
    vi.restoreAllMocks();
  });

  it("skips automatic background warming when Save-Data is enabled (zero fetch calls)", async () => {
    const { storage, buckets } = createFakeCacheStorage();
    const fetchFn = vi.fn<typeof fetch>();

    const result = await warmOfflinePack({
      isOnline: () => true,
      isSaveData: () => true,
      cacheStorage: storage,
      serviceWorker: createControllingServiceWorker(),
      fetchFn,
    });

    expect(result).toEqual({ ready: false, skipped: true, fetchedCount: 0, failedCount: 0 });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(buckets.size).toBe(0);
    await expect(checkOfflinePackReadiness({ cacheStorage: storage })).resolves.toBe(false);
  });

  it("skips warming completely when no active service worker controls the page", async () => {
    const { storage, buckets } = createFakeCacheStorage();
    const fetchFn = vi.fn<typeof fetch>();

    const noSwResult = await warmOfflinePack({
      isOnline: () => true,
      isSaveData: () => false,
      cacheStorage: storage,
      serviceWorker: null,
      fetchFn,
    });
    expect(noSwResult).toEqual({ ready: false, skipped: true, fetchedCount: 0, failedCount: 0 });

    const uncontrolledSw = {
      controller: null,
      ready: Promise.resolve({
        active: { state: "activated" },
      } as unknown as ServiceWorkerRegistration),
    } as unknown as ServiceWorkerContainer;

    const uncontrolledResult = await warmOfflinePack({
      isOnline: () => true,
      isSaveData: () => false,
      cacheStorage: storage,
      serviceWorker: uncontrolledSw,
      fetchFn,
    });
    expect(uncontrolledResult).toEqual({
      ready: false,
      skipped: true,
      fetchedCount: 0,
      failedCount: 0,
    });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(buckets.size).toBe(0);
  });

  it("warms Workbox caches directly without writing to namesis-offline-pack-v1 and retries only missing URLs", async () => {
    const { storage, buckets } = createFakeCacheStorage();
    const openSpy = vi.spyOn(storage, "open");
    // Seed a legacy bucket to confirm warmOfflinePack purges it before warming
    buckets.set(
      LEGACY_OFFLINE_PACK_CACHE_NAME,
      new Map([["/assets/legacy-stale.js", new Response("stale", { status: 200 })]]),
    );

    const manifest = {
      version: 1,
      urls: [
        "/assets/sessionController-abc.js",
        "/assets/names-db-abc.js",
        "/assets/names-db-il-abc.bin",
        "/assets/deferredHe-abc.js",
      ],
    };

    let failNamesDb = true;
    const requestedUrls: string[] = [];
    const fetchFn = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requestedUrls.push(url);
      if (url === OFFLINE_PACK_MANIFEST_URL) {
        const res = new Response(JSON.stringify(manifest), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
        cacheInBucket(buckets, routeUrlToWorkboxBucket(url), url, res);
        return res;
      }
      if (url === "/assets/names-db-abc.js" && failNamesDb) {
        throw new Error("Simulated transient network failure");
      }
      const res = new Response("ok", { status: 200 });
      cacheInBucket(buckets, routeUrlToWorkboxBucket(url), url, res);
      return res;
    });

    // First attempt: 1 asset fails -> no unhandled rejection, pack remains incomplete, zero legacy cache writes
    const first = await warmOfflinePack({
      isOnline: () => true,
      isSaveData: () => false,
      cacheStorage: storage,
      serviceWorker: createControllingServiceWorker(),
      fetchFn,
      locale: "he",
      country: "IL",
    });

    expect(first.ready).toBe(false);
    expect(first.skipped).toBe(false);
    expect(first.fetchedCount).toBe(3);
    expect(first.failedCount).toBe(1);
    expect(openSpy).not.toHaveBeenCalled();
    expect(buckets.has(LEGACY_OFFLINE_PACK_CACHE_NAME)).toBe(false);
    await expect(
      checkOfflinePackReadiness("IL", { cacheStorage: storage, locale: "he" }),
    ).resolves.toBe(false);

    // Second attempt: retries only the missing asset via Workbox cache lookup
    failNamesDb = false;
    requestedUrls.length = 0;

    const second = await warmOfflinePack({
      isOnline: () => true,
      isSaveData: () => false,
      cacheStorage: storage,
      serviceWorker: createControllingServiceWorker(),
      fetchFn,
      locale: "he",
      country: "IL",
    });

    expect(second).toEqual({ ready: true, skipped: false, fetchedCount: 1, failedCount: 0 });
    expect(requestedUrls).toEqual([OFFLINE_PACK_MANIFEST_URL, "/assets/names-db-abc.js"]);
    expect(openSpy).not.toHaveBeenCalled();
    expect(buckets.has(LEGACY_OFFLINE_PACK_CACHE_NAME)).toBe(false);
    await expect(
      checkOfflinePackReadiness("IL", { cacheStorage: storage, locale: "he" }),
    ).resolves.toBe(true);
  });

  it("filters manifest URLs by active locale and country and fetches only delta URLs on context switch", async () => {
    const manifestUrls = [
      "/assets/sessionController-abc.js",
      "/assets/lobby-abc.js",
      "/assets/deferredHe-abc.js",
      "/assets/deferredEn-abc.js",
      "/assets/names-db-abc.js",
      "/assets/names-db-il-abc.bin",
    ];

    expect(filterOfflinePackUrls(manifestUrls, { locale: "en", country: "US" })).toEqual([
      "/assets/sessionController-abc.js",
      "/assets/lobby-abc.js",
      "/assets/deferredEn-abc.js",
    ]);
    expect(filterOfflinePackUrls(manifestUrls, { locale: "he", country: "IL" })).toEqual([
      "/assets/sessionController-abc.js",
      "/assets/lobby-abc.js",
      "/assets/deferredHe-abc.js",
      "/assets/names-db-abc.js",
      "/assets/names-db-il-abc.bin",
    ]);

    const { storage, buckets } = createFakeCacheStorage();
    const requestedUrls: string[] = [];
    const fetchFn = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requestedUrls.push(url);
      if (url === OFFLINE_PACK_MANIFEST_URL) {
        const res = new Response(JSON.stringify({ version: 1, urls: manifestUrls }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
        cacheInBucket(buckets, routeUrlToWorkboxBucket(url), url, res);
        return res;
      }
      const res = new Response("ok", { status: 200 });
      cacheInBucket(buckets, routeUrlToWorkboxBucket(url), url, res);
      return res;
    });

    // 1. Warm in en + US -> skips deferredHe, IL names-db JS, and IL names-db binary
    const enUsWarm = await warmOfflinePack({
      isOnline: () => true,
      isSaveData: () => false,
      cacheStorage: storage,
      serviceWorker: createControllingServiceWorker(),
      fetchFn,
      locale: "en",
      country: "US",
    });
    expect(enUsWarm).toEqual({ ready: true, skipped: false, fetchedCount: 3, failedCount: 0 });
    expect(requestedUrls).toEqual([
      OFFLINE_PACK_MANIFEST_URL,
      "/assets/sessionController-abc.js",
      "/assets/lobby-abc.js",
      "/assets/deferredEn-abc.js",
    ]);
    expect(buckets.has(LEGACY_OFFLINE_PACK_CACHE_NAME)).toBe(false);
    expect(buckets.has(SHARED_DATASET_CACHE_NAME)).toBe(false);

    // 2. Switch to he + US -> delta warm fetches ONLY deferredHe
    requestedUrls.length = 0;
    const heUsWarm = await warmOfflinePack({
      isOnline: () => true,
      isSaveData: () => false,
      cacheStorage: storage,
      serviceWorker: createControllingServiceWorker(),
      fetchFn,
      locale: "he",
      country: "US",
    });
    expect(heUsWarm).toEqual({ ready: true, skipped: false, fetchedCount: 1, failedCount: 0 });
    expect(requestedUrls).toEqual([OFFLINE_PACK_MANIFEST_URL, "/assets/deferredHe-abc.js"]);

    // 3. Switch to he + IL -> delta warm fetches ONLY IL names-db JS + binary
    requestedUrls.length = 0;
    const heIlWarm = await warmOfflinePack({
      isOnline: () => true,
      isSaveData: () => false,
      cacheStorage: storage,
      serviceWorker: createControllingServiceWorker(),
      fetchFn,
      locale: "he",
      country: "IL",
    });
    expect(heIlWarm).toEqual({ ready: true, skipped: false, fetchedCount: 2, failedCount: 0 });
    expect(requestedUrls).toEqual([
      OFFLINE_PACK_MANIFEST_URL,
      "/assets/names-db-abc.js",
      "/assets/names-db-il-abc.bin",
    ]);
  });

  it("purges all legacy namesis-offline-pack-* cache versions while keeping Workbox caches", async () => {
    const { storage, buckets } = createFakeCacheStorage();
    buckets.set("namesis-offline-pack-v0", new Map());
    buckets.set(LEGACY_OFFLINE_PACK_CACHE_NAME, new Map());
    buckets.set(LAZY_ASSETS_CACHE_NAME, new Map());
    buckets.set(MANIFEST_CACHE_NAME, new Map());

    const deleted = await purgeOutdatedOfflinePackCaches(storage);
    expect(deleted).toEqual(["namesis-offline-pack-v0", LEGACY_OFFLINE_PACK_CACHE_NAME]);
    expect(buckets.has("namesis-offline-pack-v0")).toBe(false);
    expect(buckets.has(LEGACY_OFFLINE_PACK_CACHE_NAME)).toBe(false);
    expect(buckets.has(LAZY_ASSETS_CACHE_NAME)).toBe(true);
    expect(buckets.has(MANIFEST_CACHE_NAME)).toBe(true);
  });

  it("checks Workbox-only offline pack readiness per country and locale across CacheStorage and in-memory US datasets", async () => {
    const { storage, buckets } = createFakeCacheStorage();
    const manifest = {
      version: 1,
      urls: [
        "/assets/sessionController-abc.js",
        "/assets/deferredHe-abc.js",
        "/assets/deferredEn-abc.js",
        "/assets/names-db-abc.js",
        "/assets/names-db-il-abc.bin",
      ],
    };
    buckets.set(
      MANIFEST_CACHE_NAME,
      new Map([
        [
          OFFLINE_PACK_MANIFEST_URL,
          new Response(JSON.stringify(manifest), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        ],
      ]),
    );
    buckets.set(
      LAZY_ASSETS_CACHE_NAME,
      new Map([
        ["/assets/sessionController-abc.js", new Response("ok", { status: 200 })],
        ["/assets/deferredHe-abc.js", new Response("ok", { status: 200 })],
      ]),
    );
    buckets.set(
      SHARED_DATASET_CACHE_NAME,
      new Map([
        ["/assets/names-db-abc.js", new Response("ok", { status: 200 })],
        ["/assets/names-db-il-abc.bin", new Response("bin", { status: 200 })],
      ]),
    );

    __resetLoadedNamesDbForTests();

    // Hebrew IL pack complete in Workbox caches (no namesis-offline-pack-v1), US cache absent
    await expect(
      checkOfflinePackReadiness("IL", { cacheStorage: storage, locale: "he" }),
    ).resolves.toBe(true);
    await expect(
      checkOfflinePackReadiness("US", { cacheStorage: storage, locale: "he" }),
    ).resolves.toBe(false);
    await expect(
      checkOfflinePackReadinessByCountry({ cacheStorage: storage, locale: "he" }),
    ).resolves.toEqual({
      IL: true,
      US: false,
      GB: false,
      FR: false,
      CA: false,
      IE: false,
      CH: false,
      AT: false,
    });

    // English requires deferredEn-abc.js -> not ready until deferredEn is warmed
    await expect(
      checkOfflinePackReadinessByCountry({ cacheStorage: storage, locale: "en" }),
    ).resolves.toEqual({
      IL: false,
      US: false,
      GB: false,
      FR: false,
      CA: false,
      IE: false,
      CH: false,
      AT: false,
    });
    buckets
      .get(LAZY_ASSETS_CACHE_NAME)
      ?.set("/assets/deferredEn-abc.js", new Response("ok", { status: 200 }));
    await expect(
      checkOfflinePackReadinessByCountry({ cacheStorage: storage, locale: "en" }),
    ).resolves.toEqual({
      IL: true,
      US: false,
      GB: false,
      FR: false,
      CA: false,
      IE: false,
      CH: false,
      AT: false,
    });

    // Partial US cache inside shared dataset bucket: only JS chunk without .bin -> still false
    const sharedDatasetBucket = buckets.get(SHARED_DATASET_CACHE_NAME)!;
    sharedDatasetBucket.set(
      "/assets/names-db-us-chunk1.js",
      new Response("export {}", { status: 200 }),
    );
    await expect(
      checkOfflinePackReadiness("US", { cacheStorage: storage, locale: "he" }),
    ).resolves.toBe(false);

    // Partial US cache: only .bin without JS chunk -> still false
    sharedDatasetBucket.delete("/assets/names-db-us-chunk1.js");
    sharedDatasetBucket.set("/assets/names-db-us-data1.bin", new Response("bin", { status: 200 }));
    await expect(
      checkOfflinePackReadiness("US", { cacheStorage: storage, locale: "he" }),
    ).resolves.toBe(false);

    // Complete US cache alongside IL in shared bucket: both JS chunk and .bin present -> true, GB/FR/CA/IE stay false
    sharedDatasetBucket.set(
      "/assets/names-db-us-chunk1.js",
      new Response("export {}", { status: 200 }),
    );
    await expect(
      checkOfflinePackReadiness("US", { cacheStorage: storage, locale: "he" }),
    ).resolves.toBe(true);
    await expect(
      checkOfflinePackReadinessByCountry({ cacheStorage: storage, locale: "he" }),
    ).resolves.toEqual({
      IL: true,
      US: true,
      GB: false,
      FR: false,
      CA: false,
      IE: false,
      CH: false,
      AT: false,
    });

    // Without IL dataset cached, US can still be ready while IL is false (e.g. en + US visit)
    sharedDatasetBucket.delete("/assets/names-db-abc.js");
    sharedDatasetBucket.delete("/assets/names-db-il-abc.bin");
    await expect(
      checkOfflinePackReadinessByCountry({ cacheStorage: storage, locale: "en" }),
    ).resolves.toEqual({
      IL: false,
      US: true,
      GB: false,
      FR: false,
      CA: false,
      IE: false,
      CH: false,
      AT: false,
    });

    // Empty US cache, but US dataset loaded in memory -> US true
    buckets.delete(SHARED_DATASET_CACHE_NAME);
    registerLoadedNamesDb("US", { James: 5000000 });
    await expect(
      checkOfflinePackReadiness("US", { cacheStorage: storage, locale: "en" }),
    ).resolves.toBe(true);
    await expect(
      checkOfflinePackReadinessByCountry({ cacheStorage: storage, locale: "en" }),
    ).resolves.toEqual({
      IL: false,
      US: true,
      GB: false,
      FR: false,
      CA: false,
      IE: false,
      CH: false,
      AT: false,
    });

    // If cached manifest is missing, even loaded US returns false
    buckets.delete(MANIFEST_CACHE_NAME);
    await expect(
      checkOfflinePackReadiness("IL", { cacheStorage: storage, locale: "he" }),
    ).resolves.toBe(false);
    await expect(
      checkOfflinePackReadiness("US", { cacheStorage: storage, locale: "he" }),
    ).resolves.toBe(false);
    await expect(
      checkOfflinePackReadinessByCountry({ cacheStorage: storage, locale: "he" }),
    ).resolves.toEqual({
      IL: false,
      US: false,
      GB: false,
      FR: false,
      CA: false,
      IE: false,
      CH: false,
      AT: false,
    });

    __resetLoadedNamesDbForTests();
  });

  it("checks Workbox shared-cache readiness and generic overrides for GB and FR datasets", async () => {
    const { storage, buckets } = createFakeCacheStorage();
    const manifest = {
      version: 1,
      urls: [
        "/assets/sessionController-abc.js",
        "/assets/deferredHe-abc.js",
        "/assets/deferredEn-abc.js",
        "/assets/names-db-abc.js",
        "/assets/names-db-il-abc.bin",
      ],
    };
    buckets.set(
      MANIFEST_CACHE_NAME,
      new Map([
        [
          OFFLINE_PACK_MANIFEST_URL,
          new Response(JSON.stringify(manifest), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        ],
      ]),
    );
    buckets.set(
      LAZY_ASSETS_CACHE_NAME,
      new Map([
        ["/assets/sessionController-abc.js", new Response("ok", { status: 200 })],
        ["/assets/deferredEn-abc.js", new Response("ok", { status: 200 })],
      ]),
    );
    __resetLoadedNamesDbForTests();

    // Partial GB cache (chunk only) -> false
    buckets.set(
      SHARED_DATASET_CACHE_NAME,
      new Map([["/assets/names-db-gb-chunk1.js", new Response("export {}", { status: 200 })]]),
    );
    await expect(
      checkOfflinePackReadiness("GB", { cacheStorage: storage, locale: "en" }),
    ).resolves.toBe(false);

    // Complete GB cache (chunk + binary) -> true; FR still false
    buckets
      .get(SHARED_DATASET_CACHE_NAME)
      ?.set("/assets/names-db-gb-data1.bin", new Response("bin", { status: 200 }));
    await expect(
      checkOfflinePackReadinessByCountry({ cacheStorage: storage, locale: "en" }),
    ).resolves.toEqual({
      IL: false,
      US: false,
      GB: true,
      FR: false,
      CA: false,
      IE: false,
      CH: false,
      AT: false,
    });

    // Custom per-country cache name override for FR + in-memory override for US
    buckets.set(
      "custom-fr-cache",
      new Map([
        ["/assets/names-db-fr-chunk1.js", new Response("export {}", { status: 200 })],
        ["/assets/names-db-fr-data1.bin", new Response("bin", { status: 200 })],
      ]),
    );
    await expect(
      checkOfflinePackReadiness("FR", {
        cacheStorage: storage,
        locale: "en",
        countryCacheNames: { FR: "custom-fr-cache" },
      }),
    ).resolves.toBe(true);
    await expect(
      checkOfflinePackReadinessByCountry({
        cacheStorage: storage,
        locale: "en",
        countryCacheNames: { FR: "custom-fr-cache" },
        isCountryDatasetLoaded: (code) => code === "US",
      }),
    ).resolves.toEqual({
      IL: false,
      US: true,
      GB: true,
      FR: true,
      CA: false,
      IE: false,
      CH: false,
      AT: false,
    });

    // Standard FR Workbox cache in shared dataset bucket (chunk + binary)
    buckets
      .get(SHARED_DATASET_CACHE_NAME)
      ?.set("/assets/names-db-fr-chunk1.js", new Response("export {}", { status: 200 }));
    buckets
      .get(SHARED_DATASET_CACHE_NAME)
      ?.set("/assets/names-db-fr-data1.bin", new Response("bin", { status: 200 }));
    await expect(
      checkOfflinePackReadiness("FR", { cacheStorage: storage, locale: "en" }),
    ).resolves.toBe(true);

    __resetLoadedNamesDbForTests();
  });

  it("falls back safely to false when CacheStorage inspection throws", async () => {
    const throwingStorage = {
      keys: async () => {
        throw new Error("SecurityError: CacheStorage blocked");
      },
      match: async () => {
        throw new Error("SecurityError: CacheStorage blocked");
      },
    } as unknown as CacheStorage;

    await expect(checkOfflinePackReadiness("IL", { cacheStorage: throwingStorage })).resolves.toBe(
      false,
    );
    await expect(checkOfflinePackReadiness("US", { cacheStorage: throwingStorage })).resolves.toBe(
      false,
    );
    await expect(
      checkOfflinePackReadinessByCountry({ cacheStorage: throwingStorage }),
    ).resolves.toEqual({
      IL: false,
      US: false,
      GB: false,
      FR: false,
      CA: false,
      IE: false,
      CH: false,
      AT: false,
    });
  });

  it("warms US, GB, and FR datasets via idlePrefetch when online with Save-Data off and notifies onCountryDatasetReady", async () => {
    vi.useFakeTimers();
    __resetLoadedNamesDbForTests();
    const loadSpy = vi.fn(async () => ({}) as never);
    const onCountryDatasetReady = vi.fn();
    vi.spyOn(databaseLoader, "get").mockReturnValue({
      loadNameDatabaseForCountry: loadSpy,
      getLoadedNameDatabase: () => null,
    } as never);

    for (const country of ["US", "GB", "FR"] as const) {
      expect(getCountryBootMeta(country).prefetch).toBe(true);
      const ctrl = createIdlePrefetchController({
        isDisposed: () => false,
        getSelectedHomeCountry: () => country,
        isOnline: () => true,
        onCountryDatasetReady,
      });

      try {
        ctrl.scheduleCountryDatasetIdlePrefetch(country);
        await vi.advanceTimersByTimeAsync(3000);
        await Promise.resolve();

        expect(loadSpy).toHaveBeenCalledWith(country);
        expect(onCountryDatasetReady).toHaveBeenCalledWith(country);
      } finally {
        ctrl.dispose();
      }
    }

    vi.useRealTimers();
  });
});

describe("Home offline banner readiness copy (English & Hebrew)", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  afterEach(async () => {
    document.body.innerHTML = "";
    await setLocale("he", { persist: false });
  });

  it("renders incomplete vs ready offline pack copy accurately in Hebrew and English", async () => {
    for (const locale of ["he", "en"] as const) {
      await setLocale(locale, { persist: false });
      const homeView = createHomeScreen(
        {
          initialRoomCode: "",
          initialNickname: "",
          isDeepLinked: false,
          isJoining: false,
          errorMessage: "",
          isOffline: true,
          offlinePackReady: false,
        },
        {
          onSoloQuickPlay: vi.fn(),
          onCreateHostRoom: vi.fn(),
          onJoinRoom: vi.fn(),
          onClearDeepLink: vi.fn(),
        },
      );
      document.body.appendChild(homeView.element);

      const notice = homeView.element.querySelector<HTMLElement>("#home-party-offline-notice");
      expect(notice).not.toBeNull();
      expect(notice?.hidden).toBe(false);
      expect(notice?.dataset.offlinePackReady).toBe("false");
      expect(notice?.textContent).toContain(t("offPInc"));
      expect(notice?.textContent).not.toContain(t("offP"));

      homeView.setOfflinePackReady(true);
      expect(notice?.dataset.offlinePackReady).toBe("true");
      expect(notice?.textContent).toContain(t("offP"));
      expect(notice?.textContent).not.toContain(t("offPInc"));

      homeView.dispose?.();
      homeView.element.remove();
    }
  });

  it("renders country-specific uncached notice with one-tap fallback recovery button and preserves focus in Hebrew and English", async () => {
    for (const locale of ["he", "en"] as const) {
      await setLocale(locale, { persist: false });
      const onCountryChange = vi.fn();
      const homeView = createHomeScreen(
        {
          initialRoomCode: "",
          initialNickname: "",
          isDeepLinked: false,
          isJoining: false,
          errorMessage: "",
          selectedCountry: "US",
          isOffline: true,
          offlinePackReadiness: {
            IL: true,
            US: false,
            GB: false,
            FR: false,
            CA: false,
            IE: false,
            CH: false,
            AT: false,
          },
        },
        {
          onSoloQuickPlay: vi.fn(),
          onCreateHostRoom: vi.fn(),
          onCountryChange,
          onJoinRoom: vi.fn(),
          onClearDeepLink: vi.fn(),
        },
      );
      document.body.appendChild(homeView.element);

      const notice = homeView.element.querySelector<HTMLElement>("#home-party-offline-notice");
      const switchBtn = homeView.element.querySelector<HTMLButtonElement>(
        "#btn-home-offline-switch-country",
      );
      const soloBtn = homeView.element.querySelector<HTMLButtonElement>("#btn-solo-quick-play");

      const usLabel = getCountryBootMeta("US").bootCopy[locale].short;
      const ilLabel = getCountryBootMeta("IL").bootCopy[locale].short;
      expect(notice?.hidden).toBe(false);
      expect(notice?.dataset.offlinePackReady).toBe("false");
      expect(notice?.textContent).toContain(t("offPC", { country: usLabel, fallback: ilLabel }));
      expect(switchBtn?.hidden).toBe(false);
      expect(switchBtn?.dataset.fallbackCountry).toBe("IL");
      expect(switchBtn?.textContent).toContain(t("offPS", { fallback: ilLabel }));
      expect(soloBtn?.disabled).toBe(false);

      // Focus the recovery button, then verify focus transfers cleanly when hiding it via readiness update
      switchBtn?.focus();
      expect(document.activeElement).toBe(switchBtn);
      homeView.setOfflinePackReadiness({
        IL: false,
        US: false,
        GB: false,
        FR: false,
        CA: false,
        IE: false,
        CH: false,
        AT: false,
      });
      expect(switchBtn?.hidden).toBe(true);
      expect(notice?.textContent).toContain(t("offPInc"));
      expect(document.activeElement).toBe(soloBtn);

      // Restore uncached US + cached IL, focus recovery button, and click to recover
      homeView.setOfflinePackReadiness({
        IL: true,
        US: false,
        GB: false,
        FR: false,
        CA: false,
        IE: false,
        CH: false,
        AT: false,
      });
      expect(switchBtn?.hidden).toBe(false);
      switchBtn?.focus();
      switchBtn?.click();

      expect(onCountryChange).toHaveBeenCalledWith("IL");
      expect(notice?.dataset.offlinePackReady).toBe("true");
      expect(notice?.textContent).toContain(t("offP"));
      expect(switchBtn?.hidden).toBe(true);
      expect(document.activeElement).toBe(soloBtn);

      homeView.dispose?.();
      homeView.element.remove();
    }
  });

  it("renders parameterized GB and FR offline copy and supports non-IL cached fallback (US) in English and Hebrew", async () => {
    for (const locale of ["he", "en"] as const) {
      await setLocale(locale, { persist: false });
      for (const activeCountry of ["GB", "FR"] as const) {
        const onCountryChange = vi.fn();
        const homeView = createHomeScreen(
          {
            initialRoomCode: "",
            initialNickname: "",
            isDeepLinked: false,
            isJoining: false,
            errorMessage: "",
            selectedCountry: activeCountry,
            isOffline: true,
            offlinePackReadiness: {
              IL: false,
              US: true,
              GB: false,
              FR: false,
              CA: false,
              IE: false,
              CH: false,
              AT: false,
            },
          },
          {
            onSoloQuickPlay: vi.fn(),
            onCreateHostRoom: vi.fn(),
            onCountryChange,
            onJoinRoom: vi.fn(),
            onClearDeepLink: vi.fn(),
          },
        );
        document.body.appendChild(homeView.element);

        const notice = homeView.element.querySelector<HTMLElement>("#home-party-offline-notice");
        const switchBtn = homeView.element.querySelector<HTMLButtonElement>(
          "#btn-home-offline-switch-country",
        );

        const activeLabel = getCountryBootMeta(activeCountry).bootCopy[locale].short;
        const usLabel = getCountryBootMeta("US").bootCopy[locale].short;
        expect(notice?.textContent).toContain(activeLabel);
        expect(notice?.textContent).toContain(
          t("offPC", { country: activeLabel, fallback: usLabel }),
        );
        expect(switchBtn?.hidden).toBe(false);
        expect(switchBtn?.dataset.fallbackCountry).toBe("US");
        expect(switchBtn?.textContent).toContain(t("offPS", { fallback: usLabel }));

        switchBtn?.click();
        expect(onCountryChange).toHaveBeenCalledWith("US");
        expect(notice?.dataset.offlinePackReady).toBe("true");
        expect(notice?.textContent).toContain(t("offP"));
        expect(switchBtn?.hidden).toBe(true);

        homeView.dispose?.();
        homeView.element.remove();
      }
    }
  });

  it("updates Home country picker offline status badges live when offlinePackReadiness changes", async () => {
    await setLocale("en", { persist: false });
    const homeView = createHomeScreen(
      {
        initialRoomCode: "",
        initialNickname: "",
        isDeepLinked: false,
        isJoining: false,
        errorMessage: "",
        selectedCountry: "IL",
        isOffline: true,
        offlinePackReadiness: {
          IL: true,
          US: false,
          GB: false,
          FR: false,
          CA: false,
          IE: false,
          CH: false,
          AT: false,
        },
      },
      {
        onSoloQuickPlay: vi.fn(),
        onCreateHostRoom: vi.fn(),
        onJoinRoom: vi.fn(),
        onClearDeepLink: vi.fn(),
      },
    );
    document.body.appendChild(homeView.element);

    // Wait for lazy countryPicker chunk to hydrate
    await new Promise((r) => setTimeout(r, 20));
    const ilBadge = homeView.element.querySelector<HTMLElement>(
      '#btn-home-country-IL [data-country-offline-badge="ready"]',
    );
    const usBadgeBefore = homeView.element.querySelector<HTMLElement>(
      '#btn-home-country-US [data-country-offline-badge="needs-internet"]',
    );
    expect(ilBadge?.textContent).toBe("Offline ready");
    expect(usBadgeBefore?.textContent).toBe("Needs internet");

    // Simulate US finishing caching while still offline
    homeView.setOfflinePackReadiness({
      IL: true,
      US: true,
      GB: false,
      FR: false,
      CA: false,
      IE: false,
      CH: false,
      AT: false,
    });
    const usBadgeAfter = homeView.element.querySelector<HTMLElement>(
      '#btn-home-country-US [data-country-offline-badge="ready"]',
    );
    expect(usBadgeAfter?.textContent).toBe("Offline ready");

    homeView.dispose?.();
    homeView.element.remove();
  });
});
