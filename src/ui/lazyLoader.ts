/**
 * Pure lazy module loader primitives for deferred UI screens, components,
 * engines, and network transports.
 *
 * Intentionally imports only `@/i18n` and `@/telemetry/bootBridge` so tiered
 * loader modules under `src/ui/loaders/` remain acyclic.
 */

import {
  ensureDeferredEnglishCatalog,
  ensureDeferredHebrewCatalog,
  getLocale,
  isDeferredEnglishCatalogLoaded,
  isDeferredHebrewCatalogLoaded,
} from "@/i18n";
import { recordChunkLoad } from "@/telemetry/bootBridge";

export interface LazyModuleLoader<T> {
  readonly requiresDeferredEn?: boolean;
  readonly requiresDeferredHe?: boolean;
  get: () => T | null;
  load: () => Promise<T>;
  prefetch: () => void;
  register: (mod: T) => void;
  reset: () => void;
}

interface LazyModuleLoaderOptions {
  requiresDeferredEn?: boolean;
  requiresDeferredHe?: boolean;
}

export const DEFERRED_I18N: LazyModuleLoaderOptions = {
  requiresDeferredEn: true,
  requiresDeferredHe: true,
};

function nowPerfMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

export function createLazyModuleLoader<T>(
  chunkName: string,
  importer: () => Promise<T>,
  options: LazyModuleLoaderOptions = {},
): LazyModuleLoader<T> {
  const requiresDeferredEn = Boolean(options.requiresDeferredEn);
  const requiresDeferredHe = Boolean(options.requiresDeferredHe);
  let cached: T | null = null;
  let pending: Promise<T> | null = null;

  const needsDeferredEn = (): boolean =>
    requiresDeferredEn && getLocale() === "en" && !isDeferredEnglishCatalogLoaded();

  const needsDeferredHe = (): boolean =>
    requiresDeferredHe && getLocale() === "he" && !isDeferredHebrewCatalogLoaded();

  const loadDeferredCatalogIfNeeded = (): Promise<void> => {
    if (needsDeferredEn()) {
      return ensureDeferredEnglishCatalog().catch(() => {
        // benign-catch: allow UI module to mount with Hebrew fallback if deferredEn fails;
        // ensureDeferredEnglishCatalog records chunk telemetry and clears its pending promise
        // so later transitions or retries can refresh mounted fallback UI to English.
      });
    }
    if (needsDeferredHe()) {
      return ensureDeferredHebrewCatalog().catch(() => {
        // benign-catch: allow UI module to mount if deferredHe fails;
        // ensureDeferredHebrewCatalog clears its pending promise so later transitions can retry.
      });
    }
    return Promise.resolve();
  };

  const load = (): Promise<T> => {
    if (cached) {
      if (needsDeferredEn() || needsDeferredHe()) {
        const mod = cached;
        return loadDeferredCatalogIfNeeded().then(() => mod);
      }
      return Promise.resolve(cached);
    }
    if (!pending) {
      const startMs = nowPerfMs();
      pending = Promise.all([importer(), loadDeferredCatalogIfNeeded()])
        .then(([mod]) => {
          if (!mod) {
            throw new Error("Deferred module failed to load");
          }
          cached = mod;
          recordChunkLoad(chunkName, Math.max(0, nowPerfMs() - startMs), "ok");
          return mod;
        })
        .catch((err) => {
          pending = null;
          recordChunkLoad(chunkName, Math.max(0, nowPerfMs() - startMs), "error");
          throw err;
        });
      return pending;
    }
    if (needsDeferredEn() || needsDeferredHe()) {
      return Promise.all([pending, loadDeferredCatalogIfNeeded()]).then(([mod]) => mod);
    }
    return pending;
  };

  return {
    requiresDeferredEn,
    requiresDeferredHe,
    get: () => {
      if (needsDeferredEn() || needsDeferredHe()) {
        return null;
      }
      return cached;
    },
    load,
    prefetch: () => {
      if (needsDeferredEn() || needsDeferredHe()) {
        void loadDeferredCatalogIfNeeded();
      }
      if (cached || pending) return;
      void load().catch(() => {
        // benign-catch: best-effort prefetch; errors will be surfaced if the user actually navigates
      });
    },
    register: (mod: T) => {
      cached = mod;
      pending = null;
    },
    reset: () => {
      cached = null;
      pending = null;
    },
  };
}

export function runDeferredModule<T>(
  loader: LazyModuleLoader<T>,
  onLoaded: (mod: T, isAsync: boolean) => unknown,
  onError: (err?: unknown) => void,
): void {
  const needsDeferredEn =
    Boolean(loader.requiresDeferredEn) && getLocale() === "en" && !isDeferredEnglishCatalogLoaded();
  const needsDeferredHe =
    Boolean(loader.requiresDeferredHe) && getLocale() === "he" && !isDeferredHebrewCatalogLoaded();
  const loaded = loader.get();
  if (loaded && !needsDeferredEn && !needsDeferredHe) {
    let result: unknown;
    try {
      result = onLoaded(loaded, false);
    } catch (err) {
      onError(err);
      return;
    }
    if (typeof (result as PromiseLike<unknown> | null | undefined)?.then === "function") {
      void Promise.resolve(result).then(undefined, onError);
    }
    return;
  }
  void loader
    .load()
    .then((mod) => onLoaded(mod, true))
    .catch(onError);
}
