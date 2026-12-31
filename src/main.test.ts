import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { resetI18nForTests, setLocale } from "@/i18n";
import {
  __resetTelemetryBridgeForTests,
  attachDiagnosticsModule,
  attachErrorReporterModule,
  reportDiagnostic as reportBootDiagnostic,
} from "@/telemetry/bootBridge";
import {
  __resetDiagnosticsForTests,
  type DiagnosticRecord,
  initDiagnosticTelemetry,
  registerDiagnosticSink,
  reportDiagnostic,
} from "@/telemetry/diagnostics";
import {
  __resetErrorReporterForTests,
  reportClientError as reportClientErrorDirect,
} from "@/telemetry/errorReporter";
import { swUpdateLoader } from "@/ui/loaders/componentLoaders";
import * as swUpdateMod from "@/ui/swUpdate";
import {
  canRegisterServiceWorker,
  initAppBootstrap,
  isBackgroundTelemetryPreloadError,
  isBenignRuntimeError,
  type NamesisBootController,
  PRELOAD_RELOAD_COOLDOWN_MS,
  PRELOAD_RELOAD_STORAGE_KEY,
  registerAppServiceWorker,
  renderStartupRecoveryCard,
  resolveRecoveryLocale,
  showRuntimeRecoveryBanner,
} from "./main";

vi.mock("@/i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/i18n")>();
  return {
    ...actual,
    setLocale: vi.fn(actual.setLocale),
  };
});

describe("src/main.ts startup & runtime error recovery", () => {
  let root: HTMLDivElement;
  let cleanup: (() => void) | null = null;
  let markMountedSpy: Mock<() => void>;
  let showFailureSpy: Mock<() => void>;

  beforeEach(() => {
    __resetErrorReporterForTests();
    window.localStorage.clear();
    window.sessionStorage.clear();
    document.documentElement.lang = "";
    document.documentElement.dir = "";
    delete window.__NAMESIS_LOCALE__;
    document.body.innerHTML = "";
    root = document.createElement("div");
    root.id = "app";
    root.innerHTML = '<div id="namesis-boot-shell">טוען את המשחק...</div>';
    document.body.appendChild(root);

    markMountedSpy = vi.fn<() => void>();
    showFailureSpy = vi.fn<() => void>();
    const bootController: NamesisBootController = {
      mounted: false,
      timerId: 123,
      markMounted: markMountedSpy,
      showFailure: showFailureSpy,
    };
    window.__NAMESIS_BOOT__ = bootController;
  });

  afterEach(() => {
    cleanup?.();
    cleanup = null;
    __resetErrorReporterForTests();
    vi.useRealTimers();
    vi.restoreAllMocks();
    window.localStorage.clear();
    window.sessionStorage.clear();
    document.documentElement.lang = "";
    document.documentElement.dir = "";
    delete window.__NAMESIS_LOCALE__;
    document.body.innerHTML = "";
    delete window.__NAMESIS_BOOT__;
  });

  it("mounts the app and clears the boot watchdog on healthy startup", () => {
    const unmountSpy = vi.fn();
    const mountSpy = vi.fn((container: HTMLElement) => {
      container.replaceChildren();
      const home = document.createElement("div");
      home.id = "home-mounted";
      container.appendChild(home);
      return unmountSpy;
    });

    cleanup = initAppBootstrap({ mount: mountSpy, reload: vi.fn() });

    expect(mountSpy).toHaveBeenCalledTimes(1);
    expect(mountSpy).toHaveBeenCalledWith(root);
    expect(markMountedSpy).toHaveBeenCalledTimes(1);
    expect(document.getElementById("home-mounted")).not.toBeNull();
    expect(document.getElementById("namesis-boot-shell")).toBeNull();
    expect(document.getElementById("namesis-startup-recovery")).toBeNull();
  });

  it("renders the Hebrew recovery card with a working reload button when mount throws", () => {
    const reloadSpy = vi.fn();
    const throwingMount = vi.fn(() => {
      throw new Error("SECRET_INTERNAL_STACK_TRACE_42");
    });

    cleanup = initAppBootstrap({ mount: throwingMount, reload: reloadSpy });

    expect(markMountedSpy).toHaveBeenCalledTimes(1);
    const recovery = document.getElementById("namesis-startup-recovery");
    expect(recovery).not.toBeNull();
    expect(recovery?.textContent).toContain("המשחק לא נטען");
    expect(recovery?.textContent).toContain("רענן עמוד");
    expect(recovery?.textContent).not.toContain("SECRET_INTERNAL_STACK_TRACE_42");

    const reloadBtn = document.getElementById("namesis-recovery-reload-btn");
    expect(reloadBtn).not.toBeNull();
    reloadBtn?.click();
    expect(reloadSpy).toHaveBeenCalledTimes(1);
  });

  it("renders the Hebrew recovery card into document.body when #app is missing", () => {
    root.remove();
    const reloadSpy = vi.fn();
    const mountSpy = vi.fn(() => () => {});

    cleanup = initAppBootstrap({ mount: mountSpy, reload: reloadSpy });

    expect(mountSpy).not.toHaveBeenCalled();
    expect(markMountedSpy).toHaveBeenCalledTimes(1);
    const recovery = document.getElementById("namesis-startup-recovery");
    expect(recovery).not.toBeNull();
    expect(recovery?.textContent).toContain("המשחק לא נטען");

    document.getElementById("namesis-recovery-reload-btn")?.click();
    expect(reloadSpy).toHaveBeenCalledTimes(1);
  });

  it("renders startup recovery UI when an unhandledrejection fires before mount completes", () => {
    const reloadSpy = vi.fn();
    const readyStateDescriptor = Object.getOwnPropertyDescriptor(document, "readyState");
    Object.defineProperty(document, "readyState", {
      configurable: true,
      get: () => "loading",
    });

    try {
      cleanup = initAppBootstrap({ mount: vi.fn(() => () => {}), reload: reloadSpy });

      const rejectionEvent = new Event("unhandledrejection") as PromiseRejectionEvent;
      Object.defineProperty(rejectionEvent, "reason", {
        value: new Error("Startup promise failed"),
      });
      window.dispatchEvent(rejectionEvent);

      expect(markMountedSpy).toHaveBeenCalledTimes(1);
      const recovery = document.getElementById("namesis-startup-recovery");
      expect(recovery).not.toBeNull();
      expect(recovery?.textContent).toContain("המשחק לא נטען");
      expect(recovery?.textContent).not.toContain("Startup promise failed");

      document.getElementById("namesis-recovery-reload-btn")?.click();
      expect(reloadSpy).toHaveBeenCalledTimes(1);
    } finally {
      if (readyStateDescriptor) {
        Object.defineProperty(document, "readyState", readyStateDescriptor);
      } else {
        Object.defineProperty(document, "readyState", {
          configurable: true,
          get: () => "complete",
        });
      }
    }
  });

  it("ignores benign non-fatal errors after mount succeeds", () => {
    cleanup = initAppBootstrap({
      mount: (container) => {
        container.replaceChildren();
        const active = document.createElement("div");
        active.id = "active-game";
        container.appendChild(active);
        return () => {};
      },
      reload: vi.fn(),
    });

    window.dispatchEvent(
      new ErrorEvent("error", {
        message: "ResizeObserver loop completed with undelivered notifications.",
      }),
    );
    window.dispatchEvent(
      new ErrorEvent("error", {
        message: "Script error.",
      }),
    );
    window.dispatchEvent(
      new ErrorEvent("error", {
        message: "Extension failure",
        filename: "chrome-extension://abcdef/content.js",
      }),
    );

    expect(document.getElementById("namesis-runtime-error-banner")).toBeNull();
    expect(document.getElementById("active-game")).not.toBeNull();
  });

  it("shows a non-destructive dismissible Hebrew recovery banner for real post-mount errors", () => {
    const reloadSpy = vi.fn();
    cleanup = initAppBootstrap({
      mount: (container) => {
        container.replaceChildren();
        const active = document.createElement("div");
        active.id = "active-game";
        container.appendChild(active);
        return () => {};
      },
      reload: reloadSpy,
    });

    window.dispatchEvent(
      new ErrorEvent("error", {
        message: "Cannot read properties of undefined",
        error: new TypeError("Cannot read properties of undefined"),
      }),
    );
    // Second error should not create duplicate banners
    window.dispatchEvent(
      new ErrorEvent("error", {
        message: "Another runtime crash",
        error: new Error("Another runtime crash"),
      }),
    );

    const banners = document.querySelectorAll("#namesis-runtime-error-banner");
    expect(banners.length).toBe(1);
    expect(document.getElementById("active-game")).not.toBeNull();
    expect(banners[0]?.textContent).toContain("אירעה תקלה זמנית במשחק");
    expect(banners[0]?.textContent).not.toContain("Cannot read properties of undefined");

    document.getElementById("namesis-banner-reload-btn")?.click();
    expect(reloadSpy).toHaveBeenCalledTimes(1);

    const dismissBtn = document.getElementById("namesis-banner-dismiss-btn");
    expect(dismissBtn).not.toBeNull();
    expect(dismissBtn?.textContent?.trim()).toBe("סגור");
    expect(dismissBtn?.getAttribute("aria-label")).toBe("סגור הודעת תקלה");
    expect(
      dismissBtn?.getAttribute("aria-label")?.startsWith(dismissBtn.textContent?.trim() ?? ""),
    ).toBe(true);

    dismissBtn?.click();
    expect(document.getElementById("namesis-runtime-error-banner")).toBeNull();
  });

  it("classifies benign vs real runtime errors accurately", () => {
    expect(isBenignRuntimeError({ message: "ResizeObserver loop limit exceeded" })).toBe(true);
    expect(isBenignRuntimeError({ message: "Script error." })).toBe(true);
    expect(
      isBenignRuntimeError({
        message: "Something broke",
        filename: "moz-extension://1234/script.js",
      }),
    ).toBe(true);
    expect(isBenignRuntimeError({ error: { name: "AbortError", message: "aborted" } })).toBe(true);
    expect(isBenignRuntimeError({})).toBe(true);

    expect(
      isBenignRuntimeError({
        message: "Unexpected token",
        error: new SyntaxError("Unexpected token"),
      }),
    ).toBe(false);
  });

  it("exposes standalone recovery render helpers for direct usage", () => {
    const reloadSpy = vi.fn();
    const card = renderStartupRecoveryCard(root, reloadSpy);
    expect(card.getAttribute("role")).toBe("alert");
    expect(root.contains(card)).toBe(true);

    const banner = showRuntimeRecoveryBanner(reloadSpy);
    expect(banner.getAttribute("role")).toBe("alert");
    expect(banner.getAttribute("popover")).toBe("manual");
    expect(document.body.contains(banner)).toBe(true);
    banner.remove();
  });

  it("promotes #namesis-runtime-error-banner via Popover API when available and re-promotes on repeat calls", () => {
    const callOrder: string[] = [];
    const origShow = HTMLElement.prototype.showPopover;
    const origHide = HTMLElement.prototype.hidePopover;

    const showSpy = vi.fn(() => {
      callOrder.push("show");
    });
    const hideSpy = vi.fn(() => {
      callOrder.push("hide");
    });

    Object.defineProperty(HTMLElement.prototype, "showPopover", {
      configurable: true,
      value: showSpy,
    });
    Object.defineProperty(HTMLElement.prototype, "hidePopover", {
      configurable: true,
      value: hideSpy,
    });

    try {
      const banner = showRuntimeRecoveryBanner(vi.fn());
      expect(banner.getAttribute("popover")).toBe("manual");
      expect(callOrder).toEqual(["show"]);

      // Re-calling promotes existing banner back to top of Top Layer
      const sameBanner = showRuntimeRecoveryBanner(vi.fn());
      expect(sameBanner).toBe(banner);
      expect(callOrder).toEqual(["show", "hide", "show"]);

      // Dismissing hides popover before removing
      document.getElementById("namesis-banner-dismiss-btn")?.click();
      expect(callOrder).toEqual(["show", "hide", "show", "hide"]);
      expect(document.getElementById("namesis-runtime-error-banner")).toBeNull();
    } finally {
      if (origShow) {
        Object.defineProperty(HTMLElement.prototype, "showPopover", {
          configurable: true,
          value: origShow,
        });
      } else {
        delete (HTMLElement.prototype as { showPopover?: unknown }).showPopover;
      }
      if (origHide) {
        Object.defineProperty(HTMLElement.prototype, "hidePopover", {
          configurable: true,
          value: origHide,
        });
      } else {
        delete (HTMLElement.prototype as { hidePopover?: unknown }).hidePopover;
      }
    }
  });

  it("reloads once on vite:preloadError and suppresses a second reload during the guard cooldown", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const reloadSpy = vi.fn();

    cleanup = initAppBootstrap({ mount: vi.fn(() => () => {}), reload: reloadSpy });

    const firstEvent = new Event("vite:preloadError", { cancelable: true });
    window.dispatchEvent(firstEvent);

    expect(reloadSpy).toHaveBeenCalledTimes(1);
    expect(firstEvent.defaultPrevented).toBe(true);
    expect(window.sessionStorage.getItem(PRELOAD_RELOAD_STORAGE_KEY)).toBe(String(Date.now()));

    // A second preload error within the cooldown window must not reload again
    vi.advanceTimersByTime(PRELOAD_RELOAD_COOLDOWN_MS - 1000);
    const secondEvent = new Event("vite:preloadError", { cancelable: true });
    window.dispatchEvent(secondEvent);

    expect(reloadSpy).toHaveBeenCalledTimes(1);
    expect(secondEvent.defaultPrevented).toBe(true);
  });

  it("clears the preload reload guard after cooldown expires on a mounted app and allows future recovery", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const reloadSpy = vi.fn();

    // Simulate a page that just reloaded 2 seconds ago
    window.sessionStorage.setItem(PRELOAD_RELOAD_STORAGE_KEY, String(Date.now() - 2000));
    cleanup = initAppBootstrap({ mount: vi.fn(() => () => {}), reload: reloadSpy });

    // Still inside cooldown -> suppressed
    window.dispatchEvent(new Event("vite:preloadError", { cancelable: true }));
    expect(reloadSpy).toHaveBeenCalledTimes(0);

    // Advance past remaining cooldown -> mount timer clears the flag
    vi.advanceTimersByTime(PRELOAD_RELOAD_COOLDOWN_MS);
    expect(window.sessionStorage.getItem(PRELOAD_RELOAD_STORAGE_KEY)).toBeNull();

    // Future deployment preload error triggers a clean one-shot reload
    const nextEvent = new Event("vite:preloadError", { cancelable: true });
    window.dispatchEvent(nextEvent);
    expect(reloadSpy).toHaveBeenCalledTimes(1);
    expect(nextEvent.defaultPrevented).toBe(true);
  });

  it("clears expired preload guard flags immediately on healthy mount", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:01:00Z"));

    window.sessionStorage.setItem(
      PRELOAD_RELOAD_STORAGE_KEY,
      String(Date.now() - PRELOAD_RELOAD_COOLDOWN_MS - 5000),
    );
    cleanup = initAppBootstrap({ mount: vi.fn(() => () => {}), reload: vi.fn() });

    expect(window.sessionStorage.getItem(PRELOAD_RELOAD_STORAGE_KEY)).toBeNull();
  });

  it("survives restricted sessionStorage without crashing or triggering an unguarded reload loop", () => {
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

    const mountSpy = vi.fn(() => () => {});
    cleanup = initAppBootstrap({ mount: mountSpy, reload: reloadSpy });
    expect(mountSpy).toHaveBeenCalledTimes(1);

    const preloadEvent = new Event("vite:preloadError", { cancelable: true });
    expect(() => window.dispatchEvent(preloadEvent)).not.toThrow();
    expect(reloadSpy).not.toHaveBeenCalled();
  });

  it("suppresses automatic reload on vite:preloadError during active unpersisted Solo or Daily runs", () => {
    const reloadSpy = vi.fn();
    let inUnpersistedRun = true;

    cleanup = initAppBootstrap({
      mount: vi.fn(() =>
        Object.assign(() => {}, {
          hasActiveUnpersistedSession: () => inUnpersistedRun,
        }),
      ),
      reload: reloadSpy,
    });

    const soloPreloadEvent = new Event("vite:preloadError", { cancelable: true });
    window.dispatchEvent(soloPreloadEvent);

    expect(soloPreloadEvent.defaultPrevented).toBe(true);
    expect(reloadSpy).not.toHaveBeenCalled();
    expect(window.sessionStorage.getItem(PRELOAD_RELOAD_STORAGE_KEY)).toBeNull();

    // Once back on Home (or in a persisted Party room), guarded single-reload resumes
    inUnpersistedRun = false;
    const homePreloadEvent = new Event("vite:preloadError", { cancelable: true });
    window.dispatchEvent(homePreloadEvent);

    expect(homePreloadEvent.defaultPrevented).toBe(true);
    expect(reloadSpy).toHaveBeenCalledTimes(1);
    expect(window.sessionStorage.getItem(PRELOAD_RELOAD_STORAGE_KEY)).not.toBeNull();
  });

  it("integrates with mountNamesisApp to suppress vite:preloadError reload during Solo and Daily runs but reload on Home", () => {
    const reloadSpy = vi.fn();
    cleanup = initAppBootstrap({ reload: reloadSpy });

    // Start Solo Quick Play -> active unpersisted session
    root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")?.click();
    const soloEvent = new Event("vite:preloadError", { cancelable: true });
    window.dispatchEvent(soloEvent);
    expect(soloEvent.defaultPrevented).toBe(true);
    expect(reloadSpy).not.toHaveBeenCalled();

    // Return to Home -> start Daily Challenge -> active unpersisted session
    root.querySelector<HTMLButtonElement>("#btn-exit-room")?.click();
    root.querySelector<HTMLButtonElement>("#btn-daily-challenge")?.click();
    const dailyEvent = new Event("vite:preloadError", { cancelable: true });
    window.dispatchEvent(dailyEvent);
    expect(dailyEvent.defaultPrevented).toBe(true);
    expect(reloadSpy).not.toHaveBeenCalled();

    // Return to Home (unmount and remount cleanly on Home) -> guarded single reload triggers
    cleanup();
    cleanup = initAppBootstrap({ reload: reloadSpy });
    const homeEvent = new Event("vite:preloadError", { cancelable: true });
    window.dispatchEvent(homeEvent);
    expect(homeEvent.defaultPrevented).toBe(true);
    expect(reloadSpy).toHaveBeenCalledTimes(1);
  });
  it("renders English LTR and Hebrew RTL recovery cards and runtime banners with accessible dismiss labels", () => {
    window.localStorage.setItem("namesis_ui_lang_v1", "en");

    const reloadEn = vi.fn();
    const cardEn = renderStartupRecoveryCard(root, reloadEn);
    expect(cardEn.getAttribute("dir")).toBe("ltr");
    expect(cardEn.getAttribute("lang")).toBe("en");
    expect(cardEn.textContent).toContain("Game failed to load");
    expect(cardEn.textContent).toContain("Reload page");
    document.getElementById("namesis-recovery-reload-btn")?.click();
    expect(reloadEn).toHaveBeenCalledTimes(1);

    const bannerEn = showRuntimeRecoveryBanner(reloadEn);
    expect(bannerEn.getAttribute("dir")).toBe("ltr");
    expect(bannerEn.getAttribute("lang")).toBe("en");
    expect(bannerEn.textContent).toContain("A temporary error occurred in the game");
    expect(bannerEn.textContent).toContain("Reload page");
    const dismissEn = document.getElementById("namesis-banner-dismiss-btn");
    expect(dismissEn?.textContent?.trim()).toBe("Dismiss");
    expect(dismissEn?.getAttribute("aria-label")).toBe("Dismiss error message");
    expect(
      dismissEn?.getAttribute("aria-label")?.startsWith(dismissEn.textContent?.trim() ?? ""),
    ).toBe(true);

    // Switching back to Hebrew updates existing runtime banner in place
    window.localStorage.setItem("namesis_ui_lang_v1", "he");
    const bannerHe = showRuntimeRecoveryBanner(reloadEn);
    expect(bannerHe).toBe(bannerEn);
    expect(bannerHe.getAttribute("dir")).toBe("rtl");
    expect(bannerHe.getAttribute("lang")).toBe("he");
    expect(bannerHe.textContent).toContain("אירעה תקלה זמנית במשחק");
    expect(document.getElementById("namesis-banner-dismiss-btn")?.textContent?.trim()).toBe("סגור");
    expect(document.getElementById("namesis-banner-dismiss-btn")?.getAttribute("aria-label")).toBe(
      "סגור הודעת תקלה",
    );
    bannerHe.remove();

    const cardHe = renderStartupRecoveryCard(root, vi.fn());
    expect(cardHe.getAttribute("dir")).toBe("rtl");
    expect(cardHe.getAttribute("lang")).toBe("he");
    expect(cardHe.textContent).toContain("המשחק לא נטען");
  });

  it("falls back safely when localStorage throws SecurityError during recovery locale resolution", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("Storage disabled", "SecurityError");
    });

    // Falls back to document.documentElement.lang when localStorage is blocked
    document.documentElement.lang = "en";
    expect(resolveRecoveryLocale()).toBe("en");
    const cardEn = renderStartupRecoveryCard(root, vi.fn());
    expect(cardEn.getAttribute("dir")).toBe("ltr");
    expect(cardEn.textContent).toContain("Game failed to load");

    // Falls back to window.__NAMESIS_LOCALE__ when documentElement.lang is empty
    document.documentElement.lang = "";
    window.__NAMESIS_LOCALE__ = "en";
    expect(resolveRecoveryLocale()).toBe("en");

    // Defaults to Hebrew RTL when no locale hint is present
    delete window.__NAMESIS_LOCALE__;
    expect(resolveRecoveryLocale()).toBe("he");
    const cardHe = renderStartupRecoveryCard(root, vi.fn());
    expect(cardHe.getAttribute("dir")).toBe("rtl");
    expect(cardHe.textContent).toContain("המשחק לא נטען");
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

  it("sends scrubbed telemetry beacons for mount(), error, unhandledrejection, and vite:preloadError, and zero beacons for benign errors", async () => {
    const readBlob = (blob: Blob): Promise<string> =>
      new Promise((resolveBlob, rejectBlob) => {
        const reader = new FileReader();
        reader.onload = () => resolveBlob(String(reader.result ?? ""));
        reader.onerror = () => rejectBlob(reader.error ?? new Error("FileReader failed"));
        reader.readAsText(blob);
      });

    const originalSendBeacon = Object.getOwnPropertyDescriptor(navigator, "sendBeacon");
    const beaconCalls: Array<{ url: string; blob: Blob }> = [];
    const beaconSpy = vi.fn((url: string, data: BodyInit | null | undefined) => {
      if (data instanceof Blob) {
        beaconCalls.push({ url, blob: data });
      }
      return true;
    });
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: beaconSpy,
    });

    try {
      window.localStorage.setItem("namesis_solo_nickname_v1", "SecretPlayer");
      window.history.replaceState({}, "", "/?room=ABCDE#join");

      // 1. mount() throw -> mount_error
      cleanup = initAppBootstrap({
        mount: () => {
          throw new Error(
            "Mount boom for SecretPlayer at https://namesis.app/?room=ABCDE with hostToken=htok_123",
          );
        },
        reload: vi.fn(),
      });
      cleanup();
      cleanup = null;

      // 2. Healthy mount -> error, unhandledrejection, vite:preloadError, and benign errors
      const reloadSpy = vi.fn();
      cleanup = initAppBootstrap({
        mount: () => () => {},
        reload: reloadSpy,
      });

      // Benign errors must produce zero telemetry beacons
      const countBeforeBenign = beaconCalls.length;
      window.dispatchEvent(
        new ErrorEvent("error", {
          message: "ResizeObserver loop limit exceeded",
        }),
      );
      window.dispatchEvent(
        new ErrorEvent("error", {
          message: "Extension noise",
          filename: "chrome-extension://xyz/content.js",
        }),
      );
      const abortEvent = new Event("unhandledrejection") as PromiseRejectionEvent;
      Object.defineProperty(abortEvent, "reason", {
        value: Object.assign(new Error("aborted"), { name: "AbortError" }),
      });
      window.dispatchEvent(abortEvent);
      expect(beaconCalls.length).toBe(countBeforeBenign);

      // Real error
      window.dispatchEvent(
        new ErrorEvent("error", {
          message: "Runtime fail clientToken=ctok_abc",
          error: new TypeError("Runtime fail clientToken=ctok_abc"),
        }),
      );

      // Real unhandledrejection
      const rejectionEvent = new Event("unhandledrejection") as PromiseRejectionEvent;
      Object.defineProperty(rejectionEvent, "reason", {
        value: new Error("Async fail reconnectToken=rtok_xyz"),
      });
      window.dispatchEvent(rejectionEvent);

      // vite:preloadError -> beacon sent before reload
      const preloadEvent = new Event("vite:preloadError", { cancelable: true }) as Event & {
        payload?: unknown;
      };
      preloadEvent.payload = new Error("Failed to fetch dynamically imported module");
      window.dispatchEvent(preloadEvent);
      expect(reloadSpy).toHaveBeenCalledTimes(1);

      expect(beaconCalls).toHaveLength(4);
      const payloads = await Promise.all(
        beaconCalls.map(async (call) => {
          expect(call.url).toBe("/api/telemetry");
          return JSON.parse(await readBlob(call.blob)) as Record<string, unknown>;
        }),
      );

      expect(payloads.map((p) => p["kind"])).toEqual([
        "mount_error",
        "error",
        "unhandledrejection",
        "preload_error",
      ]);
      for (const payload of payloads) {
        expect(typeof payload["name"]).toBe("string");
        expect(typeof payload["message"]).toBe("string");
        expect(typeof payload["release"]).toBe("string");
        expect(typeof payload["stack"]).toBe("string");
        expect(payload["path"]).toBe("/");
        const serialized = JSON.stringify(payload);
        expect(serialized).not.toContain("ABCDE");
        expect(serialized).not.toContain("SecretPlayer");
        expect(serialized).not.toContain("htok_123");
        expect(serialized).not.toContain("ctok_abc");
        expect(serialized).not.toContain("rtok_xyz");
      }
      expect(payloads[0]?.["phase"]).toBe("boot");
    } finally {
      window.history.replaceState({}, "", "/");
      if (originalSendBeacon) {
        Object.defineProperty(navigator, "sendBeacon", originalSendBeacon);
      } else {
        delete (navigator as { sendBeacon?: unknown }).sendBeacon;
      }
    }
  });

  it("delivers a scrubbed preload_error beacon synchronously before reload when errorReporter is not hydrated yet", async () => {
    const readBlob = (blob: Blob): Promise<string> =>
      new Promise((resolveBlob, rejectBlob) => {
        const reader = new FileReader();
        reader.onload = () => resolveBlob(String(reader.result ?? ""));
        reader.onerror = () => rejectBlob(reader.error ?? new Error("FileReader failed"));
        reader.readAsText(blob);
      });

    const originalSendBeacon = Object.getOwnPropertyDescriptor(navigator, "sendBeacon");
    const callOrder: string[] = [];
    const beaconCalls: Array<{ url: string; blob: Blob }> = [];
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: vi.fn((url: string, data: BodyInit | null | undefined) => {
        callOrder.push("beacon");
        if (data instanceof Blob) {
          beaconCalls.push({ url, blob: data });
        }
        return true;
      }),
    });

    try {
      __resetTelemetryBridgeForTests();
      window.history.replaceState({}, "", "/?room=ROOM1#frag");

      const reloadSpy = vi.fn(() => {
        callOrder.push("reload");
      });
      cleanup = initAppBootstrap({
        mount: vi.fn(() => () => {}),
        reload: reloadSpy,
      });

      const preloadEvent = new Event("vite:preloadError", { cancelable: true }) as Event & {
        payload?: unknown;
      };
      preloadEvent.payload = new Error(
        "Failed to fetch https://namesis.app/assets/stale.js?room=ROOM1 hostToken=htok_preload_1",
      );
      window.dispatchEvent(preloadEvent);

      expect(callOrder).toEqual(["beacon", "reload"]);
      expect(beaconCalls).toHaveLength(1);

      const raw = await readBlob(beaconCalls[0]!.blob);
      const payload = JSON.parse(raw) as Record<string, unknown>;
      expect(payload["kind"]).toBe("preload_error");
      expect(payload["path"]).toBe("/");
      expect(raw).not.toContain("ROOM1");
      expect(raw).not.toContain("htok_preload_1");
      expect(raw).not.toContain("#frag");
    } finally {
      window.history.replaceState({}, "", "/");
      __resetTelemetryBridgeForTests();
      attachDiagnosticsModule({
        reportDiagnostic,
        initDiagnosticTelemetry,
      });
      attachErrorReporterModule(reportClientErrorDirect);
      if (originalSendBeacon) {
        Object.defineProperty(navigator, "sendBeacon", originalSendBeacon);
      } else {
        delete (navigator as { sendBeacon?: unknown }).sendBeacon;
      }
    }
  });

  it("delivers scrubbed mount_error and pre-mount phase:boot beacons synchronously before recovery reload when errorReporter is not hydrated yet", async () => {
    const readBlob = (blob: Blob): Promise<string> =>
      new Promise((resolveBlob, rejectBlob) => {
        const reader = new FileReader();
        reader.onload = () => resolveBlob(String(reader.result ?? ""));
        reader.onerror = () => rejectBlob(reader.error ?? new Error("FileReader failed"));
        reader.readAsText(blob);
      });

    const originalSendBeacon = Object.getOwnPropertyDescriptor(navigator, "sendBeacon");
    const readyStateDescriptor = Object.getOwnPropertyDescriptor(document, "readyState");
    const beaconCalls: Array<{ url: string; blob: Blob }> = [];
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: vi.fn((url: string, data: BodyInit | null | undefined) => {
        if (data instanceof Blob) {
          beaconCalls.push({ url, blob: data });
        }
        return true;
      }),
    });

    try {
      __resetTelemetryBridgeForTests();
      window.localStorage.setItem("namesis_solo_nickname_v1", "BootSecretNick");
      window.localStorage.setItem(
        "namesis_player_session_v1",
        JSON.stringify({
          playerId: "p1",
          roomCode: "BOOT9",
          nickname: "BootPlayerNick",
          reconnectToken: "rtok_boot_secret_123",
        }),
      );
      window.localStorage.setItem(
        "namesis_host_session_v1",
        JSON.stringify({
          roomCode: "HOST8",
          hostNickname: "BootHostNick",
          relayHostToken: "htok_boot_secret_456",
          playerReconnectTokens: { p2: "rtok_peer_boot_789" },
        }),
      );

      // 1. mount() throws before errorReporter is hydrated -> beacon dispatched synchronously before reload click
      const reloadSpy = vi.fn();
      cleanup = initAppBootstrap({
        mount: vi.fn(() => {
          throw new Error(
            "Mount crashed for BootSecretNick BootPlayerNick in BOOT9 rtok_boot_secret_123 htok_boot_secret_456 rtok_peer_boot_789",
          );
        }),
        reload: reloadSpy,
      });

      expect(beaconCalls).toHaveLength(1);
      expect(document.getElementById("namesis-recovery-reload-btn")).not.toBeNull();
      document.getElementById("namesis-recovery-reload-btn")?.click();
      expect(reloadSpy).toHaveBeenCalledTimes(1);

      const mountRaw = await readBlob(beaconCalls[0]!.blob);
      const mountPayload = JSON.parse(mountRaw) as Record<string, unknown>;
      expect(mountPayload["kind"]).toBe("mount_error");
      expect(mountPayload["phase"]).toBe("boot");
      for (const secret of [
        "BootSecretNick",
        "BootPlayerNick",
        "BOOT9",
        "rtok_boot_secret_123",
        "htok_boot_secret_456",
        "rtok_peer_boot_789",
      ]) {
        expect(mountRaw).not.toContain(secret);
      }

      // 2. Pre-mount unhandledrejection before errorReporter is hydrated -> beacon dispatched synchronously before reload click
      cleanup();
      cleanup = null;
      root.innerHTML = '<div id="namesis-boot-shell">טוען את המשחק...</div>';
      Object.defineProperty(document, "readyState", {
        configurable: true,
        get: () => "loading",
      });

      const preMountReloadSpy = vi.fn();
      cleanup = initAppBootstrap({
        mount: vi.fn(() => () => {}),
        reload: preMountReloadSpy,
      });

      const rejectionEvent = new Event("unhandledrejection") as PromiseRejectionEvent;
      Object.defineProperty(rejectionEvent, "reason", {
        value: new Error("Pre-mount crash for BootHostNick in HOST8 htok_boot_secret_456"),
      });
      window.dispatchEvent(rejectionEvent);

      expect(beaconCalls).toHaveLength(2);
      expect(document.getElementById("namesis-recovery-reload-btn")).not.toBeNull();
      document.getElementById("namesis-recovery-reload-btn")?.click();
      expect(preMountReloadSpy).toHaveBeenCalledTimes(1);

      const rejectionRaw = await readBlob(beaconCalls[1]!.blob);
      const rejectionPayload = JSON.parse(rejectionRaw) as Record<string, unknown>;
      expect(rejectionPayload["kind"]).toBe("unhandledrejection");
      expect(rejectionPayload["phase"]).toBe("boot");
      expect(rejectionRaw).not.toContain("BootHostNick");
      expect(rejectionRaw).not.toContain("HOST8");
      expect(rejectionRaw).not.toContain("htok_boot_secret_456");

      // Attaching errorReporter afterwards must not replay duplicates
      attachErrorReporterModule(reportClientErrorDirect);
      expect(beaconCalls).toHaveLength(2);
    } finally {
      if (readyStateDescriptor) {
        Object.defineProperty(document, "readyState", readyStateDescriptor);
      } else {
        Object.defineProperty(document, "readyState", {
          configurable: true,
          get: () => "complete",
        });
      }
      __resetTelemetryBridgeForTests();
      attachDiagnosticsModule({
        reportDiagnostic,
        initDiagnosticTelemetry,
      });
      attachErrorReporterModule(reportClientErrorDirect);
      if (originalSendBeacon) {
        Object.defineProperty(navigator, "sendBeacon", originalSendBeacon);
      } else {
        delete (navigator as { sendBeacon?: unknown }).sendBeacon;
      }
    }
  });

  it("flushes buffered early diagnostics when mount(root) throws without delaying the startup recovery card", async () => {
    const records: DiagnosticRecord[] = [];
    let unsubscribe: (() => void) | null = null;

    try {
      __resetTelemetryBridgeForTests();
      __resetDiagnosticsForTests();
      resetI18nForTests();
      unsubscribe = registerDiagnosticSink((record) => {
        records.push(record);
      });

      window.localStorage.setItem("namesis_ui_lang_v1", "en");
      vi.mocked(setLocale).mockRejectedValueOnce(new TypeError("Failed to fetch en chunk"));

      const throwingMount = vi.fn(() => {
        throw new Error("Mount crashed after locale failure");
      });

      cleanup = initAppBootstrap({
        mount: throwingMount,
        reload: vi.fn(),
        registerServiceWorker: async () => null,
      });

      // Wait for locale rejection -> mountAppNow() catch -> recovery card rendered immediately
      await vi.waitFor(() => {
        expect(document.getElementById("namesis-startup-recovery")).not.toBeNull();
      });

      // Buffered i18n.locale_load diagnostic must be flushed asynchronously via loadDiagnosticsModule()
      await vi.waitFor(() => {
        expect(records).toContainEqual(
          expect.objectContaining({
            scope: "i18n.locale_load",
            metadata: expect.objectContaining({
              failureStage: "boot_locale_load",
              errorKind: "network",
            }),
          }),
        );
      });
    } finally {
      unsubscribe?.();
      resetI18nForTests();
      __resetDiagnosticsForTests();
      __resetTelemetryBridgeForTests();
      attachDiagnosticsModule({
        reportDiagnostic,
        initDiagnosticTelemetry,
      });
      attachErrorReporterModule(reportClientErrorDirect);
    }
  });

  it("flushes buffered early diagnostics when a pre-mount unhandledrejection triggers handleFailure", async () => {
    const records: DiagnosticRecord[] = [];
    let unsubscribe: (() => void) | null = null;
    const readyStateDescriptor = Object.getOwnPropertyDescriptor(document, "readyState");
    Object.defineProperty(document, "readyState", {
      configurable: true,
      get: () => "loading",
    });

    try {
      __resetTelemetryBridgeForTests();
      __resetDiagnosticsForTests();
      unsubscribe = registerDiagnosticSink((record) => {
        records.push(record);
      });

      cleanup = initAppBootstrap({
        mount: vi.fn(() => () => {}),
        reload: vi.fn(),
      });

      // Buffer an early diagnostic before mount completes
      reportBootDiagnostic("boot.pre_mount_storage", new Error("Storage unavailable"), {
        failureStage: "boot_storage",
      });
      expect(records).toHaveLength(0);

      const rejectionEvent = new Event("unhandledrejection") as PromiseRejectionEvent;
      Object.defineProperty(rejectionEvent, "reason", {
        value: new Error("Pre-mount rejection"),
      });
      window.dispatchEvent(rejectionEvent);

      // Recovery card renders synchronously
      expect(document.getElementById("namesis-startup-recovery")).not.toBeNull();

      // Buffered diagnostic flushes asynchronously via loadDiagnosticsModule()
      await vi.waitFor(() => {
        expect(records).toContainEqual(
          expect.objectContaining({
            scope: "boot.pre_mount_storage",
            metadata: expect.objectContaining({
              failureStage: "boot_storage",
            }),
          }),
        );
      });
    } finally {
      unsubscribe?.();
      __resetDiagnosticsForTests();
      __resetTelemetryBridgeForTests();
      attachDiagnosticsModule({
        reportDiagnostic,
        initDiagnosticTelemetry,
      });
      attachErrorReporterModule(reportClientErrorDirect);
      if (readyStateDescriptor) {
        Object.defineProperty(document, "readyState", readyStateDescriptor);
      } else {
        Object.defineProperty(document, "readyState", {
          configurable: true,
          get: () => "complete",
        });
      }
    }
  });
});

describe("index.html async fonts, pre-paint localization, noscript, and PWA metadata", () => {
  const indexHtml = readFileSync(resolve(process.cwd(), "index.html"), "utf8");
  const manifestJson = JSON.parse(
    readFileSync(resolve(process.cwd(), "public/manifest.webmanifest"), "utf8"),
  ) as Record<string, unknown>;

  it("loads Google Fonts Rubik asynchronously with media=print swap and noscript fallback", () => {
    expect(indexHtml).toMatch(
      /<link[^>]*href="https:\/\/fonts\.googleapis\.com\/css2\?family=Rubik[^"]*"[^>]*rel="stylesheet"[^>]*media="print"[^>]*onload="this\.media='all'"/,
    );
    expect(indexHtml).toMatch(
      /<noscript>[\s\S]*?<link[^>]*href="https:\/\/fonts\.googleapis\.com\/css2\?family=Rubik[^"]*"[^>]*rel="stylesheet"/,
    );
  });

  it("includes an ES5-safe pre-paint locale script before #namesis-boot-styles exposing window.__NAMESIS_LOCALE__", () => {
    const bootStylesIndex = indexHtml.indexOf('id="namesis-boot-styles"');
    const headBeforeBootStyles = indexHtml.slice(0, bootStylesIndex);
    const scriptMatch = headBeforeBootStyles.match(/<script>([\s\S]*?)<\/script>/);
    expect(scriptMatch).not.toBeNull();
    const prePaintScript = scriptMatch![1] ?? "";

    expect(prePaintScript).toContain('getItem("namesis_ui_lang_v1")');
    expect(prePaintScript).toContain("navigator.language");
    expect(prePaintScript).toContain("window.__NAMESIS_LOCALE__");
    expect(prePaintScript).toContain("document.documentElement.lang");
    expect(prePaintScript).toContain("document.documentElement.dir");
    // Must stay ES5-safe for legacy browsers
    expect(prePaintScript).not.toContain("=>");
    expect(prePaintScript).not.toMatch(/\b(?:const|let)\s+/);
    expect(prePaintScript).not.toContain("?.");
    expect(prePaintScript).not.toContain(".startsWith(");
  });

  it("includes an ES5-safe compatibility check, nomodule fallback, and plain inline-CSS localized browser banner", () => {
    expect(indexHtml).toContain('id="namesis-browser-banner"');
    expect(indexHtml).toContain('CSS.supports("color", "oklch(0.5 0.1 180)")');
    expect(indexHtml).toContain('CSS.supports("color", "color-mix(in oklab, white, black)")');
    expect(indexHtml).toMatch(/<script\s+nomodule>/);
    expect(indexHtml).toContain("Your browser is too old to run Namesis");

    const bannerMatch = indexHtml.match(
      /<div[\s\S]*?id="namesis-browser-banner"[\s\S]*?<\/div>\s*<\/div>/,
    );
    expect(bannerMatch).not.toBeNull();
    const bannerHtml = bannerMatch![0];
    expect(bannerHtml).toContain('dir="rtl"');
    expect(bannerHtml).toContain('role="alert"');
    expect(bannerHtml).not.toContain("direction:rtl");
    expect(bannerHtml).not.toContain("text-align:right");
    expect(bannerHtml).toContain("text-align:start");
    expect(bannerHtml).not.toContain("oklch(");
    expect(bannerHtml).not.toContain("color-mix(");
    expect(bannerHtml).not.toMatch(/\bclass="/);
  });

  it("localizes #namesis-boot-shell and 5-second watchdog #namesis-boot-error for English and Hebrew", () => {
    expect(indexHtml).toContain('id="namesis-boot-shell"');
    expect(indexHtml).toContain('id="namesis-boot-text"');
    expect(indexHtml).toContain("Loading game...");
    expect(indexHtml).toContain("Game failed to load");
    expect(indexHtml).toContain("Reload page");
    expect(indexHtml).toContain("המשחק לא נטען");
    expect(indexHtml).toContain("רענן עמוד");
  });

  it("provides a bilingual <noscript> fallback with Hebrew RTL and English LTR copy", () => {
    const noscriptMatches = [...indexHtml.matchAll(/<noscript>([\s\S]*?)<\/noscript>/g)];
    const bodyNoscript = noscriptMatches[noscriptMatches.length - 1]?.[1] ?? "";
    expect(bodyNoscript).toContain('dir="rtl" lang="he"');
    expect(bodyNoscript).toContain('dir="ltr" lang="en"');
    expect(bodyNoscript).toContain("נדרש JavaScript כדי לשחק");
    expect(bodyNoscript).toContain("JavaScript is required to play");
    expect(bodyNoscript).toContain("רענן עמוד");
    expect(bodyNoscript).toContain("Reload page");
    // Enriched bilingual game guide: 5-round gameplay, CBS & SSA datasets, and 3 game modes
    expect(bodyNoscript).toContain("5 סיבובים");
    expect(bodyNoscript).toContain("למ״ס");
    expect(bodyNoscript).toContain("U.S. SSA");
    expect(bodyNoscript).toContain("אתגר יומי");
    expect(bodyNoscript).toContain("Solo Quick Play");
    expect(bodyNoscript).toContain("Daily Challenge");
    expect(bodyNoscript).toContain("Multiplayer Party Rooms");
    expect(bodyNoscript).toContain("Israeli Central Bureau of Statistics (CBS)");
    expect(bodyNoscript).toContain("U.S. Social Security Administration (SSA)");
  });

  it("includes a visible bilingual #namesis-static-overview inside #app with >= 40 crawlable words", () => {
    const parsed = new DOMParser().parseFromString(indexHtml, "text/html");
    const appEl = parsed.getElementById("app");
    const overviewEl = parsed.getElementById("namesis-static-overview");

    expect(appEl).not.toBeNull();
    expect(overviewEl).not.toBeNull();
    expect(overviewEl?.parentElement).toBe(appEl);
    expect(parsed.getElementById("namesis-boot-shell")?.contains(overviewEl)).toBe(false);
    expect(parsed.getElementById("namesis-browser-banner")?.contains(overviewEl)).toBe(false);

    // Must contain both Hebrew RTL and English LTR semantic sections
    expect(overviewEl?.querySelector('[dir="rtl"][lang="he"]')).not.toBeNull();
    expect(overviewEl?.querySelector('[dir="ltr"][lang="en"]')).not.toBeNull();

    const overviewText = (overviewEl?.textContent ?? "").replace(/\s+/g, " ").trim();
    const wordCount = overviewText.split(/\s+/).filter(Boolean).length;
    expect(wordCount).toBeGreaterThanOrEqual(40);

    // Core gameplay, official datasets (CBS & SSA), and all 3 modes
    expect(overviewText).toContain("משחק השמות הנדירים");
    expect(overviewText).toContain("5 סיבובים");
    expect(overviewText).toContain("למ״ס");
    expect(overviewText).toContain("משחק יחיד מהיר מול בוטים");
    expect(overviewText).toContain("אתגר יומי");
    expect(overviewText).toContain("מסיבה מרובת משתתפים בזמן אמת");
    expect(overviewText).toContain("5 timed rounds");
    expect(overviewText).toContain("Solo Quick Play");
    expect(overviewText).toContain("Daily Challenge");
    expect(overviewText).toContain("Multiplayer Party Rooms");
    expect(overviewText).toContain("Israeli Central Bureau of Statistics (CBS)");
    expect(overviewText).toContain("U.S. Social Security Administration (SSA)");

    // Ensure static overview is visibly styled and never cloaked via hidden CSS
    expect(overviewEl?.hasAttribute("hidden")).toBe(false);
    const inlineStyle = overviewEl?.getAttribute("style") ?? "";
    expect(inlineStyle).not.toMatch(/display\s*:\s*none|visibility\s*:\s*hidden/i);
    const bootStylesText = parsed.getElementById("namesis-boot-styles")?.textContent ?? "";
    const overviewRuleMatch = bootStylesText.match(
      /(?:#namesis-static-overview|\.namesis-static-overview)\s*\{([^}]*)\}/,
    );
    expect(overviewRuleMatch).not.toBeNull();
    const overviewCss = overviewRuleMatch?.[1] ?? "";
    expect(overviewCss).not.toMatch(/display\s*:\s*none|visibility\s*:\s*hidden|left\s*:\s*-9999/i);
  });

  it("removes #namesis-static-overview cleanly from #app on initAppBootstrap mount and startup recovery", () => {
    const parsed = new DOMParser().parseFromString(indexHtml, "text/html");
    const staticApp = parsed.getElementById("app");
    expect(staticApp?.querySelector("#namesis-static-overview")).not.toBeNull();

    document.body.innerHTML = "";
    const mountedRoot = document.createElement("div");
    mountedRoot.id = "app";
    mountedRoot.innerHTML = staticApp?.innerHTML ?? "";
    document.body.appendChild(mountedRoot);

    expect(document.getElementById("namesis-static-overview")).not.toBeNull();

    const cleanup = initAppBootstrap({ reload: vi.fn() });
    try {
      expect(document.getElementById("namesis-static-overview")).toBeNull();
      expect(document.getElementById("namesis-boot-shell")).toBeNull();
      expect(mountedRoot.querySelector("#btn-solo-quick-play")).not.toBeNull();
    } finally {
      cleanup();
    }

    // Also verify renderStartupRecoveryCard removes #namesis-static-overview
    mountedRoot.innerHTML = staticApp?.innerHTML ?? "";
    expect(document.getElementById("namesis-static-overview")).not.toBeNull();
    renderStartupRecoveryCard(mountedRoot, vi.fn());
    expect(document.getElementById("namesis-static-overview")).toBeNull();
    expect(document.getElementById("namesis-startup-recovery")).not.toBeNull();
    document.body.innerHTML = "";
  });

  it("includes bilingual social metadata with og:locale:alternate en_US and direction-neutral bilingual PWA manifest", () => {
    expect(indexHtml).toContain('<meta property="og:locale" content="he_IL" />');
    expect(indexHtml).toContain('<meta property="og:locale:alternate" content="en_US" />');
    expect(indexHtml).toMatch(/<title>.*משחק השמות הנדירים.*Rare Names Party Game.*<\/title>/);

    expect("lang" in manifestJson).toBe(false);
    expect(manifestJson.dir).toBe("auto");
    expect(manifestJson.short_name).toBe("Namesis");
    expect(String(manifestJson.name)).toContain("משחק השמות הנדירים");
    expect(String(manifestJson.name)).toContain("Rare Names Party Game");
    expect(String(manifestJson.description)).toContain("משחק מסיבות");
    expect(String(manifestJson.description)).toContain("rare names party game");
  });

  it("dispatches one scrubbed boot_timeout beacon from the inline 5-second watchdog while preserving #namesis-boot-error", async () => {
    vi.useFakeTimers();
    const readBlob = (blob: Blob): Promise<string> =>
      new Promise((resolveBlob, rejectBlob) => {
        const reader = new FileReader();
        reader.onload = () => resolveBlob(String(reader.result ?? ""));
        reader.onerror = () => rejectBlob(reader.error ?? new Error("FileReader failed"));
        reader.readAsText(blob);
      });

    const originalSendBeacon = Object.getOwnPropertyDescriptor(navigator, "sendBeacon");
    const beaconCalls: Array<{ url: string; blob: Blob }> = [];
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: vi.fn((url: string, data: BodyInit | null | undefined) => {
        if (data instanceof Blob) {
          beaconCalls.push({ url, blob: data });
        }
        return true;
      }),
    });

    const parsed = new DOMParser().parseFromString(indexHtml, "text/html");
    const inlineScripts = Array.from(
      parsed.querySelectorAll("body > script:not([type]):not([nomodule])"),
    );
    const watchdogScript = inlineScripts[inlineScripts.length - 1]?.textContent ?? "";
    expect(watchdogScript).toContain("BOOT_TIMEOUT_MS");
    expect(watchdogScript).toContain("/api/telemetry");
    // Watchdog script must stay ES5-safe
    expect(watchdogScript).not.toContain("=>");
    expect(watchdogScript).not.toMatch(/\b(?:const|let)\s+/);

    try {
      document.body.innerHTML = '<div id="app"><div id="namesis-boot-shell"></div></div>';
      window.history.replaceState({}, "", "/play?room=ABCDE#secret");

      // Execute inline watchdog IIFE
      // biome-ignore lint/security/noGlobalEval: test executes repository's own inline boot watchdog script
      window.eval(watchdogScript);

      vi.advanceTimersByTime(5000);

      expect(document.getElementById("namesis-boot-error")).not.toBeNull();
      expect(beaconCalls).toHaveLength(1);

      // Calling showFailure() again must not dispatch a duplicate beacon
      window.__NAMESIS_BOOT__?.showFailure();
      expect(beaconCalls).toHaveLength(1);

      // Restore real timers before async FileReader reads the Blob in jsdom
      vi.useRealTimers();

      expect(beaconCalls[0]?.url).toBe("/api/telemetry");
      const raw = await readBlob(beaconCalls[0]!.blob);
      const payload = JSON.parse(raw) as Record<string, unknown>;
      expect(payload["v"]).toBe(1);
      expect(payload["kind"]).toBe("boot_timeout");
      expect(payload["name"]).toBe("BootTimeoutError");
      expect(payload["phase"]).toBe("boot");
      expect(payload["path"]).toBe("/play");
      expect(raw).not.toContain("ABCDE");
      expect(raw).not.toContain("?room=");
      expect(raw).not.toContain("#secret");
    } finally {
      vi.useRealTimers();
      window.history.replaceState({}, "", "/");
      document.body.innerHTML = "";
      delete window.__NAMESIS_BOOT__;
      if (originalSendBeacon) {
        Object.defineProperty(navigator, "sendBeacon", originalSendBeacon);
      } else {
        delete (navigator as { sendBeacon?: unknown }).sendBeacon;
      }
    }
  });

  it("skips automatic diagnostic sink registration in Vitest by default and unregisters it on bootstrap cleanup when enabled", () => {
    __resetDiagnosticsForTests();
    const originalSendBeacon = Object.getOwnPropertyDescriptor(navigator, "sendBeacon");
    const sendBeaconSpy = vi.fn(() => true);
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      value: sendBeaconSpy,
    });

    try {
      document.body.innerHTML = '<div id="app"></div>';

      // Default Vitest bootstrap skips automatic diagnostic sink registration
      const defaultCleanup = initAppBootstrap({
        mount: vi.fn(() => () => {}),
        reload: vi.fn(),
      });
      reportDiagnostic("app.test_default", new Error("Should stay quiet in Vitest"), {
        level: "error",
      });
      expect(sendBeaconSpy).toHaveBeenCalledTimes(0);
      defaultCleanup();

      // Enabling diagnosticTelemetry registers the sink and bootstrap cleanup removes it
      const activeCleanup = initAppBootstrap({
        mount: vi.fn(() => () => {}),
        reload: vi.fn(),
        diagnosticTelemetry: { allowInTest: true, warnSampleRate: 1 },
      });
      reportDiagnostic("app.test_enabled", new Error("Forwarded during active bootstrap"), {
        level: "error",
      });
      expect(sendBeaconSpy).toHaveBeenCalledTimes(1);

      activeCleanup();
      reportDiagnostic("app.test_disposed", new Error("Not forwarded after cleanup"), {
        level: "error",
      });
      expect(sendBeaconSpy).toHaveBeenCalledTimes(1);
    } finally {
      __resetDiagnosticsForTests();
      document.body.innerHTML = "";
      if (originalSendBeacon) {
        Object.defineProperty(navigator, "sendBeacon", originalSendBeacon);
      } else {
        delete (navigator as { sendBeacon?: unknown }).sendBeacon;
      }
    }
  });
});
