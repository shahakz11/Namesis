import { afterEach, describe, expect, it, vi } from "vitest";
import { __resetLoadedNamesDbForTests } from "@/data/namesMeta";
import type { NameDatabase } from "@/engine/database";
import type { GameCountry, RoomState } from "@/types";
import { databaseLoader } from "../loaders/engineLoaders";
import { createIdlePrefetchController } from "../shell/idlePrefetch";
import { createDatabaseCache } from "./databaseCache";

function makeStubDb(country: string, count = 100): NameDatabase {
  return {
    country: country as GameCountry,
    lookup: () => ({ found: false, count: 0, canonical: "", source: "none" }),
    lookupWithFallback: async () => ({
      found: false,
      count: 0,
      canonical: "",
      source: "none",
    }),
    getCount: () => count,
    getAllKeys: () => [],
    getCountForKey: () => undefined,
  };
}

describe("databaseCache uniform dispatch & bounded LRU eviction", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    __resetLoadedNamesDbForTests();
  });

  it("dispatches ensureHostDb uniformly through loadNameDatabaseForCountry for every country", async () => {
    const loadByCountry = vi.fn(async (country: GameCountry) => makeStubDb(country));
    const loadDefault = vi.fn(async () => makeStubDb("IL"));
    vi.spyOn(databaseLoader, "get").mockReturnValue({
      getLoadedNameDatabase: () => null,
      loadNameDatabaseForCountry: loadByCountry,
      loadDefaultNameDatabase: loadDefault,
      createNameDatabase: vi.fn(),
      getCountryNormalizer: vi.fn(),
    } as never);

    const cache = createDatabaseCache({
      state: { room: null, role: "host" },
      services: {
        connectivity: { isOffline: () => false } as never,
        toastController: { showToast: vi.fn() } as never,
        isDisposed: () => false,
        getActiveUiLocale: () => "he",
      },
      broadcastHostRoom: vi.fn(),
    });

    await cache.ensureHostDb("IL");
    await cache.ensureHostDb("US");

    expect(loadByCountry).toHaveBeenCalledTimes(2);
    expect(loadByCountry).toHaveBeenNthCalledWith(1, "IL");
    expect(loadByCountry).toHaveBeenNthCalledWith(2, "US");
    expect(loadDefault).not.toHaveBeenCalled();
  });

  it("evicts the least recently used inactive country once the LRU limit is reached while protecting active room and Home countries", async () => {
    const loadByCountry = vi.fn(async (country: GameCountry) => makeStubDb(country));
    vi.spyOn(databaseLoader, "get").mockReturnValue({
      getLoadedNameDatabase: () => null,
      loadNameDatabaseForCountry: loadByCountry,
      createNameDatabase: vi.fn(),
      getCountryNormalizer: vi.fn(),
    } as never);

    let selectedHomeCountry = "IL" as GameCountry;
    const room = { settings: { country: "US" } } as unknown as RoomState;

    const cache = createDatabaseCache({
      state: { room, role: "host" },
      services: {
        connectivity: { isOffline: () => false } as never,
        toastController: { showToast: vi.fn() } as never,
        isDisposed: () => false,
        getActiveUiLocale: () => "en",
      },
      broadcastHostRoom: vi.fn(),
      getSelectedHomeCountry: () => selectedHomeCountry,
      maxCachedDatabases: 3,
    });

    // Load 3 countries: IL (Home), US (Active Room), GB (inactive)
    await cache.ensureHostDb("IL");
    await cache.ensureHostDb("US");
    await cache.ensureHostDb("GB" as GameCountry);
    expect(cache.getCachedCountries()).toEqual(["IL", "US", "GB"]);

    // Loading a 4th country (FR) must evict GB (the only non-protected country), NOT IL or US
    await cache.ensureHostDb("FR" as GameCountry);
    expect(cache.getCachedCountries()).toEqual(["IL", "US", "FR"]);

    // Touch FR so it is more recent than DE once we add DE and change Home country
    expect(cache.getSyncDb("FR" as GameCountry)).not.toBeNull();
    selectedHomeCountry = "US";
    // Now IL is no longer protected and is the oldest entry -> loading DE evicts IL
    await cache.ensureHostDb("DE" as GameCountry);
    expect(cache.getCachedCountries()).toEqual(["US", "FR", "DE"]);
  });
});

describe("idlePrefetch generalized country dataset scheduling & cancellation", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    __resetLoadedNamesDbForTests();
  });

  it("schedules, switches, and cancels prefetching for any country code and respects offline/saveData guards", async () => {
    vi.useFakeTimers();
    const loadCountrySpy = vi.fn(async (country: GameCountry) => makeStubDb(country));
    const onCountryDatasetReady = vi.fn();
    vi.spyOn(databaseLoader, "get").mockReturnValue({
      loadNameDatabaseForCountry: loadCountrySpy,
      getLoadedNameDatabase: () => null,
    } as never);

    let online = true;
    const ctrl = createIdlePrefetchController({
      isDisposed: () => false,
      getSelectedHomeCountry: () => "IL",
      isOnline: () => online,
      onCountryDatasetReady,
    });

    try {
      // Schedule IL, then switch to a 3rd country ("GB") before idle fires -> only GB loads
      ctrl.scheduleCountryDatasetIdlePrefetch("IL");
      ctrl.scheduleCountryDatasetIdlePrefetch("GB" as GameCountry);
      await vi.advanceTimersByTimeAsync(3000);
      await Promise.resolve();

      expect(loadCountrySpy).toHaveBeenCalledTimes(1);
      expect(loadCountrySpy).toHaveBeenCalledWith("GB");
      expect(onCountryDatasetReady).toHaveBeenCalledWith("GB");

      // Explicit cancel prevents loading
      ctrl.scheduleCountryDatasetIdlePrefetch("US");
      ctrl.cancelCountryDatasetIdlePrefetch();
      await vi.advanceTimersByTimeAsync(3000);
      await Promise.resolve();
      expect(loadCountrySpy).toHaveBeenCalledTimes(1);

      // Offline guard skips scheduling
      online = false;
      ctrl.scheduleCountryDatasetIdlePrefetch("US");
      await vi.advanceTimersByTimeAsync(3000);
      await Promise.resolve();
      expect(loadCountrySpy).toHaveBeenCalledTimes(1);

      // Save-Data guard skips scheduling
      online = true;
      const origConnection = (navigator as unknown as { connection?: unknown }).connection;
      Object.defineProperty(navigator, "connection", {
        configurable: true,
        value: { saveData: true },
      });
      try {
        ctrl.scheduleCountryDatasetIdlePrefetch("US");
        await vi.advanceTimersByTimeAsync(3000);
        await Promise.resolve();
        expect(loadCountrySpy).toHaveBeenCalledTimes(1);
      } finally {
        Object.defineProperty(navigator, "connection", {
          configurable: true,
          value: origConnection,
        });
      }
    } finally {
      ctrl.dispose();
    }
  });
});
