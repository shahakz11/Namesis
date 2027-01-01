/**
 * Idle background prefetch controller for deferred English i18n catalog and
 * optional US names dataset chunks.
 */

import { getCountryBootMeta } from "@/data/countryBootMeta";
import { getLoadedNamesDb, getLoadedNamesTable } from "@/data/namesMeta";
import { ensureDeferredEnglishCatalog, getLocale, isDeferredEnglishCatalogLoaded } from "@/i18n";
import type { GameCountry } from "@/types";
import { audioLoader, databaseLoader } from "../loaders/engineLoaders";
import { isSaveDataEnabled } from "./saveData";

interface IdlePrefetchDeps {
  isDisposed: () => boolean;
  getSelectedHomeCountry: () => GameCountry;
  isOnline: () => boolean;
  onOfflinePackReady?: (ready: boolean) => void;
  onUsDatasetReady?: () => void;
}

interface IdlePrefetchController {
  prefetchDeferredEnglishIfNeeded: () => void;
  scheduleDeferredEnglishIdlePrefetch: () => void;
  scheduleUsDatasetIdlePrefetch: () => void;
  cancelUsDatasetIdlePrefetch: () => void;
  scheduleAudioIdlePrefetch: () => void;
  cancelAudioIdlePrefetch: () => void;
  scheduleOfflinePackIdleWarm: () => void;
  cancelOfflinePackIdleWarm: () => void;
  dispose: () => void;
}

function isCountryDatasetLoaded(country: GameCountry): boolean {
  return Boolean(
    getLoadedNamesDb(country) ||
      getLoadedNamesTable(country) ||
      databaseLoader.get()?.getLoadedNameDatabase(country),
  );
}

export function createIdlePrefetchController(deps: IdlePrefetchDeps): IdlePrefetchController {
  let deferredEnIdleCancel: (() => void) | null = null;
  let usDatasetIdleCancel: (() => void) | null = null;
  let audioIdleCancel: (() => void) | null = null;
  let offlinePackIdleCancel: (() => void) | null = null;
  let offlinePackWarmInFlight = false;
  let offlinePackRewarmRequested = false;
  const warmedOfflinePackContexts = new Set<string>();

  const prefetchDeferredEnglishIfNeeded = (): void => {
    if (getLocale() !== "en" || isDeferredEnglishCatalogLoaded()) {
      return;
    }
    void ensureDeferredEnglishCatalog().catch(() => {
      // benign-catch: best-effort deferred English catalog prefetch; retried on demand
    });
  };

  const cancelDeferredEnglishIdlePrefetch = (): void => {
    deferredEnIdleCancel?.();
    deferredEnIdleCancel = null;
  };

  const scheduleDeferredEnglishIdlePrefetch = (): void => {
    if (
      deps.isDisposed() ||
      deferredEnIdleCancel ||
      getLocale() !== "en" ||
      isDeferredEnglishCatalogLoaded()
    ) {
      return;
    }
    const run = (): void => {
      deferredEnIdleCancel = null;
      if (deps.isDisposed()) return;
      prefetchDeferredEnglishIfNeeded();
    };
    const ric = window.requestIdleCallback;
    const cic = window.cancelIdleCallback;
    if (typeof ric === "function" && typeof cic === "function") {
      const idleId = ric(run, { timeout: 2500 });
      deferredEnIdleCancel = () => {
        cic(idleId);
      };
      return;
    }
    const timerId = window.setTimeout(run, 1500);
    deferredEnIdleCancel = () => {
      window.clearTimeout(timerId);
    };
  };

  const cancelUsDatasetIdlePrefetch = (): void => {
    usDatasetIdleCancel?.();
    usDatasetIdleCancel = null;
  };

  const prefetchUsDatasetIfNeeded = (): void => {
    const selectedCountry = deps.getSelectedHomeCountry();
    if (
      deps.isDisposed() ||
      !getCountryBootMeta(selectedCountry).prefetch ||
      !deps.isOnline() ||
      isSaveDataEnabled() ||
      isCountryDatasetLoaded(selectedCountry)
    ) {
      return;
    }
    const cachedDbMod = databaseLoader.get();
    const loadPromise = cachedDbMod
      ? cachedDbMod.loadNameDatabaseForCountry(selectedCountry)
      : databaseLoader.load().then((dbMod) => dbMod.loadNameDatabaseForCountry(selectedCountry));
    void loadPromise
      .then(() => {
        if (deps.isDisposed()) return;
        deps.onUsDatasetReady?.();
      })
      .catch(() => {
        // benign-catch: best-effort idle dataset prefetch; failed promises clear only that country for later retries
      });
  };

  const scheduleUsDatasetIdlePrefetch = (): void => {
    const selectedCountry = deps.getSelectedHomeCountry();
    if (
      deps.isDisposed() ||
      usDatasetIdleCancel ||
      !getCountryBootMeta(selectedCountry).prefetch ||
      !deps.isOnline() ||
      isSaveDataEnabled() ||
      isCountryDatasetLoaded(selectedCountry)
    ) {
      return;
    }
    const run = (): void => {
      usDatasetIdleCancel = null;
      if (deps.isDisposed()) return;
      prefetchUsDatasetIfNeeded();
    };
    const ric = window.requestIdleCallback;
    const cic = window.cancelIdleCallback;
    if (typeof ric === "function" && typeof cic === "function") {
      const idleId = ric(run, { timeout: 2500 });
      usDatasetIdleCancel = () => {
        cic(idleId);
      };
      return;
    }
    const timerId = window.setTimeout(run, 1500);
    usDatasetIdleCancel = () => {
      window.clearTimeout(timerId);
    };
  };

  const cancelAudioIdlePrefetch = (): void => {
    audioIdleCancel?.();
    audioIdleCancel = null;
  };

  const scheduleAudioIdlePrefetch = (): void => {
    if (
      deps.isDisposed() ||
      audioIdleCancel ||
      !deps.isOnline() ||
      isSaveDataEnabled() ||
      audioLoader.get() !== null
    ) {
      return;
    }
    const run = (): void => {
      audioIdleCancel = null;
      if (
        deps.isDisposed() ||
        !deps.isOnline() ||
        isSaveDataEnabled() ||
        audioLoader.get() !== null
      ) {
        return;
      }
      audioLoader.prefetch();
    };
    const ric = window.requestIdleCallback;
    const cic = window.cancelIdleCallback;
    if (typeof ric === "function" && typeof cic === "function") {
      const idleId = ric(run, { timeout: 2500 });
      audioIdleCancel = () => {
        cic(idleId);
      };
      return;
    }
    const timerId = window.setTimeout(run, 1500);
    audioIdleCancel = () => {
      window.clearTimeout(timerId);
    };
  };

  const getOfflinePackContextKey = (): string => `${getLocale()}:${deps.getSelectedHomeCountry()}`;

  const cancelOfflinePackIdleWarm = (): void => {
    offlinePackIdleCancel?.();
    offlinePackIdleCancel = null;
  };

  const scheduleOfflinePackIdleWarm = (): void => {
    const contextKey = getOfflinePackContextKey();
    if (
      deps.isDisposed() ||
      warmedOfflinePackContexts.has(contextKey) ||
      !deps.isOnline() ||
      isSaveDataEnabled() ||
      typeof caches === "undefined"
    ) {
      return;
    }
    if (offlinePackWarmInFlight) {
      offlinePackRewarmRequested = true;
      return;
    }
    if (offlinePackIdleCancel) {
      return;
    }
    const run = (): void => {
      offlinePackIdleCancel = null;
      const activeLocale = getLocale();
      const activeCountry = deps.getSelectedHomeCountry();
      const runContextKey = `${activeLocale}:${activeCountry}`;
      if (
        deps.isDisposed() ||
        offlinePackWarmInFlight ||
        warmedOfflinePackContexts.has(runContextKey) ||
        !deps.isOnline() ||
        isSaveDataEnabled()
      ) {
        return;
      }
      offlinePackWarmInFlight = true;
      void import("./offlinePack")
        .then(({ warmOfflinePack }) =>
          warmOfflinePack({
            isOnline: deps.isOnline,
            isDisposed: deps.isDisposed,
            locale: activeLocale,
            country: activeCountry,
          }),
        )
        .then((result) => {
          if (deps.isDisposed()) return;
          if (result.ready) {
            warmedOfflinePackContexts.add(runContextKey);
            deps.onOfflinePackReady?.(true);
          }
        })
        .catch(() => {
          // benign-catch: best-effort background warming retries on next online idle window
        })
        .finally(() => {
          offlinePackWarmInFlight = false;
          if (offlinePackRewarmRequested && !deps.isDisposed()) {
            offlinePackRewarmRequested = false;
            scheduleOfflinePackIdleWarm();
          }
        });
    };
    const ric = window.requestIdleCallback;
    const cic = window.cancelIdleCallback;
    if (typeof ric === "function" && typeof cic === "function") {
      const idleId = ric(run, { timeout: 3000 });
      offlinePackIdleCancel = () => {
        cic(idleId);
      };
      return;
    }
    const timerId = window.setTimeout(run, 1500);
    offlinePackIdleCancel = () => {
      window.clearTimeout(timerId);
    };
  };

  const dispose = (): void => {
    cancelDeferredEnglishIdlePrefetch();
    cancelUsDatasetIdlePrefetch();
    cancelAudioIdlePrefetch();
    cancelOfflinePackIdleWarm();
  };

  return {
    prefetchDeferredEnglishIfNeeded,
    scheduleDeferredEnglishIdlePrefetch,
    scheduleUsDatasetIdlePrefetch,
    cancelUsDatasetIdlePrefetch,
    scheduleAudioIdlePrefetch,
    cancelAudioIdlePrefetch,
    scheduleOfflinePackIdleWarm,
    cancelOfflinePackIdleWarm,
    dispose,
  };
}
