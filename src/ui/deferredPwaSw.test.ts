import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initAppBootstrap } from "@/main";
import { mountNamesisApp } from "@/ui/app";
import { createDeferredPwaInstallController } from "@/ui/deferredPwaInstall";
import { createDeferredSwUpdateCoordinator } from "@/ui/deferredSwUpdate";
import { pwaInstallLoader, swUpdateLoader } from "@/ui/lazyModules";
import type { BeforeInstallPromptEvent } from "@/ui/pwaInstall";
import * as pwaInstallMod from "@/ui/pwaInstall";
import * as swUpdateMod from "@/ui/swUpdate";

function createMockBeforeInstallPromptEvent(): {
  event: BeforeInstallPromptEvent;
  promptSpy: ReturnType<typeof vi.fn>;
} {
  const promptSpy = vi.fn().mockResolvedValue(undefined);
  const ev = new Event("beforeinstallprompt", { cancelable: true }) as BeforeInstallPromptEvent;
  Object.defineProperty(ev, "prompt", { value: promptSpy, configurable: true });
  Object.defineProperty(ev, "userChoice", {
    value: Promise.resolve({ outcome: "accepted" as const, platform: "web" }),
    configurable: true,
  });
  return { event: ev, promptSpy };
}

describe("deferred PWA install and SW update boot stubs", () => {
  let root: HTMLDivElement;

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState({}, "", "/");
    document.body.innerHTML = "";
    root = document.createElement("div");
    root.id = "app";
    document.body.appendChild(root);
  });

  afterEach(() => {
    // Restore cached loaders for subsequent tests in the same worker
    pwaInstallLoader.register(pwaInstallMod);
    swUpdateLoader.register(swUpdateMod);
    document.body.innerHTML = "";
    window.localStorage.clear();
    window.sessionStorage.clear();
    vi.restoreAllMocks();
  });

  it("captures early beforeinstallprompt before hydration and enables the Home install button once pwaInstall hydrates", async () => {
    pwaInstallLoader.reset();

    const pwaInstall = createDeferredPwaInstallController();
    const disposeApp = mountNamesisApp(root, { pwaInstall });

    try {
      // Before hydration, Home install bar is hidden
      expect(pwaInstall.getState().canInstallOnHome).toBe(false);
      const installBar = root.querySelector<HTMLElement>("#home-install-bar");
      expect(installBar?.hidden).toBe(true);

      // Fire beforeinstallprompt BEFORE deferred pwaInstall module loads
      const { event, promptSpy } = createMockBeforeInstallPromptEvent();
      window.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);

      // Now hydrate the deferred pwaInstall module
      await pwaInstall.hydrate();

      expect(pwaInstall.getState().mode).toBe("native");
      expect(pwaInstall.getState().canInstallOnHome).toBe(true);
      expect(installBar?.hidden).toBe(false);

      const installBtnAfter = root.querySelector<HTMLButtonElement>("#btn-home-install");
      expect(installBtnAfter).not.toBeNull();

      installBtnAfter?.click();
      await vi.waitFor(() => {
        expect(promptSpy).toHaveBeenCalledTimes(1);
      });
    } finally {
      disposeApp();
      pwaInstall.dispose();
    }
  });

  it("replays buffered registration, screen phase, and notifyUpdateAvailable when swUpdate hydrates", async () => {
    swUpdateLoader.reset();

    const reloadSpy = vi.fn();
    const postMessageSpy = vi.fn();
    const fakeRegistration = {
      waiting: { postMessage: postMessageSpy, state: "installed" },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as ServiceWorkerRegistration;

    const swUpdate = createDeferredSwUpdateCoordinator({ reload: reloadSpy });
    const disposeApp = mountNamesisApp(root, { reloadPage: reloadSpy, swUpdate });

    try {
      // Buffer registration and active gameplay phase before hydration
      swUpdate.setScreenPhase("room", "input");
      swUpdate.attachRegistration(fakeRegistration);

      await swUpdate.hydrate();

      // Suppressed during active gameplay phase ("input")
      expect(swUpdate.getState().updateAvailable).toBe(true);
      expect(swUpdate.getState().shouldShowPrompt).toBe(false);

      // Transition to safe phase ("results") -> surfaces update toast
      swUpdate.setScreenPhase("room", "results");
      expect(swUpdate.getState().shouldShowPrompt).toBe(true);
      const toastBanner = root.querySelector<HTMLElement>("#toast-banner");
      expect(toastBanner?.dataset.toastTag).toBe("sw-update");
    } finally {
      disposeApp();
      swUpdate.dispose();
    }
  });

  it("cleans up early listeners and skips real controller creation if disposed before hydration resolves", async () => {
    pwaInstallLoader.reset();
    swUpdateLoader.reset();

    const pwaInstall = createDeferredPwaInstallController();
    const swUpdate = createDeferredSwUpdateCoordinator({ reload: vi.fn() });

    const pwaHydrate = pwaInstall.hydrate();
    const swHydrate = swUpdate.hydrate();

    pwaInstall.dispose();
    swUpdate.dispose();

    await Promise.all([pwaHydrate, swHydrate]);

    // After dispose, firing beforeinstallprompt must not be intercepted by the disposed stub
    const { event } = createMockBeforeInstallPromptEvent();
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  });

  it("preserves synchronous injected test doubles via BootstrapOptions.swUpdate", () => {
    swUpdateLoader.reset();

    const injectedSwUpdate = swUpdateMod.createSwUpdateCoordinator({
      serviceWorker: null,
      reload: vi.fn(),
    });
    const attachSpy = vi.spyOn(injectedSwUpdate, "attachRegistration");

    const cleanup = initAppBootstrap({
      mount: vi.fn(() => () => {}),
      reload: vi.fn(),
      swUpdate: injectedSwUpdate,
      registerServiceWorker: async () => null,
    });

    try {
      expect(injectedSwUpdate.getState().phase).toBe("home");
      expect(attachSpy).not.toThrow();
    } finally {
      cleanup();
      injectedSwUpdate.dispose();
    }
  });
});
