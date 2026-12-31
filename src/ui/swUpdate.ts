/**
 * Game-phase-aware Service Worker update coordinator for Namesis.
 *
 * Responsibilities:
 * - Watches a `ServiceWorkerRegistration` for an existing `waiting` worker and
 *   for `updatefound` -> `installed` transitions when an active controller
 *   already exists (ignoring first-time installs).
 * - Gracefully no-ops when `navigator.serviceWorker` is unsupported or
 *   unregistered.
 * - Guards `controllerchange` with a single-fire flag so activating a waiting
 *   worker reloads the page at most once.
 * - Tracks safe (`home`, `lobby`, `results`, `podium`) vs. active gameplay
 *   (`countdown`, `input`, `finalizing`) phases so players never lose active
 *   rounds to an update prompt or automatic reload.
 * - Supports user-initiated `SKIP_WAITING` activation (with a fallback
 *   cooldown-guarded reload when no waiting worker is present) and dismiss +
 *   background retention that re-surfaces on `podium` or `home`.
 */

import { classifyErrorKind, reportDiagnostic } from "@/telemetry/diagnostics";
import type { AppScreen, RoundPhase } from "@/types";

export type UpdatePromptPhase = "home" | RoundPhase;

export interface SwUpdateState {
  readonly updateAvailable: boolean;
  readonly shouldShowPrompt: boolean;
  readonly phase: UpdatePromptPhase;
  readonly dismissed: boolean;
  readonly applyingUpdate: boolean;
}

export type SwUpdateListener = (state: SwUpdateState) => void;

export interface SwUpdateNotifyOptions {
  readonly forceResurface?: boolean;
}

export interface SwUpdateCoordinatorOptions {
  serviceWorker?: ServiceWorkerContainer | null;
  reload?: () => void;
  /**
   * Optional cooldown-guarded fallback reload used when `applyUpdate()` is
   * invoked without a waiting service worker (e.g. after a `vite:preloadError`
   * during an active room). Should return `true` if a reload was triggered, or
   * `false` if suppressed by cooldown.
   */
  fallbackReload?: () => boolean;
  /**
   * Maximum time in milliseconds to wait for `controllerchange` after posting
   * `SKIP_WAITING` before falling back to a direct reload. Defaults to 5000ms.
   */
  activationTimeoutMs?: number;
  /**
   * Minimum time in milliseconds between consecutive `registration.update()`
   * checks. Defaults to 15 minutes.
   */
  updateCheckCooldownMs?: number;
}

const DEFAULT_ACTIVATION_TIMEOUT_MS = 5_000;
export const DEFAULT_UPDATE_CHECK_COOLDOWN_MS = 15 * 60 * 1_000;

export interface SwUpdateCoordinator {
  getState: () => SwUpdateState;
  subscribe: (listener: SwUpdateListener) => () => void;
  attachRegistration: (registration: ServiceWorkerRegistration | null | undefined) => void;
  checkForUpdate: () => void;
  setScreenPhase: (screen: AppScreen, phase: RoundPhase | null) => void;
  notifyUpdateAvailable: (options?: SwUpdateNotifyOptions) => void;
  applyUpdate: () => void;
  dismissPrompt: () => void;
  dispose: () => void;
}

export function isSafeUpdatePhase(phase: UpdatePromptPhase): boolean {
  return phase === "home" || phase === "lobby" || phase === "results" || phase === "podium";
}

export function isResurfaceUpdatePhase(phase: UpdatePromptPhase): boolean {
  return phase === "home" || phase === "podium";
}

function getDefaultServiceWorkerContainer(): ServiceWorkerContainer | null {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
    return null;
  }
  return navigator.serviceWorker ?? null;
}

function defaultReload(): void {
  if (typeof window !== "undefined") {
    window.location.reload();
  }
}

export function createSwUpdateCoordinator(
  options: SwUpdateCoordinatorOptions = {},
): SwUpdateCoordinator {
  const swContainer =
    options.serviceWorker === undefined
      ? getDefaultServiceWorkerContainer()
      : options.serviceWorker;
  const reload = options.reload ?? defaultReload;
  const fallbackReload = options.fallbackReload;
  const activationTimeoutMs = Math.max(
    0,
    options.activationTimeoutMs ?? DEFAULT_ACTIVATION_TIMEOUT_MS,
  );
  const updateCheckCooldownMs = Math.max(
    0,
    options.updateCheckCooldownMs ?? DEFAULT_UPDATE_CHECK_COOLDOWN_MS,
  );

  let updateAvailable = false;
  let currentPhase: UpdatePromptPhase = "home";
  let dismissed = false;
  let applyingUpdate = false;
  let awaitingControllerChange = false;
  let hasReloaded = false;
  let disposed = false;
  let updateCheckInFlight = false;
  let lastUpdateCheckAt: number | null = null;
  let updateCheckSeq = 0;

  let attachedRegistration: ServiceWorkerRegistration | null = null;
  let trackedInstallingWorker: ServiceWorker | null = null;
  let trackedWaitingWorker: ServiceWorker | null = null;
  let activationTimeoutHandle: ReturnType<typeof setTimeout> | null = null;

  const listeners = new Set<SwUpdateListener>();

  const computeState = (): SwUpdateState => ({
    updateAvailable,
    shouldShowPrompt: updateAvailable && !dismissed && isSafeUpdatePhase(currentPhase),
    phase: currentPhase,
    dismissed,
    applyingUpdate,
  });

  let currentState = computeState();

  const emitIfChanged = (): void => {
    if (disposed) return;
    const next = computeState();
    const changed =
      next.updateAvailable !== currentState.updateAvailable ||
      next.shouldShowPrompt !== currentState.shouldShowPrompt ||
      next.phase !== currentState.phase ||
      next.dismissed !== currentState.dismissed ||
      next.applyingUpdate !== currentState.applyingUpdate;
    currentState = next;
    if (!changed) return;
    for (const listener of Array.from(listeners)) {
      listener(currentState);
    }
  };

  const clearActivationFallback = (): void => {
    if (activationTimeoutHandle !== null) {
      clearTimeout(activationTimeoutHandle);
      activationTimeoutHandle = null;
    }
    if (trackedWaitingWorker && typeof trackedWaitingWorker.removeEventListener === "function") {
      trackedWaitingWorker.removeEventListener("statechange", handleWaitingStateChange);
    }
    trackedWaitingWorker = null;
  };

  const handleActivationFallback = (): void => {
    if (disposed || hasReloaded || !awaitingControllerChange) {
      return;
    }
    clearActivationFallback();
    awaitingControllerChange = false;
    triggerFallbackReload();
  };

  const handleWaitingStateChange = (): void => {
    if (disposed || !trackedWaitingWorker) return;
    if (trackedWaitingWorker.state === "redundant") {
      handleActivationFallback();
    }
  };

  const handleControllerChange = (): void => {
    if (disposed || hasReloaded || !awaitingControllerChange) {
      return;
    }
    clearActivationFallback();
    hasReloaded = true;
    awaitingControllerChange = false;
    reload();
  };

  if (swContainer && typeof swContainer.addEventListener === "function") {
    swContainer.addEventListener("controllerchange", handleControllerChange);
  }

  const detachInstallingWorker = (): void => {
    if (
      trackedInstallingWorker &&
      typeof trackedInstallingWorker.removeEventListener === "function"
    ) {
      trackedInstallingWorker.removeEventListener("statechange", handleInstallingStateChange);
    }
    trackedInstallingWorker = null;
  };

  const handleInstallingStateChange = (): void => {
    if (disposed || !trackedInstallingWorker) return;
    if (trackedInstallingWorker.state === "installed") {
      const hasExistingController = Boolean(swContainer?.controller);
      detachInstallingWorker();
      if (hasExistingController) {
        updateAvailable = true;
        emitIfChanged();
      }
    } else if (trackedInstallingWorker.state === "redundant") {
      detachInstallingWorker();
    }
  };

  const watchInstallingWorker = (worker: ServiceWorker | null | undefined): void => {
    detachInstallingWorker();
    if (!worker || disposed) return;
    if (worker.state === "installed") {
      if (swContainer?.controller) {
        updateAvailable = true;
        emitIfChanged();
      }
      return;
    }
    if (typeof worker.addEventListener === "function") {
      trackedInstallingWorker = worker;
      worker.addEventListener("statechange", handleInstallingStateChange);
    }
  };

  const handleUpdateFound = (): void => {
    if (disposed || !attachedRegistration) return;
    watchInstallingWorker(attachedRegistration.installing);
  };

  const detachRegistration = (): void => {
    detachInstallingWorker();
    clearActivationFallback();
    updateCheckSeq += 1;
    updateCheckInFlight = false;
    if (attachedRegistration && typeof attachedRegistration.removeEventListener === "function") {
      attachedRegistration.removeEventListener("updatefound", handleUpdateFound);
    }
    attachedRegistration = null;
  };

  const attachRegistration = (registration: ServiceWorkerRegistration | null | undefined): void => {
    if (disposed) return;
    if (registration === attachedRegistration) return;
    detachRegistration();
    if (!registration) return;

    attachedRegistration = registration;

    if (registration.waiting) {
      updateAvailable = true;
      emitIfChanged();
    }

    if (registration.installing) {
      watchInstallingWorker(registration.installing);
    }

    if (typeof registration.addEventListener === "function") {
      registration.addEventListener("updatefound", handleUpdateFound);
    }
  };

  const checkForUpdate = (): void => {
    if (disposed) return;
    const registration = attachedRegistration;
    if (!registration || typeof registration.update !== "function") return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    if (updateAvailable || applyingUpdate || hasReloaded || registration.waiting) return;
    if (updateCheckInFlight) return;

    const now = Date.now();
    if (
      lastUpdateCheckAt !== null &&
      now - lastUpdateCheckAt >= 0 &&
      now - lastUpdateCheckAt < updateCheckCooldownMs
    ) {
      return;
    }

    updateCheckInFlight = true;
    lastUpdateCheckAt = now;
    const checkSeq = ++updateCheckSeq;

    try {
      void Promise.resolve(registration.update())
        .catch((err) => {
          reportDiagnostic("ui.sw_update", err, {
            failureStage: "update_check",
            errorKind: classifyErrorKind(err),
          });
        })
        .finally(() => {
          if (checkSeq === updateCheckSeq) {
            updateCheckInFlight = false;
          }
        });
    } catch (err) {
      if (checkSeq === updateCheckSeq) {
        updateCheckInFlight = false;
      }
      reportDiagnostic("ui.sw_update", err, {
        failureStage: "update_check",
        errorKind: classifyErrorKind(err),
      });
    }
  };

  const setScreenPhase = (screen: AppScreen, phase: RoundPhase | null): void => {
    if (disposed) return;
    const nextPhase: UpdatePromptPhase = screen === "home" || !phase ? "home" : phase;
    if (nextPhase === currentPhase) {
      return;
    }
    currentPhase = nextPhase;
    if (updateAvailable && dismissed && isResurfaceUpdatePhase(nextPhase)) {
      dismissed = false;
    }
    emitIfChanged();
  };

  const notifyUpdateAvailable = (notifyOptions?: SwUpdateNotifyOptions): void => {
    if (disposed) return;
    updateAvailable = true;
    if (notifyOptions?.forceResurface) {
      dismissed = false;
    }
    emitIfChanged();
  };

  const triggerFallbackReload = (): void => {
    if (disposed || hasReloaded) return;
    if (fallbackReload) {
      const triggered = fallbackReload();
      if (triggered) {
        hasReloaded = true;
        applyingUpdate = true;
        emitIfChanged();
      } else if (applyingUpdate) {
        applyingUpdate = false;
        emitIfChanged();
      }
      return;
    }
    hasReloaded = true;
    applyingUpdate = true;
    emitIfChanged();
    reload();
  };

  const applyUpdate = (): void => {
    if (disposed || hasReloaded || applyingUpdate) return;
    const waiting = attachedRegistration?.waiting ?? null;
    if (waiting && waiting.state !== "redundant" && typeof waiting.postMessage === "function") {
      applyingUpdate = true;
      awaitingControllerChange = true;
      emitIfChanged();
      clearActivationFallback();
      if (typeof waiting.addEventListener === "function") {
        trackedWaitingWorker = waiting;
        waiting.addEventListener("statechange", handleWaitingStateChange);
      }
      activationTimeoutHandle = setTimeout(() => {
        activationTimeoutHandle = null;
        handleActivationFallback();
      }, activationTimeoutMs);
      try {
        waiting.postMessage({ type: "SKIP_WAITING" });
        return;
      } catch (err) {
        clearActivationFallback();
        reportDiagnostic("ui.sw_update", err, {
          failureStage: "skip_waiting",
          errorKind: classifyErrorKind(err),
        });
        awaitingControllerChange = false;
        applyingUpdate = false;
      }
    }
    triggerFallbackReload();
  };

  const dismissPrompt = (): void => {
    if (disposed || !updateAvailable) return;
    dismissed = true;
    emitIfChanged();
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    detachRegistration();
    if (swContainer && typeof swContainer.removeEventListener === "function") {
      swContainer.removeEventListener("controllerchange", handleControllerChange);
    }
    listeners.clear();
  };

  return {
    getState: () => currentState,
    subscribe: (listener: SwUpdateListener): (() => void) => {
      if (disposed) return () => {};
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    attachRegistration,
    checkForUpdate,
    setScreenPhase,
    notifyUpdateAvailable,
    applyUpdate,
    dismissPrompt,
    dispose,
  };
}
