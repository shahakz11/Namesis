/**
 * Persistent top navigation bar for the Namesis shell: exit/back button,
 * room invite pill, room lock & status strip (offline, spectators, blocked),
 * language switcher, help trigger, keyboard shortcuts trigger, and fullscreen toggle.
 */

import { ArrowRight, CircleHelp, Keyboard, Maximize2, Minimize2, Search, WifiOff } from "lucide";
import type { SoundController } from "@/audio";
import { getLocale, hasExtraHeCatalog, setLocale, t } from "@/i18n";
import {
  loadSingleKeyShortcutsEnabled,
  saveSingleKeyShortcutsEnabled,
} from "@/network/storage/preferences";
import { classifyErrorKind, reportDiagnostic } from "@/telemetry/bootBridge";
import type { AppRole, UiLocale } from "@/types";
import { announcePolite } from "../announcer";
import {
  decorativeIcon,
  el,
  icon,
  syncActionButton,
  syncSingleKeyShortcutsInTree,
  syncToggleButton,
} from "../dom";
import {
  dailyChallengeBannerLoader,
  importedPresetBannerLoader,
  soloCareerStripLoader,
} from "../loaders/componentLoaders";

export interface ShortcutsContext {
  isHostInRoom: boolean;
  isSoloSession: boolean;
  isDailyChallenge: boolean;
  isMultiplayerHost: boolean;
  showShortcutsBtn: boolean;
}

interface RoomHeaderSnapshot {
  role: AppRole | null;
  isSoloSession: boolean;
  isDailyChallenge: boolean;
}

interface HeaderBarDeps {
  root: HTMLElement;
  modalRoot: HTMLElement;
  screenMount: HTMLElement;
  audioAnchor: HTMLElement;
  sound: SoundController;
  isOffline: () => boolean;
  isDisposed: () => boolean;
  showToast: (message: string) => void;
  isInRoom: () => boolean;
  getRoomSnapshot: () => RoomHeaderSnapshot | undefined;
  syncRoomHeaderChrome: () => void;
  hasActiveModal: () => boolean;
  hasReconnectOverlay: () => boolean;
  hasPendingDailyChallenge: () => boolean;
  isAudioPopoverOpen: () => boolean;
  closeAudioPopover: (opts?: { restoreFocus?: boolean }) => void;
  toggleAudioMuted: () => void;
  isShortcutsModalOpen: () => boolean;
  closeShortcutsModalIfOpen: () => void;
  openShortcutsModal: () => void;
  focusMountedScreen: (shouldFocus: boolean) => void;
  onExitClick: () => void;
  onInviteClick: () => void;
  onBlockedPlayersClick: () => void;
  onToggleRoomLock: () => void;
  onExploreNamesClick: () => void;
  onHelpClick: () => void;
  onToggleShortcutsModal: () => void;
  onUnhandledKeyDown: (
    ev: KeyboardEvent,
    target: HTMLElement | null,
    isEditableTarget: boolean,
  ) => void;
}

interface HeaderBarController {
  skipLink: HTMLAnchorElement;
  topNav: HTMLElement;
  headerRoomPill: HTMLButtonElement;
  headerRoomCodeLabel: HTMLSpanElement;
  headerLockBtn: HTMLButtonElement;
  headerSpectatorPill: HTMLDivElement;
  headerSpectatorCountLabel: HTMLSpanElement;
  headerBlockedPlayersBtn: HTMLButtonElement;
  headerBlockedPlayersLabel: HTMLSpanElement;
  hostShortcutsBtn: HTMLButtonElement;
  langSwitcherBtn: HTMLButtonElement;
  isFullscreenSupported: () => boolean;
  isSingleKeyShortcutsEnabled: () => boolean;
  setSingleKeyShortcutsEnabled: (enabled: boolean) => void;
  getShortcutsContext: () => ShortcutsContext;
  syncHeaderChrome: () => void;
  syncHeaderStatusStrip: () => void;
  syncOfflineIndicator: () => void;
  syncHostShortcutsButton: () => void;
  applyLocaleChange: () => void;
  dispose: () => void;
}

export function createHeaderBar(deps: HeaderBarDeps): HeaderBarController {
  const { root, sound, showToast, isDisposed } = deps;
  let localDisposed = false;

  const isClosedOut = (): boolean => localDisposed || isDisposed();

  // Persistent Header Chrome (Mute toggle NEVER re-renders `#screen-mount`!)
  const backBtnLabel = el("span", {
    className: "hidden lg:inline",
    text: t("nav.exit"),
  });
  const backBtn = el(
    "button",
    {
      id: "btn-exit-room",
      className:
        "min-h-[44px] min-w-[44px] px-0 lg:px-3 rounded-xl glass-pill hover:bg-slate-800/90 text-slate-100 text-xs lg:text-sm font-bold inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 transition",
      attrs: {
        type: "button",
        "aria-label": t("nav.exitRoomAria"),
        title: t("nav.exitRoomAria"),
        hidden: true,
      },
      on: {
        click: () => {
          sound.unlock();
          deps.onExitClick();
        },
      },
    },
    icon(ArrowRight, "w-4 h-4 shrink-0 ltr:scale-x-[-1]"),
    backBtnLabel,
  );

  const headerBrand = el(
    "div",
    {
      className: "hidden sm:flex items-center gap-2 shrink-0",
      attrs: { hidden: true },
    },
    el("span", {
      className: "brand-wordmark text-xl font-black tracking-tight",
      text: "Namesis",
      attrs: { dir: "ltr" },
    }),
  );

  const headerRoomCodeLabel = el("span", {
    attrs: { dir: "ltr" },
  });

  // Room-only icons (QrCode, Eye, TriangleAlert, Lock/LockOpen) are hydrated lazily by sessionController
  const headerRoomPill = el(
    "button",
    {
      id: "btn-room-invite",
      className:
        "min-h-[44px] min-w-[44px] px-2 sm:px-3 rounded-xl bg-amber-400/15 hover:bg-amber-400/25 border border-amber-400/35 text-amber-200 text-xs font-black tracking-wider sm:tracking-widest inline-flex items-center justify-center gap-1 sm:gap-1.5 whitespace-nowrap shrink-0 transition",
      attrs: {
        type: "button",
        "aria-label": t("nav.inviteAria"),
        title: t("nav.inviteTitle"),
        hidden: true,
      },
      on: {
        click: () => {
          sound.unlock();
          deps.onInviteClick();
        },
      },
    },
    headerRoomCodeLabel,
  );

  const headerSpectatorCountLabel = el("span", { text: "" });
  const headerSpectatorPill = el(
    "div",
    {
      id: "header-spectator-pill",
      className:
        "min-h-[36px] px-2.5 sm:px-3 rounded-xl bg-cyan-500/15 border border-cyan-400/40 text-cyan-200 text-xs font-bold inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0",
      attrs: {
        hidden: true,
      },
    },
    headerSpectatorCountLabel,
  );

  const headerOfflineLabel = el("span", { text: t("offB") });
  const headerOfflinePill = el(
    "div",
    {
      id: "header-offline-pill",
      className:
        "min-h-[36px] px-2.5 sm:px-3 rounded-xl bg-amber-500/15 border border-amber-400/45 text-amber-200 text-xs font-bold inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0",
      attrs: { title: t("offT"), hidden: !deps.isOffline() },
      dataset: { offlineIndicator: "true" },
    },
    icon(WifiOff, "w-3.5 h-3.5 text-amber-300 shrink-0"),
    headerOfflineLabel,
  );

  const headerBlockedPlayersLabel = el("span", { text: "" });
  const headerBlockedPlayersBtn = el(
    "button",
    {
      id: "btn-header-blocked-players",
      className:
        "min-h-[44px] px-2.5 sm:px-3 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 border border-amber-400/45 text-amber-200 text-xs font-bold inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 transition",
      attrs: {
        type: "button",
        hidden: true,
      },
      on: {
        click: () => {
          sound.unlock();
          deps.onBlockedPlayersClick();
        },
      },
    },
    headerBlockedPlayersLabel,
  );

  const headerStatusStrip = el(
    "div",
    {
      id: "header-status-strip",
      className:
        "basis-full flex flex-wrap items-center gap-1.5 lg:basis-auto lg:flex-nowrap lg:gap-2",
      attrs: { hidden: true },
    },
    headerBlockedPlayersBtn,
    headerSpectatorPill,
    headerOfflinePill,
  );

  const syncHeaderStatusStrip = (): void => {
    headerStatusStrip.hidden =
      headerBlockedPlayersBtn.hidden && headerSpectatorPill.hidden && headerOfflinePill.hidden;
  };

  const syncOfflineIndicator = (): void => {
    const offline = deps.isOffline();
    headerOfflineLabel.textContent = t("offB");
    headerOfflinePill.setAttribute("title", t("offT"));
    headerOfflinePill.hidden = !offline;
    headerOfflinePill.dataset.offline = String(offline);
    syncHeaderStatusStrip();
  };
  syncOfflineIndicator();

  const headerLockBtn = el("button", {
    id: "btn-header-room-lock",
    className:
      "min-h-[44px] min-w-[44px] px-0 lg:px-3.5 rounded-xl glass-pill hover:bg-slate-800/90 text-slate-100 text-xs lg:text-sm font-bold inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 transition",
    attrs: {
      type: "button",
      "aria-pressed": "false",
      "aria-label": t("nav.lockRoom"),
      title: t("nav.lockRoom"),
      hidden: true,
    },
    on: {
      click: () => {
        sound.unlock();
        deps.onToggleRoomLock();
      },
    },
  });

  const exploreNamesBtnLabel = el("span", {
    className: "hidden sm:inline whitespace-nowrap",
    text: t("nav.exploreNames"),
  });

  const exploreNamesBtn = el(
    "button",
    {
      id: "btn-explore-names",
      className:
        "min-h-[44px] min-w-[44px] px-0 sm:px-3.5 rounded-xl glass-pill hover:bg-slate-800/90 text-slate-100 text-xs sm:text-sm font-bold inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 transition",
      attrs: {
        type: "button",
        "aria-label": t("nav.exploreNames"),
        title: t("nav.exploreNames"),
      },
      on: {
        click: () => {
          sound.unlock();
          deps.onExploreNamesClick();
        },
      },
    },
    icon(Search, "w-4 h-4 text-amber-300 shrink-0"),
    exploreNamesBtnLabel,
  );

  const helpBtnLabel = el("span", {
    className: "whitespace-nowrap",
    text: t("nav.help"),
  });

  const helpBtn = el(
    "button",
    {
      id: "btn-how-to-play",
      className:
        "min-h-[44px] min-w-[44px] px-3 sm:px-3.5 rounded-xl glass-pill hover:bg-slate-800/90 text-slate-100 text-xs sm:text-sm font-bold inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 transition",
      attrs: { type: "button", "aria-label": t("nav.help"), title: t("nav.help") },
      on: {
        click: () => {
          sound.unlock();
          deps.onHelpClick();
        },
      },
    },
    icon(CircleHelp, "w-4 h-4 text-amber-300 shrink-0"),
    helpBtnLabel,
  );

  const langHeSegment = el("span", {
    text: t("nav.langHeCode"),
    attrs: { lang: "he" },
  });
  const langDivider = decorativeIcon("|", "text-slate-500 font-normal");
  const langEnSegment = el("span", {
    text: "EN",
    attrs: { lang: "en" },
  });
  const langActionSr = el("span", {
    className: "sr-only",
    text: getLocale() === "en" ? t("nav.langHeAria") : t("nav.langEnAria"),
  });

  let isSwitchingLocale = false;
  const clearLocaleSwitchBusyState = (): void => {
    isSwitchingLocale = false;
    langSwitcherBtn.disabled = false;
    langSwitcherBtn.removeAttribute("aria-busy");
  };
  const langSwitcherBtn = el(
    "button",
    {
      id: "btn-lang-switcher",
      className:
        "min-h-[44px] min-w-[44px] px-2.5 sm:px-3 rounded-xl glass-pill hover:bg-slate-800/90 text-xs font-bold inline-flex items-center justify-center gap-1 whitespace-nowrap shrink-0 transition disabled:opacity-60 disabled:cursor-wait",
      attrs: {
        type: "button",
        dir: "ltr",
        title: t("nav.langTitle"),
      },
      dataset: { uiLocale: getLocale() },
      on: {
        click: () => {
          if (isSwitchingLocale || langSwitcherBtn.disabled) return;
          sound.unlock();
          const switcherWasFocused = document.activeElement === langSwitcherBtn;
          isSwitchingLocale = true;
          langSwitcherBtn.disabled = true;
          langSwitcherBtn.setAttribute("aria-busy", "true");
          const nextLocale: UiLocale = getLocale() === "en" ? "he" : "en";
          const inRoom = deps.isInRoom();
          const hasDeferredHomeWidgets =
            !inRoom &&
            (deps.hasPendingDailyChallenge() ||
              Boolean(soloCareerStripLoader.get()) ||
              Boolean(dailyChallengeBannerLoader.get()) ||
              Boolean(importedPresetBannerLoader.get()) ||
              Boolean(
                root.querySelector(
                  "#home-solo-stats-strip, #home-solo-stats-strip-slot, #home-daily-challenge-banner, #home-daily-challenge-banner-slot, #home-imported-preset-banner, #home-avatar-picker:not([hidden])",
                ),
              ));
          const hasActiveDeferredUi =
            inRoom ||
            deps.hasActiveModal() ||
            hasDeferredHomeWidgets ||
            (nextLocale === "en" && hasExtraHeCatalog());
          const localeOptions = hasActiveDeferredUi ? { includeDeferred: true } : undefined;
          void setLocale(nextLocale, localeOptions)
            .then(() => {
              if (!isClosedOut()) {
                announcePolite(t("nav.langSwitched"));
              }
            })
            .catch((err) => {
              reportDiagnostic("i18n.locale_load", err, {
                failureStage: "locale_switch",
                errorKind: classifyErrorKind(err),
              });
              if (!isClosedOut()) {
                showToast(t("nav.langLoadErr"));
              }
            })
            .finally(() => {
              clearLocaleSwitchBusyState();
              if (!isClosedOut()) {
                syncLangSwitcherButton();
                if (switcherWasFocused && !deps.hasActiveModal()) {
                  langSwitcherBtn.focus({ preventScroll: true });
                }
              }
            });
        },
      },
    },
    langHeSegment,
    " ",
    langDivider,
    " ",
    langEnSegment,
    " ",
    langActionSr,
  );

  const syncLangSwitcherButton = (): void => {
    const locale = getLocale();
    const isEn = locale === "en";
    const inRoom = deps.isInRoom();
    langSwitcherBtn.dataset.uiLocale = locale;
    syncActionButton(langSwitcherBtn, {
      ariaLabel: null,
      title: t("nav.langTitle"),
    });
    langActionSr.textContent = isEn ? t("nav.langHeAria") : t("nav.langEnAria");
    langSwitcherBtn.className = `min-h-[44px] min-w-[44px] ${inRoom ? "px-0 lg:px-3" : "px-2.5 sm:px-3"} rounded-xl glass-pill hover:bg-slate-800/90 text-xs font-bold inline-flex items-center justify-center gap-1 whitespace-nowrap shrink-0 transition disabled:opacity-60 disabled:cursor-wait`;
    langHeSegment.className = isEn
      ? inRoom
        ? "hidden lg:inline text-slate-400 font-semibold"
        : "text-slate-400 font-semibold"
      : "text-amber-300 font-black";
    langDivider.className = inRoom
      ? "hidden lg:inline text-slate-500 font-normal"
      : "text-slate-500 font-normal";
    langEnSegment.className = isEn
      ? "text-amber-300 font-black"
      : inRoom
        ? "hidden lg:inline text-slate-400 font-semibold"
        : "text-slate-400 font-semibold";
  };
  syncLangSwitcherButton();

  let singleKeyShortcutsEnabled = loadSingleKeyShortcutsEnabled();
  root.classList.toggle("single-key-shortcuts-disabled", !singleKeyShortcutsEnabled);

  const isFullscreenSupported = (): boolean =>
    typeof document !== "undefined" &&
    Boolean(document.fullscreenEnabled) &&
    typeof document.documentElement?.requestFullscreen === "function";

  const fullscreenBtn = el("button", {
    id: "btn-fullscreen",
    className:
      "min-h-[44px] min-w-[44px] rounded-xl glass-pill hover:bg-slate-800/90 text-slate-100 inline-flex items-center justify-center shrink-0 transition",
    attrs: {
      type: "button",
      "aria-keyshortcuts": singleKeyShortcutsEnabled ? "F" : undefined,
    },
    dataset: { keyshortcutsEnabled: "F", keyshortcutsDisabled: "" },
  });

  const syncFullscreenButton = (): void => {
    fullscreenBtn.hidden = !isFullscreenSupported();
    const isFullscreen = Boolean(document.fullscreenElement);
    if (singleKeyShortcutsEnabled) {
      fullscreenBtn.setAttribute("aria-keyshortcuts", "F");
    } else {
      fullscreenBtn.removeAttribute("aria-keyshortcuts");
    }
    syncToggleButton(fullscreenBtn, {
      pressed: isFullscreen,
      ariaLabel: t("nav.fullscreen"),
      title: singleKeyShortcutsEnabled
        ? isFullscreen
          ? t("nav.fullscreenExitTitle")
          : t("nav.fullscreenEnterTitle")
        : isFullscreen
          ? t("nav.fullscreenExit")
          : t("nav.fullscreenEnter"),
    });
    fullscreenBtn.replaceChildren(
      icon(
        isFullscreen ? Minimize2 : Maximize2,
        isFullscreen ? "w-5 h-5 text-amber-300" : "w-5 h-5 text-slate-200",
      ),
    );
  };

  const toggleFullscreen = (): void => {
    if (!isFullscreenSupported()) return;
    const exiting = Boolean(document.fullscreenElement);
    if (exiting && typeof document.exitFullscreen !== "function") return;
    try {
      const result = exiting
        ? document.exitFullscreen()
        : document.documentElement.requestFullscreen();
      void Promise.resolve(result)
        .then(() => {
          if (isClosedOut()) return;
          syncFullscreenButton();
          showToast(exiting ? t("nav.fullscreenExitedToast") : t("nav.fullscreenEnteredToast"));
        })
        .catch(() => {
          // benign-catch: Fullscreen API may reject without user gesture or inside restricted iframes
          if (isClosedOut()) return;
          syncFullscreenButton();
        });
    } catch {
      // benign-catch: Fullscreen API may throw synchronously in restricted browser contexts
      if (!isClosedOut()) {
        syncFullscreenButton();
      }
    }
  };

  const onFullscreenChange = (): void => {
    if (isClosedOut()) return;
    syncFullscreenButton();
  };

  fullscreenBtn.addEventListener("click", () => {
    sound.unlock();
    toggleFullscreen();
  });
  document.addEventListener("fullscreenchange", onFullscreenChange);
  syncFullscreenButton();

  const hostShortcutsBtn = el(
    "button",
    {
      id: "btn-host-shortcuts",
      className:
        "host-shortcut-hint hidden sm:inline-flex min-h-[44px] min-w-[44px] rounded-xl glass-pill hover:bg-slate-800/90 text-slate-100 items-center justify-center shrink-0 transition",
      attrs: {
        type: "button",
        "aria-expanded": "false",
        "aria-keyshortcuts": singleKeyShortcutsEnabled ? "?" : undefined,
        "aria-label": t("nav.keyboardShortcuts"),
        title: singleKeyShortcutsEnabled
          ? t("nav.keyboardShortcutsTitle")
          : t("nav.keyboardShortcuts"),
        hidden: true,
      },
      dataset: { keyshortcutsEnabled: "?", keyshortcutsDisabled: "" },
    },
    icon(Keyboard, "w-5 h-5"),
  );

  const getShortcutsContext = (): ShortcutsContext => {
    const inRoom = deps.isInRoom();
    const snap = deps.getRoomSnapshot();
    const isHostInRoom = inRoom && snap?.role === "host";
    const isSoloSession = Boolean(inRoom && snap?.isSoloSession);
    const isDailyChallenge = Boolean(inRoom && snap?.isDailyChallenge);
    const isMultiplayerHost = isHostInRoom && !isSoloSession;
    const showShortcutsBtn = isHostInRoom || isFullscreenSupported();
    return {
      isHostInRoom,
      isSoloSession,
      isDailyChallenge,
      isMultiplayerHost,
      showShortcutsBtn,
    };
  };

  const syncHostShortcutsButton = (): void => {
    const { isMultiplayerHost, showShortcutsBtn } = getShortcutsContext();
    hostShortcutsBtn.hidden = !showShortcutsBtn;
    const isOpen = deps.isShortcutsModalOpen();
    hostShortcutsBtn.setAttribute("aria-expanded", String(isOpen));
    const ariaLabel = isMultiplayerHost ? t("nav.hostShortcuts") : t("nav.keyboardShortcuts");
    const title = singleKeyShortcutsEnabled
      ? isMultiplayerHost
        ? t("nav.hostShortcutsTitle")
        : t("nav.keyboardShortcutsTitle")
      : ariaLabel;
    hostShortcutsBtn.setAttribute("aria-label", ariaLabel);
    hostShortcutsBtn.setAttribute("title", title);
    if (singleKeyShortcutsEnabled) {
      hostShortcutsBtn.setAttribute("aria-keyshortcuts", "?");
    } else {
      hostShortcutsBtn.removeAttribute("aria-keyshortcuts");
    }
    hostShortcutsBtn.className = isOpen
      ? "host-shortcut-hint hidden sm:inline-flex min-h-[44px] min-w-[44px] rounded-xl bg-indigo-500/20 border border-indigo-400/70 shadow-[0_0_12px_rgba(99,102,241,0.25)] text-indigo-200 hover:bg-indigo-500/30 items-center justify-center shrink-0 transition"
      : "host-shortcut-hint hidden sm:inline-flex min-h-[44px] min-w-[44px] rounded-xl glass-pill hover:bg-slate-800/90 text-slate-100 items-center justify-center shrink-0 transition";
    if (!showShortcutsBtn) {
      deps.closeShortcutsModalIfOpen();
    }
    const activeEl = document.activeElement;
    if (
      hostShortcutsBtn.hidden &&
      activeEl instanceof HTMLElement &&
      hostShortcutsBtn.contains(activeEl)
    ) {
      deps.focusMountedScreen(true);
    }
  };

  const setSingleKeyShortcutsEnabled = (enabled: boolean): void => {
    singleKeyShortcutsEnabled = enabled;
    saveSingleKeyShortcutsEnabled(enabled);
    root.classList.toggle("single-key-shortcuts-disabled", !enabled);
    syncFullscreenButton();
    syncHostShortcutsButton();
    syncSingleKeyShortcutsInTree(root, enabled);
    showToast(enabled ? t("nav.singleKeyShortcutsOnToast") : t("nav.singleKeyShortcutsOffToast"));
  };

  hostShortcutsBtn.addEventListener("click", () => {
    sound.unlock();
    deps.onToggleShortcutsModal();
  });

  const skipLink = el("a", {
    id: "skip-to-main",
    className:
      "sr-only focus:not-sr-only focus:fixed safe-area-skip-link focus:z-50 focus:inline-flex focus:items-center focus:justify-center focus:min-h-[44px] focus:px-4 focus:py-2 focus:rounded-xl focus:bg-amber-400 focus:text-slate-950 focus:font-black focus:text-sm focus:shadow-xl focus:outline-2 focus:outline-offset-2 focus:outline-white",
    text: t("nav.skipToMain"),
    attrs: { href: "#main-content" },
    on: {
      click: (ev) => {
        ev.preventDefault();
        deps.screenMount.focus();
      },
    },
  });

  const onGlobalKeyDown = (ev: KeyboardEvent): void => {
    if (ev.repeat) return;
    if (
      ev.key === "Escape" &&
      deps.isAudioPopoverOpen() &&
      !deps.hasActiveModal() &&
      !deps.modalRoot.querySelector("dialog[open]")
    ) {
      ev.preventDefault();
      deps.closeAudioPopover({ restoreFocus: true });
      return;
    }
    const target =
      ev.target instanceof HTMLElement
        ? ev.target
        : document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
    const tag = target?.tagName?.toLowerCase();
    const isRangeInput = tag === "input" && (target as HTMLInputElement).type === "range";
    const isEditableTarget =
      tag === "input" ||
      tag === "textarea" ||
      tag === "select" ||
      Boolean(target?.isContentEditable);

    const isAltOnly = ev.altKey && !ev.ctrlKey && !ev.metaKey && !ev.shiftKey;
    const isMuteKey = ev.code === "KeyM" || ev.key === "m" || ev.key === "M" || ev.key === "\u05E6";
    const isNoModifiers = !ev.altKey && !ev.ctrlKey && !ev.metaKey && !ev.shiftKey;
    const isFullscreenKey = singleKeyShortcutsEnabled && isNoModifiers && ev.code === "KeyF";

    if ((isAltOnly && isMuteKey) || (isFullscreenKey && isFullscreenSupported())) {
      if (
        deps.hasActiveModal() ||
        deps.hasReconnectOverlay() ||
        deps.modalRoot.querySelector("dialog[open]")
      ) {
        return;
      }
      if (isEditableTarget && !(isAltOnly && isMuteKey && isRangeInput)) {
        return;
      }
      ev.preventDefault();
      if (isFullscreenKey) {
        toggleFullscreen();
      } else {
        deps.toggleAudioMuted();
      }
      return;
    }

    const isShortcutsToggleKey =
      singleKeyShortcutsEnabled &&
      !ev.ctrlKey &&
      !ev.metaKey &&
      !ev.altKey &&
      !isEditableTarget &&
      (ev.key === "?" || (ev.shiftKey && ev.code === "Slash"));
    if (isShortcutsToggleKey && getShortcutsContext().showShortcutsBtn) {
      if (deps.hasReconnectOverlay()) {
        return;
      }
      if (deps.isShortcutsModalOpen()) {
        ev.preventDefault();
        deps.closeShortcutsModalIfOpen();
        return;
      }
      if (deps.hasActiveModal() || deps.modalRoot.querySelector("dialog[open]")) {
        return;
      }
      ev.preventDefault();
      deps.openShortcutsModal();
      return;
    }

    deps.onUnhandledKeyDown(ev, target, isEditableTarget);
  };
  document.addEventListener("keydown", onGlobalKeyDown);

  const headerStartGroup = el(
    "div",
    {
      className: "flex items-center gap-1.5 sm:gap-2 min-w-0",
      attrs: { hidden: true },
    },
    backBtn,
    headerBrand,
    headerRoomPill,
  );

  const headerEndGroup = el(
    "div",
    { className: "flex items-center gap-1.5 sm:gap-2 shrink-0 ms-auto" },
    headerLockBtn,
    langSwitcherBtn,
    exploreNamesBtn,
    helpBtn,
    hostShortcutsBtn,
    deps.audioAnchor,
    fullscreenBtn,
  );

  const topNav = el(
    "nav",
    {
      className:
        "relative z-20 w-full max-w-5xl mx-auto safe-area-top-nav pb-1 flex flex-wrap lg:flex-nowrap items-center justify-between gap-x-1.5 gap-y-1.5 sm:gap-2",
      attrs: { "aria-label": t("nav.topBarAria") },
    },
    headerStartGroup,
    headerEndGroup,
    headerStatusStrip,
  );

  const syncHeaderChrome = (): void => {
    const inRoom = deps.isInRoom();
    const snap = deps.getRoomSnapshot();
    headerStartGroup.hidden = !inRoom;
    backBtn.hidden = !inRoom;
    backBtnLabel.textContent = t("nav.exit");
    const exitAria = snap?.isSoloSession ? t("nav.exitGameAria") : t("nav.exitRoomAria");
    backBtn.setAttribute("aria-label", exitAria);
    backBtn.setAttribute("title", exitAria);
    headerBrand.hidden = !inRoom;
    exploreNamesBtn.hidden = inRoom;
    exploreNamesBtnLabel.textContent = t("nav.exploreNames");
    exploreNamesBtn.setAttribute("aria-label", t("nav.exploreNames"));
    exploreNamesBtn.setAttribute("title", t("nav.exploreNames"));
    const activeExploreEl = document.activeElement;
    if (
      exploreNamesBtn.hidden &&
      activeExploreEl instanceof HTMLElement &&
      exploreNamesBtn.contains(activeExploreEl)
    ) {
      deps.focusMountedScreen(true);
    }
    // Keep "How to play?" label visible on Home (plenty of space) and icon-only on <lg inside a room so compact landscape viewports never overlap header controls
    helpBtnLabel.textContent = t("nav.help");
    helpBtn.setAttribute("aria-label", t("nav.help"));
    helpBtn.setAttribute("title", t("nav.help"));
    helpBtnLabel.className = inRoom ? "hidden lg:inline whitespace-nowrap" : "whitespace-nowrap";
    helpBtn.className = `min-h-[44px] min-w-[44px] ${inRoom ? "px-0 lg:px-3.5" : "px-3.5"} rounded-xl glass-pill hover:bg-slate-800/90 text-slate-100 text-xs lg:text-sm font-bold inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 transition`;
    syncLangSwitcherButton();
    syncHostShortcutsButton();
    deps.syncRoomHeaderChrome();
  };

  const applyLocaleChange = (): void => {
    skipLink.textContent = t("nav.skipToMain");
    topNav.setAttribute("aria-label", t("nav.topBarAria"));
    langHeSegment.textContent = t("nav.langHeCode");
    exploreNamesBtnLabel.textContent = t("nav.exploreNames");
    exploreNamesBtn.setAttribute("aria-label", t("nav.exploreNames"));
    exploreNamesBtn.setAttribute("title", t("nav.exploreNames"));
    clearLocaleSwitchBusyState();
    syncLangSwitcherButton();
    syncFullscreenButton();
    syncHostShortcutsButton();
    syncOfflineIndicator();
  };

  const dispose = (): void => {
    if (localDisposed) return;
    localDisposed = true;
    document.removeEventListener("fullscreenchange", onFullscreenChange);
    document.removeEventListener("keydown", onGlobalKeyDown);
  };

  return {
    skipLink,
    topNav,
    headerRoomPill,
    headerRoomCodeLabel,
    headerLockBtn,
    headerSpectatorPill,
    headerSpectatorCountLabel,
    headerBlockedPlayersBtn,
    headerBlockedPlayersLabel,
    hostShortcutsBtn,
    langSwitcherBtn,
    isFullscreenSupported,
    isSingleKeyShortcutsEnabled: () => singleKeyShortcutsEnabled,
    setSingleKeyShortcutsEnabled,
    getShortcutsContext,
    syncHeaderChrome,
    syncHeaderStatusStrip,
    syncOfflineIndicator,
    syncHostShortcutsButton,
    applyLocaleChange,
    dispose,
  };
}
