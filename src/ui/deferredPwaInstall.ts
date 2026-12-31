/**
 * Lightweight boot stub for the PWA install controller.
 *
 * Captures early `beforeinstallprompt` and `appinstalled` events synchronously
 * during startup without pulling `src/ui/pwaInstall.ts` into the initial entry
 * chunk, then replays any captured event when `pwaInstall.ts` hydrates after
 * first paint.
 */

import { classifyErrorKind, reportDiagnostic } from "@/telemetry/bootBridge";
import { pwaInstallLoader } from "./loaders/componentLoaders";
import type {
  BeforeInstallPromptEvent,
  PwaInstallController,
  PwaInstallControllerOptions,
  PwaInstalledListener,
  PwaInstallMode,
  PwaInstallPromptOutcome,
  PwaInstallState,
  PwaInstallStateListener,
  PwaInstallWindowLike,
} from "./pwaInstall";

interface DeferredPwaInstallController extends PwaInstallController {
  hydrate: () => Promise<void>;
}

export function isIosInstallMode(mode: PwaInstallMode): boolean {
  return mode === "ios-safari" || mode === "ios-browser";
}

const DEFAULT_PWA_INSTALL_STATE: PwaInstallState = Object.freeze({
  isStandalone: false,
  isInstalled: false,
  mode: "none",
  iosBrowser: null,
  canInstallOnHome: false,
  canShowPodiumPrompt: false,
  isPrompting: false,
});

function isBeforeInstallPromptEvent(event: Event): event is BeforeInstallPromptEvent {
  const candidate = event as Partial<BeforeInstallPromptEvent>;
  return typeof candidate.prompt === "function";
}

function getDefaultWindow(): PwaInstallWindowLike | null {
  return typeof window !== "undefined" ? window : null;
}

function statesDiffer(a: PwaInstallState, b: PwaInstallState): boolean {
  return (
    a.isStandalone !== b.isStandalone ||
    a.isInstalled !== b.isInstalled ||
    a.mode !== b.mode ||
    a.iosBrowser !== b.iosBrowser ||
    a.canInstallOnHome !== b.canInstallOnHome ||
    a.canShowPodiumPrompt !== b.canShowPodiumPrompt ||
    a.isPrompting !== b.isPrompting
  );
}

export function createDeferredPwaInstallController(
  options: PwaInstallControllerOptions = {},
): DeferredPwaInstallController {
  const cachedMod = pwaInstallLoader.get();
  if (cachedMod) {
    const syncController = cachedMod.createPwaInstallController(options);
    return Object.assign(syncController, {
      hydrate: async () => {},
    });
  }

  const win = options.win === undefined ? getDefaultWindow() : options.win;

  let disposed = false;
  let earlyPromptEvent: BeforeInstallPromptEvent | null = options.initialDeferredPrompt ?? null;
  let earlyInstalled = Boolean(options.initialInstalled);
  let pendingDismiss = false;
  let realController: PwaInstallController | null = null;
  let hydratePromise: Promise<void> | null = null;
  let hydrateFailed = false;

  const stateListeners = new Map<PwaInstallStateListener, () => void>();
  const installedListeners = new Map<PwaInstalledListener, () => void>();

  const getFallbackState = (): PwaInstallState =>
    earlyInstalled
      ? {
          ...DEFAULT_PWA_INSTALL_STATE,
          isInstalled: true,
        }
      : DEFAULT_PWA_INSTALL_STATE;

  const onEarlyBeforeInstallPrompt = (event: Event): void => {
    if (disposed || realController || earlyInstalled) return;
    if (!isBeforeInstallPromptEvent(event)) return;
    event.preventDefault();
    earlyPromptEvent = event;
    if (hydrateFailed) {
      void hydrate();
    }
  };

  const onEarlyAppInstalled = (): void => {
    if (disposed || realController) return;
    earlyPromptEvent = null;
    earlyInstalled = true;
    const nextState = getFallbackState();
    for (const listener of Array.from(stateListeners.keys())) {
      listener(nextState);
    }
    for (const listener of Array.from(installedListeners.keys())) {
      listener();
    }
  };

  const detachEarlyListeners = (): void => {
    if (!win) return;
    win.removeEventListener("beforeinstallprompt", onEarlyBeforeInstallPrompt);
    win.removeEventListener("appinstalled", onEarlyAppInstalled);
  };

  if (win) {
    win.addEventListener("beforeinstallprompt", onEarlyBeforeInstallPrompt);
    win.addEventListener("appinstalled", onEarlyAppInstalled);
  }

  const hydrate = (): Promise<void> => {
    if (disposed || realController) {
      return Promise.resolve();
    }
    if (!hydratePromise) {
      hydratePromise = pwaInstallLoader
        .load()
        .then((mod) => {
          if (disposed || realController) return;
          hydrateFailed = false;
          const prevState = getFallbackState();
          const capturedPrompt = earlyPromptEvent;
          const capturedInstalled = earlyInstalled;
          earlyPromptEvent = null;
          detachEarlyListeners();

          const controller = mod.createPwaInstallController({
            ...options,
            initialDeferredPrompt: capturedPrompt,
            initialInstalled: capturedInstalled,
          });
          realController = controller;

          if (pendingDismiss) {
            pendingDismiss = false;
            controller.dismissPodiumPrompt();
          }

          for (const listener of Array.from(stateListeners.keys())) {
            stateListeners.set(listener, controller.subscribe(listener));
          }
          for (const listener of Array.from(installedListeners.keys())) {
            installedListeners.set(listener, controller.onInstalled(listener));
          }

          const nextState = controller.getState();
          if (statesDiffer(prevState, nextState)) {
            for (const listener of Array.from(stateListeners.keys())) {
              listener(nextState);
            }
          }
        })
        .catch((err) => {
          hydrateFailed = true;
          reportDiagnostic("ui.pwa_install", err, {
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
    getState: (): PwaInstallState =>
      realController ? realController.getState() : getFallbackState(),

    subscribe: (listener: PwaInstallStateListener): (() => void) => {
      if (disposed) return () => {};
      if (realController) {
        return realController.subscribe(listener);
      }
      stateListeners.set(listener, () => {});
      return () => {
        const unsub = stateListeners.get(listener);
        stateListeners.delete(listener);
        unsub?.();
      };
    },

    onInstalled: (listener: PwaInstalledListener): (() => void) => {
      if (disposed) return () => {};
      if (realController) {
        return realController.onInstalled(listener);
      }
      installedListeners.set(listener, () => {});
      return () => {
        const unsub = installedListeners.get(listener);
        installedListeners.delete(listener);
        unsub?.();
      };
    },

    triggerNativeInstall: async (): Promise<PwaInstallPromptOutcome> => {
      if (disposed) return "unavailable";
      if (!realController) {
        await hydrate();
      }
      if (disposed || !realController) return "unavailable";
      return realController.triggerNativeInstall();
    },

    dismissPodiumPrompt: (): void => {
      if (disposed) return;
      if (realController) {
        realController.dismissPodiumPrompt();
        return;
      }
      pendingDismiss = true;
      void hydrate();
    },

    dispose: (): void => {
      if (disposed) return;
      disposed = true;
      earlyPromptEvent = null;
      detachEarlyListeners();
      for (const unsub of stateListeners.values()) {
        unsub();
      }
      stateListeners.clear();
      for (const unsub of installedListeners.values()) {
        unsub();
      }
      installedListeners.clear();
      if (realController) {
        realController.dispose();
        realController = null;
      }
    },

    hydrate,
  };
}
