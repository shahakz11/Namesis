/**
 * Lightweight lazy proxy for `idlePrefetch.ts` so background idle scheduling
 * stays out of the initial Home entry bundle while preserving synchronous
 * behavior when pre-registered in Vitest.
 */

import type { GameCountry } from "@/types";
import { createLazyModuleLoader, type LazyModuleLoader } from "../lazyLoader";
import type { IdlePrefetchController, IdlePrefetchDeps } from "./idlePrefetch";

type IdlePrefetchModule = typeof import("./idlePrefetch");

export const idlePrefetchLoader: LazyModuleLoader<IdlePrefetchModule> =
  createLazyModuleLoader<IdlePrefetchModule>("idlePrefetch", () => import("./idlePrefetch"));

export function createDeferredIdlePrefetchController(
  deps: IdlePrefetchDeps,
): IdlePrefetchController {
  const cached = idlePrefetchLoader.get();
  if (cached) {
    return cached.createIdlePrefetchController(deps);
  }

  let real: IdlePrefetchController | null = null;
  let disposed = false;

  const run = (fn: (ctrl: IdlePrefetchController) => void): void => {
    if (disposed) return;
    if (real) {
      fn(real);
      return;
    }
    const syncMod = idlePrefetchLoader.get();
    if (syncMod) {
      real = syncMod.createIdlePrefetchController(deps);
      fn(real);
      return;
    }
    void idlePrefetchLoader
      .load()
      .then((mod) => {
        if (disposed) return;
        real ??= mod.createIdlePrefetchController(deps);
        fn(real);
      })
      .catch(() => {
        // benign-catch: idle prefetch is best-effort and safe to skip offline
      });
  };

  return {
    prefetchDeferredEnglishIfNeeded: () => run((c) => c.prefetchDeferredEnglishIfNeeded()),
    scheduleDeferredEnglishIdlePrefetch: () => run((c) => c.scheduleDeferredEnglishIdlePrefetch()),
    scheduleCountryDatasetIdlePrefetch: (country?: GameCountry) =>
      run((c) => c.scheduleCountryDatasetIdlePrefetch(country)),
    cancelCountryDatasetIdlePrefetch: () => real?.cancelCountryDatasetIdlePrefetch(),
    scheduleAudioIdlePrefetch: () => run((c) => c.scheduleAudioIdlePrefetch()),
    cancelAudioIdlePrefetch: () => real?.cancelAudioIdlePrefetch(),
    scheduleOfflinePackIdleWarm: () => run((c) => c.scheduleOfflinePackIdleWarm()),
    cancelOfflinePackIdleWarm: () => real?.cancelOfflinePackIdleWarm(),
    dispose: () => {
      disposed = true;
      real?.dispose();
    },
  };
}
