/**
 * Lightweight boot stub for the Service Worker update coordinator.
 *
 * Keeps `src/ui/swUpdate.ts` out of the initial entry chunk while buffering
 * screen phase transitions, service worker registrations, and early update
 * notifications until `swUpdate.ts` hydrates after mount.
 */

import { classifyErrorKind, reportDiagnostic } from "@/telemetry/bootBridge";
import type { AppScreen, RoundPhase } from "@/types";
import { swUpdateLoader } from "./lazyModules";
import type {
  SwUpdateCoordinator,
  SwUpdateCoordinatorOptions,
  SwUpdateListener,
  SwUpdateNotifyOptions,
  SwUpdateState,
  UpdatePromptPhase,
} from "./swUpdate";

export interface DeferredSwUpdateCoordinator extends SwUpdateCoordinator {
  hydrate: () => Promise<void>;
}

export function createDeferredSwUpdateCoordinator(
  options: SwUpdateCoordinatorOptions = {},
): DeferredSwUpdateCoordinator {
  const cachedMod = swUpdateLoader.get();
  if (cachedMod) {
    const syncCoordinator = cachedMod.createSwUpdateCoordinator(options);
    return Object.assign(syncCoordinator, {
      hydrate: async () => {},
    });
  }

  let disposed = false;
  let realCoordinator: SwUpdateCoordinator | null = null;
  let hydratePromise: Promise<void> | null = null;

  let currentScreen: AppScreen = "home";
  let currentRoundPhase: RoundPhase | null = null;
  let hasScreenPhaseUpdate = false;
  let pendingRegistration: ServiceWorkerRegistration | null | undefined;
  let hasRegistrationUpdate = false;
  let pendingNotifyOptions: SwUpdateNotifyOptions | null = null;
  let pendingDismiss = false;
  let pendingApply = false;

  const listeners = new Map<SwUpdateListener, () => void>();

  const getFallbackState = (): SwUpdateState => {
    const phase: UpdatePromptPhase =
      currentScreen === "home" || !currentRoundPhase ? "home" : currentRoundPhase;
    return {
      updateAvailable: pendingNotifyOptions !== null,
      shouldShowPrompt: false,
      phase,
      dismissed: pendingDismiss,
      applyingUpdate: false,
    };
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
          const prevState = getFallbackState();
          const coordinator = mod.createSwUpdateCoordinator(options);
          realCoordinator = coordinator;

          if (hasScreenPhaseUpdate) {
            coordinator.setScreenPhase(currentScreen, currentRoundPhase);
          }
          if (hasRegistrationUpdate) {
            coordinator.attachRegistration(pendingRegistration);
          }
          if (pendingNotifyOptions !== null) {
            coordinator.notifyUpdateAvailable(pendingNotifyOptions);
            pendingNotifyOptions = null;
          }
          if (pendingDismiss) {
            pendingDismiss = false;
            coordinator.dismissPrompt();
          }
          if (pendingApply) {
            pendingApply = false;
            coordinator.applyUpdate();
          }

          for (const listener of Array.from(listeners.keys())) {
            listeners.set(listener, coordinator.subscribe(listener));
          }

          const nextState = coordinator.getState();
          if (
            nextState.updateAvailable !== prevState.updateAvailable ||
            nextState.shouldShowPrompt !== prevState.shouldShowPrompt ||
            nextState.phase !== prevState.phase ||
            nextState.dismissed !== prevState.dismissed ||
            nextState.applyingUpdate !== prevState.applyingUpdate
          ) {
            for (const listener of Array.from(listeners.keys())) {
              listener(nextState);
            }
          }
        })
        .catch((err) => {
          reportDiagnostic("ui.sw_update", err, {
            failureStage: "chunk_load",
            errorKind: classifyErrorKind(err),
          });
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

    setScreenPhase: (screen: AppScreen, phase: RoundPhase | null): void => {
      if (disposed) return;
      currentScreen = screen;
      currentRoundPhase = phase;
      hasScreenPhaseUpdate = true;
      if (realCoordinator) {
        realCoordinator.setScreenPhase(screen, phase);
      }
    },

    notifyUpdateAvailable: (notifyOptions?: SwUpdateNotifyOptions): void => {
      if (disposed) return;
      if (realCoordinator) {
        realCoordinator.notifyUpdateAvailable(notifyOptions);
        return;
      }
      pendingNotifyOptions = notifyOptions ?? {};
      void hydrate();
    },

    applyUpdate: (): void => {
      if (disposed) return;
      if (realCoordinator) {
        realCoordinator.applyUpdate();
        return;
      }
      pendingApply = true;
      void hydrate();
    },

    dismissPrompt: (): void => {
      if (disposed) return;
      if (realCoordinator) {
        realCoordinator.dismissPrompt();
        return;
      }
      pendingDismiss = true;
    },

    dispose: (): void => {
      if (disposed) return;
      disposed = true;
      pendingRegistration = null;
      pendingNotifyOptions = null;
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
  };
}
