import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale, t } from "@/i18n";
import { createHomeScreen } from "../screens/home";
import {
  checkOfflinePackReadiness,
  OFFLINE_PACK_CACHE_NAME,
  OFFLINE_PACK_MANIFEST_URL,
  purgeOutdatedOfflinePackCaches,
  warmOfflinePack,
} from "./offlinePack";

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
    match: async () => undefined,
  } as unknown as CacheStorage;

  return { storage, buckets };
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
      serviceWorker: null,
      fetchFn,
    });

    expect(result).toEqual({ ready: false, skipped: true, fetchedCount: 0, failedCount: 0 });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(buckets.size).toBe(0);
    await expect(checkOfflinePackReadiness({ cacheStorage: storage })).resolves.toBe(false);
  });

  it("handles partial fetch failure gracefully and retries only missing URLs on next online warm", async () => {
    const { storage, buckets } = createFakeCacheStorage();
    const manifest = {
      version: 1,
      cacheName: OFFLINE_PACK_CACHE_NAME,
      urls: ["/assets/sessionController-abc.js", "/assets/names-db-abc.js", "/icon-192.png"],
    };

    let failNamesDb = true;
    const requestedUrls: string[] = [];
    const fetchFn = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requestedUrls.push(url);
      if (url === OFFLINE_PACK_MANIFEST_URL) {
        return new Response(JSON.stringify(manifest), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "/assets/names-db-abc.js" && failNamesDb) {
        throw new Error("Simulated transient network failure");
      }
      return new Response("ok", { status: 200 });
    });

    // First attempt: 1 asset fails -> no unhandled rejection, pack remains incomplete
    const first = await warmOfflinePack({
      isOnline: () => true,
      isSaveData: () => false,
      cacheStorage: storage,
      serviceWorker: null,
      fetchFn,
    });

    expect(first.ready).toBe(false);
    expect(first.skipped).toBe(false);
    expect(first.fetchedCount).toBe(2);
    expect(first.failedCount).toBe(1);
    await expect(checkOfflinePackReadiness({ cacheStorage: storage })).resolves.toBe(false);

    // Seed a stale asset entry to confirm pruning after successful completion
    const bucket = buckets.get(OFFLINE_PACK_CACHE_NAME)!;
    bucket.set("/assets/old-stale-chunk-xyz.js", new Response("stale", { status: 200 }));

    // Second attempt: retries only the missing asset, commits manifest marker, and prunes stale entry
    failNamesDb = false;
    requestedUrls.length = 0;

    const second = await warmOfflinePack({
      isOnline: () => true,
      isSaveData: () => false,
      cacheStorage: storage,
      serviceWorker: null,
      fetchFn,
    });

    expect(second).toEqual({ ready: true, skipped: false, fetchedCount: 1, failedCount: 0 });
    expect(requestedUrls).toEqual([OFFLINE_PACK_MANIFEST_URL, "/assets/names-db-abc.js"]);
    expect(bucket.has("/assets/old-stale-chunk-xyz.js")).toBe(false);
    await expect(checkOfflinePackReadiness({ cacheStorage: storage })).resolves.toBe(true);
  });

  it("purges outdated namesis-offline-pack-* cache versions while keeping active and unrelated caches", async () => {
    const { storage, buckets } = createFakeCacheStorage();
    buckets.set("namesis-offline-pack-v0", new Map());
    buckets.set("namesis-offline-pack-v1", new Map());
    buckets.set("namesis-lazy-assets-v1", new Map());

    const deleted = await purgeOutdatedOfflinePackCaches(OFFLINE_PACK_CACHE_NAME, storage);
    expect(deleted).toEqual(["namesis-offline-pack-v0"]);
    expect(buckets.has("namesis-offline-pack-v0")).toBe(false);
    expect(buckets.has("namesis-offline-pack-v1")).toBe(true);
    expect(buckets.has("namesis-lazy-assets-v1")).toBe(true);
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
});
