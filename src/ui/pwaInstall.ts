/**
 * Shared reactive PWA install controller for Namesis.
 *
 * Responsibilities:
 * - Captures `beforeinstallprompt` early at startup (calling `preventDefault()`).
 * - Enforces single-use `prompt()` invocation (clears deferred prompt until the browser
 *   fires a fresh `beforeinstallprompt` event).
 * - Listens to `appinstalled` to clear the deferred prompt, mark installed, hide all
 *   install surfaces, and notify `onInstalled` subscribers.
 * - Detects standalone display mode reactively via `matchMedia("(display-mode: standalone)")`
 *   and iOS `navigator.standalone === true`.
 * - Detects iOS Safari as well as iOS 16.4+ third-party browsers (Chrome, Edge, Firefox)
 *   while excluding in-app WebViews and unsupported browsers.
 * - Persists the 14-day Podium prompt dismissal cooldown using private-mode-safe storage
 *   helpers (with an in-memory session fallback when `localStorage` is blocked).
 */

import {
  isPwaInstallPromptInCooldown,
  savePwaInstallDismissedAt,
} from "@/network/pwaInstallStorage";
import { PWA_INSTALL_DISMISS_COOLDOWN_MS } from "@/network/storageKeys";
import { classifyErrorKind, reportDiagnostic } from "@/telemetry/diagnostics";

export interface BeforeInstallPromptChoiceResult {
  readonly outcome: "accepted" | "dismissed";
  readonly platform?: string;
}

export interface BeforeInstallPromptEvent extends Event {
  readonly platforms?: readonly string[];
  readonly userChoice: Promise<BeforeInstallPromptChoiceResult>;
  prompt(): Promise<void>;
}

export type IosInstallBrowser = "safari" | "chrome" | "edge" | "firefox";

export type PwaInstallMode = "none" | "native" | "ios-safari" | "ios-browser";

export type PwaInstallPromptOutcome = "accepted" | "dismissed" | "unavailable";

export interface PwaInstallState {
  readonly isStandalone: boolean;
  readonly isInstalled: boolean;
  readonly mode: PwaInstallMode;
  readonly iosBrowser: IosInstallBrowser | null;
  readonly canInstallOnHome: boolean;
  readonly canShowPodiumPrompt: boolean;
  readonly isPrompting: boolean;
}

export function isIosInstallMode(mode: PwaInstallMode): boolean {
  return mode === "ios-safari" || mode === "ios-browser";
}

export type PwaInstallStateListener = (state: PwaInstallState) => void;
export type PwaInstalledListener = () => void;

interface NavigatorWithStandalone {
  readonly userAgent?: string;
  readonly platform?: string;
  readonly maxTouchPoints?: number;
  readonly standalone?: boolean;
}

export interface PwaInstallWindowLike {
  addEventListener: Window["addEventListener"];
  removeEventListener: Window["removeEventListener"];
  matchMedia?: (query: string) => MediaQueryList;
}

export interface PwaInstallControllerOptions {
  win?: PwaInstallWindowLike | null;
  nav?: NavigatorWithStandalone | null;
  now?: () => number;
  cooldownMs?: number;
  initialDeferredPrompt?: BeforeInstallPromptEvent | null;
  initialInstalled?: boolean;
}

export interface PwaInstallController {
  getState: () => PwaInstallState;
  subscribe: (listener: PwaInstallStateListener) => () => void;
  onInstalled: (listener: PwaInstalledListener) => () => void;
  triggerNativeInstall: () => Promise<PwaInstallPromptOutcome>;
  dismissPodiumPrompt: () => void;
  dispose: () => void;
}

function getDefaultWindow(): PwaInstallWindowLike | null {
  return typeof window !== "undefined" ? window : null;
}

function getDefaultNavigator(): NavigatorWithStandalone | null {
  return typeof navigator !== "undefined" ? (navigator as NavigatorWithStandalone) : null;
}

/**
 * Returns `true` when running as an installed standalone PWA via either
 * `matchMedia("(display-mode: standalone)")` or iOS `navigator.standalone === true`.
 */
export function isStandaloneDisplayMode(
  win: PwaInstallWindowLike | null | undefined = getDefaultWindow(),
  nav: NavigatorWithStandalone | null | undefined = getDefaultNavigator(),
): boolean {
  if (nav?.standalone === true) {
    return true;
  }
  if (win && typeof win.matchMedia === "function") {
    try {
      return win.matchMedia("(display-mode: standalone)").matches;
    } catch {
      // benign-catch: matchMedia unavailable in restricted environments
      return false;
    }
  }
  return false;
}

/**
 * Returns `true` on iPhone, iPad, iPod, or iPadOS desktop-mode Safari (`Macintosh` + touch).
 */
export function isIosDevice(
  nav: NavigatorWithStandalone | null | undefined = getDefaultNavigator(),
): boolean {
  if (!nav) {
    return false;
  }
  const ua = nav.userAgent ?? "";
  if (/iPhone|iPad|iPod/i.test(ua)) {
    return true;
  }
  const platform = nav.platform ?? "";
  const maxTouchPoints = typeof nav.maxTouchPoints === "number" ? nav.maxTouchPoints : 0;
  return (/Macintosh/i.test(ua) || platform === "MacIntel") && maxTouchPoints > 1;
}

function supportsThirdPartyIosPwaInstall(ua: string): boolean {
  const match = /(?:iPhone |CPU )OS (\d+)[_.](\d+)/i.exec(ua);
  if (!match) {
    // iPadOS desktop-mode UA masks the OS version as Mac OS X 10_15_7
    return true;
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 16 || (major === 16 && minor >= 4);
}

/**
 * Detects which iOS/iPadOS browser supports adding a PWA to the Home Screen:
 * - Safari on any iOS/iPadOS version (`"safari"`)
 * - Chrome (`CriOS`), Edge (`EdgiOS`), and Firefox (`FxiOS`) on iOS 16.4+
 *
 * Excludes in-app WebViews (`FBAN`, `FBAV`, `Instagram`, `Line/`, `GSA`),
 * unsupported browsers (`OPiOS`, `DuckDuckGo`), and pre-16.4 iOS for third-party browsers.
 */
export function detectIosInstallBrowser(
  nav: NavigatorWithStandalone | null | undefined = getDefaultNavigator(),
): IosInstallBrowser | null {
  if (!isIosDevice(nav)) {
    return null;
  }
  const ua = nav?.userAgent ?? "";
  if (!(/Safari/i.test(ua) && /AppleWebKit/i.test(ua))) {
    return null;
  }
  if (/OPiOS|DuckDuckGo|GSA|FBAN|FBAV|Instagram|Line\//i.test(ua)) {
    return null;
  }
  if (/EdgiOS/i.test(ua)) {
    return supportsThirdPartyIosPwaInstall(ua) ? "edge" : null;
  }
  if (/CriOS/i.test(ua)) {
    return supportsThirdPartyIosPwaInstall(ua) ? "chrome" : null;
  }
  if (/FxiOS/i.test(ua)) {
    return supportsThirdPartyIosPwaInstall(ua) ? "firefox" : null;
  }
  return "safari";
}

/**
 * Returns `true` only on iOS/iPadOS Safari where the Share sheet supports
 * "Add to Home Screen", excluding iOS Chrome (`CriOS`), Firefox (`FxiOS`),
 * Edge (`EdgiOS`), Opera (`OPiOS`), DuckDuckGo, Google App (`GSA`), and common
 * in-app webviews.
 */
export function isIosSafari(
  nav: NavigatorWithStandalone | null | undefined = getDefaultNavigator(),
): boolean {
  return detectIosInstallBrowser(nav) === "safari";
}

function isBeforeInstallPromptEvent(event: Event): event is BeforeInstallPromptEvent {
  const candidate = event as Partial<BeforeInstallPromptEvent>;
  return typeof candidate.prompt === "function";
}

/**
 * Creates a disposable reactive PWA install controller.
 */
export function createPwaInstallController(
  options: PwaInstallControllerOptions = {},
): PwaInstallController {
  const win = options.win === undefined ? getDefaultWindow() : options.win;
  const nav = options.nav === undefined ? getDefaultNavigator() : options.nav;
  const now = options.now ?? (() => Date.now());
  const cooldownMs = options.cooldownMs ?? PWA_INSTALL_DISMISS_COOLDOWN_MS;

  const detectedIosBrowser = detectIosInstallBrowser(nav);
  let standalone = isStandaloneDisplayMode(win, nav);
  let installedByEvent = Boolean(options.initialInstalled);
  let deferredPrompt: BeforeInstallPromptEvent | null =
    !standalone && !installedByEvent && options.initialDeferredPrompt
      ? options.initialDeferredPrompt
      : null;
  let prompting = false;
  let sessionDismissed = false;
  let disposed = false;

  const stateListeners = new Set<PwaInstallStateListener>();
  const installedListeners = new Set<PwaInstalledListener>();

  const computeState = (): PwaInstallState => {
    const isInstalled = standalone || installedByEvent;
    let mode: PwaInstallMode = "none";
    let iosBrowser: IosInstallBrowser | null = null;
    if (!isInstalled) {
      if (deferredPrompt !== null) {
        mode = "native";
      } else if (detectedIosBrowser !== null) {
        mode = detectedIosBrowser === "safari" ? "ios-safari" : "ios-browser";
        iosBrowser = detectedIosBrowser;
      }
    }
    const canInstallOnHome = mode !== "none";
    const inCooldown = sessionDismissed || isPwaInstallPromptInCooldown(now(), cooldownMs);
    const canShowPodiumPrompt = canInstallOnHome && !inCooldown;

    return {
      isStandalone: standalone,
      isInstalled,
      mode,
      iosBrowser,
      canInstallOnHome,
      canShowPodiumPrompt,
      isPrompting: prompting,
    };
  };

  let currentState = computeState();

  const notifyStateIfChanged = (force = false): void => {
    if (disposed) return;
    const next = computeState();
    const changed =
      force ||
      next.isStandalone !== currentState.isStandalone ||
      next.isInstalled !== currentState.isInstalled ||
      next.mode !== currentState.mode ||
      next.iosBrowser !== currentState.iosBrowser ||
      next.canInstallOnHome !== currentState.canInstallOnHome ||
      next.canShowPodiumPrompt !== currentState.canShowPodiumPrompt ||
      next.isPrompting !== currentState.isPrompting;
    currentState = next;
    if (!changed) return;
    for (const listener of Array.from(stateListeners)) {
      listener(currentState);
    }
  };

  const handleBeforeInstallPrompt = (event: Event): void => {
    if (disposed) return;
    if (!isBeforeInstallPromptEvent(event)) return;
    event.preventDefault();
    if (standalone || installedByEvent) {
      deferredPrompt = null;
      notifyStateIfChanged();
      return;
    }
    deferredPrompt = event;
    notifyStateIfChanged();
  };

  const handleAppInstalled = (): void => {
    if (disposed) return;
    deferredPrompt = null;
    installedByEvent = true;
    prompting = false;
    notifyStateIfChanged();
    for (const listener of Array.from(installedListeners)) {
      listener();
    }
  };

  let standaloneMql: MediaQueryList | null = null;
  const handleStandaloneChange = (event?: MediaQueryListEvent): void => {
    if (disposed) return;
    const matches =
      typeof event?.matches === "boolean" ? event.matches : isStandaloneDisplayMode(win, nav);
    standalone = matches || nav?.standalone === true;
    if (standalone) {
      deferredPrompt = null;
      prompting = false;
    }
    notifyStateIfChanged();
  };

  if (win) {
    win.addEventListener("beforeinstallprompt", handleBeforeInstallPrompt);
    win.addEventListener("appinstalled", handleAppInstalled);
    if (typeof win.matchMedia === "function") {
      try {
        standaloneMql = win.matchMedia("(display-mode: standalone)");
        standaloneMql.addEventListener("change", handleStandaloneChange);
      } catch {
        // benign-catch: matchMedia listener unsupported in restricted environments
        standaloneMql = null;
      }
    }
  }

  const triggerNativeInstall = async (): Promise<PwaInstallPromptOutcome> => {
    if (disposed || prompting || standalone || installedByEvent || !deferredPrompt) {
      return "unavailable";
    }
    const promptEvent = deferredPrompt;
    // Deferred prompt events are single-use; clear immediately so only a new
    // `beforeinstallprompt` event can re-enable native install.
    deferredPrompt = null;
    prompting = true;
    notifyStateIfChanged();

    let promptResolved = false;
    try {
      await promptEvent.prompt();
      promptResolved = true;
      const choice = await promptEvent.userChoice;
      return choice?.outcome === "accepted" ? "accepted" : "dismissed";
    } catch (err) {
      const isNotAllowedError =
        typeof err === "object" &&
        err !== null &&
        "name" in err &&
        (err as { name?: unknown }).name === "NotAllowedError";
      if (
        !promptResolved &&
        isNotAllowedError &&
        !disposed &&
        !standalone &&
        !installedByEvent &&
        deferredPrompt === null
      ) {
        deferredPrompt = promptEvent;
      }
      reportDiagnostic("ui.pwa_install", err, {
        failureStage: "prompt",
        errorKind: classifyErrorKind(err),
      });
      return "unavailable";
    } finally {
      prompting = false;
      notifyStateIfChanged();
    }
  };

  const dismissPodiumPrompt = (): void => {
    if (disposed) return;
    sessionDismissed = true;
    savePwaInstallDismissedAt(now());
    notifyStateIfChanged();
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    deferredPrompt = null;
    stateListeners.clear();
    installedListeners.clear();
    if (win) {
      win.removeEventListener("beforeinstallprompt", handleBeforeInstallPrompt);
      win.removeEventListener("appinstalled", handleAppInstalled);
    }
    if (standaloneMql) {
      standaloneMql.removeEventListener("change", handleStandaloneChange);
      standaloneMql = null;
    }
  };

  return {
    getState: () => {
      // Re-evaluate cooldown lazily in case wall-clock time passed since last event
      const next = computeState();
      currentState = next;
      return currentState;
    },
    subscribe: (listener: PwaInstallStateListener): (() => void) => {
      if (disposed) return () => {};
      stateListeners.add(listener);
      return () => {
        stateListeners.delete(listener);
      };
    },
    onInstalled: (listener: PwaInstalledListener): (() => void) => {
      if (disposed) return () => {};
      installedListeners.add(listener);
      return () => {
        installedListeners.delete(listener);
      };
    },
    triggerNativeInstall,
    dismissPodiumPrompt,
    dispose,
  };
}
