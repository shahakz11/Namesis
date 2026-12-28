import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import {
  initAppBootstrap,
  isBenignRuntimeError,
  type NamesisBootController,
  PRELOAD_RELOAD_COOLDOWN_MS,
  PRELOAD_RELOAD_STORAGE_KEY,
  renderStartupRecoveryCard,
  showRuntimeRecoveryBanner,
} from "./main";

describe("src/main.ts startup & runtime error recovery", () => {
  let root: HTMLDivElement;
  let cleanup: (() => void) | null = null;
  let markMountedSpy: Mock<() => void>;
  let showFailureSpy: Mock<() => void>;

  beforeEach(() => {
    window.sessionStorage.clear();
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
    vi.useRealTimers();
    vi.restoreAllMocks();
    window.sessionStorage.clear();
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
    expect(secondEvent.defaultPrevented).toBe(false);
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
});

describe("index.html async fonts & browser compatibility banner", () => {
  const indexHtml = readFileSync(resolve(process.cwd(), "index.html"), "utf8");

  it("loads Google Fonts Rubik asynchronously with media=print swap and noscript fallback", () => {
    expect(indexHtml).toMatch(
      /<link[^>]*href="https:\/\/fonts\.googleapis\.com\/css2\?family=Rubik[^"]*"[^>]*rel="stylesheet"[^>]*media="print"[^>]*onload="this\.media='all'"/,
    );
    expect(indexHtml).toMatch(
      /<noscript>[\s\S]*?<link[^>]*href="https:\/\/fonts\.googleapis\.com\/css2\?family=Rubik[^"]*"[^>]*rel="stylesheet"/,
    );
  });

  it("includes an ES5-safe compatibility check, nomodule fallback, and plain inline-CSS RTL Hebrew banner", () => {
    expect(indexHtml).toContain('id="namesis-browser-banner"');
    expect(indexHtml).toContain('CSS.supports("color", "oklch(0.5 0.1 180)")');
    expect(indexHtml).toContain('CSS.supports("color", "color-mix(in oklab, white, black)")');
    expect(indexHtml).toMatch(/<script\s+nomodule>/);

    const bannerMatch = indexHtml.match(
      /<div[\s\S]*?id="namesis-browser-banner"[\s\S]*?<\/div>\s*<\/div>/,
    );
    expect(bannerMatch).not.toBeNull();
    const bannerHtml = bannerMatch![0];
    expect(bannerHtml).toContain('dir="rtl"');
    expect(bannerHtml).toContain('role="alert"');
    expect(bannerHtml).not.toContain("oklch(");
    expect(bannerHtml).not.toContain("color-mix(");
    expect(bannerHtml).not.toMatch(/\bclass="/);
  });
});
