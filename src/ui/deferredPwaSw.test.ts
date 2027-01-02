import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { t } from "@/i18n";
import { initAppBootstrap } from "@/main";
import { mountNamesisApp } from "@/ui/app";
import { createDeferredPwaInstallController } from "@/ui/deferredPwaInstall";
import { createDeferredSwUpdateCoordinator } from "@/ui/deferredSwUpdate";
import { pwaInstallLoader, swUpdateLoader } from "@/ui/loaders/componentLoaders";
import type { BeforeInstallPromptEvent } from "@/ui/pwaInstall";
import * as pwaInstallMod from "@/ui/pwaInstall";
import { modalLaunchersLoader } from "@/ui/shell/deferredModalLaunchers";
import * as modalLaunchersMod from "@/ui/shell/modalLaunchers";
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
    modalLaunchersLoader.register(modalLaunchersMod);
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

  it("surfaces the update toast and reloads once when swUpdateLoader.load() rejects in a safe phase", async () => {
    swUpdateLoader.reset();
    vi.spyOn(swUpdateLoader, "load").mockRejectedValue(
      new TypeError("Failed to fetch swUpdate chunk"),
    );

    const reloadSpy = vi.fn();
    const postMessageSpy = vi.fn();
    const fakeRegistration = {
      waiting: { postMessage: postMessageSpy, state: "installed" },
    } as unknown as ServiceWorkerRegistration;

    const swUpdate = createDeferredSwUpdateCoordinator({ reload: reloadSpy });
    const listener = vi.fn();
    const unsub = swUpdate.subscribe(listener);
    const disposeApp = mountNamesisApp(root, { reloadPage: reloadSpy, swUpdate });

    try {
      swUpdate.attachRegistration(fakeRegistration);
      swUpdate.notifyUpdateAvailable({ forceResurface: true });
      await Promise.resolve();
      await Promise.resolve();

      expect(swUpdate.getState().updateAvailable).toBe(true);
      expect(swUpdate.getState().shouldShowPrompt).toBe(true);
      expect(listener).toHaveBeenCalledWith(
        expect.objectContaining({
          updateAvailable: true,
          shouldShowPrompt: true,
          phase: "home",
        }),
      );

      const toastBanner = root.querySelector<HTMLElement>("#toast-banner")!;
      expect(toastBanner.classList.contains("opacity-100")).toBe(true);
      expect(toastBanner.dataset.toastTag).toBe("sw-update");

      // Clicking Update invokes SKIP_WAITING best-effort and reloads exactly once
      toastBanner.querySelector<HTMLButtonElement>('[data-toast-action="true"]')?.click();
      expect(postMessageSpy).toHaveBeenCalledWith({ type: "SKIP_WAITING" });
      expect(reloadSpy).toHaveBeenCalledTimes(1);

      // Duplicate applyUpdate calls are ignored
      swUpdate.applyUpdate();
      expect(reloadSpy).toHaveBeenCalledTimes(1);
    } finally {
      unsub();
      disposeApp();
      swUpdate.dispose();
    }
  });

  it("keeps toast hidden during active gameplay phases and handles dismiss/resurface in fallback mode", async () => {
    swUpdateLoader.reset();
    vi.spyOn(swUpdateLoader, "load").mockRejectedValue(
      new TypeError("Failed to fetch swUpdate chunk"),
    );

    const swUpdate = createDeferredSwUpdateCoordinator({ reload: vi.fn() });
    const disposeApp = mountNamesisApp(root, { swUpdate });

    try {
      swUpdate.setScreenPhase("room", "input");
      swUpdate.notifyUpdateAvailable({ forceResurface: true });
      await Promise.resolve();
      await Promise.resolve();

      expect(swUpdate.getState().updateAvailable).toBe(true);
      expect(swUpdate.getState().shouldShowPrompt).toBe(false);
      expect(root.querySelector<HTMLElement>("#toast-banner")?.dataset.toastTag).not.toBe(
        "sw-update",
      );

      // Still hidden in countdown and finalizing
      swUpdate.setScreenPhase("room", "countdown");
      expect(swUpdate.getState().shouldShowPrompt).toBe(false);
      swUpdate.setScreenPhase("room", "finalizing");
      expect(swUpdate.getState().shouldShowPrompt).toBe(false);

      // Safe phase ("results") surfaces the toast
      swUpdate.setScreenPhase("room", "results");
      expect(swUpdate.getState().shouldShowPrompt).toBe(true);
      expect(root.querySelector<HTMLElement>("#toast-banner")?.dataset.toastTag).toBe("sw-update");

      // Dismiss hides the toast and persists across non-resurface safe phases ("lobby")
      swUpdate.dismissPrompt();
      expect(swUpdate.getState().dismissed).toBe(true);
      expect(swUpdate.getState().shouldShowPrompt).toBe(false);

      swUpdate.setScreenPhase("room", "lobby");
      expect(swUpdate.getState().dismissed).toBe(true);
      expect(swUpdate.getState().shouldShowPrompt).toBe(false);

      // Resurface phase ("podium") clears dismissed and shows prompt again
      swUpdate.setScreenPhase("room", "podium");
      expect(swUpdate.getState().dismissed).toBe(false);
      expect(swUpdate.getState().shouldShowPrompt).toBe(true);

      // Dismiss again, then return to "home" -> resurfaces
      swUpdate.dismissPrompt();
      expect(swUpdate.getState().shouldShowPrompt).toBe(false);
      swUpdate.setScreenPhase("home", null);
      expect(swUpdate.getState().dismissed).toBe(false);
      expect(swUpdate.getState().shouldShowPrompt).toBe(true);

      // Dismiss again, then forceResurface: true -> resurfaces immediately
      swUpdate.dismissPrompt();
      expect(swUpdate.getState().shouldShowPrompt).toBe(false);
      swUpdate.notifyUpdateAvailable({ forceResurface: true });
      expect(swUpdate.getState().dismissed).toBe(false);
      expect(swUpdate.getState().shouldShowPrompt).toBe(true);
    } finally {
      disposeApp();
      swUpdate.dispose();
    }
  });

  it("invokes fallbackReload when applyUpdate triggers hydration that rejects and guards against duplicates", async () => {
    swUpdateLoader.reset();
    let rejectLoad!: (err: unknown) => void;
    vi.spyOn(swUpdateLoader, "load").mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectLoad = reject;
        }),
    );

    const fallbackReloadSpy = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    const swUpdate = createDeferredSwUpdateCoordinator({ fallbackReload: fallbackReloadSpy });

    try {
      swUpdate.notifyUpdateAvailable();
      swUpdate.applyUpdate();
      // Duplicate call while hydration is still in-flight is ignored
      swUpdate.applyUpdate();
      expect(swUpdate.getState().applyingUpdate).toBe(true);
      expect(fallbackReloadSpy).not.toHaveBeenCalled();

      rejectLoad(new TypeError("Chunk 404"));
      await Promise.resolve();
      await Promise.resolve();

      // First fallbackReload returned false -> applyingUpdate resets so user can retry
      expect(fallbackReloadSpy).toHaveBeenCalledTimes(1);
      expect(swUpdate.getState().applyingUpdate).toBe(false);

      // Retry after hydrateFailed runs synchronously and guards against further calls
      swUpdate.applyUpdate();
      expect(fallbackReloadSpy).toHaveBeenCalledTimes(2);
      expect(swUpdate.getState().applyingUpdate).toBe(true);

      swUpdate.applyUpdate();
      expect(fallbackReloadSpy).toHaveBeenCalledTimes(2);
    } finally {
      swUpdate.dispose();
    }
  });

  it("hands off cleanly to realCoordinator without redundant listener emission when state matches fallback", async () => {
    swUpdateLoader.reset();

    const swUpdate = createDeferredSwUpdateCoordinator({ reload: vi.fn() });
    const listener = vi.fn();
    const unsub = swUpdate.subscribe(listener);

    try {
      swUpdate.notifyUpdateAvailable({ forceResurface: true });
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenLastCalledWith(
        expect.objectContaining({
          updateAvailable: true,
          shouldShowPrompt: true,
          phase: "home",
          dismissed: false,
          applyingUpdate: false,
        }),
      );

      await swUpdate.hydrate();

      // Hydrated state matches the already-emitted fallback state -> no duplicate notification
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      unsub();
      swUpdate.dispose();
    }
  });

  it("buffers checkForUpdate() before hydration and executes registration.update() once hydrated without eager chunk load", async () => {
    swUpdateLoader.reset();
    const loadSpy = vi.spyOn(swUpdateLoader, "load");

    const updateSpy = vi.fn().mockResolvedValue(undefined);
    const fakeRegistration = {
      waiting: null,
      installing: null,
      update: updateSpy,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as ServiceWorkerRegistration;

    const swUpdate = createDeferredSwUpdateCoordinator({ reload: vi.fn() });
    try {
      swUpdate.attachRegistration(fakeRegistration);
      swUpdate.checkForUpdate();

      // Buffering checkForUpdate must not eagerly import swUpdate.ts or call update() yet
      expect(loadSpy).not.toHaveBeenCalled();
      expect(updateSpy).not.toHaveBeenCalled();

      await swUpdate.hydrate();

      expect(updateSpy).toHaveBeenCalledTimes(1);
    } finally {
      swUpdate.dispose();
    }
  });

  it("delegates applyPreloadUpdate() without loading swUpdate chunk when unhydrated and reloads on controllerchange", () => {
    swUpdateLoader.reset();
    const loadSpy = vi.spyOn(swUpdateLoader, "load");
    const controllerListeners = new Set<() => void>();
    const swContainer = {
      controller: {},
      addEventListener: (event: string, fn: () => void) => {
        if (event === "controllerchange") controllerListeners.add(fn);
      },
      removeEventListener: (event: string, fn: () => void) => {
        if (event === "controllerchange") controllerListeners.delete(fn);
      },
    } as unknown as ServiceWorkerContainer;

    const postMessageSpy = vi.fn();
    const reloadSpy = vi.fn();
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

    const swUpdate = createDeferredSwUpdateCoordinator({
      serviceWorker: swContainer,
      reload: reloadSpy,
    });
    try {
      swUpdate.attachRegistration(fakeRegistration);
      swUpdate.applyPreloadUpdate();

      expect(loadSpy).not.toHaveBeenCalled();
      expect(postMessageSpy).toHaveBeenCalledWith({ type: "SKIP_WAITING" });
      expect(reloadSpy).not.toHaveBeenCalled();

      for (const fn of controllerListeners) fn();
      for (const fn of controllerListeners) fn();
      expect(reloadSpy).toHaveBeenCalledTimes(1);
    } finally {
      swUpdate.dispose();
    }
  });

  it("retries injected deferred swUpdate hydration on online recovery, checks for updates, and surfaces updatefound/waiting toast", async () => {
    swUpdateLoader.reset();
    const onLineSpy = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const loadSpy = vi
      .spyOn(swUpdateLoader, "load")
      .mockRejectedValueOnce(new TypeError("Offline: failed to fetch swUpdate chunk"))
      .mockResolvedValueOnce(swUpdateMod);

    const regListeners = new Map<string, Set<() => void>>();
    const workerListeners = new Map<string, Set<() => void>>();
    const installingWorker = {
      state: "installing" as ServiceWorkerState,
      postMessage: vi.fn(),
      addEventListener: (event: string, fn: () => void) => {
        const set = workerListeners.get(event) ?? new Set<() => void>();
        set.add(fn);
        workerListeners.set(event, set);
      },
      removeEventListener: (event: string, fn: () => void) => {
        workerListeners.get(event)?.delete(fn);
      },
    };

    const fakeRegistration = {
      waiting: null as ServiceWorker | null,
      installing: null as ServiceWorker | null,
      update: vi.fn().mockImplementation(async () => {
        fakeRegistration.installing = installingWorker as unknown as ServiceWorker;
        for (const fn of regListeners.get("updatefound") ?? []) fn();
      }),
      addEventListener: (event: string, fn: () => void) => {
        const set = regListeners.get(event) ?? new Set<() => void>();
        set.add(fn);
        regListeners.set(event, set);
      },
      removeEventListener: (event: string, fn: () => void) => {
        regListeners.get(event)?.delete(fn);
      },
    };

    const swContainer = {
      controller: { state: "activated" },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as ServiceWorkerContainer;

    const reloadSpy = vi.fn();
    const swUpdate = createDeferredSwUpdateCoordinator({
      serviceWorker: swContainer,
      reload: reloadSpy,
    });
    const disposeApp = mountNamesisApp(root, { reloadPage: reloadSpy, swUpdate });

    try {
      // Simulate offline boot: registration attaches and initial hydration fails
      swUpdate.attachRegistration(fakeRegistration as unknown as ServiceWorkerRegistration);
      await swUpdate.hydrate();
      expect(loadSpy).toHaveBeenCalledTimes(1);
      expect(fakeRegistration.update).not.toHaveBeenCalled();
      expect(swUpdate.getState().updateAvailable).toBe(false);

      // Reconnect: online event retries hydration on injected swUpdate and replays checkForUpdate
      onLineSpy.mockReturnValue(true);
      window.dispatchEvent(new Event("online"));

      await vi.waitFor(() => {
        expect(loadSpy).toHaveBeenCalledTimes(2);
        expect(fakeRegistration.update).toHaveBeenCalledTimes(1);
      });

      // Transition installing worker to installed -> waiting prompt surfaces
      installingWorker.state = "installed";
      fakeRegistration.waiting = installingWorker as unknown as ServiceWorker;
      fakeRegistration.installing = null;
      for (const fn of workerListeners.get("statechange") ?? []) fn();

      await vi.waitFor(() => {
        expect(swUpdate.getState().updateAvailable).toBe(true);
        expect(swUpdate.getState().shouldShowPrompt).toBe(true);
        const toastBanner = root.querySelector<HTMLElement>("#toast-banner");
        expect(toastBanner?.dataset.toastTag).toBe("sw-update");
        expect(toastBanner?.classList.contains("opacity-100")).toBe(true);
      });
    } finally {
      disposeApp();
      swUpdate.dispose();
    }
  });

  it("retries swUpdate hydration across flaky online transitions and surfaces a waiting worker on recovery", async () => {
    swUpdateLoader.reset();
    const onLineSpy = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const loadSpy = vi
      .spyOn(swUpdateLoader, "load")
      .mockRejectedValueOnce(new TypeError("Offline boot"))
      .mockRejectedValueOnce(new TypeError("Flaky reconnect"))
      .mockResolvedValueOnce(swUpdateMod);

    const fakeRegistration = {
      waiting: {
        state: "installed",
        postMessage: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
      installing: null,
      update: vi.fn().mockResolvedValue(undefined),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as ServiceWorkerRegistration;

    const swUpdate = createDeferredSwUpdateCoordinator({ reload: vi.fn() });
    const disposeApp = mountNamesisApp(root, { swUpdate });

    try {
      swUpdate.attachRegistration(fakeRegistration);
      await swUpdate.hydrate();
      expect(loadSpy).toHaveBeenCalledTimes(1);
      expect(swUpdate.getState().updateAvailable).toBe(false);

      // First online transition still fails due to flaky network
      onLineSpy.mockReturnValue(true);
      window.dispatchEvent(new Event("online"));
      expect(loadSpy).toHaveBeenCalledTimes(2);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(swUpdate.getState().updateAvailable).toBe(false);

      // Go offline and come back online -> retry succeeds and surfaces waiting worker
      onLineSpy.mockReturnValue(false);
      window.dispatchEvent(new Event("offline"));
      onLineSpy.mockReturnValue(true);
      window.dispatchEvent(new Event("online"));

      await vi.waitFor(() => {
        expect(loadSpy).toHaveBeenCalledTimes(3);
        expect(swUpdate.getState().updateAvailable).toBe(true);
        expect(swUpdate.getState().shouldShowPrompt).toBe(true);
        expect(root.querySelector<HTMLElement>("#toast-banner")?.dataset.toastTag).toBe(
          "sw-update",
        );
      });
    } finally {
      disposeApp();
      swUpdate.dispose();
    }
  });

  it("retries injected deferred pwaInstall hydration on online recovery and surfaces Home install CTA", async () => {
    pwaInstallLoader.reset();
    const onLineSpy = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const loadSpy = vi
      .spyOn(pwaInstallLoader, "load")
      .mockRejectedValueOnce(new TypeError("Offline: failed to fetch pwaInstall chunk"))
      .mockResolvedValueOnce(pwaInstallMod);

    const pwaInstall = createDeferredPwaInstallController();
    const disposeApp = mountNamesisApp(root, { pwaInstall });

    try {
      // Early beforeinstallprompt fires before initial offline hydration (lazy buffering stays intact)
      const { event, promptSpy } = createMockBeforeInstallPromptEvent();
      window.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      expect(loadSpy).not.toHaveBeenCalled();

      // Initial offline hydration fails
      await pwaInstall.hydrate();
      expect(loadSpy).toHaveBeenCalledTimes(1);
      expect(pwaInstall.getState().canInstallOnHome).toBe(false);
      const installBar = root.querySelector<HTMLElement>("#home-install-bar");
      expect(installBar?.hidden).toBe(true);

      // Online recovery retries hydration and surfaces the Home install button
      onLineSpy.mockReturnValue(true);
      window.dispatchEvent(new Event("online"));

      await vi.waitFor(() => {
        expect(loadSpy).toHaveBeenCalledTimes(2);
        expect(pwaInstall.getState().mode).toBe("native");
        expect(pwaInstall.getState().canInstallOnHome).toBe(true);
        expect(installBar?.hidden).toBe(false);
      });

      root.querySelector<HTMLButtonElement>("#btn-home-install")?.click();
      await vi.waitFor(() => {
        expect(promptSpy).toHaveBeenCalledTimes(1);
      });
    } finally {
      disposeApp();
      pwaInstall.dispose();
    }
  });

  it("retries deferred pwaInstall hydration when beforeinstallprompt fires after a failed load without breaking pre-hydration lazy buffering", async () => {
    pwaInstallLoader.reset();
    const loadSpy = vi
      .spyOn(pwaInstallLoader, "load")
      .mockRejectedValueOnce(new TypeError("Offline: failed to fetch pwaInstall chunk"))
      .mockResolvedValueOnce(pwaInstallMod);

    const pwaInstall = createDeferredPwaInstallController();
    const disposeApp = mountNamesisApp(root, { pwaInstall });

    try {
      // Before any hydration attempt (hydrateFailed === false), beforeinstallprompt stays lazy
      const early = createMockBeforeInstallPromptEvent();
      window.dispatchEvent(early.event);
      expect(loadSpy).not.toHaveBeenCalled();

      // Initial hydration fails -> sets hydrateFailed = true
      await pwaInstall.hydrate();
      expect(loadSpy).toHaveBeenCalledTimes(1);
      expect(pwaInstall.getState().canInstallOnHome).toBe(false);

      // Later beforeinstallprompt after failed load triggers hydrate() and enables install bar
      const later = createMockBeforeInstallPromptEvent();
      window.dispatchEvent(later.event);
      expect(later.event.defaultPrevented).toBe(true);

      await vi.waitFor(() => {
        expect(loadSpy).toHaveBeenCalledTimes(2);
        expect(pwaInstall.getState().mode).toBe("native");
        expect(pwaInstall.getState().canInstallOnHome).toBe(true);
        expect(root.querySelector<HTMLElement>("#home-install-bar")?.hidden).toBe(false);
      });
    } finally {
      disposeApp();
      pwaInstall.dispose();
    }
  });

  it("ignores online and beforeinstallprompt hydration retries on disposed stubs", async () => {
    pwaInstallLoader.reset();
    swUpdateLoader.reset();
    const onLineSpy = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const pwaLoadSpy = vi
      .spyOn(pwaInstallLoader, "load")
      .mockRejectedValueOnce(new TypeError("Offline pwaInstall"));
    const swLoadSpy = vi
      .spyOn(swUpdateLoader, "load")
      .mockRejectedValueOnce(new TypeError("Offline swUpdate"));

    const pwaInstall = createDeferredPwaInstallController();
    const swUpdate = createDeferredSwUpdateCoordinator({ reload: vi.fn() });
    const disposeApp = mountNamesisApp(root, { pwaInstall, swUpdate });

    await Promise.all([pwaInstall.hydrate(), swUpdate.hydrate()]);
    expect(pwaLoadSpy).toHaveBeenCalledTimes(1);
    expect(swLoadSpy).toHaveBeenCalledTimes(1);

    disposeApp();
    pwaInstall.dispose();
    swUpdate.dispose();

    onLineSpy.mockReturnValue(true);
    window.dispatchEvent(new Event("online"));

    const { event } = createMockBeforeInstallPromptEvent();
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);

    await Promise.resolve();
    await Promise.resolve();
    expect(pwaLoadSpy).toHaveBeenCalledTimes(1);
    expect(swLoadSpy).toHaveBeenCalledTimes(1);
  });

  it("invokes native prompt() synchronously when modalLaunchersLoader is unloaded without loading modalLaunchers", async () => {
    modalLaunchersLoader.reset();
    const modalLoadSpy = vi.spyOn(modalLaunchersLoader, "load");

    const pwaInstall = createDeferredPwaInstallController();
    const disposeApp = mountNamesisApp(root, { pwaInstall });

    try {
      const { event, promptSpy } = createMockBeforeInstallPromptEvent();
      window.dispatchEvent(event);
      await pwaInstall.hydrate();

      expect(pwaInstall.getState().mode).toBe("native");
      const installBtn = root.querySelector<HTMLButtonElement>("#btn-home-install");
      expect(installBtn).not.toBeNull();

      // Must invoke prompt() synchronously inside the click turn without loading modalLaunchers
      installBtn?.click();
      expect(promptSpy).toHaveBeenCalledTimes(1);
      expect(modalLoadSpy).not.toHaveBeenCalled();
    } finally {
      disposeApp();
      pwaInstall.dispose();
    }
  });

  it("still invokes native prompt() synchronously when modalLaunchersLoader.load() rejects", async () => {
    modalLaunchersLoader.reset();
    const modalLoadSpy = vi
      .spyOn(modalLaunchersLoader, "load")
      .mockRejectedValue(new TypeError("Offline: failed to fetch modalLaunchers chunk"));

    const pwaInstall = createDeferredPwaInstallController();
    const disposeApp = mountNamesisApp(root, { pwaInstall });

    try {
      const { event, promptSpy } = createMockBeforeInstallPromptEvent();
      window.dispatchEvent(event);
      await pwaInstall.hydrate();

      root.querySelector<HTMLButtonElement>("#btn-home-install")?.click();
      expect(promptSpy).toHaveBeenCalledTimes(1);
      expect(modalLoadSpy).not.toHaveBeenCalled();
    } finally {
      disposeApp();
      pwaInstall.dispose();
    }
  });

  it("displays localized pwa.guideLoadErr toast on iOS install tap when modalLaunchersLoader.load() rejects", async () => {
    const iosUserAgents = [
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/125.0.6422.80 Mobile/15E148 Safari/604.1",
    ];

    for (const userAgent of iosUserAgents) {
      modalLaunchersLoader.reset();
      const modalLoadSpy = vi
        .spyOn(modalLaunchersLoader, "load")
        .mockRejectedValue(new TypeError("Offline: failed to fetch modalLaunchers chunk"));

      const pwaInstall = createDeferredPwaInstallController({
        nav: { userAgent },
      });
      const disposeApp = mountNamesisApp(root, { pwaInstall });

      try {
        await pwaInstall.hydrate();
        expect(root.querySelector<HTMLElement>("#home-install-bar")?.hidden).toBe(false);

        root.querySelector<HTMLButtonElement>("#btn-home-install")?.click();

        await vi.waitFor(() => {
          expect(modalLoadSpy).toHaveBeenCalledTimes(1);
          const toastBanner = root.querySelector<HTMLElement>("#toast-banner");
          expect(toastBanner?.classList.contains("opacity-100")).toBe(true);
          expect(toastBanner?.textContent).toContain(t("pwa.guideLoadErr"));
        });
      } finally {
        disposeApp();
        pwaInstall.dispose();
        modalLoadSpy.mockRestore();
      }
    }
  });

  it("surfaces localized error toast when another deferred modal action fails to load modalLaunchers", async () => {
    modalLaunchersLoader.reset();
    vi.spyOn(modalLaunchersLoader, "load").mockRejectedValue(
      new TypeError("Offline: failed to fetch modalLaunchers chunk"),
    );

    const disposeApp = mountNamesisApp(root);
    try {
      const privacyBtn = root.querySelector<HTMLButtonElement>("#btn-home-privacy");
      expect(privacyBtn).not.toBeNull();
      privacyBtn?.click();

      await vi.waitFor(() => {
        const toastBanner = root.querySelector<HTMLElement>("#toast-banner");
        expect(toastBanner?.classList.contains("opacity-100")).toBe(true);
        expect(toastBanner?.textContent).toContain(t("app.screenLoadErr"));
      });
    } finally {
      disposeApp();
    }
  });
});
