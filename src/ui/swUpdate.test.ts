import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/i18n";
import {
  __resetDiagnosticsForTests,
  type DiagnosticRecord,
  registerDiagnosticSink,
} from "@/telemetry/diagnostics";
import { mountNamesisApp } from "./app";
import { createToastController } from "./shell/toastController";
import {
  createSwUpdateCoordinator,
  DEFAULT_UPDATE_CHECK_COOLDOWN_MS,
  isResurfaceUpdatePhase,
  isSafeUpdatePhase,
} from "./swUpdate";

vi.mock("canvas-confetti", () => {
  const confettiFn = Object.assign(
    vi.fn(() => null),
    { reset: vi.fn() },
  );
  const confettiMock = Object.assign(confettiFn, {
    create: vi.fn(() => confettiFn),
  });
  return { default: confettiMock };
});

type Listener = (...args: unknown[]) => void;

interface MockWorker {
  state: ServiceWorkerState;
  postMessage: ReturnType<typeof vi.fn>;
  addEventListener: ReturnType<typeof vi.fn>;
  removeEventListener: ReturnType<typeof vi.fn>;
  emitStateChange: (nextState: ServiceWorkerState) => void;
}

function createMockWorker(initialState: ServiceWorkerState = "installing"): MockWorker {
  const listeners = new Map<string, Set<Listener>>();
  const worker: MockWorker = {
    state: initialState,
    postMessage: vi.fn(),
    addEventListener: vi.fn((event: string, fn: Listener) => {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(fn);
    }),
    removeEventListener: vi.fn((event: string, fn: Listener) => {
      listeners.get(event)?.delete(fn);
    }),
    emitStateChange(nextState: ServiceWorkerState) {
      worker.state = nextState;
      for (const fn of Array.from(listeners.get("statechange") ?? [])) {
        fn(new Event("statechange"));
      }
    },
  };
  return worker;
}

interface MockSwContainer {
  controller: ServiceWorker | null;
  addEventListener: ReturnType<typeof vi.fn>;
  removeEventListener: ReturnType<typeof vi.fn>;
  emitControllerChange: () => void;
}

function createMockSwContainer(hasController = true): MockSwContainer {
  const listeners = new Map<string, Set<Listener>>();
  return {
    controller: hasController ? ({} as ServiceWorker) : null,
    addEventListener: vi.fn((event: string, fn: Listener) => {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(fn);
    }),
    removeEventListener: vi.fn((event: string, fn: Listener) => {
      listeners.get(event)?.delete(fn);
    }),
    emitControllerChange() {
      for (const fn of Array.from(listeners.get("controllerchange") ?? [])) {
        fn(new Event("controllerchange"));
      }
    },
  };
}

interface MockRegistration {
  waiting: ServiceWorker | null;
  installing: ServiceWorker | null;
  update: ReturnType<typeof vi.fn>;
  addEventListener: ReturnType<typeof vi.fn>;
  removeEventListener: ReturnType<typeof vi.fn>;
  emitUpdateFound: (worker: MockWorker) => void;
}

function createMockRegistration(opts?: {
  waiting?: MockWorker | null;
  installing?: MockWorker | null;
  update?: ReturnType<typeof vi.fn>;
}): MockRegistration {
  const listeners = new Map<string, Set<Listener>>();
  const reg: MockRegistration = {
    waiting: (opts?.waiting ?? null) as unknown as ServiceWorker | null,
    installing: (opts?.installing ?? null) as unknown as ServiceWorker | null,
    update: opts?.update ?? vi.fn().mockResolvedValue(undefined),
    addEventListener: vi.fn((event: string, fn: Listener) => {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(fn);
    }),
    removeEventListener: vi.fn((event: string, fn: Listener) => {
      listeners.get(event)?.delete(fn);
    }),
    emitUpdateFound(worker: MockWorker) {
      reg.installing = worker as unknown as ServiceWorker;
      for (const fn of Array.from(listeners.get("updatefound") ?? [])) {
        fn(new Event("updatefound"));
      }
    },
  };
  return reg;
}

describe("createSwUpdateCoordinator", () => {
  it("classifies safe, active, and resurface phases accurately", () => {
    expect(isSafeUpdatePhase("home")).toBe(true);
    expect(isSafeUpdatePhase("lobby")).toBe(true);
    expect(isSafeUpdatePhase("results")).toBe(true);
    expect(isSafeUpdatePhase("podium")).toBe(true);
    expect(isSafeUpdatePhase("countdown")).toBe(false);
    expect(isSafeUpdatePhase("input")).toBe(false);
    expect(isSafeUpdatePhase("finalizing")).toBe(false);

    expect(isResurfaceUpdatePhase("home")).toBe(true);
    expect(isResurfaceUpdatePhase("podium")).toBe(true);
    expect(isResurfaceUpdatePhase("lobby")).toBe(false);
    expect(isResurfaceUpdatePhase("results")).toBe(false);
    expect(isResurfaceUpdatePhase("input")).toBe(false);
  });

  it("gracefully no-ops when navigator.serviceWorker is unsupported or registration is null", () => {
    const reload = vi.fn();
    const coordinator = createSwUpdateCoordinator({
      serviceWorker: null,
      reload,
    });

    expect(() => coordinator.attachRegistration(null)).not.toThrow();
    expect(() => coordinator.attachRegistration(undefined)).not.toThrow();
    expect(coordinator.getState()).toMatchObject({
      updateAvailable: false,
      shouldShowPrompt: false,
      phase: "home",
      dismissed: false,
    });
    expect(reload).not.toHaveBeenCalled();
    coordinator.dispose();
  });

  it("detects an already-waiting service worker immediately on attachRegistration", () => {
    const swContainer = createMockSwContainer(true);
    const waitingWorker = createMockWorker("installed");
    const registration = createMockRegistration({ waiting: waitingWorker });
    const listener = vi.fn();

    const coordinator = createSwUpdateCoordinator({
      serviceWorker: swContainer as unknown as ServiceWorkerContainer,
      reload: vi.fn(),
    });
    coordinator.subscribe(listener);
    coordinator.attachRegistration(registration as unknown as ServiceWorkerRegistration);

    expect(coordinator.getState()).toMatchObject({
      updateAvailable: true,
      shouldShowPrompt: true,
      phase: "home",
    });
    expect(listener).toHaveBeenCalledTimes(1);
    coordinator.dispose();
  });

  it("detects updatefound -> installed only when an active controller already exists", () => {
    const firstInstallContainer = createMockSwContainer(false);
    const firstReg = createMockRegistration();
    const firstCoord = createSwUpdateCoordinator({
      serviceWorker: firstInstallContainer as unknown as ServiceWorkerContainer,
      reload: vi.fn(),
    });
    firstCoord.attachRegistration(firstReg as unknown as ServiceWorkerRegistration);

    const firstWorker = createMockWorker("installing");
    firstReg.emitUpdateFound(firstWorker);
    firstWorker.emitStateChange("installed");
    expect(firstCoord.getState().updateAvailable).toBe(false);
    expect(firstCoord.getState().shouldShowPrompt).toBe(false);
    firstCoord.dispose();

    const updateContainer = createMockSwContainer(true);
    const updateReg = createMockRegistration();
    const updateCoord = createSwUpdateCoordinator({
      serviceWorker: updateContainer as unknown as ServiceWorkerContainer,
      reload: vi.fn(),
    });
    updateCoord.attachRegistration(updateReg as unknown as ServiceWorkerRegistration);

    const newWorker = createMockWorker("installing");
    updateReg.emitUpdateFound(newWorker);
    expect(updateCoord.getState().updateAvailable).toBe(false);
    newWorker.emitStateChange("installed");
    expect(updateCoord.getState().updateAvailable).toBe(true);
    expect(updateCoord.getState().shouldShowPrompt).toBe(true);
    updateCoord.dispose();
  });

  it("defers update prompt during countdown, input, and finalizing and shows on home, lobby, results, podium", () => {
    const swContainer = createMockSwContainer(true);
    const waitingWorker = createMockWorker("installed");
    const registration = createMockRegistration({ waiting: waitingWorker });
    const coordinator = createSwUpdateCoordinator({
      serviceWorker: swContainer as unknown as ServiceWorkerContainer,
      reload: vi.fn(),
    });

    coordinator.setScreenPhase("room", "countdown");
    coordinator.attachRegistration(registration as unknown as ServiceWorkerRegistration);
    expect(coordinator.getState().updateAvailable).toBe(true);
    expect(coordinator.getState().shouldShowPrompt).toBe(false);

    coordinator.setScreenPhase("room", "input");
    expect(coordinator.getState().shouldShowPrompt).toBe(false);

    coordinator.setScreenPhase("room", "finalizing");
    expect(coordinator.getState().shouldShowPrompt).toBe(false);

    coordinator.setScreenPhase("room", "results");
    expect(coordinator.getState().shouldShowPrompt).toBe(true);

    coordinator.setScreenPhase("room", "countdown");
    expect(coordinator.getState().shouldShowPrompt).toBe(false);

    coordinator.setScreenPhase("room", "podium");
    expect(coordinator.getState().shouldShowPrompt).toBe(true);

    coordinator.setScreenPhase("room", "lobby");
    expect(coordinator.getState().shouldShowPrompt).toBe(true);

    coordinator.setScreenPhase("home", null);
    expect(coordinator.getState().shouldShowPrompt).toBe(true);

    coordinator.dispose();
  });

  it("sends SKIP_WAITING and reloads at most once on controllerchange", () => {
    const swContainer = createMockSwContainer(true);
    const waitingWorker = createMockWorker("installed");
    const registration = createMockRegistration({ waiting: waitingWorker });
    const reload = vi.fn();

    const coordinator = createSwUpdateCoordinator({
      serviceWorker: swContainer as unknown as ServiceWorkerContainer,
      reload,
    });
    coordinator.attachRegistration(registration as unknown as ServiceWorkerRegistration);

    // Unprompted controllerchange must not reload unexpectedly
    swContainer.emitControllerChange();
    expect(reload).not.toHaveBeenCalled();

    // User clicks Update -> sends SKIP_WAITING, waits for controllerchange
    coordinator.applyUpdate();
    expect(waitingWorker.postMessage).toHaveBeenCalledTimes(1);
    expect(waitingWorker.postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" });
    expect(reload).not.toHaveBeenCalled();

    // Multiple controllerchange events trigger at most one reload
    swContainer.emitControllerChange();
    swContainer.emitControllerChange();
    expect(reload).toHaveBeenCalledTimes(1);

    coordinator.dispose();
  });

  it("falls back to cooldown-guarded reload when applyUpdate is called without a waiting worker", () => {
    let allowReload = false;
    const fallbackReload = vi.fn(() => allowReload);
    const reload = vi.fn();

    const coordinator = createSwUpdateCoordinator({
      serviceWorker: null,
      reload,
      fallbackReload,
    });
    coordinator.notifyUpdateAvailable();

    // First attempt suppressed by cooldown -> does not lock out future retry
    coordinator.applyUpdate();
    expect(fallbackReload).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();

    // After cooldown expires -> reloads once and locks against double-reload
    allowReload = true;
    coordinator.applyUpdate();
    coordinator.applyUpdate();
    expect(fallbackReload).toHaveBeenCalledTimes(2);
    expect(reload).not.toHaveBeenCalled();

    coordinator.dispose();
  });

  it("hides toast on dismiss, keeps update pending, and re-surfaces on podium or home", () => {
    const swContainer = createMockSwContainer(true);
    const waitingWorker = createMockWorker("installed");
    const registration = createMockRegistration({ waiting: waitingWorker });
    const coordinator = createSwUpdateCoordinator({
      serviceWorker: swContainer as unknown as ServiceWorkerContainer,
      reload: vi.fn(),
    });

    coordinator.setScreenPhase("room", "lobby");
    coordinator.attachRegistration(registration as unknown as ServiceWorkerRegistration);
    expect(coordinator.getState().shouldShowPrompt).toBe(true);

    // Dismiss in lobby -> stays hidden across active rounds and intermediate results
    coordinator.dismissPrompt();
    expect(coordinator.getState().updateAvailable).toBe(true);
    expect(coordinator.getState().shouldShowPrompt).toBe(false);

    coordinator.setScreenPhase("room", "countdown");
    coordinator.setScreenPhase("room", "input");
    coordinator.setScreenPhase("room", "finalizing");
    coordinator.setScreenPhase("room", "results");
    expect(coordinator.getState().shouldShowPrompt).toBe(false);

    // Reaches podium -> re-surfaces
    coordinator.setScreenPhase("room", "podium");
    expect(coordinator.getState().shouldShowPrompt).toBe(true);

    // Dismiss on podium -> stays hidden on repeated podium syncs, then re-surfaces on home
    coordinator.dismissPrompt();
    expect(coordinator.getState().shouldShowPrompt).toBe(false);
    coordinator.setScreenPhase("room", "podium");
    expect(coordinator.getState().shouldShowPrompt).toBe(false);

    coordinator.setScreenPhase("home", null);
    expect(coordinator.getState().shouldShowPrompt).toBe(true);

    coordinator.dispose();
  });

  it("ignores re-entrant applyUpdate calls while already applying an update", () => {
    const swContainer = createMockSwContainer(true);
    const waitingWorker = createMockWorker("installed");
    const registration = createMockRegistration({ waiting: waitingWorker });
    const reload = vi.fn();

    const coordinator = createSwUpdateCoordinator({
      serviceWorker: swContainer as unknown as ServiceWorkerContainer,
      reload,
    });
    coordinator.attachRegistration(registration as unknown as ServiceWorkerRegistration);

    coordinator.applyUpdate();
    coordinator.applyUpdate();
    coordinator.applyUpdate();

    expect(coordinator.getState().applyingUpdate).toBe(true);
    expect(waitingWorker.postMessage).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();

    swContainer.emitControllerChange();
    expect(reload).toHaveBeenCalledTimes(1);
    coordinator.dispose();
  });

  it("falls back to reload when the waiting worker transitions to redundant after SKIP_WAITING", () => {
    vi.useFakeTimers();
    try {
      const swContainer = createMockSwContainer(true);
      const waitingWorker = createMockWorker("installed");
      const registration = createMockRegistration({ waiting: waitingWorker });
      const reload = vi.fn();

      const coordinator = createSwUpdateCoordinator({
        serviceWorker: swContainer as unknown as ServiceWorkerContainer,
        reload,
      });
      coordinator.attachRegistration(registration as unknown as ServiceWorkerRegistration);

      coordinator.applyUpdate();
      expect(waitingWorker.postMessage).toHaveBeenCalledTimes(1);
      expect(reload).not.toHaveBeenCalled();

      waitingWorker.emitStateChange("redundant");
      expect(reload).toHaveBeenCalledTimes(1);
      expect(waitingWorker.removeEventListener).toHaveBeenCalledWith(
        "statechange",
        expect.any(Function),
      );

      // Timeout and late controllerchange must not double-reload
      vi.advanceTimersByTime(10_000);
      swContainer.emitControllerChange();
      expect(reload).toHaveBeenCalledTimes(1);
      coordinator.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("falls back to reload immediately without posting SKIP_WAITING if waiting worker is already redundant", () => {
    const swContainer = createMockSwContainer(true);
    const waitingWorker = createMockWorker("redundant");
    const registration = createMockRegistration({ waiting: waitingWorker });
    const reload = vi.fn();

    const coordinator = createSwUpdateCoordinator({
      serviceWorker: swContainer as unknown as ServiceWorkerContainer,
      reload,
    });
    coordinator.attachRegistration(registration as unknown as ServiceWorkerRegistration);

    coordinator.applyUpdate();
    expect(waitingWorker.postMessage).not.toHaveBeenCalled();
    expect(reload).toHaveBeenCalledTimes(1);
    coordinator.dispose();
  });

  it("falls back to reload after activationTimeoutMs when controllerchange never fires", () => {
    vi.useFakeTimers();
    try {
      const swContainer = createMockSwContainer(true);
      const waitingWorker = createMockWorker("installed");
      const registration = createMockRegistration({ waiting: waitingWorker });
      const reload = vi.fn();

      const coordinator = createSwUpdateCoordinator({
        serviceWorker: swContainer as unknown as ServiceWorkerContainer,
        reload,
      });
      coordinator.attachRegistration(registration as unknown as ServiceWorkerRegistration);

      coordinator.applyUpdate();
      expect(waitingWorker.postMessage).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(4_999);
      expect(reload).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1);
      expect(reload).toHaveBeenCalledTimes(1);
      expect(waitingWorker.removeEventListener).toHaveBeenCalledWith(
        "statechange",
        expect.any(Function),
      );

      // Subsequent controllerchange or redundant events must not double-reload
      waitingWorker.emitStateChange("redundant");
      swContainer.emitControllerChange();
      expect(reload).toHaveBeenCalledTimes(1);
      coordinator.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears activation fallback timeout and listener on controllerchange and dispose", () => {
    vi.useFakeTimers();
    try {
      const swContainer = createMockSwContainer(true);
      const waitingWorker = createMockWorker("installed");
      const registration = createMockRegistration({ waiting: waitingWorker });
      const reload = vi.fn();

      const coordinator = createSwUpdateCoordinator({
        serviceWorker: swContainer as unknown as ServiceWorkerContainer,
        reload,
        activationTimeoutMs: 2_000,
      });
      coordinator.attachRegistration(registration as unknown as ServiceWorkerRegistration);

      coordinator.applyUpdate();
      coordinator.dispose();

      vi.advanceTimersByTime(5_000);
      waitingWorker.emitStateChange("redundant");
      swContainer.emitControllerChange();
      expect(reload).not.toHaveBeenCalled();
      expect(waitingWorker.removeEventListener).toHaveBeenCalledWith(
        "statechange",
        expect.any(Function),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("throttles checkForUpdate() to once per cooldown window and allows a new check after cooldown expires", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T12:00:00Z"));
    try {
      const registration = createMockRegistration();
      const coordinator = createSwUpdateCoordinator({
        serviceWorker: createMockSwContainer(true) as unknown as ServiceWorkerContainer,
        reload: vi.fn(),
      });
      coordinator.attachRegistration(registration as unknown as ServiceWorkerRegistration);

      coordinator.checkForUpdate();
      expect(registration.update).toHaveBeenCalledTimes(1);
      await Promise.resolve();
      await Promise.resolve();

      // Within the 15-minute default cooldown window -> skipped
      vi.advanceTimersByTime(DEFAULT_UPDATE_CHECK_COOLDOWN_MS - 1);
      coordinator.checkForUpdate();
      expect(registration.update).toHaveBeenCalledTimes(1);

      // Once cooldown elapses -> checks again
      vi.advanceTimersByTime(1);
      coordinator.checkForUpdate();
      expect(registration.update).toHaveBeenCalledTimes(2);

      coordinator.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("skips checkForUpdate() when unattached, offline, update is already available, or a check is in flight", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T12:00:00Z"));
    const originalOnLine = Object.getOwnPropertyDescriptor(navigator, "onLine");
    let online = false;
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      get: () => online,
    });

    try {
      let resolveUpdate!: () => void;
      const updateSpy = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveUpdate = resolve;
          }),
      );
      const registration = createMockRegistration({ update: updateSpy });
      const coordinator = createSwUpdateCoordinator({
        serviceWorker: createMockSwContainer(true) as unknown as ServiceWorkerContainer,
        reload: vi.fn(),
        updateCheckCooldownMs: 0,
      });

      // Unattached registration -> no-op
      coordinator.checkForUpdate();
      expect(updateSpy).not.toHaveBeenCalled();

      // Attached while offline -> skipped
      coordinator.attachRegistration(registration as unknown as ServiceWorkerRegistration);
      coordinator.checkForUpdate();
      expect(updateSpy).not.toHaveBeenCalled();

      // Online -> starts check; second call while in-flight -> skipped
      online = true;
      coordinator.checkForUpdate();
      coordinator.checkForUpdate();
      expect(updateSpy).toHaveBeenCalledTimes(1);

      // Once resolved, another check is allowed (cooldown is 0ms)
      resolveUpdate();
      await Promise.resolve();
      await Promise.resolve();

      // Once an update is already available -> skipped
      coordinator.notifyUpdateAvailable();
      coordinator.checkForUpdate();
      expect(updateSpy).toHaveBeenCalledTimes(1);

      coordinator.dispose();
    } finally {
      if (originalOnLine) {
        Object.defineProperty(navigator, "onLine", originalOnLine);
      } else {
        delete (navigator as { onLine?: unknown }).onLine;
      }
      vi.useRealTimers();
    }
  });

  it("catches registration.update() rejections and reports diagnostics without surfacing error banners", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T12:00:00Z"));
    __resetDiagnosticsForTests();
    const records: DiagnosticRecord[] = [];
    const unsubscribeSink = registerDiagnosticSink((record) => {
      records.push(record);
    });

    try {
      const updateError = new TypeError("Failed to fetch /sw.js");
      const updateSpy = vi.fn().mockRejectedValue(updateError);
      const registration = createMockRegistration({ update: updateSpy });
      const coordinator = createSwUpdateCoordinator({
        serviceWorker: createMockSwContainer(true) as unknown as ServiceWorkerContainer,
        reload: vi.fn(),
        updateCheckCooldownMs: 1_000,
      });
      coordinator.attachRegistration(registration as unknown as ServiceWorkerRegistration);

      expect(() => coordinator.checkForUpdate()).not.toThrow();
      await Promise.resolve();
      await Promise.resolve();

      expect(updateSpy).toHaveBeenCalledTimes(1);
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        scope: "ui.sw_update",
        metadata: expect.objectContaining({
          failureStage: "update_check",
        }),
      });
      expect(document.getElementById("namesis-runtime-error-banner")).toBeNull();

      // After cooldown, a subsequent check can still run cleanly
      vi.advanceTimersByTime(1_000);
      coordinator.checkForUpdate();
      expect(updateSpy).toHaveBeenCalledTimes(2);

      coordinator.dispose();
    } finally {
      unsubscribeSink();
      __resetDiagnosticsForTests();
      vi.useRealTimers();
    }
  });
});

describe("SW update toast UI integration", () => {
  let root: HTMLDivElement;

  beforeEach(async () => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    await setLocale("he", { persist: false });
    document.body.innerHTML = "";
    root = document.createElement("div");
    root.id = "app";
    document.body.appendChild(root);
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await setLocale("he", { persist: false });
    document.body.innerHTML = "";
  });

  it("renders a persistent RTL update toast with 44px touch targets, focus-visible outlines, Top Layer popover, and no focus stealing", () => {
    const swContainer = createMockSwContainer(true);
    const waitingWorker = createMockWorker("installed");
    const registration = createMockRegistration({ waiting: waitingWorker });
    const reloadSpy = vi.fn();
    const swUpdate = createSwUpdateCoordinator({
      serviceWorker: swContainer as unknown as ServiceWorkerContainer,
      reload: reloadSpy,
    });

    const dispose = mountNamesisApp(root, { reloadPage: reloadSpy, swUpdate });
    try {
      const roomInput = root.querySelector<HTMLInputElement>("#inp-room");
      roomInput?.focus();
      expect(document.activeElement).toBe(roomInput);

      swUpdate.attachRegistration(registration as unknown as ServiceWorkerRegistration);

      const toastBanner = root.querySelector<HTMLElement>("#toast-banner")!;
      expect(toastBanner.getAttribute("popover")).toBe("manual");
      expect(toastBanner.dataset.toastTag).toBe("sw-update");
      expect(toastBanner.classList.contains("opacity-100")).toBe(true);
      expect(toastBanner.textContent).toContain("גרסה חדשה של Namesis זמינה");

      // Focus remains on input (never stolen)
      expect(document.activeElement).toBe(roomInput);

      // Action & dismiss buttons keep >= 44px touch targets and focus-visible outlines
      const actionBtn = toastBanner.querySelector<HTMLButtonElement>('[data-toast-action="true"]')!;
      const dismissBtn = toastBanner.querySelector<HTMLButtonElement>(
        '[data-toast-dismiss="true"]',
      )!;
      expect(actionBtn.textContent?.trim()).toBe("עדכון עכשיו");
      expect(actionBtn.className).toContain("min-h-[44px]");
      expect(actionBtn.className).toContain("focus-visible:outline-2");
      expect(dismissBtn.className).toContain("min-h-[44px]");
      expect(dismissBtn.className).toContain("min-w-[44px]");
      expect(dismissBtn.className).toContain("focus-visible:outline-2");
      expect(dismissBtn.getAttribute("aria-label")).toBe("סגירת הודעת עדכון גרסה");

      // Clicking update sends SKIP_WAITING and reloads once on controllerchange
      actionBtn.click();
      expect(waitingWorker.postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" });
      expect(reloadSpy).not.toHaveBeenCalled();

      swContainer.emitControllerChange();
      swContainer.emitControllerChange();
      expect(reloadSpy).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
      swUpdate.dispose();
    }
  });

  it("persists across safe Home -> Lobby navigation, hides during active gameplay, and re-surfaces on Podium/Home after dismiss", async () => {
    vi.useFakeTimers();
    const swContainer = createMockSwContainer(true);
    const waitingWorker = createMockWorker("installed");
    const registration = createMockRegistration({ waiting: waitingWorker });
    const reloadSpy = vi.fn();
    const swUpdate = createSwUpdateCoordinator({
      serviceWorker: swContainer as unknown as ServiceWorkerContainer,
      reload: reloadSpy,
    });

    const dispose = mountNamesisApp(root, { reloadPage: reloadSpy, swUpdate });
    try {
      swUpdate.attachRegistration(registration as unknown as ServiceWorkerRegistration);

      const toastBanner = root.querySelector<HTMLElement>("#toast-banner")!;
      expect(toastBanner.classList.contains("opacity-100")).toBe(true);
      expect(toastBanner.dataset.toastTag).toBe("sw-update");

      // Transition Home -> Solo Lobby: toast persists across safe navigation
      root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
      expect(root.querySelector("#lobby-start-bar")).not.toBeNull();
      expect(toastBanner.classList.contains("opacity-100")).toBe(true);
      expect(toastBanner.dataset.toastTag).toBe("sw-update");

      // Dismiss in Lobby -> hides without reloading
      toastBanner.querySelector<HTMLButtonElement>('[data-toast-dismiss="true"]')!.click();
      expect(toastBanner.classList.contains("opacity-0")).toBe(true);
      expect(reloadSpy).not.toHaveBeenCalled();

      // Play a 3-round Solo match: toast stays hidden during countdown/input/finalizing/results
      root.querySelector<HTMLInputElement>('input[name="lobby-rounds"][value="3"]')!.click();
      root.querySelector<HTMLInputElement>('input[name="lobby-timer"][value="20"]')!.click();
      root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();

      // Countdown phase -> hidden
      expect(toastBanner.classList.contains("opacity-0")).toBe(true);

      for (let round = 1; round <= 3; round += 1) {
        await vi.advanceTimersByTimeAsync(3_500);
        // Input phase -> hidden
        expect(toastBanner.classList.contains("opacity-0")).toBe(true);
        await vi.advanceTimersByTimeAsync(21_000);
        root.querySelector<HTMLButtonElement>("#btn-skip-reveal")?.click();
        // Results phase -> still hidden because dismissed in lobby
        expect(toastBanner.classList.contains("opacity-0")).toBe(true);
        root.querySelector<HTMLButtonElement>("#btn-next-round")!.click();
      }

      // Podium phase -> re-surfaces!
      expect(root.querySelector("#podium-grid")).not.toBeNull();
      expect(toastBanner.classList.contains("opacity-100")).toBe(true);
      expect(toastBanner.dataset.toastTag).toBe("sw-update");

      // Dismiss on Podium, then exit to Home -> re-surfaces on Home!
      toastBanner.querySelector<HTMLButtonElement>('[data-toast-dismiss="true"]')!.click();
      expect(toastBanner.classList.contains("opacity-0")).toBe(true);

      root.querySelector<HTMLButtonElement>("#btn-podium-home")!.click();
      expect(root.querySelector("#btn-solo-quick-play")).not.toBeNull();
      expect(toastBanner.classList.contains("opacity-100")).toBe(true);
      expect(toastBanner.dataset.toastTag).toBe("sw-update");
    } finally {
      dispose();
      swUpdate.dispose();
    }
  });

  it("hides an undismissed update toast during active rounds and automatically re-shows on results", async () => {
    vi.useFakeTimers();
    const swContainer = createMockSwContainer(true);
    const waitingWorker = createMockWorker("installed");
    const registration = createMockRegistration({ waiting: waitingWorker });
    const swUpdate = createSwUpdateCoordinator({
      serviceWorker: swContainer as unknown as ServiceWorkerContainer,
      reload: vi.fn(),
    });

    const dispose = mountNamesisApp(root, { swUpdate });
    try {
      root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
      root.querySelector<HTMLInputElement>('input[name="lobby-rounds"][value="3"]')!.click();
      root.querySelector<HTMLInputElement>('input[name="lobby-timer"][value="20"]')!.click();
      root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();

      // Update arrives mid-countdown -> deferred
      swUpdate.attachRegistration(registration as unknown as ServiceWorkerRegistration);
      const toastBanner = root.querySelector<HTMLElement>("#toast-banner")!;
      expect(toastBanner.classList.contains("opacity-0")).toBe(true);

      // Enters input -> still deferred
      await vi.advanceTimersByTimeAsync(3_500);
      expect(toastBanner.classList.contains("opacity-0")).toBe(true);

      // Round ends -> enters results -> update toast appears!
      await vi.advanceTimersByTimeAsync(21_000);
      expect(toastBanner.classList.contains("opacity-100")).toBe(true);
      expect(toastBanner.dataset.toastTag).toBe("sw-update");
    } finally {
      dispose();
      swUpdate.dispose();
    }
  });

  it("updates visible update toast copy when switching UI locale between Hebrew and English", async () => {
    const swUpdate = createSwUpdateCoordinator({ serviceWorker: null, reload: vi.fn() });
    const dispose = mountNamesisApp(root, { swUpdate });
    try {
      swUpdate.notifyUpdateAvailable();
      const toastBanner = root.querySelector<HTMLElement>("#toast-banner")!;
      expect(toastBanner.textContent).toContain("גרסה חדשה של Namesis זמינה");

      await setLocale("en", { persist: false });
      expect(toastBanner.textContent).toContain("A new version of Namesis is available");
      expect(
        toastBanner.querySelector<HTMLButtonElement>('[data-toast-action="true"]')?.textContent,
      ).toBe("Update now");
    } finally {
      dispose();
      swUpdate.dispose();
    }
  });

  it("keeps createToastController persistent toasts open across multiple screen unmounts until dismissed", () => {
    const modalRoot = document.createElement("div");
    root.appendChild(modalRoot);
    const controller = createToastController(root, modalRoot);
    root.appendChild(controller.element);

    const onDismiss = vi.fn();
    controller.showToast("Update ready", {
      action: { label: "Update", onClick: vi.fn() },
      durationMs: 0,
      persistAcrossNav: true,
      tone: "update",
      tag: "sw-update",
      onDismiss,
    });

    controller.handleScreenUnmount();
    controller.handleScreenUnmount();
    expect(controller.getActiveTag()).toBe("sw-update");
    expect(onDismiss).not.toHaveBeenCalled();

    // Programmatic tag dismiss does NOT invoke onDismiss
    controller.dismissToastByTag("sw-update");
    expect(controller.getActiveTag()).toBeNull();
    expect(onDismiss).not.toHaveBeenCalled();

    // Re-show and click dismiss button -> invokes onDismiss once
    controller.showToast("Update ready", {
      action: { label: "Update", onClick: vi.fn() },
      durationMs: 0,
      persistAcrossNav: true,
      tone: "update",
      tag: "sw-update",
      onDismiss,
    });
    root.querySelector<HTMLButtonElement>('[data-toast-dismiss="true"]')?.click();
    expect(onDismiss).toHaveBeenCalledTimes(1);

    controller.dispose();
  });

  it("disables the update action button with localized updating copy while applyingUpdate is true", async () => {
    const swContainer = createMockSwContainer(true);
    const waitingWorker = createMockWorker("installed");
    const registration = createMockRegistration({ waiting: waitingWorker });
    const reloadSpy = vi.fn();
    const swUpdate = createSwUpdateCoordinator({
      serviceWorker: swContainer as unknown as ServiceWorkerContainer,
      reload: reloadSpy,
    });

    const dispose = mountNamesisApp(root, { reloadPage: reloadSpy, swUpdate });
    try {
      swUpdate.attachRegistration(registration as unknown as ServiceWorkerRegistration);

      const toastBanner = root.querySelector<HTMLElement>("#toast-banner")!;
      const initialBtn = toastBanner.querySelector<HTMLButtonElement>(
        '[data-toast-action="true"]',
      )!;
      expect(initialBtn.disabled).toBe(false);
      expect(initialBtn.textContent?.trim()).toBe("עדכון עכשיו");

      initialBtn.click();
      expect(waitingWorker.postMessage).toHaveBeenCalledTimes(1);

      const applyingBtnHe = toastBanner.querySelector<HTMLButtonElement>(
        '[data-toast-action="true"]',
      )!;
      expect(applyingBtnHe.disabled).toBe(true);
      expect(applyingBtnHe.textContent?.trim()).toBe("מעדכן...");

      // Clicking disabled button must not post duplicate SKIP_WAITING
      applyingBtnHe.click();
      expect(waitingWorker.postMessage).toHaveBeenCalledTimes(1);

      // Switching locale while applying preserves disabled state with English updating copy
      await setLocale("en", { persist: false });
      const applyingBtnEn = toastBanner.querySelector<HTMLButtonElement>(
        '[data-toast-action="true"]',
      )!;
      expect(applyingBtnEn.disabled).toBe(true);
      expect(applyingBtnEn.textContent?.trim()).toBe("Updating...");
    } finally {
      dispose();
      swUpdate.dispose();
    }
  });

  it("restores the sw-update toast after a transient toast closes in a safe phase, but keeps it hidden during active gameplay", async () => {
    vi.useFakeTimers();
    const swContainer = createMockSwContainer(true);
    const waitingWorker = createMockWorker("installed");
    const registration = createMockRegistration({ waiting: waitingWorker });
    const swUpdate = createSwUpdateCoordinator({
      serviceWorker: swContainer as unknown as ServiceWorkerContainer,
      reload: vi.fn(),
    });

    const dispose = mountNamesisApp(root, { swUpdate });
    try {
      swUpdate.attachRegistration(registration as unknown as ServiceWorkerRegistration);

      const toastBanner = root.querySelector<HTMLElement>("#toast-banner")!;
      expect(toastBanner.classList.contains("opacity-100")).toBe(true);
      expect(toastBanner.dataset.toastTag).toBe("sw-update");

      // Show a transient toast (offline chunk error) alongside sw-update in the info slot
      dispose.notifyOfflinePreloadError?.();
      expect(toastBanner.dataset.toastTag).toBe("sw-update");
      expect(toastBanner.querySelector<HTMLElement>('[data-toast-slot="info"]')?.hidden).toBe(
        false,
      );
      expect(toastBanner.textContent).toContain("אין חיבור לאינטרנט");

      // Once transient toast auto-hides (3200ms + 200ms fade), info slot clears while sw-update remains visible on Home
      await vi.advanceTimersByTimeAsync(3_500);
      expect(toastBanner.querySelector<HTMLElement>('[data-toast-slot="info"]')?.hidden).toBe(true);
      expect(toastBanner.classList.contains("opacity-100")).toBe(true);
      expect(toastBanner.dataset.toastTag).toBe("sw-update");

      // Start an active gameplay round (countdown) and trigger a transient toast
      root.querySelector<HTMLButtonElement>("#btn-solo-quick-play")!.click();
      root.querySelector<HTMLInputElement>('input[name="lobby-rounds"][value="3"]')!.click();
      root.querySelector<HTMLInputElement>('input[name="lobby-timer"][value="20"]')!.click();
      root.querySelector<HTMLButtonElement>("#btn-start-game")!.click();
      expect(toastBanner.classList.contains("opacity-0")).toBe(true);

      dispose.notifyOfflinePreloadError?.();
      expect(toastBanner.classList.contains("opacity-100")).toBe(true);

      // Transient toast closes during active gameplay (input phase) -> sw-update stays hidden
      await vi.advanceTimersByTimeAsync(3_500);
      expect(toastBanner.classList.contains("opacity-0")).toBe(true);
      expect(toastBanner.dataset.toastTag).toBeUndefined();
    } finally {
      dispose();
      swUpdate.dispose();
    }
  });

  it("supports disabled ToastAction and fires onIdle when a transient toast closes", async () => {
    vi.useFakeTimers();
    const modalRoot = document.createElement("div");
    root.appendChild(modalRoot);
    const onIdle = vi.fn();
    const controller = createToastController(root, modalRoot, { onIdle });
    root.appendChild(controller.element);

    const onClick = vi.fn();
    controller.showToast("Updating", {
      action: { label: "Updating...", disabled: true, onClick },
      durationMs: 0,
      tag: "sw-update",
    });

    const actionBtn = root.querySelector<HTMLButtonElement>('[data-toast-action="true"]')!;
    expect(actionBtn.disabled).toBe(true);
    actionBtn.click();
    expect(onClick).not.toHaveBeenCalled();

    // Replace with transient toast -> auto-hide triggers onIdle with null tag
    controller.showToast("Copied!", { durationMs: 1_000 });
    await vi.advanceTimersByTimeAsync(1_250);
    expect(onIdle).toHaveBeenCalledTimes(1);
    expect(onIdle).toHaveBeenCalledWith(null);

    controller.dispose();
  });

  it("invokes swUpdate.checkForUpdate() on visibilitychange to visible and online connectivity transitions", () => {
    const swUpdate = createSwUpdateCoordinator({ serviceWorker: null, reload: vi.fn() });
    const checkSpy = vi.spyOn(swUpdate, "checkForUpdate");
    const originalVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState");
    const originalOnLine = Object.getOwnPropertyDescriptor(navigator, "onLine");

    let visibilityState: DocumentVisibilityState = "hidden";
    let online = false;
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibilityState,
    });
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      get: () => online,
    });

    const dispose = mountNamesisApp(root, { swUpdate });
    try {
      // Hidden visibilitychange must not trigger checkForUpdate
      document.dispatchEvent(new Event("visibilitychange"));
      expect(checkSpy).not.toHaveBeenCalled();

      // Returning visible triggers checkForUpdate
      visibilityState = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
      expect(checkSpy).toHaveBeenCalledTimes(1);

      // Offline event must not trigger checkForUpdate
      online = false;
      window.dispatchEvent(new Event("offline"));
      expect(checkSpy).toHaveBeenCalledTimes(1);

      // Reconnecting online triggers checkForUpdate
      online = true;
      window.dispatchEvent(new Event("online"));
      expect(checkSpy).toHaveBeenCalledTimes(2);
    } finally {
      dispose();
      swUpdate.dispose();
      if (originalVisibility) {
        Object.defineProperty(document, "visibilityState", originalVisibility);
      } else {
        delete (document as { visibilityState?: unknown }).visibilityState;
      }
      if (originalOnLine) {
        Object.defineProperty(navigator, "onLine", originalOnLine);
      } else {
        delete (navigator as { onLine?: unknown }).onLine;
      }
    }
  });
});
