/**
 * Idle background prefetch controller for deferred English i18n catalog and
 * optional country names dataset chunks.
 */

import { getLoadedNamesDb, getLoadedNamesTable } from "@/data/namesMeta";
import { ensureDeferredEnglishCatalog, getLocale, isDeferredEnglishCatalogLoaded } from "@/i18n";
import type { GameCountry } from "@/types";
import { audioLoader, databaseLoader } from "../loaders/engineLoaders";
import { isSaveDataEnabled } from "./saveData";

export interface IdlePrefetchDeps {
  isDisposed: () => boolean;
  getSelectedHomeCountry: () => GameCountry;
  isOnline: () => boolean;
  onOfflinePackReady?: (ready: boolean) => void;
  onCountryDatasetReady?: (country: GameCountry) => void;
}

export interface IdlePrefetchController {
  prefetchDeferredEnglishIfNeeded: () => void;
  scheduleDeferredEnglishIdlePrefetch: () => void;
  scheduleCountryDatasetIdlePrefetch: (country?: GameCountry) => void;
  cancelCountryDatasetIdlePrefetch: () => void;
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

function scheduleIdleTask(run: () => void, idleTimeoutMs: number): () => void {
  const ric = window.requestIdleCallback;
  const cic = window.cancelIdleCallback;
  if (typeof ric === "function" && typeof cic === "function") {
    const idleId = ric(run, { timeout: idleTimeoutMs });
    return () => {
      cic(idleId);
    };
  }
  const timerId = window.setTimeout(run, 1500);
  return () => {
    window.clearTimeout(timerId);
  };
}

export function createIdlePrefetchController(deps: IdlePrefetchDeps): IdlePrefetchController {
  let deferredEnIdleCancel: (() => void) | null = null;
  let countryDatasetIdleCancel: (() => void) | null = null;
  let pendingDatasetCountry: GameCountry | null = null;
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

  const scheduleDeferredEnglishIdlePrefetch = (): void => {
    if (
      deps.isDisposed() ||
      deferredEnIdleCancel ||
      getLocale() !== "en" ||
      isDeferredEnglishCatalogLoaded()
    ) {
      return;
    }
    deferredEnIdleCancel = scheduleIdleTask(() => {
      deferredEnIdleCancel = null;
      if (!deps.isDisposed()) prefetchDeferredEnglishIfNeeded();
    }, 2500);
  };

  const canPrefetchOnline = (): boolean =>
    !deps.isDisposed() && deps.isOnline() && !isSaveDataEnabled();

  const cancelCountryDatasetIdlePrefetch = (): void => {
    countryDatasetIdleCancel?.();
    countryDatasetIdleCancel = null;
    pendingDatasetCountry = null;
  };

  const prefetchCountryDatasetIfNeeded = (targetCountry: GameCountry): void => {
    if (!canPrefetchOnline() || isCountryDatasetLoaded(targetCountry)) {
      return;
    }
    const cachedDbMod = databaseLoader.get();
    const loadPromise = cachedDbMod
      ? cachedDbMod.loadNameDatabaseForCountry(targetCountry)
      : databaseLoader.load().then((dbMod) => dbMod.loadNameDatabaseForCountry(targetCountry));
    void loadPromise
      .then(() => {
        if (!deps.isDisposed()) deps.onCountryDatasetReady?.(targetCountry);
      })
      .catch(() => {
        // benign-catch: best-effort idle dataset prefetch; failed promises clear only that country for later retries
      });
  };

  const scheduleCountryDatasetIdlePrefetch = (country?: GameCountry): void => {
    const targetCountry = country ?? deps.getSelectedHomeCountry();
    if (countryDatasetIdleCancel) {
      if (pendingDatasetCountry === targetCountry) return;
      cancelCountryDatasetIdlePrefetch();
    }
    if (!canPrefetchOnline() || isCountryDatasetLoaded(targetCountry)) {
      return;
    }
    pendingDatasetCountry = targetCountry;
    countryDatasetIdleCancel = scheduleIdleTask(() => {
      countryDatasetIdleCancel = null;
      pendingDatasetCountry = null;
      prefetchCountryDatasetIfNeeded(targetCountry);
    }, 2500);
  };

  const cancelAudioIdlePrefetch = (): void => {
    audioIdleCancel?.();
    audioIdleCancel = null;
  };

  const scheduleAudioIdlePrefetch = (): void => {
    if (!canPrefetchOnline() || audioIdleCancel || audioLoader.get() !== null) {
      return;
    }
    audioIdleCancel = scheduleIdleTask(() => {
      audioIdleCancel = null;
      if (!canPrefetchOnline() || audioLoader.get() !== null) {
        return;
      }
      audioLoader.prefetch();
    }, 2500);
  };

  const getOfflinePackContextKey = (): string => `${getLocale()}:${deps.getSelectedHomeCountry()}`;

  const cancelOfflinePackIdleWarm = (): void => {
    offlinePackIdleCancel?.();
    offlinePackIdleCancel = null;
  };

  const scheduleOfflinePackIdleWarm = (): void => {
    const contextKey = getOfflinePackContextKey();
    if (
      !canPrefetchOnline() ||
      warmedOfflinePackContexts.has(contextKey) ||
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
    offlinePackIdleCancel = scheduleIdleTask(() => {
      offlinePackIdleCancel = null;
      const activeLocale = getLocale();
      const activeCountry = deps.getSelectedHomeCountry();
      const runContextKey = `${activeLocale}:${activeCountry}`;
      if (
        !canPrefetchOnline() ||
        offlinePackWarmInFlight ||
        warmedOfflinePackContexts.has(runContextKey)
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
    }, 3000);
  };

  const dispose = (): void => {
    deferredEnIdleCancel?.();
    deferredEnIdleCancel = null;
    cancelCountryDatasetIdlePrefetch();
    cancelAudioIdlePrefetch();
    cancelOfflinePackIdleWarm();
  };

  return {
    prefetchDeferredEnglishIfNeeded,
    scheduleDeferredEnglishIdlePrefetch,
    scheduleCountryDatasetIdlePrefetch,
    cancelCountryDatasetIdlePrefetch,
    scheduleAudioIdlePrefetch,
    cancelAudioIdlePrefetch,
    scheduleOfflinePackIdleWarm,
    cancelOfflinePackIdleWarm,
    dispose,
  };
}
