import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetLoadedNamesDbForTests } from "@/data/namesMeta";
import {
  __resetUsNameDatabaseForTests,
  getLoadedNameDatabase,
  loadDefaultNameDatabase,
  loadNameDatabaseForCountry,
} from "@/engine/database";
import { resetI18nForTests, setLocale, t } from "@/i18n";
import { saveHomeCountry } from "@/network/storage/preferences";
import { mountNamesisApp } from "./app";

const MOCK_US_DB: Readonly<Record<string, number>> = {
  James: 5_250_000,
  Liam: 250_000,
  Noah: 240_000,
  Emma: 230_000,
  Olivia: 220_000,
  Zephaniah: 12,
};

type IdleCallbackFn = (deadline: IdleDeadline) => void;

describe("US dataset idle prefetch and offline startup guard", () => {
  let root: HTMLDivElement;
  let originalOnLineDesc: PropertyDescriptor | undefined;
  let originalConnectionDesc: PropertyDescriptor | undefined;
  let originalRic: typeof window.requestIdleCallback | undefined;
  let originalCic: typeof window.cancelIdleCallback | undefined;

  const setBrowserOnline = (online: boolean, dispatch = true): void => {
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      get: () => online,
    });
    if (dispatch) {
      window.dispatchEvent(new Event(online ? "online" : "offline"));
    }
  };

  const setSaveData = (saveData: boolean | undefined): void => {
    if (saveData === undefined) {
      Object.defineProperty(navigator, "connection", {
        configurable: true,
        value: undefined,
      });
      return;
    }
    Object.defineProperty(navigator, "connection", {
      configurable: true,
      value: { saveData },
    });
  };

  const installMockIdleCallbacks = () => {
    let nextId = 1;
    const pending = new Map<number, IdleCallbackFn>();
    const cancelledIds: number[] = [];

    const ric = vi.fn((cb: IdleCallbackFn) => {
      const id = nextId++;
      pending.set(id, cb);
      return id;
    });
    const cic = vi.fn((id: number) => {
      if (pending.delete(id)) {
        cancelledIds.push(id);
      }
    });

    Object.defineProperty(window, "requestIdleCallback", {
      configurable: true,
      writable: true,
      value: ric,
    });
    Object.defineProperty(window, "cancelIdleCallback", {
      configurable: true,
      writable: true,
      value: cic,
    });

    const flushIdle = (): void => {
      const entries = Array.from(pending.entries());
      pending.clear();
      for (const [, cb] of entries) {
        cb({
          didTimeout: false,
          timeRemaining: () => 50,
        });
      }
    };

    return { ric, cic, pending, cancelledIds, flushIdle };
  };

  beforeEach(() => {
    root = document.createElement("div");
    document.body.appendChild(root);
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    resetI18nForTests();

    originalOnLineDesc = Object.getOwnPropertyDescriptor(Navigator.prototype, "onLine");
    originalConnectionDesc = Object.getOwnPropertyDescriptor(Navigator.prototype, "connection");
    originalRic = window.requestIdleCallback;
    originalCic = window.cancelIdleCallback;

    setBrowserOnline(true, false);
    setSaveData(undefined);
    __resetLoadedNamesDbForTests("US");
    __resetUsNameDatabaseForTests(null);
  });

  afterEach(() => {
    vi.useRealTimers();
    __resetLoadedNamesDbForTests("US");
    __resetUsNameDatabaseForTests(null);
    resetI18nForTests();
    root.remove();

    if (originalOnLineDesc) {
      Object.defineProperty(Navigator.prototype, "onLine", originalOnLineDesc);
    } else {
      Object.defineProperty(navigator, "onLine", {
        configurable: true,
        get: () => true,
      });
    }

    if (originalConnectionDesc) {
      Object.defineProperty(Navigator.prototype, "connection", originalConnectionDesc);
    } else {
      Object.defineProperty(navigator, "connection", {
        configurable: true,
        value: undefined,
      });
    }

    Object.defineProperty(window, "requestIdleCallback", {
      configurable: true,
      writable: true,
      value: originalRic,
    });
    Object.defineProperty(window, "cancelIdleCallback", {
      configurable: true,
      writable: true,
      value: originalCic,
    });
  });

  describe("idle prefetch scheduling", () => {
    it("schedules an idle prefetch via requestIdleCallback on initial Home mount when US is selected online", async () => {
      const { ric, flushIdle } = installMockIdleCallbacks();
      let usLoads = 0;
      __resetUsNameDatabaseForTests(async () => {
        usLoads += 1;
        return MOCK_US_DB;
      });
      saveHomeCountry("US");

      const dispose = mountNamesisApp(root);
      try {
        expect(ric).toHaveBeenCalledTimes(1);
        expect(usLoads).toBe(0);

        flushIdle();
        await vi.waitFor(() => {
          expect(usLoads).toBe(1);
          expect(getLoadedNameDatabase("US")).not.toBeNull();
        });
      } finally {
        dispose();
      }
    });

    it("falls back to setTimeout when requestIdleCallback is unavailable", async () => {
      vi.useFakeTimers();
      Object.defineProperty(window, "requestIdleCallback", {
        configurable: true,
        writable: true,
        value: undefined,
      });
      Object.defineProperty(window, "cancelIdleCallback", {
        configurable: true,
        writable: true,
        value: undefined,
      });

      let usLoads = 0;
      __resetUsNameDatabaseForTests(async () => {
        usLoads += 1;
        return MOCK_US_DB;
      });
      saveHomeCountry("US");

      const dispose = mountNamesisApp(root);
      try {
        expect(usLoads).toBe(0);
        await vi.advanceTimersByTimeAsync(1500);
        expect(usLoads).toBe(1);
        expect(getLoadedNameDatabase("US")).not.toBeNull();
      } finally {
        dispose();
      }
    });

    it("skips idle prefetch when Israel (IL) is selected, when US is already loaded, or when saveData is enabled", async () => {
      const { ric, flushIdle } = installMockIdleCallbacks();
      let usLoads = 0;
      __resetUsNameDatabaseForTests(async () => {
        usLoads += 1;
        return MOCK_US_DB;
      });

      // 1. Default IL selection never schedules US prefetch
      const disposeIl = mountNamesisApp(root);
      expect(ric).not.toHaveBeenCalled();
      disposeIl();

      // 2. US selection with navigator.connection.saveData === true skips automatic prefetch
      saveHomeCountry("US");
      setSaveData(true);
      const disposeSaveData = mountNamesisApp(root);
      expect(ric).not.toHaveBeenCalled();
      flushIdle();
      expect(usLoads).toBe(0);
      disposeSaveData();

      // 3. US already loaded skips scheduling
      setSaveData(false);
      await loadNameDatabaseForCountry("US");
      expect(usLoads).toBe(1);
      const disposeAlreadyLoaded = mountNamesisApp(root);
      expect(ric).not.toHaveBeenCalled();
      disposeAlreadyLoaded();
    });

    it("schedules idle prefetch on country switch to US and cancels pending callback when switching back to IL or disposing", async () => {
      const { ric, cic, pending, flushIdle } = installMockIdleCallbacks();
      let usLoads = 0;
      __resetUsNameDatabaseForTests(async () => {
        usLoads += 1;
        return MOCK_US_DB;
      });

      const dispose = mountNamesisApp(root);
      try {
        expect(ric).not.toHaveBeenCalled();

        // Switch IL -> US schedules idle prefetch
        root.querySelector<HTMLButtonElement>("#btn-home-country-US")!.click();
        expect(ric).toHaveBeenCalledTimes(1);
        expect(pending.size).toBe(1);

        // Switch US -> IL cancels pending idle callback before it runs
        root.querySelector<HTMLButtonElement>("#btn-home-country-IL")!.click();
        expect(cic).toHaveBeenCalledTimes(1);
        expect(pending.size).toBe(0);
        flushIdle();
        expect(usLoads).toBe(0);

        // Switch back to US, then dispose cancels pending idle callback
        root.querySelector<HTMLButtonElement>("#btn-home-country-US")!.click();
        expect(ric).toHaveBeenCalledTimes(2);
        expect(pending.size).toBe(1);
      } finally {
        dispose();
      }
      expect(cic).toHaveBeenCalledTimes(2);
      expect(pending.size).toBe(0);
      flushIdle();
      expect(usLoads).toBe(0);
    });

    it("schedules idle prefetch when reconnecting online while Home is open with US selected", async () => {
      const { ric, cic, pending, flushIdle } = installMockIdleCallbacks();
      let usLoads = 0;
      __resetUsNameDatabaseForTests(async () => {
        usLoads += 1;
        return MOCK_US_DB;
      });
      saveHomeCountry("US");
      setBrowserOnline(false, false);

      const dispose = mountNamesisApp(root);
      try {
        // Offline mount does not schedule prefetch
        expect(ric).not.toHaveBeenCalled();

        // Going online while Home is open with US selected schedules prefetch
        setBrowserOnline(true);
        expect(ric).toHaveBeenCalledTimes(1);
        expect(pending.size).toBe(1);

        // Going back offline cancels pending prefetch
        setBrowserOnline(false);
        expect(cic).toHaveBeenCalledTimes(1);
        expect(pending.size).toBe(0);

        // Reconnecting again schedules and completes prefetch
        setBrowserOnline(true);
        expect(ric).toHaveBeenCalledTimes(2);
        flushIdle();
        await vi.waitFor(() => {
          expect(usLoads).toBe(1);
          expect(getLoadedNameDatabase("US")).not.toBeNull();
        });
      } finally {
        dispose();
      }
    });

    it("fails silently on background prefetch error and clears only the US promise so later retries succeed", async () => {
      const { flushIdle } = installMockIdleCallbacks();
      let shouldFail = true;
      let usAttempts = 0;
      __resetUsNameDatabaseForTests(async () => {
        usAttempts += 1;
        if (shouldFail) {
          throw new Error("ChunkLoadError: transient network error");
        }
        return MOCK_US_DB;
      });
      saveHomeCountry("US");

      const dispose = mountNamesisApp(root);
      try {
        flushIdle();
        await vi.waitFor(() => {
          expect(usAttempts).toBe(1);
        });

        // No error toast should be shown for silent background prefetch failure
        const toastBanner = root.querySelector<HTMLElement>("#toast-banner");
        expect(toastBanner?.textContent?.trim() ?? "").toBe("");

        // Israel dataset remains unaffected
        const ilDb = await loadDefaultNameDatabase("IL");
        expect(ilDb.getCount()).toBeGreaterThan(0);

        // Subsequent US load retries cleanly and succeeds
        shouldFail = false;
        const usDb = await loadNameDatabaseForCountry("US");
        expect(usAttempts).toBe(2);
        expect(usDb.lookup("Zephaniah").count).toBe(12);
      } finally {
        dispose();
      }
    });
  });

  describe("upfront offline dataset guard", () => {
    it("aborts uncached US Daily Challenge offline before Countdown, keeps user on Home, and shows localized offline error", async () => {
      await setLocale("en", { persist: false });
      saveHomeCountry("US");
      setBrowserOnline(false, false);

      let usAttempts = 0;
      __resetUsNameDatabaseForTests(async () => {
        usAttempts += 1;
        throw new Error("Failed to fetch U.S. names database: offline");
      });

      const dispose = mountNamesisApp(root);
      try {
        const dailyBtn = root.querySelector<HTMLButtonElement>("#btn-daily-challenge");
        expect(dailyBtn).not.toBeNull();
        dailyBtn!.click();

        await vi.waitFor(() => {
          expect(usAttempts).toBe(1);
          const toastText = root.querySelector("#toast-banner")?.textContent ?? "";
          expect(toastText).toContain(t("app.namesDbOfflineErr"));
        });

        // User stays on Home (never enters Countdown or room)
        expect(root.querySelector("#btn-daily-challenge")).not.toBeNull();
        expect(root.querySelector("#btn-home-country-IL")).not.toBeNull();
        expect(dispose.hasActiveRoomSession()).toBe(false);
      } finally {
        dispose();
      }
    });

    it("aborts uncached US Solo Quick Play offline before entering room, keeps user on Home, and shows offline error", async () => {
      await setLocale("he", { persist: false });
      saveHomeCountry("US");
      setBrowserOnline(false, false);

      let usAttempts = 0;
      __resetUsNameDatabaseForTests(async () => {
        usAttempts += 1;
        throw new Error("Failed to fetch U.S. names database: offline");
      });

      const dispose = mountNamesisApp(root);
      try {
        const soloBtn = root.querySelector<HTMLButtonElement>("#btn-solo-quick-play");
        expect(soloBtn).not.toBeNull();
        soloBtn!.click();

        await vi.waitFor(() => {
          expect(usAttempts).toBe(1);
          const toastText = root.querySelector("#toast-banner")?.textContent ?? "";
          expect(toastText).toContain(t("app.namesDbOfflineErr"));
        });

        // User remains on Home with no active room session
        expect(root.querySelector("#btn-solo-quick-play")).not.toBeNull();
        expect(dispose.hasActiveRoomSession()).toBe(false);
      } finally {
        dispose();
      }
    });

    it("blocks startRound before Countdown in Solo lobby when switched to uncached US offline", async () => {
      await setLocale("en", { persist: false });
      setBrowserOnline(false, false);

      let usAttempts = 0;
      __resetUsNameDatabaseForTests(async () => {
        usAttempts += 1;
        throw new Error("Failed to fetch U.S. names database: offline");
      });

      const dispose = mountNamesisApp(root);
      try {
        // Israel Solo starts cleanly offline
        root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
        await vi.waitFor(() => {
          expect(root.querySelector("#btn-lobby-country-US")).not.toBeNull();
        });

        // Switch to US in Solo lobby while offline -> preload fails
        root.querySelector<HTMLButtonElement>("#btn-lobby-country-US")!.click();
        await vi.waitFor(() => {
          expect(usAttempts).toBe(1);
          const toastText = root.querySelector("#toast-banner")?.textContent ?? "";
          expect(toastText).toContain(t("app.namesDbOfflineErr"));
        });

        // Clicking Start Game retries via startRound guard, fails cleanly, and stays in Solo lobby
        const startBtn = root.querySelector<HTMLButtonElement>("#btn-start-game");
        expect(startBtn).not.toBeNull();
        startBtn!.click();

        await vi.waitFor(() => {
          expect(usAttempts).toBe(2);
          const toastText = root.querySelector("#toast-banner")?.textContent ?? "";
          expect(toastText).toContain(t("app.namesDbOfflineErr"));
        });

        // Still in Solo lobby (did not enter Countdown)
        expect(root.querySelector("#btn-start-game")).not.toBeNull();
        expect(root.querySelector("#btn-lobby-country-IL")).not.toBeNull();
      } finally {
        dispose();
      }
    });

    it("allows offline US Daily Challenge and Solo startup once US dataset was idle-prefetched online", async () => {
      const { flushIdle } = installMockIdleCallbacks();
      let usLoads = 0;
      __resetUsNameDatabaseForTests(async () => {
        usLoads += 1;
        return MOCK_US_DB;
      });
      saveHomeCountry("US");

      const dispose = mountNamesisApp(root);
      try {
        // Online Home visit warms US dataset during idle time
        flushIdle();
        await vi.waitFor(() => {
          expect(usLoads).toBe(1);
          expect(getLoadedNameDatabase("US")).not.toBeNull();
        });

        // Go offline and start US Daily Challenge -> enters Countdown without errors
        setBrowserOnline(false);
        root.querySelector<HTMLButtonElement>("#btn-daily-challenge")!.click();

        await vi.waitFor(() => {
          expect(dispose.hasActiveRoomSession()).toBe(true);
          expect(root.querySelector("#btn-daily-challenge")).toBeNull();
        });

        const toastText = root.querySelector("#toast-banner")?.textContent ?? "";
        expect(toastText).not.toContain(t("app.namesDbOfflineErr"));
      } finally {
        dispose();
      }
    });

    it("keeps online US session startup non-blocking while dataset load is still pending", async () => {
      saveHomeCountry("US");
      setBrowserOnline(true, false);

      const deferred: { resolve?: (db: Readonly<Record<string, number>>) => void } = {};
      __resetUsNameDatabaseForTests(
        () =>
          new Promise<Readonly<Record<string, number>>>((resolve) => {
            deferred.resolve = resolve;
          }),
      );

      const dispose = mountNamesisApp(root);
      try {
        root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();

        // Enters Solo lobby immediately even though US DB promise has not resolved yet
        await vi.waitFor(() => {
          expect(root.querySelector("#btn-start-game")).not.toBeNull();
        });
        expect(dispose.hasActiveRoomSession()).toBe(true);

        deferred.resolve?.(MOCK_US_DB);
      } finally {
        dispose();
      }
    });
  });
});
