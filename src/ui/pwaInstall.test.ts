import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { resetI18nForTests, setLocale } from "@/i18n";
import {
  PWA_INSTALL_DISMISS_COOLDOWN_MS,
  PWA_INSTALL_DISMISSED_AT_STORAGE_KEY,
} from "@/network/protocol";
import {
  clearPwaInstallDismissedAt,
  isPwaInstallPromptInCooldown,
  loadPwaInstallDismissedAt,
  savePwaInstallDismissedAt,
} from "@/network/storage";
import { mountNamesisApp } from "./app";
import { openIosInstallGuideModal } from "./modals";
import {
  type BeforeInstallPromptChoiceResult,
  type BeforeInstallPromptEvent,
  createPwaInstallController,
  isIosDevice,
  isIosSafari,
  isStandaloneDisplayMode,
} from "./pwaInstall";
import { createHomeScreen } from "./screens/home";
import { createPodiumScreen } from "./screens/podium";

function createMockBeforeInstallPromptEvent(
  outcome: BeforeInstallPromptChoiceResult["outcome"] = "accepted",
): {
  event: BeforeInstallPromptEvent;
  promptSpy: ReturnType<typeof vi.fn>;
} {
  const promptSpy = vi.fn().mockResolvedValue(undefined);
  const ev = new Event("beforeinstallprompt", { cancelable: true }) as BeforeInstallPromptEvent;
  Object.defineProperty(ev, "prompt", { value: promptSpy, configurable: true });
  Object.defineProperty(ev, "userChoice", {
    value: Promise.resolve({ outcome, platform: "web" }),
    configurable: true,
  });
  return { event: ev, promptSpy };
}

function createMockMatchMedia(initialMatches: boolean) {
  let matches = initialMatches;
  const listeners = new Set<(ev: MediaQueryListEvent) => void>();

  const addEventListener = vi.fn((_type: string, listener: (ev: MediaQueryListEvent) => void) => {
    listeners.add(listener);
  });
  const removeEventListener = vi.fn(
    (_type: string, listener: (ev: MediaQueryListEvent) => void) => {
      listeners.delete(listener);
    },
  );

  const mql = {
    get matches() {
      return matches;
    },
    media: "(display-mode: standalone)",
    onchange: null,
    addEventListener,
    removeEventListener,
    dispatchEvent: () => true,
  } as unknown as MediaQueryList;

  const setMatches = (next: boolean) => {
    matches = next;
    const ev = { matches: next, media: "(display-mode: standalone)" } as MediaQueryListEvent;
    for (const listener of Array.from(listeners)) {
      listener(ev);
    }
  };

  return {
    matchMedia: vi.fn(() => mql),
    addEventListener,
    removeEventListener,
    setMatches,
  };
}

describe("PWA install storage cooldown helpers", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    window.localStorage.clear();
    vi.restoreAllMocks();
  });

  it("persists and evaluates 14-day cooldown safely", () => {
    expect(PWA_INSTALL_DISMISSED_AT_STORAGE_KEY).toBe("namesis_pwa_install_dismissed_at_v1");
    expect(PWA_INSTALL_DISMISS_COOLDOWN_MS).toBe(14 * 24 * 60 * 60 * 1000);
    expect(loadPwaInstallDismissedAt()).toBeNull();
    expect(isPwaInstallPromptInCooldown(1_000_000)).toBe(false);

    const dismissedAt = 1_700_000_000_000;
    expect(savePwaInstallDismissedAt(dismissedAt)).toBe(true);
    expect(loadPwaInstallDismissedAt()).toBe(dismissedAt);

    // Within 14 days
    expect(isPwaInstallPromptInCooldown(dismissedAt)).toBe(true);
    expect(isPwaInstallPromptInCooldown(dismissedAt + PWA_INSTALL_DISMISS_COOLDOWN_MS - 1)).toBe(
      true,
    );

    // Exactly at or past 14 days -> cooldown expired
    expect(isPwaInstallPromptInCooldown(dismissedAt + PWA_INSTALL_DISMISS_COOLDOWN_MS)).toBe(false);
    expect(isPwaInstallPromptInCooldown(dismissedAt + PWA_INSTALL_DISMISS_COOLDOWN_MS + 5000)).toBe(
      false,
    );

    // Corrupted values return null and never throw
    window.localStorage.setItem(PWA_INSTALL_DISMISSED_AT_STORAGE_KEY, "not-a-timestamp");
    expect(loadPwaInstallDismissedAt()).toBeNull();
    expect(isPwaInstallPromptInCooldown(dismissedAt + 1000)).toBe(false);

    clearPwaInstallDismissedAt();
    expect(window.localStorage.getItem(PWA_INSTALL_DISMISSED_AT_STORAGE_KEY)).toBeNull();
  });

  it("never throws when localStorage is blocked in private browsing", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("SecurityError");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new Error("SecurityError");
    });

    expect(loadPwaInstallDismissedAt()).toBeNull();
    expect(savePwaInstallDismissedAt(Date.now())).toBe(false);
    expect(isPwaInstallPromptInCooldown(Date.now())).toBe(false);
    expect(() => clearPwaInstallDismissedAt()).not.toThrow();
  });
});

describe("standalone and iOS Safari detection", () => {
  it("detects standalone mode via matchMedia and navigator.standalone", () => {
    const mmTrue = createMockMatchMedia(true);
    const mmFalse = createMockMatchMedia(false);

    expect(
      isStandaloneDisplayMode(
        {
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          matchMedia: mmTrue.matchMedia,
        },
        { standalone: false },
      ),
    ).toBe(true);

    expect(
      isStandaloneDisplayMode(
        {
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          matchMedia: mmFalse.matchMedia,
        },
        { standalone: true },
      ),
    ).toBe(true);

    expect(
      isStandaloneDisplayMode(
        {
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          matchMedia: mmFalse.matchMedia,
        },
        { standalone: false },
      ),
    ).toBe(false);
  });

  it("detects iOS Safari separately from iOS Chrome, Firefox, Edge, macOS, and Android", () => {
    // iPhone Safari -> true
    expect(
      isIosSafari({
        userAgent:
          "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
      }),
    ).toBe(true);

    // iPadOS desktop-mode Safari -> true
    expect(
      isIosDevice({
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15",
        platform: "MacIntel",
        maxTouchPoints: 5,
      }),
    ).toBe(true);
    expect(
      isIosSafari({
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15",
        platform: "MacIntel",
        maxTouchPoints: 5,
      }),
    ).toBe(true);

    // iOS Chrome (CriOS) -> false
    expect(
      isIosSafari({
        userAgent:
          "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/125.0.6422.80 Mobile/15E148 Safari/604.1",
      }),
    ).toBe(false);

    // iOS Firefox (FxiOS) -> false
    expect(
      isIosSafari({
        userAgent:
          "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/126.0 Mobile/15E148 Safari/605.1.15",
      }),
    ).toBe(false);

    // iOS Edge (EdgiOS) -> false
    expect(
      isIosSafari({
        userAgent:
          "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) EdgiOS/125.0.2535.67 Mobile/15E148 Safari/605.1.15",
      }),
    ).toBe(false);

    // Desktop macOS Safari (maxTouchPoints: 0) -> false
    expect(
      isIosSafari({
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15",
        platform: "MacIntel",
        maxTouchPoints: 0,
      }),
    ).toBe(false);

    // Android Chrome -> false
    expect(
      isIosSafari({
        userAgent:
          "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.6422.113 Mobile Safari/537.36",
      }),
    ).toBe(false);
  });
});

describe("createPwaInstallController", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    window.localStorage.clear();
    vi.restoreAllMocks();
  });

  it("captures beforeinstallprompt, enforces single-use prompt(), and re-enables only on new event", async () => {
    const mm = createMockMatchMedia(false);
    const target = new EventTarget();
    const controller = createPwaInstallController({
      win: {
        addEventListener: target.addEventListener.bind(target) as Window["addEventListener"],
        removeEventListener: target.removeEventListener.bind(
          target,
        ) as Window["removeEventListener"],
        matchMedia: mm.matchMedia,
      },
      nav: {
        userAgent:
          "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/125.0.0.0 Mobile Safari/537.36",
      },
    });

    expect(controller.getState().mode).toBe("none");
    expect(controller.getState().canInstallOnHome).toBe(false);
    expect(controller.getState().canShowPodiumPrompt).toBe(false);

    const first = createMockBeforeInstallPromptEvent("dismissed");
    target.dispatchEvent(first.event);

    expect(first.event.defaultPrevented).toBe(true);
    expect(controller.getState().mode).toBe("native");
    expect(controller.getState().canInstallOnHome).toBe(true);
    expect(controller.getState().canShowPodiumPrompt).toBe(true);

    // Single-use prompt() call
    const outcome1 = await controller.triggerNativeInstall();
    expect(outcome1).toBe("dismissed");
    expect(first.promptSpy).toHaveBeenCalledTimes(1);
    expect(controller.getState().mode).toBe("none");
    expect(controller.getState().canInstallOnHome).toBe(false);

    // Second invocation without a fresh beforeinstallprompt returns unavailable
    const outcome2 = await controller.triggerNativeInstall();
    expect(outcome2).toBe("unavailable");
    expect(first.promptSpy).toHaveBeenCalledTimes(1);

    // Fresh beforeinstallprompt re-enables native install
    const second = createMockBeforeInstallPromptEvent("accepted");
    target.dispatchEvent(second.event);
    expect(controller.getState().mode).toBe("native");
    expect(controller.getState().canInstallOnHome).toBe(true);

    const outcome3 = await controller.triggerNativeInstall();
    expect(outcome3).toBe("accepted");
    expect(second.promptSpy).toHaveBeenCalledTimes(1);

    controller.dispose();
  });

  it("clears prompt, marks installed, and fires onInstalled callback on appinstalled", () => {
    const mm = createMockMatchMedia(false);
    const target = new EventTarget();
    const onInstalled = vi.fn();

    const controller = createPwaInstallController({
      win: {
        addEventListener: target.addEventListener.bind(target) as Window["addEventListener"],
        removeEventListener: target.removeEventListener.bind(
          target,
        ) as Window["removeEventListener"],
        matchMedia: mm.matchMedia,
      },
      nav: { userAgent: "Mozilla/5.0 Chrome/125.0.0.0 Safari/537.36" },
    });
    controller.onInstalled(onInstalled);

    const { event } = createMockBeforeInstallPromptEvent("accepted");
    target.dispatchEvent(event);
    expect(controller.getState().mode).toBe("native");

    target.dispatchEvent(new Event("appinstalled"));
    expect(onInstalled).toHaveBeenCalledTimes(1);
    expect(controller.getState().isInstalled).toBe(true);
    expect(controller.getState().mode).toBe("none");
    expect(controller.getState().canInstallOnHome).toBe(false);
    expect(controller.getState().canShowPodiumPrompt).toBe(false);

    controller.dispose();
  });

  it("reactively hides install surfaces when display-mode switches to standalone", () => {
    const mm = createMockMatchMedia(false);
    const target = new EventTarget();
    const states: string[] = [];

    const controller = createPwaInstallController({
      win: {
        addEventListener: target.addEventListener.bind(target) as Window["addEventListener"],
        removeEventListener: target.removeEventListener.bind(
          target,
        ) as Window["removeEventListener"],
        matchMedia: mm.matchMedia,
      },
      nav: {
        userAgent:
          "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Version/17.5 Mobile/15E148 Safari/604.1",
      },
    });

    expect(controller.getState().mode).toBe("ios-safari");
    expect(controller.getState().canInstallOnHome).toBe(true);

    controller.subscribe((s) => states.push(`${s.isStandalone}:${s.mode}`));
    mm.setMatches(true);

    expect(controller.getState().isStandalone).toBe(true);
    expect(controller.getState().isInstalled).toBe(true);
    expect(controller.getState().mode).toBe("none");
    expect(controller.getState().canInstallOnHome).toBe(false);
    expect(controller.getState().canShowPodiumPrompt).toBe(false);
    expect(states).toContain("true:none");
    expect(mm.addEventListener).toHaveBeenCalledTimes(1);
    expect(mm.addEventListener).toHaveBeenCalledWith("change", expect.any(Function));

    controller.dispose();

    expect(mm.removeEventListener).toHaveBeenCalledTimes(1);
    expect(mm.removeEventListener).toHaveBeenCalledWith(
      "change",
      mm.addEventListener.mock.calls[0]?.[1],
    );
  });

  it("handles throwing or unavailable matchMedia safely during init and dispose", () => {
    const target = new EventTarget();
    const controller = createPwaInstallController({
      win: {
        addEventListener: target.addEventListener.bind(target) as Window["addEventListener"],
        removeEventListener: target.removeEventListener.bind(
          target,
        ) as Window["removeEventListener"],
        matchMedia: () => {
          throw new Error("matchMedia blocked");
        },
      },
      nav: {
        userAgent: "Mozilla/5.0 Chrome/125.0.0.0 Safari/537.36",
      },
    });

    expect(controller.getState().isStandalone).toBe(false);
    expect(() => controller.dispose()).not.toThrow();
  });

  it("suppresses Podium prompt for 14 days on dismiss while keeping Home install available", () => {
    let fakeNow = 1_700_000_000_000;
    const mm = createMockMatchMedia(false);
    const iosNav = {
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Version/17.5 Mobile/15E148 Safari/604.1",
    };

    const target1 = new EventTarget();
    const controller1 = createPwaInstallController({
      win: {
        addEventListener: target1.addEventListener.bind(target1) as Window["addEventListener"],
        removeEventListener: target1.removeEventListener.bind(
          target1,
        ) as Window["removeEventListener"],
        matchMedia: mm.matchMedia,
      },
      nav: iosNav,
      now: () => fakeNow,
    });

    expect(controller1.getState().canInstallOnHome).toBe(true);
    expect(controller1.getState().canShowPodiumPrompt).toBe(true);

    controller1.dismissPodiumPrompt();
    expect(controller1.getState().canInstallOnHome).toBe(true);
    expect(controller1.getState().canShowPodiumPrompt).toBe(false);
    expect(loadPwaInstallDismissedAt()).toBe(fakeNow);
    controller1.dispose();

    // Simulate reload 13 days later -> Podium still suppressed, Home still available
    fakeNow += PWA_INSTALL_DISMISS_COOLDOWN_MS - 60_000;
    const target2 = new EventTarget();
    const controller2 = createPwaInstallController({
      win: {
        addEventListener: target2.addEventListener.bind(target2) as Window["addEventListener"],
        removeEventListener: target2.removeEventListener.bind(
          target2,
        ) as Window["removeEventListener"],
        matchMedia: mm.matchMedia,
      },
      nav: iosNav,
      now: () => fakeNow,
    });
    expect(controller2.getState().canInstallOnHome).toBe(true);
    expect(controller2.getState().canShowPodiumPrompt).toBe(false);
    controller2.dispose();

    // Simulate reload after 14 days -> Podium re-enabled
    fakeNow += 120_000;
    const target3 = new EventTarget();
    const controller3 = createPwaInstallController({
      win: {
        addEventListener: target3.addEventListener.bind(target3) as Window["addEventListener"],
        removeEventListener: target3.removeEventListener.bind(
          target3,
        ) as Window["removeEventListener"],
        matchMedia: mm.matchMedia,
      },
      nav: iosNav,
      now: () => fakeNow,
    });
    expect(controller3.getState().canInstallOnHome).toBe(true);
    expect(controller3.getState().canShowPodiumPrompt).toBe(true);
    controller3.dispose();
  });
});

describe("Home, Podium, iOS guide modal, and app integration", () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetI18nForTests();
    document.body.innerHTML = "";
  });

  afterEach(() => {
    window.localStorage.clear();
    resetI18nForTests();
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  it("renders compact Home install button with <bdi dir='ltr'> and updates via setInstallMode", () => {
    const onInstallClick = vi.fn();
    const home = createHomeScreen(
      {
        initialRoomCode: "",
        initialNickname: "",
        isDeepLinked: false,
        isJoining: false,
        errorMessage: "",
        installMode: "native",
      },
      {
        onSoloQuickPlay: vi.fn(),
        onCreateHostRoom: vi.fn(),
        onJoinRoom: vi.fn(),
        onClearDeepLink: vi.fn(),
        onInstallClick,
      },
    );
    document.body.appendChild(home.element);

    const bar = document.getElementById("home-install-bar");
    const btn = document.getElementById("btn-home-install");
    expect(bar?.hidden).toBe(false);
    expect(btn?.querySelector('bdi[dir="ltr"]')?.textContent).toBe("Namesis");

    btn?.click();
    expect(onInstallClick).toHaveBeenCalledTimes(1);

    home.setInstallMode("none");
    expect(bar?.hidden).toBe(true);

    home.dispose?.();
  });

  it("renders dismissible Podium install card and invokes dismissal callback", () => {
    const room = createRoomState("ABCD", { roundsCount: 3 });
    room.phase = "podium";
    room.players = {
      p1: {
        id: "p1",
        nickname: "דנה",
        isHost: true,
        isBot: false,
        score: 100,
        connected: true,
        streak: 1,
        joinedMidRound: false,
        validRounds: 1,
        firstPlaceCount: 1,
        bestRarityCount: 12,
        avatarEmoji: "🦊",
        avatarColor: "indigo",
      },
    };

    const onInstallClick = vi.fn();
    const onDismissInstallPrompt = vi.fn();
    const podium = createPodiumScreen(
      room,
      "host",
      "p1",
      "https://namesis.app",
      {
        onPlayAgain: vi.fn(),
        onReturnHome: vi.fn(),
        onNotify: vi.fn(),
        onPlayCue: vi.fn(),
        onInstallClick,
        onDismissInstallPrompt,
      },
      {
        installMode: "native",
        showInstallPrompt: true,
        suppressCelebration: true,
      },
    );
    document.body.appendChild(podium.element);

    const card = document.getElementById("podium-install-card");
    const installBtn = document.getElementById("btn-podium-install");
    const dismissBtn = document.getElementById("btn-podium-install-dismiss");
    expect(card?.hidden).toBe(false);
    expect(card?.querySelector('bdi[dir="ltr"]')?.textContent).toBe("Namesis");

    installBtn?.click();
    expect(onInstallClick).toHaveBeenCalledTimes(1);

    dismissBtn?.click();
    expect(onDismissInstallPrompt).toHaveBeenCalledTimes(1);
    expect(card?.hidden).toBe(true);

    podium.dispose?.();
  });

  it("opens accessible iOS Safari guide <dialog> with RTL Hebrew steps, <bdi dir='ltr'>, and Escape dismissal", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const onClose = vi.fn();

    const modal = openIosInstallGuideModal(container, onClose);
    const dialog = modal.element;
    expect(dialog.id).toBe("ios-install-guide-dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.getAttribute("aria-labelledby")).toBe("ios-install-guide-title");
    expect(dialog.getAttribute("aria-describedby")).toBe("ios-install-guide-desc");

    const steps = dialog.querySelectorAll("ol > li");
    expect(steps).toHaveLength(3);
    expect(steps[1]?.textContent).toContain("הוסף למסך הבית");

    const bdiTexts = Array.from(dialog.querySelectorAll('bdi[dir="ltr"]')).map(
      (node) => node.textContent,
    );
    expect(bdiTexts).toContain("Namesis");
    expect(bdiTexts).toContain("Safari");
    expect(bdiTexts).toContain("Add to Home Screen");

    // Escape / cancel closes the modal cleanly
    dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.getElementById("ios-install-guide-dialog")).toBeNull();

    // Verify English locale rendering omits the duplicate parenthetical hint
    await setLocale("en");
    const enModal = openIosInstallGuideModal(container);
    expect(enModal.element.textContent).toContain("Add Namesis to Home Screen");
    expect(enModal.element.textContent).toContain("Got it");

    const enSteps = enModal.element.querySelectorAll("ol > li");
    expect(enSteps).toHaveLength(3);
    const enStep2Text = enSteps[1]?.textContent ?? "";
    expect(enStep2Text).toContain("Scroll the share sheet and tap Add to Home Screen.");
    expect(enStep2Text).not.toContain("(Add to Home Screen)");

    const enBdiTexts = Array.from(enModal.element.querySelectorAll('bdi[dir="ltr"]')).map(
      (node) => node.textContent,
    );
    expect(enBdiTexts).toContain("Namesis");
    expect(enBdiTexts).toContain("Safari");
    expect(enBdiTexts).not.toContain("Add to Home Screen");
    enModal.close();
  });

  it("wires mountNamesisApp to show Home install button on beforeinstallprompt and toast on appinstalled", async () => {
    const root = document.createElement("div");
    document.body.appendChild(root);

    const mm = createMockMatchMedia(false);
    const target = new EventTarget();
    const pwaInstall = createPwaInstallController({
      win: {
        addEventListener: target.addEventListener.bind(target) as Window["addEventListener"],
        removeEventListener: target.removeEventListener.bind(
          target,
        ) as Window["removeEventListener"],
        matchMedia: mm.matchMedia,
      },
      nav: {
        userAgent:
          "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/125.0.0.0 Mobile Safari/537.36",
      },
    });

    const cleanup = mountNamesisApp(root, { pwaInstall });

    const bar = root.querySelector<HTMLElement>("#home-install-bar");
    const btn = root.querySelector<HTMLButtonElement>("#btn-home-install");
    expect(bar?.hidden).toBe(true);

    // Fire beforeinstallprompt after mount -> Home button appears in-place
    const { event, promptSpy } = createMockBeforeInstallPromptEvent("accepted");
    target.dispatchEvent(event);
    expect(bar?.hidden).toBe(false);

    // Clicking triggers native prompt
    btn?.click();
    await Promise.resolve();
    expect(promptSpy).toHaveBeenCalledTimes(1);

    // Fire appinstalled -> hides install surface & displays confirmation toast
    target.dispatchEvent(new Event("appinstalled"));
    expect(bar?.hidden).toBe(true);
    expect(root.querySelector("#toast-region")?.textContent).toContain("Namesis");

    cleanup();
    pwaInstall.dispose();
  });
});
