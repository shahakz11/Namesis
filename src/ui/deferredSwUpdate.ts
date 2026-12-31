/**
 * Lightweight boot stub for the Service Worker update coordinator.
 *
 * Keeps `src/ui/swUpdate.ts` out of the initial entry chunk while buffering
 * screen phase transitions, service worker registrations, and early update
 * notifications until `swUpdate.ts` hydrates after mount.
 */

import { classifyErrorKind, reportDiagnostic } from "@/telemetry/bootBridge";
import type { AppScreen, RoundPhase } from "@/types";
import { swUpdateLoader } from "./loaders/componentLoaders";
import type {
  SwUpdateCoordinator,
  SwUpdateCoordinatorOptions,
  SwUpdateListener,
  SwUpdateNotifyOptions,
  SwUpdateState,
  UpdatePromptPhase,
} from "./swUpdate";

interface DeferredSwUpdateCoordinator extends SwUpdateCoordinator {
  hydrate: () => Promise<void>;
  applyPreloadUpdate: () => void;
}

const DEFAULT_PRELOAD_ACTIVATION_TIMEOUT_MS = 5_000;

export function createDeferredSwUpdateCoordinator(
  options: SwUpdateCoordinatorOptions = {},
): DeferredSwUpdateCoordinator {
  const cachedMod = swUpdateLoader.get();
  if (cachedMod) {
    const syncCoordinator = cachedMod.createSwUpdateCoordinator(options);
    return Object.assign(syncCoordinator, {
      hydrate: async () => {},
      applyPreloadUpdate: () => {
        syncCoordinator.applyUpdate();
      },
    });
  }

  let disposed = false;
  let realCoordinator: SwUpdateCoordinator | null = null;
  let hydratePromise: Promise<void> | null = null;
  let hydrateFailed = false;
  let fallbackReloaded = false;

  let currentScreen: AppScreen = "home";
  let currentRoundPhase: RoundPhase | null = null;
  let currentPhase: UpdatePromptPhase = "home";
  let hasScreenPhaseUpdate = false;
  let pendingRegistration: ServiceWorkerRegistration | null | undefined;
  let hasRegistrationUpdate = false;
  let updateAvailable = false;
  let pendingForceResurface = false;
  let pendingDismiss = false;
  let pendingApply = false;
  let pendingCheckForUpdate = false;
  let preloadActivationPending = false;
  let preloadActivationCleanup: (() => void) | null = null;

  const listeners = new Map<SwUpdateListener, () => void>();

  const getFallbackState = (): SwUpdateState => ({
    updateAvailable,
    shouldShowPrompt:
      updateAvailable && !pendingDismiss && /^(home|lobby|results|podium)$/.test(currentPhase),
    phase: currentPhase,
    dismissed: pendingDismiss,
    applyingUpdate: pendingApply,
  });

  let lastEmittedKey = JSON.stringify(getFallbackState());

  const emitIfChanged = (state: SwUpdateState = getFallbackState()): void => {
    const key = JSON.stringify(state);
    if (key === lastEmittedKey) return;
    lastEmittedKey = key;
    for (const listener of [...listeners.keys()]) {
      listener(state);
    }
  };

  const clearPreloadActivation = (): void => {
    preloadActivationCleanup?.();
    preloadActivationCleanup = null;
    preloadActivationPending = false;
  };

  const triggerReload = (): void => {
    if (disposed || fallbackReloaded) return;
    const fallbackReload = options.fallbackReload;
    fallbackReloaded = pendingApply = fallbackReload ? fallbackReload() : true;
    emitIfChanged();
    if (!fallbackReload) {
      if (options.reload) {
        options.reload();
      } else {
        globalThis.location?.reload();
      }
    }
  };

  const runFallbackReload = (): void => {
    if (disposed || fallbackReloaded) return;
    try {
      const waiting = pendingRegistration?.waiting;
      if (waiting && waiting.state !== "redundant") {
        waiting.postMessage?.({ type: "SKIP_WAITING" });
      }
    } catch {
      // benign-catch: best-effort SKIP_WAITING during fallback reload
    }
    triggerReload();
  };

  const applyPreloadUpdate = (): void => {
    if (disposed) return;
    if (realCoordinator) {
      realCoordinator.applyUpdate();
      return;
    }
    if (fallbackReloaded || preloadActivationPending) return;

    const waiting = pendingRegistration?.waiting ?? null;
    if (waiting && waiting.state !== "redundant" && typeof waiting.postMessage === "function") {
      preloadActivationPending = true;
      pendingApply = true;
      emitIfChanged();

      const swContainer =
        options.serviceWorker === undefined
          ? typeof navigator !== "undefined" && "serviceWorker" in navigator
            ? (navigator.serviceWorker ?? null)
            : null
          : options.serviceWorker;
      const activationTimeoutMs = Math.max(
        0,
        options.activationTimeoutMs ?? DEFAULT_PRELOAD_ACTIVATION_TIMEOUT_MS,
      );

      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;

      const finishReload = (): void => {
        if (disposed || fallbackReloaded) return;
        clearPreloadActivation();
        triggerReload();
      };

      const onControllerChange = (): void => {
        finishReload();
      };

      const onWaitingStateChange = (): void => {
        if (waiting.state === "redundant") {
          finishReload();
        }
      };

      preloadActivationCleanup = () => {
        if (timeoutHandle !== null) {
          clearTimeout(timeoutHandle);
          timeoutHandle = null;
        }
        if (swContainer && typeof swContainer.removeEventListener === "function") {
          swContainer.removeEventListener("controllerchange", onControllerChange);
        }
        if (typeof waiting.removeEventListener === "function") {
          waiting.removeEventListener("statechange", onWaitingStateChange);
        }
      };

      if (swContainer && typeof swContainer.addEventListener === "function") {
        swContainer.addEventListener("controllerchange", onControllerChange);
      }
      if (typeof waiting.addEventListener === "function") {
        waiting.addEventListener("statechange", onWaitingStateChange);
      }
      timeoutHandle = setTimeout(() => {
        timeoutHandle = null;
        finishReload();
      }, activationTimeoutMs);

      try {
        waiting.postMessage({ type: "SKIP_WAITING" });
        return;
      } catch (err) {
        clearPreloadActivation();
        reportDiagnostic("ui.sw_update", err, {
          failureStage: "skip_waiting",
          errorKind: classifyErrorKind(err),
        });
      }
    }

    triggerReload();
  };

  const hydrate = (): Promise<void> => {
    if (disposed || realCoordinator) {
      return Promise.resolve();
    }
    if (!hydratePromise) {
      hydratePromise = swUpdateLoader
        .load()
        .then((mod) => {
          if (disposed || realCoordinator) return;
          hydrateFailed = false;
          const coordinator = mod.createSwUpdateCoordinator(options);
          realCoordinator = coordinator;

          if (hasScreenPhaseUpdate) {
            coordinator.setScreenPhase(currentScreen, currentRoundPhase);
          }
          if (hasRegistrationUpdate) {
            coordinator.attachRegistration(pendingRegistration);
          }
          if (updateAvailable) {
            coordinator.notifyUpdateAvailable({ forceResurface: pendingForceResurface });
            updateAvailable = false;
            pendingForceResurface = false;
          }
          if (pendingDismiss) {
            pendingDismiss = false;
            coordinator.dismissPrompt();
          }
          if (pendingCheckForUpdate) {
            pendingCheckForUpdate = false;
            coordinator.checkForUpdate();
          }
          if (pendingApply && !fallbackReloaded && !preloadActivationPending) {
            coordinator.applyUpdate();
          }
          pendingApply = false;

          for (const listener of [...listeners.keys()]) {
            listeners.set(listener, coordinator.subscribe(listener));
          }

          emitIfChanged(coordinator.getState());
        })
        .catch((err) => {
          hydrateFailed = true;
          reportDiagnostic("ui.sw_update", err, {
            failureStage: "chunk_load",
            errorKind: classifyErrorKind(err),
          });
          if (pendingApply) {
            runFallbackReload();
          }
        })
        .finally(() => {
          hydratePromise = null;
        });
    }
    return hydratePromise;
  };

  return {
    getState: (): SwUpdateState =>
      realCoordinator ? realCoordinator.getState() : getFallbackState(),

    subscribe: (listener: SwUpdateListener): (() => void) => {
      if (disposed) return () => {};
      if (realCoordinator) {
        return realCoordinator.subscribe(listener);
      }
      listeners.set(listener, () => {});
      return () => {
        const unsub = listeners.get(listener);
        listeners.delete(listener);
        unsub?.();
      };
    },

    attachRegistration: (registration: ServiceWorkerRegistration | null | undefined): void => {
      if (disposed) return;
      if (realCoordinator) {
        realCoordinator.attachRegistration(registration);
        return;
      }
      pendingRegistration = registration;
      hasRegistrationUpdate = true;
    },

    checkForUpdate: (): void => {
      if (disposed) return;
      if (realCoordinator) {
        realCoordinator.checkForUpdate();
        return;
      }
      pendingCheckForUpdate = true;
    },

    setScreenPhase: (screen: AppScreen, phase: RoundPhase | null): void => {
      if (disposed) return;
      currentScreen = screen;
      currentRoundPhase = phase;
      hasScreenPhaseUpdate = true;
      const nextPhase: UpdatePromptPhase = screen === "home" || !phase ? "home" : phase;
      if (realCoordinator) {
        currentPhase = nextPhase;
        realCoordinator.setScreenPhase(screen, phase);
        return;
      }
      if (nextPhase !== currentPhase) {
        currentPhase = nextPhase;
        if (updateAvailable && pendingDismiss && (nextPhase === "home" || nextPhase === "podium")) {
          pendingDismiss = false;
        }
        emitIfChanged();
      }
    },

    notifyUpdateAvailable: (notifyOptions?: SwUpdateNotifyOptions): void => {
      if (disposed) return;
      if (realCoordinator) {
        realCoordinator.notifyUpdateAvailable(notifyOptions);
        return;
      }
      updateAvailable = true;
      if (notifyOptions?.forceResurface) {
        pendingForceResurface = true;
        pendingDismiss = false;
      }
      emitIfChanged();
      void hydrate();
    },

    applyUpdate: (): void => {
      if (disposed) return;
      if (realCoordinator) {
        realCoordinator.applyUpdate();
        return;
      }
      if (fallbackReloaded || pendingApply) return;
      if (hydrateFailed) {
        runFallbackReload();
        return;
      }
      pendingApply = true;
      emitIfChanged();
      void hydrate();
    },

    dismissPrompt: (): void => {
      if (disposed) return;
      if (realCoordinator) {
        realCoordinator.dismissPrompt();
        return;
      }
      if (!updateAvailable) return;
      pendingDismiss = true;
      emitIfChanged();
    },

    dispose: (): void => {
      if (disposed) return;
      disposed = true;
      clearPreloadActivation();
      pendingRegistration = null;
      updateAvailable = false;
      pendingApply = false;
      pendingCheckForUpdate = false;
      for (const unsub of listeners.values()) {
        unsub();
      }
      listeners.clear();
      if (realCoordinator) {
        realCoordinator.dispose();
        realCoordinator = null;
      }
    },

    hydrate,
    applyPreloadUpdate,
  };
}
