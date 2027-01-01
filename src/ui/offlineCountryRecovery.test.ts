import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getCountryBootMeta } from "@/data/countryBootMeta";
import { getCountryDatasetCacheName } from "@/data/countryDatasetManifest";
import { __resetLoadedNamesDbForTests, registerLoadedNamesDb } from "@/data/namesStore";
import { setLocale, t } from "@/i18n";
import { mountNamesisApp } from "./app";
import { databaseLoader } from "./loaders/engineLoaders";
import { OFFLINE_PACK_MANIFEST_URL, US_NAMES_DB_CACHE_NAME } from "./shell/offlinePack";

vi.mock("qrcode", () => ({
  default: { toDataURL: vi.fn(async () => "data:image/png;base64,") },
  toDataURL: vi.fn(async () => "data:image/png;base64,"),
}));

vi.mock("canvas-confetti", () => ({
  default: vi.fn(),
}));

async function flushAsync(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  }
}

async function flushMicrotasks(turns = 12): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function setNavigatorOnLine(online: boolean): void {
  Object.defineProperty(window.navigator, "onLine", {
    configurable: true,
    value: online,
  });
}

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

function seedCompleteIlPack(buckets: Map<string, Map<string, Response>>): void {
  const manifest = {
    version: 1,
    urls: ["/assets/sessionController-abc.js", "/assets/names-db-abc.js"],
  };
  buckets.set(
    "namesis-offline-manifest-v1",
    new Map<string, Response>([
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
    "namesis-lazy-assets-v1",
    new Map<string, Response>([
      ["/assets/sessionController-abc.js", new Response("ok", { status: 200 })],
    ]),
  );
  buckets.set(
    getCountryDatasetCacheName("IL"),
    new Map<string, Response>([["/assets/names-db-abc.js", new Response("ok", { status: 200 })]]),
  );
}

describe("app.ts per-country offline readiness refresh & one-tap IL recovery", () => {
  const originalCachesDescriptor = Object.getOwnPropertyDescriptor(globalThis, "caches");
  const originalOnLineDescriptor = Object.getOwnPropertyDescriptor(window.navigator, "onLine");

  beforeEach(async () => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    document.body.innerHTML = "";
    __resetLoadedNamesDbForTests();
    await setLocale("en", { persist: false });
  });

  afterEach(async () => {
    document.body.innerHTML = "";
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    __resetLoadedNamesDbForTests();
    vi.restoreAllMocks();
    if (originalCachesDescriptor) {
      Object.defineProperty(globalThis, "caches", originalCachesDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, "caches");
    }
    if (originalOnLineDescriptor) {
      Object.defineProperty(window.navigator, "onLine", originalOnLineDescriptor);
    } else {
      setNavigatorOnLine(true);
    }
    await setLocale("he", { persist: false });
  });

  it("refreshes readiness when switching IL -> US offline and recovers back to IL in one tap", async () => {
    const { storage, buckets } = createFakeCacheStorage();
    seedCompleteIlPack(buckets);
    Object.defineProperty(globalThis, "caches", { configurable: true, value: storage });
    setNavigatorOnLine(false);

    const root = document.createElement("div");
    document.body.appendChild(root);
    const dispose = mountNamesisApp(root);

    try {
      await flushAsync();

      // Initially on IL with complete IL pack -> ready banner, recovery button hidden
      let notice = root.querySelector<HTMLElement>("#home-party-offline-notice");
      let switchBtn = root.querySelector<HTMLButtonElement>("#btn-home-offline-switch-country");
      expect(notice?.hidden).toBe(false);
      expect(notice?.dataset.offlinePackReady).toBe("true");
      expect(notice?.textContent).toContain(t("offP"));
      expect(switchBtn?.hidden).toBe(true);

      // Switch from IL to US while offline -> banner updates immediately to uncached US + IL recovery button
      const usBtn = root.querySelector<HTMLButtonElement>("#btn-home-country-US");
      expect(usBtn).not.toBeNull();
      usBtn?.click();
      await flushAsync();

      notice = root.querySelector<HTMLElement>("#home-party-offline-notice");
      switchBtn = root.querySelector<HTMLButtonElement>("#btn-home-offline-switch-country");
      expect(notice?.hidden).toBe(false);
      expect(notice?.dataset.offlinePackReady).toBe("false");
      expect(notice?.textContent).toContain(
        t("offPC", {
          country: getCountryBootMeta("US").bootCopy.en.short,
          fallback: getCountryBootMeta("IL").bootCopy.en.short,
        }),
      );
      expect(notice?.textContent).not.toContain(t("offP"));
      expect(switchBtn?.hidden).toBe(false);
      expect(switchBtn?.dataset.fallbackCountry).toBe("IL");
      expect(switchBtn?.textContent).toContain(
        t("offPS", { fallback: getCountryBootMeta("IL").bootCopy.en.short }),
      );

      // Solo button remains enabled (never permanently disabled)
      const soloBtn = root.querySelector<HTMLButtonElement>("#btn-solo-quick-play");
      expect(soloBtn?.disabled).toBe(false);

      // Tap "Switch to Israel (cached)" -> switches back to IL, restores offP ready copy
      switchBtn?.click();
      await flushAsync();

      const ilBtn = root.querySelector<HTMLButtonElement>("#btn-home-country-IL");
      expect(ilBtn?.getAttribute("aria-selected") ?? ilBtn?.getAttribute("aria-pressed")).toBe(
        "true",
      );
      notice = root.querySelector<HTMLElement>("#home-party-offline-notice");
      switchBtn = root.querySelector<HTMLButtonElement>("#btn-home-offline-switch-country");
      expect(notice?.dataset.offlinePackReady).toBe("true");
      expect(notice?.textContent).toContain(t("offP"));
      expect(switchBtn?.hidden).toBe(true);
    } finally {
      dispose();
    }
  });

  it("shows US as ready offline when namesis-names-db-us-v1 has both chunk and binary assets", async () => {
    const { storage, buckets } = createFakeCacheStorage();
    seedCompleteIlPack(buckets);
    buckets.set(
      US_NAMES_DB_CACHE_NAME,
      new Map([
        ["/assets/names-db-us-abc123.js", new Response("export {}", { status: 200 })],
        ["/assets/names-db-us-def456.bin", new Response("bin", { status: 200 })],
      ]),
    );
    Object.defineProperty(globalThis, "caches", { configurable: true, value: storage });
    setNavigatorOnLine(false);

    const root = document.createElement("div");
    document.body.appendChild(root);
    const dispose = mountNamesisApp(root);

    try {
      await flushAsync();
      root.querySelector<HTMLButtonElement>("#btn-home-country-US")?.click();
      await flushAsync();

      const notice = root.querySelector<HTMLElement>("#home-party-offline-notice");
      const switchBtn = root.querySelector<HTMLButtonElement>("#btn-home-offline-switch-country");
      expect(notice?.dataset.offlinePackReady).toBe("true");
      expect(notice?.textContent).toContain(t("offP"));
      expect(switchBtn?.hidden).toBe(true);
    } finally {
      dispose();
    }
  });

  it("warms US dataset on demand when online and refreshes readiness so going offline shows US ready", async () => {
    vi.useFakeTimers();
    const { storage, buckets } = createFakeCacheStorage();
    seedCompleteIlPack(buckets);
    Object.defineProperty(globalThis, "caches", { configurable: true, value: storage });
    setNavigatorOnLine(true);

    const loadUsSpy = vi.fn(async () => {
      registerLoadedNamesDb("US", { James: 5000000 });
      return {} as never;
    });
    vi.spyOn(databaseLoader, "get").mockReturnValue({
      loadNameDatabaseForCountry: loadUsSpy,
      getLoadedNameDatabase: () => null,
    } as never);

    const root = document.createElement("div");
    document.body.appendChild(root);
    const dispose = mountNamesisApp(root);

    try {
      await flushMicrotasks();
      root.querySelector<HTMLButtonElement>("#btn-home-country-US")?.click();
      await flushMicrotasks();

      // Advance idle timer to trigger US dataset warming
      await vi.advanceTimersByTimeAsync(3000);
      await flushMicrotasks();

      expect(loadUsSpy).toHaveBeenCalledWith("US");

      // Now go offline -> US is loaded in memory, so banner shows ready copy
      setNavigatorOnLine(false);
      window.dispatchEvent(new Event("offline"));
      await flushMicrotasks();

      const notice = root.querySelector<HTMLElement>("#home-party-offline-notice");
      const switchBtn = root.querySelector<HTMLButtonElement>("#btn-home-offline-switch-country");
      expect(notice?.hidden).toBe(false);
      expect(notice?.dataset.offlinePackReady).toBe("true");
      expect(notice?.textContent).toContain(t("offP"));
      expect(switchBtn?.hidden).toBe(true);
    } finally {
      dispose();
      vi.useRealTimers();
    }
  });

  it("warms GB and FR datasets on selection and online reconnect so going offline shows them ready", async () => {
    for (const country of ["GB", "FR"] as const) {
      vi.useFakeTimers();
      __resetLoadedNamesDbForTests();
      const { storage, buckets } = createFakeCacheStorage();
      seedCompleteIlPack(buckets);
      Object.defineProperty(globalThis, "caches", { configurable: true, value: storage });
      setNavigatorOnLine(false);

      const loadSpy = vi.fn(async () => {
        registerLoadedNamesDb(country, { Alice: 1000 });
        return {} as never;
      });
      vi.spyOn(databaseLoader, "get").mockReturnValue({
        loadNameDatabaseForCountry: loadSpy,
        getLoadedNameDatabase: () => null,
      } as never);

      const root = document.createElement("div");
      document.body.appendChild(root);
      const dispose = mountNamesisApp(root);

      try {
        await vi.advanceTimersByTimeAsync(0);
        await flushMicrotasks(24);
        root.querySelector<HTMLButtonElement>(`#btn-home-country-${country}`)?.click();
        await vi.advanceTimersByTimeAsync(0);
        await flushMicrotasks(24);

        // While offline, no dataset prefetch runs and banner offers IL fallback with country's own name
        expect(loadSpy).not.toHaveBeenCalled();
        let notice = root.querySelector<HTMLElement>("#home-party-offline-notice");
        expect(notice?.dataset.offlinePackReady).toBe("false");
        expect(notice?.textContent).toContain(getCountryBootMeta(country).bootCopy.en.short);
        expect(notice?.textContent).not.toContain("U.S.");

        // Reconnect online -> idle dataset prefetch runs for GB/FR
        setNavigatorOnLine(true);
        window.dispatchEvent(new Event("online"));
        await vi.advanceTimersByTimeAsync(3000);
        await flushMicrotasks();

        expect(loadSpy).toHaveBeenCalledWith(country);

        // Going offline again -> GB/FR is now ready
        setNavigatorOnLine(false);
        window.dispatchEvent(new Event("offline"));
        await flushMicrotasks();

        notice = root.querySelector<HTMLElement>("#home-party-offline-notice");
        const switchBtn = root.querySelector<HTMLButtonElement>("#btn-home-offline-switch-country");
        expect(notice?.dataset.offlinePackReady).toBe("true");
        expect(notice?.textContent).toContain(t("offP"));
        expect(switchBtn?.hidden).toBe(true);
      } finally {
        dispose();
        root.remove();
        vi.restoreAllMocks();
        vi.useRealTimers();
      }
    }
  });

  it("recovers from uncached GB or FR to cached US when IL is uncached in both English and Hebrew", async () => {
    for (const locale of ["en", "he"] as const) {
      await setLocale(locale, { persist: false });
      for (const country of ["GB", "FR"] as const) {
        const { storage, buckets } = createFakeCacheStorage();
        seedCompleteIlPack(buckets);
        // Remove IL dataset cache and add complete US dataset cache
        buckets.delete(getCountryDatasetCacheName("IL"));
        buckets.set(
          US_NAMES_DB_CACHE_NAME,
          new Map([
            ["/assets/names-db-us-abc123.js", new Response("export {}", { status: 200 })],
            ["/assets/names-db-us-def456.bin", new Response("bin", { status: 200 })],
          ]),
        );
        Object.defineProperty(globalThis, "caches", { configurable: true, value: storage });
        setNavigatorOnLine(false);

        const root = document.createElement("div");
        document.body.appendChild(root);
        const dispose = mountNamesisApp(root);

        try {
          await flushAsync();
          root.querySelector<HTMLButtonElement>(`#btn-home-country-${country}`)?.click();
          await flushAsync();

          const activeLabel = getCountryBootMeta(country).bootCopy[locale].short;
          const usLabel = getCountryBootMeta("US").bootCopy[locale].short;
          let notice = root.querySelector<HTMLElement>("#home-party-offline-notice");
          let switchBtn = root.querySelector<HTMLButtonElement>("#btn-home-offline-switch-country");
          expect(notice?.dataset.offlinePackReady).toBe("false");
          expect(notice?.textContent).toContain(
            t("offPC", { country: activeLabel, fallback: usLabel }),
          );
          expect(switchBtn?.hidden).toBe(false);
          expect(switchBtn?.dataset.fallbackCountry).toBe("US");
          expect(switchBtn?.textContent).toContain(t("offPS", { fallback: usLabel }));

          switchBtn?.click();
          await flushAsync();

          const usBtn = root.querySelector<HTMLButtonElement>("#btn-home-country-US");
          expect(usBtn?.getAttribute("aria-selected") ?? usBtn?.getAttribute("aria-pressed")).toBe(
            "true",
          );
          notice = root.querySelector<HTMLElement>("#home-party-offline-notice");
          switchBtn = root.querySelector<HTMLButtonElement>("#btn-home-offline-switch-country");
          expect(notice?.dataset.offlinePackReady).toBe("true");
          expect(notice?.textContent).toContain(t("offP"));
          expect(switchBtn?.hidden).toBe(true);
        } finally {
          dispose();
          root.remove();
        }
      }
    }
  });
});
