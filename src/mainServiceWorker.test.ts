import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetI18nForTests, setLocale } from "@/i18n";
import { type DiagnosticRecord, registerDiagnosticSink } from "@/telemetry/diagnostics";
import { swUpdateLoader } from "@/ui/loaders/componentLoaders";
import * as swUpdateMod from "@/ui/swUpdate";
import {
  canRegisterServiceWorker,
  initAppBootstrap,
  isBackgroundTelemetryPreloadError,
  PRELOAD_RELOAD_STORAGE_KEY,
  registerAppServiceWorker,
} from "./main";

vi.mock("@/i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/i18n")>();
  return {
    ...actual,
    setLocale: vi.fn(actual.setLocale),
  };
});

import {
  setupMainBootHarness,
  teardownMainBootHarness,
} from "../tests/helpers/mainBootTestHelpers";

describe("src/main.ts service worker registration & preload recovery", () => {
  let root: HTMLDivElement;
  let cleanup: (() => void) | null = null;

  beforeEach(() => {
    ({ root } = setupMainBootHarness());
  });

  afterEach(() => {
    teardownMainBootHarness(cleanup);
    cleanup = null;
  });

  it("guards service worker registration in Vitest and registers /sw.js with updateViaCache: none when enabled", async () => {
    const fakeRegistration = {} as ServiceWorkerRegistration;
    const registerSpy = vi.fn(async () => fakeRegistration);
    const originalDescriptor = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");

    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: { register: registerSpy },
    });

    try {
      // Guarded by default in Vitest
      expect(canRegisterServiceWorker()).toBe(false);
      await expect(registerAppServiceWorker()).resolves.toBeNull();
      expect(registerSpy).not.toHaveBeenCalled();

      // Registers cleanly when browser environment + allowInTest are active
      expect(canRegisterServiceWorker({ allowInTest: true })).toBe(true);
      await expect(registerAppServiceWorker({ allowInTest: true })).resolves.toBe(fakeRegistration);
      expect(registerSpy).toHaveBeenCalledWith("/sw.js", {
        scope: "/",
        updateViaCache: "none",
      });

      // Swallows registration rejections safely
      registerSpy.mockRejectedValueOnce(new Error("SecurityError"));
      await expect(registerAppServiceWorker({ allowInTest: true })).resolves.toBeNull();
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(navigator, "serviceWorker", originalDescriptor);
      } else {
        delete (navigator as { serviceWorker?: unknown }).serviceWorker;
      }
    }
  });

  it("defers production SW registration until after window.load and requestIdleCallback", async () => {
    const fakeRegistration = {} as ServiceWorkerRegistration;
    const registerSwSpy = vi.fn(async () => fakeRegistration);
    const attachRegistrationSpy = vi.fn();
    const originalReadyState = Object.getOwnPropertyDescriptor(document, "readyState");
    const originalRic = Object.getOwnPropertyDescriptor(window, "requestIdleCallback");
    const originalCancelRic = Object.getOwnPropertyDescriptor(window, "cancelIdleCallback");

    const queuedIdleCallbacks: Array<() => void> = [];
    const ricSpy = vi.fn((cb: () => void) => {
      queuedIdleCallbacks.push(cb);
      return 77;
    });
    const cancelRicSpy = vi.fn();

    Object.defineProperty(document, "readyState", {
      configurable: true,
      get: () => "interactive",
    });
    Object.defineProperty(window, "requestIdleCallback", {
      configurable: true,
      writable: true,
      value: ricSpy,
    });
    Object.defineProperty(window, "cancelIdleCallback", {
      configurable: true,
      writable: true,
      value: cancelRicSpy,
    });

    try {
      cleanup = initAppBootstrap({
        mount: vi.fn(() => () => {}),
        reload: vi.fn(),
        registerServiceWorker: registerSwSpy,
        deferServiceWorkerRegistration: true,
        swUpdate: {
          getState: () => ({
            updateAvailable: false,
            shouldShowPrompt: false,
            phase: "home",
            dismissed: false,
            applyingUpdate: false,
          }),
          subscribe: vi.fn(() => () => {}),
          attachRegistration: attachRegistrationSpy,
          checkForUpdate: vi.fn(),
          setScreenPhase: vi.fn(),
          notifyUpdateAvailable: vi.fn(),
          applyUpdate: vi.fn(),
          dismissPrompt: vi.fn(),
          dispose: vi.fn(),
        },
      });

      // Mounted synchronously, but SW registration has NOT fired before window.load
      expect(registerSwSpy).not.toHaveBeenCalled();
      expect(ricSpy).not.toHaveBeenCalled();

      // window.load triggers idle scheduling, still not registering until idle callback runs
      window.dispatchEvent(new Event("load"));
      expect(ricSpy).toHaveBeenCalledTimes(1);
      expect(registerSwSpy).not.toHaveBeenCalled();

      // Idle callback runs -> registers SW and attaches registration
      expect(queuedIdleCallbacks).toHaveLength(1);
      queuedIdleCallbacks[0]!();
      await Promise.resolve();
      await Promise.resolve();

      expect(registerSwSpy).toHaveBeenCalledTimes(1);
      expect(attachRegistrationSpy).toHaveBeenCalledWith(fakeRegistration);
    } finally {
      if (originalReadyState) {
        Object.defineProperty(document, "readyState", originalReadyState);
      } else {
        Reflect.deleteProperty(document, "readyState");
      }
      if (originalRic) {
        Object.defineProperty(window, "requestIdleCallback", originalRic);
      } else {
        Reflect.deleteProperty(window, "requestIdleCallback");
      }
      if (originalCancelRic) {
        Object.defineProperty(window, "cancelIdleCallback", originalCancelRic);
      } else {
        Reflect.deleteProperty(window, "cancelIdleCallback");
      }
    }
  });

  it("falls back to setTimeout after window.load when requestIdleCallback is unavailable and schedules immediately when document is already complete", async () => {
    vi.useFakeTimers();
    const registerSwSpy = vi.fn(async () => null);
    const originalReadyState = Object.getOwnPropertyDescriptor(document, "readyState");
    const originalRic = Object.getOwnPropertyDescriptor(window, "requestIdleCallback");
    Reflect.deleteProperty(window, "requestIdleCallback");

    Object.defineProperty(document, "readyState", {
      configurable: true,
      get: () => "complete",
    });

    try {
      cleanup = initAppBootstrap({
        mount: vi.fn(() => () => {}),
        reload: vi.fn(),
        registerServiceWorker: registerSwSpy,
        deferServiceWorkerRegistration: true,
      });

      // Even when document.readyState is already "complete", registration yields via setTimeout
      expect(registerSwSpy).not.toHaveBeenCalled();

      vi.advanceTimersByTime(250);
      await Promise.resolve();
      expect(registerSwSpy).toHaveBeenCalledTimes(1);
    } finally {
      if (originalReadyState) {
        Object.defineProperty(document, "readyState", originalReadyState);
      } else {
        Reflect.deleteProperty(document, "readyState");
      }
      if (originalRic) {
        Object.defineProperty(window, "requestIdleCallback", originalRic);
      } else {
        Reflect.deleteProperty(window, "requestIdleCallback");
      }
    }
  });

  it("cancels pending load listener and idle callback cleanly when initAppBootstrap disposes before firing", () => {
    const registerSwSpy = vi.fn(async () => null);
    const originalReadyState = Object.getOwnPropertyDescriptor(document, "readyState");
    const originalRic = Object.getOwnPropertyDescriptor(window, "requestIdleCallback");
    const originalCancelRic = Object.getOwnPropertyDescriptor(window, "cancelIdleCallback");

    const queuedIdleCallbacks: Array<() => void> = [];
    const ricSpy = vi.fn((cb: () => void) => {
      queuedIdleCallbacks.push(cb);
      return 91;
    });
    const cancelRicSpy = vi.fn();

    Object.defineProperty(document, "readyState", {
      configurable: true,
      get: () => "interactive",
    });
    Object.defineProperty(window, "requestIdleCallback", {
      configurable: true,
      writable: true,
      value: ricSpy,
    });
    Object.defineProperty(window, "cancelIdleCallback", {
      configurable: true,
      writable: true,
      value: cancelRicSpy,
    });

    try {
      // Case 1: dispose before window.load fires -> load listener removed, idle never scheduled
      const disposeBeforeLoad = initAppBootstrap({
        mount: vi.fn(() => () => {}),
        reload: vi.fn(),
        registerServiceWorker: registerSwSpy,
        deferServiceWorkerRegistration: true,
      });
      disposeBeforeLoad();
      window.dispatchEvent(new Event("load"));
      expect(ricSpy).not.toHaveBeenCalled();
      expect(registerSwSpy).not.toHaveBeenCalled();

      // Case 2: dispose after window.load fires but before idle callback runs -> cancelIdleCallback invoked
      const disposeBeforeIdle = initAppBootstrap({
        mount: vi.fn(() => () => {}),
        reload: vi.fn(),
        registerServiceWorker: registerSwSpy,
        deferServiceWorkerRegistration: true,
      });
      window.dispatchEvent(new Event("load"));
      expect(ricSpy).toHaveBeenCalledTimes(1);
      disposeBeforeIdle();
      expect(cancelRicSpy).toHaveBeenCalledWith(91);

      // Even if a stale idle callback were somehow invoked, registration stays suppressed
      queuedIdleCallbacks[0]?.();
      expect(registerSwSpy).not.toHaveBeenCalled();
    } finally {
      if (originalReadyState) {
        Object.defineProperty(document, "readyState", originalReadyState);
      } else {
        Reflect.deleteProperty(document, "readyState");
      }
      if (originalRic) {
        Object.defineProperty(window, "requestIdleCallback", originalRic);
      } else {
        Reflect.deleteProperty(window, "requestIdleCallback");
      }
      if (originalCancelRic) {
        Object.defineProperty(window, "cancelIdleCallback", originalCancelRic);
      } else {
        Reflect.deleteProperty(window, "cancelIdleCallback");
      }
    }
  });

  it("posts SKIP_WAITING to a waiting service worker on vite:preloadError and reloads once after controllerchange", async () => {
    const postMessageSpy = vi.fn();
    const controllerListeners = new Set<() => void>();
    const originalSw = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        controller: {},
        addEventListener: (event: string, fn: () => void) => {
          if (event === "controllerchange") controllerListeners.add(fn);
        },
        removeEventListener: (event: string, fn: () => void) => {
          if (event === "controllerchange") controllerListeners.delete(fn);
        },
      },
    });

    try {
      const fakeRegistration = {
        waiting: {
          state: "installed",
          postMessage: postMessageSpy,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        },
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      } as unknown as ServiceWorkerRegistration;
      const reloadSpy = vi.fn();
      let inActiveRun = true;

      cleanup = initAppBootstrap({
        mount: vi.fn(() =>
          Object.assign(() => {}, {
            hasActiveUnpersistedSession: () => inActiveRun,
          }),
        ),
        reload: reloadSpy,
        registerServiceWorker: async () => fakeRegistration,
      });

      // Wait for registerServiceWorker and post-paint hydration microtasks
      await Promise.resolve();
      await Promise.resolve();

      // Active Solo/Daily run -> must NOT post SKIP_WAITING or reload
      window.dispatchEvent(new Event("vite:preloadError", { cancelable: true }));
      expect(postMessageSpy).not.toHaveBeenCalled();
      expect(reloadSpy).not.toHaveBeenCalled();

      // Returned to Home -> posts SKIP_WAITING and waits for controllerchange before reloading
      inActiveRun = false;
      window.dispatchEvent(new Event("vite:preloadError", { cancelable: true }));
      expect(postMessageSpy).toHaveBeenCalledWith({ type: "SKIP_WAITING" });
      expect(reloadSpy).not.toHaveBeenCalled();

      for (const fn of controllerListeners) fn();
      for (const fn of controllerListeners) fn();
      expect(reloadSpy).toHaveBeenCalledTimes(1);
    } finally {
      if (originalSw) {
        Object.defineProperty(navigator, "serviceWorker", originalSw);
      } else {
        delete (navigator as { serviceWorker?: unknown }).serviceWorker;
      }
    }
  });

  it("reloads on vite:preloadError when waiting worker becomes redundant or activation timeout expires", async () => {
    vi.useFakeTimers();
    const originalSw = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        controller: {},
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });

    try {
      // 1. Waiting worker transitions to redundant
      const stateListeners = new Set<() => void>();
      const waitingWorker = {
        state: "installed" as ServiceWorkerState,
        postMessage: vi.fn(),
        addEventListener: vi.fn((event: string, fn: () => void) => {
          if (event === "statechange") stateListeners.add(fn);
        }),
        removeEventListener: vi.fn((event: string, fn: () => void) => {
          if (event === "statechange") stateListeners.delete(fn);
        }),
      };
      const reloadRedundant = vi.fn();
      cleanup = initAppBootstrap({
        mount: vi.fn(() => () => {}),
        reload: reloadRedundant,
        registerServiceWorker: async () =>
          ({
            waiting: waitingWorker,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
          }) as unknown as ServiceWorkerRegistration,
      });

      await Promise.resolve();
      await Promise.resolve();

      window.dispatchEvent(new Event("vite:preloadError", { cancelable: true }));
      expect(waitingWorker.postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" });
      expect(reloadRedundant).not.toHaveBeenCalled();

      waitingWorker.state = "redundant";
      for (const fn of stateListeners) fn();
      expect(reloadRedundant).toHaveBeenCalledTimes(1);

      cleanup();
      cleanup = null;
      window.sessionStorage.clear();

      // 2. Neither controllerchange nor redundant fires -> reloads after 5000ms timeout
      const stalledWorker = {
        state: "installed" as ServiceWorkerState,
        postMessage: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      };
      const reloadTimeout = vi.fn();
      cleanup = initAppBootstrap({
        mount: vi.fn(() => () => {}),
        reload: reloadTimeout,
        registerServiceWorker: async () =>
          ({
            waiting: stalledWorker,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
          }) as unknown as ServiceWorkerRegistration,
      });

      await Promise.resolve();
      await Promise.resolve();

      window.dispatchEvent(new Event("vite:preloadError", { cancelable: true }));
      expect(stalledWorker.postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" });
      expect(reloadTimeout).not.toHaveBeenCalled();

      vi.advanceTimersByTime(4_999);
      expect(reloadTimeout).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1);
      expect(reloadTimeout).toHaveBeenCalledTimes(1);
    } finally {
      if (originalSw) {
        Object.defineProperty(navigator, "serviceWorker", originalSw);
      } else {
        delete (navigator as { serviceWorker?: unknown }).serviceWorker;
      }
      vi.useRealTimers();
    }
  });

  it("handles unhydrated boot vite:preloadError by awaiting controllerchange without triggering swUpdate chunk load", async () => {
    swUpdateLoader.reset();
    const loadSpy = vi
      .spyOn(swUpdateLoader, "load")
      .mockImplementation(() => new Promise(() => {}));

    const controllerListeners = new Set<() => void>();
    const originalSw = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        controller: {},
        addEventListener: (event: string, fn: () => void) => {
          if (event === "controllerchange") controllerListeners.add(fn);
        },
        removeEventListener: (event: string, fn: () => void) => {
          if (event === "controllerchange") controllerListeners.delete(fn);
        },
      },
    });

    try {
      const postMessageSpy = vi.fn();
      const fakeRegistration = {
        waiting: {
          state: "installed",
          postMessage: postMessageSpy,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        },
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      } as unknown as ServiceWorkerRegistration;
      const reloadSpy = vi.fn();

      cleanup = initAppBootstrap({
        mount: vi.fn(() => () => {}),
        reload: reloadSpy,
        registerServiceWorker: async () => fakeRegistration,
      });

      await Promise.resolve();
      await Promise.resolve();

      // Clear count from post-paint hydration attempt; preloadError must not trigger another chunk import
      const callsBeforePreload = loadSpy.mock.calls.length;

      window.dispatchEvent(new Event("vite:preloadError", { cancelable: true }));
      expect(loadSpy).toHaveBeenCalledTimes(callsBeforePreload);
      expect(postMessageSpy).toHaveBeenCalledWith({ type: "SKIP_WAITING" });
      expect(reloadSpy).not.toHaveBeenCalled();

      for (const fn of controllerListeners) fn();
      for (const fn of controllerListeners) fn();
      expect(reloadSpy).toHaveBeenCalledTimes(1);
    } finally {
      swUpdateLoader.register(swUpdateMod);
      if (originalSw) {
        Object.defineProperty(navigator, "serviceWorker", originalSw);
      } else {
        delete (navigator as { serviceWorker?: unknown }).serviceWorker;
      }
    }
  });

  it("never calls reload on offline vite:preloadError and shows Hebrew connection feedback instead", () => {
    const reloadSpy = vi.fn();
    const originalOnLine = Object.getOwnPropertyDescriptor(navigator, "onLine");
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      get: () => false,
    });

    try {
      cleanup = initAppBootstrap({ reload: reloadSpy });

      const offlineHomeEvent = new Event("vite:preloadError", { cancelable: true });
      window.dispatchEvent(offlineHomeEvent);

      expect(offlineHomeEvent.defaultPrevented).toBe(true);
      expect(reloadSpy).not.toHaveBeenCalled();
      expect(window.sessionStorage.getItem(PRELOAD_RELOAD_STORAGE_KEY)).toBeNull();
      expect(root.querySelector("#toast-banner")?.textContent).toContain("אין חיבור לאינטרנט");
    } finally {
      if (originalOnLine) {
        Object.defineProperty(navigator, "onLine", originalOnLine);
      } else {
        delete (navigator as { onLine?: unknown }).onLine;
      }
    }
  });

  it("classifies background telemetry preload errors accurately", () => {
    expect(
      isBackgroundTelemetryPreloadError(
        new TypeError(
          "Failed to fetch dynamically imported module: https://namesis.app/assets/web-vitals-Bx12ab34.js",
        ),
      ),
    ).toBe(true);
    expect(
      isBackgroundTelemetryPreloadError(
        new Error(
          "Failed to fetch dynamically imported module: https://namesis.app/assets/rum-Ab12cd34.js",
        ),
      ),
    ).toBe(true);
    expect(
      isBackgroundTelemetryPreloadError(
        "Unable to preload CSS for /assets/diagnostics-99aa88bb.css",
      ),
    ).toBe(true);
    expect(
      isBackgroundTelemetryPreloadError({
        message: "Importing a module script failed.",
        stack: "at https://namesis.app/assets/errorReporter-1234abcd.js:1:1",
      }),
    ).toBe(true);

    expect(
      isBackgroundTelemetryPreloadError(
        new TypeError(
          "Failed to fetch dynamically imported module: https://namesis.app/assets/names-db-us-abc123.js",
        ),
      ),
    ).toBe(false);
    expect(
      isBackgroundTelemetryPreloadError(
        new TypeError(
          "Failed to fetch dynamically imported module: https://namesis.app/assets/hostTransport-abc123.js",
        ),
      ),
    ).toBe(false);
    expect(
      isBackgroundTelemetryPreloadError(
        new TypeError(
          "Failed to fetch dynamically imported module: https://namesis.app/assets/forum-abc123.js",
        ),
      ),
    ).toBe(false);
    expect(isBackgroundTelemetryPreloadError(undefined)).toBe(false);
  });

  it("ignores non-critical background telemetry vite:preloadError while offline without toast or client error report", () => {
    const reloadSpy = vi.fn();
    const originalOnLine = Object.getOwnPropertyDescriptor(navigator, "onLine");
    const originalSendBeacon = Object.getOwnPropertyDescriptor(navigator, "sendBeacon");
    const sendBeaconSpy = vi.fn(() => true);
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      get: () => false,
    });
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: sendBeaconSpy,
    });

    try {
      cleanup = initAppBootstrap({ reload: reloadSpy });

      // Background telemetry chunk failure while offline -> prevented, no reload, no toast, no beacon
      const telemetryEvent = new Event("vite:preloadError", { cancelable: true }) as Event & {
        payload?: unknown;
      };
      telemetryEvent.payload = new TypeError(
        "Failed to fetch dynamically imported module: https://namesis.app/assets/web-vitals-abc123.js",
      );
      window.dispatchEvent(telemetryEvent);

      expect(telemetryEvent.defaultPrevented).toBe(true);
      expect(reloadSpy).not.toHaveBeenCalled();
      expect(sendBeaconSpy).not.toHaveBeenCalled();
      const toastBanner = root.querySelector<HTMLElement>("#toast-banner");
      expect(toastBanner?.classList.contains("opacity-100")).toBeFalsy();
      expect(toastBanner?.textContent ?? "").not.toContain("אין חיבור לאינטרנט");

      // User-initiated uncached chunk failure while offline still shows offline feedback without reload
      const userChunkEvent = new Event("vite:preloadError", { cancelable: true }) as Event & {
        payload?: unknown;
      };
      userChunkEvent.payload = new TypeError(
        "Failed to fetch dynamically imported module: https://namesis.app/assets/names-db-us-abc123.js",
      );
      window.dispatchEvent(userChunkEvent);

      expect(userChunkEvent.defaultPrevented).toBe(true);
      expect(reloadSpy).not.toHaveBeenCalled();
      expect(root.querySelector("#toast-banner")?.textContent).toContain("אין חיבור לאינטרנט");
    } finally {
      if (originalOnLine) {
        Object.defineProperty(navigator, "onLine", originalOnLine);
      } else {
        delete (navigator as { onLine?: unknown }).onLine;
      }
      if (originalSendBeacon) {
        Object.defineProperty(navigator, "sendBeacon", originalSendBeacon);
      } else {
        delete (navigator as { sendBeacon?: unknown }).sendBeacon;
      }
    }
  });

  it("routes online vite:preloadError during an active room to the update toast instead of forcing an abrupt reload", () => {
    const reloadSpy = vi.fn();
    cleanup = initAppBootstrap({ reload: reloadSpy });

    // Enter Solo Lobby (active room session)
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();
    expect(root.querySelector("#lobby-start-bar")).not.toBeNull();

    const preloadEvent = new Event("vite:preloadError", { cancelable: true });
    window.dispatchEvent(preloadEvent);

    expect(preloadEvent.defaultPrevented).toBe(true);
    expect(reloadSpy).not.toHaveBeenCalled();

    const toastBanner = root.querySelector<HTMLElement>("#toast-banner")!;
    expect(toastBanner.classList.contains("opacity-100")).toBe(true);
    expect(toastBanner.dataset.toastTag).toBe("sw-update");
    expect(toastBanner.textContent).toContain("גרסה חדשה של Namesis זמינה");

    // Clicking update button without a waiting SW reloads directly without gating on sessionStorage
    toastBanner.querySelector<HTMLButtonElement>('[data-toast-action="true"]')?.click();
    expect(reloadSpy).toHaveBeenCalledTimes(1);
  });

  it("reloads on explicit Update toast click after active-room vite:preloadError even when sessionStorage is blocked", () => {
    const reloadSpy = vi.fn();
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("Storage disabled", "SecurityError");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Storage disabled", "SecurityError");
    });
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new DOMException("Storage disabled", "SecurityError");
    });

    cleanup = initAppBootstrap({ reload: reloadSpy });

    // Automatic preload error outside active rooms stays suppressed when sessionStorage is blocked
    const homePreloadEvent = new Event("vite:preloadError", { cancelable: true });
    window.dispatchEvent(homePreloadEvent);
    expect(reloadSpy).not.toHaveBeenCalled();

    // Enter Solo Lobby (active room session) and trigger preload error -> shows sw-update toast
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();
    const roomPreloadEvent = new Event("vite:preloadError", { cancelable: true });
    window.dispatchEvent(roomPreloadEvent);
    expect(roomPreloadEvent.defaultPrevented).toBe(true);
    expect(reloadSpy).not.toHaveBeenCalled();

    const toastBanner = root.querySelector<HTMLElement>("#toast-banner")!;
    expect(toastBanner.classList.contains("opacity-100")).toBe(true);
    expect(toastBanner.dataset.toastTag).toBe("sw-update");

    // Explicit user click on Update must reload reliably even though sessionStorage throws
    toastBanner.querySelector<HTMLButtonElement>('[data-toast-action="true"]')?.click();
    expect(reloadSpy).toHaveBeenCalledTimes(1);
  });

  it("shows the sw-update toast with a working Update button when vite:preloadError fires on Home during cooldown", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const reloadSpy = vi.fn();

    window.sessionStorage.setItem(PRELOAD_RELOAD_STORAGE_KEY, String(Date.now() - 2000));
    cleanup = initAppBootstrap({ reload: reloadSpy });

    const preloadEvent = new Event("vite:preloadError", { cancelable: true });
    window.dispatchEvent(preloadEvent);

    expect(preloadEvent.defaultPrevented).toBe(true);
    expect(reloadSpy).not.toHaveBeenCalled();

    const toastBanner = root.querySelector<HTMLElement>("#toast-banner")!;
    expect(toastBanner.classList.contains("opacity-100")).toBe(true);
    expect(toastBanner.dataset.toastTag).toBe("sw-update");

    toastBanner.querySelector<HTMLButtonElement>('[data-toast-action="true"]')?.click();
    expect(reloadSpy).toHaveBeenCalledTimes(1);
  });

  it("shows the sw-update toast with a working Update button when vite:preloadError fires on Home with blocked sessionStorage", () => {
    const reloadSpy = vi.fn();
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("Storage disabled", "SecurityError");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Storage disabled", "SecurityError");
    });
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new DOMException("Storage disabled", "SecurityError");
    });

    cleanup = initAppBootstrap({ reload: reloadSpy });

    const preloadEvent = new Event("vite:preloadError", { cancelable: true });
    window.dispatchEvent(preloadEvent);

    expect(preloadEvent.defaultPrevented).toBe(true);
    expect(reloadSpy).not.toHaveBeenCalled();

    const toastBanner = root.querySelector<HTMLElement>("#toast-banner")!;
    expect(toastBanner.classList.contains("opacity-100")).toBe(true);
    expect(toastBanner.dataset.toastTag).toBe("sw-update");

    toastBanner.querySelector<HTMLButtonElement>('[data-toast-action="true"]')?.click();
    expect(reloadSpy).toHaveBeenCalledTimes(1);
  });

  it("renders the startup recovery card when vite:preloadError fires before mount during cooldown", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const reloadSpy = vi.fn();

    try {
      resetI18nForTests();
      window.localStorage.setItem("namesis_ui_lang_v1", "en");
      window.sessionStorage.setItem(PRELOAD_RELOAD_STORAGE_KEY, String(Date.now() - 1000));
      // Hold initial English locale load pending so the app is not yet mounted
      vi.mocked(setLocale).mockImplementationOnce(() => new Promise(() => {}));

      cleanup = initAppBootstrap({ reload: reloadSpy });

      const preloadEvent = new Event("vite:preloadError", { cancelable: true });
      window.dispatchEvent(preloadEvent);

      expect(preloadEvent.defaultPrevented).toBe(true);
      expect(reloadSpy).not.toHaveBeenCalled();
      expect(document.getElementById("namesis-startup-recovery")).not.toBeNull();

      document.getElementById("namesis-recovery-reload-btn")?.click();
      expect(reloadSpy).toHaveBeenCalledTimes(1);
    } finally {
      resetI18nForTests();
    }
  });

  it("reports app.sw_register diagnostic when boot-time registerServiceWorker rejects", async () => {
    const records: DiagnosticRecord[] = [];
    const unsubscribe = registerDiagnosticSink((record) => {
      records.push(record);
    });

    try {
      cleanup = initAppBootstrap({
        mount: vi.fn(() => () => {}),
        reload: vi.fn(),
        registerServiceWorker: () => Promise.reject(new TypeError("Failed to fetch sw.js")),
      });

      await Promise.resolve();
      await Promise.resolve();

      expect(records).toContainEqual(
        expect.objectContaining({
          scope: "app.sw_register",
          metadata: expect.objectContaining({
            failureStage: "sw_register",
            errorKind: "network",
          }),
        }),
      );
    } finally {
      unsubscribe();
    }
  });

  it("reports i18n.locale_load diagnostic and falls back to Hebrew when initial English locale load rejects", async () => {
    const records: DiagnosticRecord[] = [];
    const unsubscribe = registerDiagnosticSink((record) => {
      records.push(record);
    });
    const mountSpy = vi.fn(() => () => {});

    try {
      resetI18nForTests();
      window.localStorage.setItem("namesis_ui_lang_v1", "en");
      vi.mocked(setLocale).mockRejectedValueOnce(new TypeError("Failed to fetch en chunk"));

      cleanup = initAppBootstrap({
        mount: mountSpy,
        reload: vi.fn(),
        registerServiceWorker: async () => null,
      });

      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }

      expect(records).toContainEqual(
        expect.objectContaining({
          scope: "i18n.locale_load",
          metadata: expect.objectContaining({
            failureStage: "boot_locale_load",
            errorKind: "network",
          }),
        }),
      );
      expect(document.documentElement.lang).toBe("he");
      expect(document.documentElement.dir).toBe("rtl");
      expect(mountSpy).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
      resetI18nForTests();
    }
  });

  it("surfaces waiting service worker update toast via initAppBootstrap and reloads once on controllerchange", async () => {
    const postMessageSpy = vi.fn();
    const controllerListeners = new Set<() => void>();
    const originalSw = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        controller: {},
        addEventListener: (event: string, fn: () => void) => {
          if (event === "controllerchange") controllerListeners.add(fn);
        },
        removeEventListener: (event: string, fn: () => void) => {
          if (event === "controllerchange") controllerListeners.delete(fn);
        },
      },
    });

    try {
      const fakeRegistration = {
        waiting: { postMessage: postMessageSpy },
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      } as unknown as ServiceWorkerRegistration;
      const reloadSpy = vi.fn();

      cleanup = initAppBootstrap({
        reload: reloadSpy,
        registerServiceWorker: async () => fakeRegistration,
      });

      await Promise.resolve();
      await Promise.resolve();

      const toastBanner = root.querySelector<HTMLElement>("#toast-banner")!;
      expect(toastBanner.classList.contains("opacity-100")).toBe(true);
      expect(toastBanner.dataset.toastTag).toBe("sw-update");

      toastBanner.querySelector<HTMLButtonElement>('[data-toast-action="true"]')?.click();
      expect(postMessageSpy).toHaveBeenCalledWith({ type: "SKIP_WAITING" });
      expect(reloadSpy).not.toHaveBeenCalled();

      for (const fn of controllerListeners) fn();
      for (const fn of controllerListeners) fn();
      expect(reloadSpy).toHaveBeenCalledTimes(1);
    } finally {
      if (originalSw) {
        Object.defineProperty(navigator, "serviceWorker", originalSw);
      } else {
        delete (navigator as { serviceWorker?: unknown }).serviceWorker;
      }
    }
  });
});
