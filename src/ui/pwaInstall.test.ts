import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoomState } from "@/engine/room";
import { resetI18nForTests, setLocale, t } from "@/i18n";
import {
  PWA_INSTALL_DISMISS_COOLDOWN_MS,
  PWA_INSTALL_DISMISSED_AT_STORAGE_KEY,
} from "@/network/protocol";
import {
  isPwaInstallPromptInCooldown,
  loadPwaInstallDismissedAt,
  savePwaInstallDismissedAt,
} from "@/network/pwaInstallStorage";
import { markHowToPlaySeen } from "@/network/storage/preferences";
import { mountNamesisApp } from "./app";
import { openIosInstallGuideModal } from "./modals";
import {
  type BeforeInstallPromptChoiceResult,
  type BeforeInstallPromptEvent,
  createPwaInstallController,
  detectIosInstallBrowser,
  isIosDevice,
  isIosInstallMode,
  isIosSafari,
  isStandaloneDisplayMode,
} from "./pwaInstall";
import { createHomeScreen } from "./screens/home";
import { createPodiumScreen } from "./screens/podium";
import { modalLaunchersLoader } from "./shell/deferredModalLaunchers";
import * as modalLaunchersMod from "./shell/modalLaunchers";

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
  });

  it("never throws when localStorage is blocked in private browsing", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("SecurityError");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });

    expect(loadPwaInstallDismissedAt()).toBeNull();
    expect(savePwaInstallDismissedAt(Date.now())).toBe(false);
    expect(isPwaInstallPromptInCooldown(Date.now())).toBe(false);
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

  it("detects supported iOS install browsers (Safari, Chrome, Edge, Firefox) and excludes WebViews and pre-16.4 third-party browsers", () => {
    expect(isIosInstallMode("ios-safari")).toBe(true);
    expect(isIosInstallMode("ios-browser")).toBe(true);
    expect(isIosInstallMode("native")).toBe(false);
    expect(isIosInstallMode("none")).toBe(false);

    // Safari on iOS 17.5 and older iOS 15.8 -> "safari"
    expect(
      detectIosInstallBrowser({
        userAgent:
          "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
      }),
    ).toBe("safari");
    expect(
      detectIosInstallBrowser({
        userAgent:
          "Mozilla/5.0 (iPhone; CPU iPhone OS 15_8 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.6 Mobile/15E148 Safari/604.1",
      }),
    ).toBe("safari");

    // iPadOS desktop-mode Safari & Chrome
    expect(
      detectIosInstallBrowser({
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15",
        platform: "MacIntel",
        maxTouchPoints: 5,
      }),
    ).toBe("safari");
    expect(
      detectIosInstallBrowser({
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/125.0.6422.80 Safari/605.1.15",
        platform: "MacIntel",
        maxTouchPoints: 5,
      }),
    ).toBe("chrome");

    // Chrome, Edge, Firefox on iOS 16.4+ -> respective browser
    expect(
      detectIosInstallBrowser({
        userAgent:
          "Mozilla/5.0 (iPhone; CPU iPhone OS 16_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/125.0.6422.80 Mobile/15E148 Safari/604.1",
      }),
    ).toBe("chrome");
    expect(
      detectIosInstallBrowser({
        userAgent:
          "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) EdgiOS/125.0.2535.67 Mobile/15E148 Safari/605.1.15",
      }),
    ).toBe("edge");
    expect(
      detectIosInstallBrowser({
        userAgent:
          "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/126.0 Mobile/15E148 Safari/605.1.15",
      }),
    ).toBe("firefox");

    // Pre-16.4 iOS for third-party browsers -> null
    expect(
      detectIosInstallBrowser({
        userAgent:
          "Mozilla/5.0 (iPhone; CPU iPhone OS 16_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/112.0.5615.46 Mobile/15E148 Safari/604.1",
      }),
    ).toBeNull();
    expect(
      detectIosInstallBrowser({
        userAgent:
          "Mozilla/5.0 (iPhone; CPU iPhone OS 15_8 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) EdgiOS/112.0.1722.48 Mobile/15E148 Safari/605.1.15",
      }),
    ).toBeNull();
    expect(
      detectIosInstallBrowser({
        userAgent:
          "Mozilla/5.0 (iPad; CPU OS 16_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/112.0 Mobile/15E148 Safari/605.1.15",
      }),
    ).toBeNull();

    // In-app WebViews and unsupported browsers -> null
    for (const webViewUa of [
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Safari/604.1 [FBAN/FBIOS;FBAV/450.0.0]",
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Safari/604.1 Instagram 320.0.0",
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Safari/604.1 Line/14.3.0",
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) GSA/312.0.624267070 Mobile/15E148 Safari/604.1",
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) OPiOS/4.5.0 Mobile/15E148 Safari/604.1",
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 DuckDuckGo/7 Mobile/15E148 Safari/604.1",
    ]) {
      expect(detectIosInstallBrowser({ userAgent: webViewUa })).toBeNull();
    }

    // Desktop macOS & Android -> null
    expect(
      detectIosInstallBrowser({
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15",
        platform: "MacIntel",
        maxTouchPoints: 0,
      }),
    ).toBeNull();
    expect(
      detectIosInstallBrowser({
        userAgent:
          "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.6422.113 Mobile Safari/537.36",
      }),
    ).toBeNull();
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

  it("enables ios-browser mode for iOS 16.4+ Chrome, Edge, and Firefox while excluding WebViews and pre-16.4 iOS", () => {
    const cases: ReadonlyArray<{
      ua: string;
      expectedMode: "ios-safari" | "ios-browser" | "none";
      expectedBrowser: "safari" | "chrome" | "edge" | "firefox" | null;
    }> = [
      {
        ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
        expectedMode: "ios-safari",
        expectedBrowser: "safari",
      },
      {
        ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/125.0.6422.80 Mobile/15E148 Safari/604.1",
        expectedMode: "ios-browser",
        expectedBrowser: "chrome",
      },
      {
        ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) EdgiOS/125.0.2535.67 Mobile/15E148 Safari/605.1.15",
        expectedMode: "ios-browser",
        expectedBrowser: "edge",
      },
      {
        ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/126.0 Mobile/15E148 Safari/605.1.15",
        expectedMode: "ios-browser",
        expectedBrowser: "firefox",
      },
      {
        ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 16_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/112.0.5615.46 Mobile/15E148 Safari/604.1",
        expectedMode: "none",
        expectedBrowser: null,
      },
      {
        ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Safari/604.1 Instagram 320.0.0",
        expectedMode: "none",
        expectedBrowser: null,
      },
    ];

    for (const testCase of cases) {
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
        nav: { userAgent: testCase.ua },
      });

      const state = controller.getState();
      expect(state.mode).toBe(testCase.expectedMode);
      expect(state.iosBrowser).toBe(testCase.expectedBrowser);
      expect(state.canInstallOnHome).toBe(testCase.expectedMode !== "none");
      expect(state.canShowPodiumPrompt).toBe(testCase.expectedMode !== "none");

      if (testCase.expectedMode !== "none") {
        mm.setMatches(true);
        expect(controller.getState().mode).toBe("none");
        expect(controller.getState().iosBrowser).toBeNull();
        expect(controller.getState().canInstallOnHome).toBe(false);
      }

      controller.dispose();
    }
  });

  it("preserves deferredPrompt when prompt() rejects with NotAllowedError so a retry succeeds", async () => {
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

    const { event, promptSpy } = createMockBeforeInstallPromptEvent("accepted");
    promptSpy
      .mockRejectedValueOnce(new DOMException("User gesture required", "NotAllowedError"))
      .mockResolvedValueOnce(undefined);

    target.dispatchEvent(event);
    expect(controller.getState().mode).toBe("native");

    const firstOutcome = await controller.triggerNativeInstall();
    expect(firstOutcome).toBe("unavailable");
    expect(controller.getState().mode).toBe("native");
    expect(controller.getState().canInstallOnHome).toBe(true);
    expect(controller.getState().isPrompting).toBe(false);

    const secondOutcome = await controller.triggerNativeInstall();
    expect(secondOutcome).toBe("accepted");
    expect(promptSpy).toHaveBeenCalledTimes(2);
    expect(controller.getState().mode).toBe("none");
    expect(controller.getState().canInstallOnHome).toBe(false);

    controller.dispose();
  });

  it("keeps deferredPrompt cleared on non-activation prompt() errors and when installed mid-prompt", async () => {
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

    const first = createMockBeforeInstallPromptEvent("accepted");
    first.promptSpy.mockRejectedValueOnce(new DOMException("Prompt aborted", "AbortError"));
    target.dispatchEvent(first.event);

    const abortOutcome = await controller.triggerNativeInstall();
    expect(abortOutcome).toBe("unavailable");
    expect(controller.getState().mode).toBe("none");
    expect(controller.getState().canInstallOnHome).toBe(false);

    // If appinstalled fires while prompt() is in flight and prompt() rejects with NotAllowedError,
    // deferredPrompt must stay cleared.
    let rejectPendingPrompt!: (err: unknown) => void;
    const second = createMockBeforeInstallPromptEvent("accepted");
    second.promptSpy.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectPendingPrompt = reject;
        }),
    );
    target.dispatchEvent(second.event);
    const pendingOutcome = controller.triggerNativeInstall();
    target.dispatchEvent(new Event("appinstalled"));
    rejectPendingPrompt(new DOMException("User gesture required", "NotAllowedError"));

    expect(await pendingOutcome).toBe("unavailable");
    expect(controller.getState().isInstalled).toBe(true);
    expect(controller.getState().mode).toBe("none");

    controller.dispose();
  });
});

describe("Home, Podium, iOS guide modal, and app integration", () => {
  beforeEach(() => {
    window.localStorage.clear();
    markHowToPlaySeen();
    resetI18nForTests();
    document.body.innerHTML = "";
  });

  afterEach(() => {
    modalLaunchersLoader.register(modalLaunchersMod);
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

  it("renders browser-specific iOS install guide copy for Chrome, Edge, and Firefox in Hebrew and English", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);

    // Hebrew Chrome
    const heChrome = openIosInstallGuideModal(container, undefined, "chrome");
    expect(heChrome.element.querySelector("#ios-install-guide-desc")?.textContent).toContain(
      "Chrome",
    );
    const heChromeStep1 = heChrome.element.querySelectorAll("ol > li")[0]?.textContent ?? "";
    expect(heChromeStep1).toContain("בשורת הכתובת העליונה");
    expect(heChromeStep1).toContain("Chrome");
    expect(heChromeStep1).not.toContain("Safari");
    const heChromeBdis = Array.from(
      heChrome.element.querySelectorAll('bdi[dir="ltr"][lang="en"]'),
    ).map((node) => node.textContent);
    expect(heChromeBdis).toContain("Chrome");
    heChrome.close();

    // Hebrew Edge
    const heEdge = openIosInstallGuideModal(container, undefined, "edge");
    const heEdgeStep1 = heEdge.element.querySelectorAll("ol > li")[0]?.textContent ?? "";
    expect(heEdgeStep1).toContain("בסרגל הכלים או בתפריט");
    expect(heEdgeStep1).toContain("Edge");
    heEdge.close();

    // Hebrew Firefox
    const heFirefox = openIosInstallGuideModal(container, undefined, "firefox");
    const heFirefoxStep1 = heFirefox.element.querySelectorAll("ol > li")[0]?.textContent ?? "";
    expect(heFirefoxStep1).toContain("בסרגל הכלים או בתפריט");
    expect(heFirefoxStep1).toContain("Firefox");
    heFirefox.close();

    // English Chrome, Edge, Firefox
    await setLocale("en");
    const enChrome = openIosInstallGuideModal(container, undefined, "chrome");
    expect(enChrome.element.querySelector("#ios-install-guide-desc")?.textContent).toContain(
      "In Chrome,",
    );
    const enChromeStep1 = enChrome.element.querySelectorAll("ol > li")[0]?.textContent ?? "";
    expect(enChromeStep1).toContain("top address bar of Chrome.");
    expect(enChromeStep1).not.toContain("Safari");
    enChrome.close();

    const enEdge = openIosInstallGuideModal(container, undefined, "edge");
    const enEdgeStep1 = enEdge.element.querySelectorAll("ol > li")[0]?.textContent ?? "";
    expect(enEdgeStep1).toContain("Edge toolbar or menu.");
    enEdge.close();

    const enFirefox = openIosInstallGuideModal(container, undefined, "firefox");
    const enFirefoxStep1 = enFirefox.element.querySelectorAll("ol > li")[0]?.textContent ?? "";
    expect(enFirefoxStep1).toContain("Firefox toolbar or menu.");
    enFirefox.close();
  });

  it("wires Home, Podium, and mountNamesisApp for third-party iOS browsers (iOS Chrome)", async () => {
    const onOpenBackup = vi.fn();
    const home = createHomeScreen(
      {
        initialRoomCode: "",
        initialNickname: "",
        isDeepLinked: false,
        isJoining: false,
        errorMessage: "",
        installMode: "ios-browser",
      },
      {
        onSoloQuickPlay: vi.fn(),
        onCreateHostRoom: vi.fn(),
        onJoinRoom: vi.fn(),
        onClearDeepLink: vi.fn(),
        onInstallClick: vi.fn(),
      },
    );
    document.body.appendChild(home.element);
    const homeBar = document.getElementById("home-install-bar");
    const homeBtn = document.getElementById("btn-home-install");
    expect(homeBar?.hidden).toBe(false);
    expect(homeBtn?.getAttribute("aria-label")).not.toContain("Safari");
    home.dispose?.();
    document.body.innerHTML = "";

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
        onInstallClick: vi.fn(),
        onDismissInstallPrompt: vi.fn(),
        onOpenBackup,
      },
      {
        installMode: "ios-browser",
        showInstallPrompt: true,
        suppressCelebration: true,
      },
    );
    document.body.appendChild(podium.element);
    expect(document.getElementById("podium-install-card")?.hidden).toBe(false);
    expect(document.getElementById("btn-podium-install")?.textContent).toContain("איך מוסיפים?");
    expect(document.getElementById("podium-ios-storage-hint")?.hidden).toBe(false);
    expect(document.getElementById("btn-podium-ios-backup")?.hidden).toBe(false);
    podium.dispose?.();
    document.body.innerHTML = "";

    // End-to-end mountNamesisApp wiring with iOS Chrome UA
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
          "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/125.0.6422.80 Mobile/15E148 Safari/604.1",
      },
    });

    const cleanup = mountNamesisApp(root, { pwaInstall });
    const bar = root.querySelector<HTMLElement>("#home-install-bar");
    const btn = root.querySelector<HTMLButtonElement>("#btn-home-install");
    expect(bar?.hidden).toBe(false);

    btn?.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const dialog = document.getElementById("ios-install-guide-dialog");
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain("Chrome");
    expect(dialog?.textContent).toContain("בשורת הכתובת העליונה");
    expect(dialog?.textContent).not.toContain("Safari");

    cleanup();
    pwaInstall.dispose();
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

  it("handles unloaded modalLaunchersLoader synchronously for native install and surfaces pwa.guideLoadErr on iOS failure", async () => {
    modalLaunchersLoader.reset();
    const loadSpy = vi
      .spyOn(modalLaunchersLoader, "load")
      .mockRejectedValue(new TypeError("Offline: modalLaunchers unavailable"));

    // Native mode: prompt() fires synchronously without calling modalLaunchersLoader.load()
    const nativeRoot = document.createElement("div");
    document.body.appendChild(nativeRoot);
    const nativeMm = createMockMatchMedia(false);
    const nativeTarget = new EventTarget();
    const nativePwaInstall = createPwaInstallController({
      win: {
        addEventListener: nativeTarget.addEventListener.bind(
          nativeTarget,
        ) as Window["addEventListener"],
        removeEventListener: nativeTarget.removeEventListener.bind(
          nativeTarget,
        ) as Window["removeEventListener"],
        matchMedia: nativeMm.matchMedia,
      },
      nav: {
        userAgent:
          "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/125.0.0.0 Mobile Safari/537.36",
      },
    });
    const cleanupNative = mountNamesisApp(nativeRoot, { pwaInstall: nativePwaInstall });
    const { event, promptSpy } = createMockBeforeInstallPromptEvent("accepted");
    nativeTarget.dispatchEvent(event);

    nativeRoot.querySelector<HTMLButtonElement>("#btn-home-install")?.click();
    expect(promptSpy).toHaveBeenCalledTimes(1);
    expect(loadSpy).not.toHaveBeenCalled();

    cleanupNative();
    nativePwaInstall.dispose();
    nativeRoot.remove();

    // iOS Safari mode: rejected modalLaunchersLoader.load() displays localized pwa.guideLoadErr toast
    const iosRoot = document.createElement("div");
    document.body.appendChild(iosRoot);
    const iosMm = createMockMatchMedia(false);
    const iosTarget = new EventTarget();
    const iosPwaInstall = createPwaInstallController({
      win: {
        addEventListener: iosTarget.addEventListener.bind(iosTarget) as Window["addEventListener"],
        removeEventListener: iosTarget.removeEventListener.bind(
          iosTarget,
        ) as Window["removeEventListener"],
        matchMedia: iosMm.matchMedia,
      },
      nav: {
        userAgent:
          "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
      },
    });
    const cleanupIos = mountNamesisApp(iosRoot, { pwaInstall: iosPwaInstall });

    iosRoot.querySelector<HTMLButtonElement>("#btn-home-install")?.click();
    await vi.waitFor(() => {
      expect(loadSpy).toHaveBeenCalledTimes(1);
      const toastBanner = iosRoot.querySelector<HTMLElement>("#toast-banner");
      expect(toastBanner?.classList.contains("opacity-100")).toBe(true);
      expect(toastBanner?.textContent).toContain(t("pwa.guideLoadErr"));
    });

    cleanupIos();
    iosPwaInstall.dispose();
  });
});
