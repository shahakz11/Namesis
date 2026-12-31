/**
 * Thin Home, Persistent Chrome, and Navigation Shell for Namesis.
 *
 * Orchestrates:
 * - Persistent header bar, mute/fullscreen/language/help controls, toast region, and Home modals
 * - Synchronous Home screen rendering and URL deep-link detection
 * - Lazy on-demand loading of `src/ui/sessionController.ts` for all in-room Solo, Daily, and Party sessions
 */

import {
  ArrowRight,
  CircleHelp,
  Keyboard,
  Maximize2,
  Minimize2,
  Music,
  Volume2,
  VolumeX,
  WifiOff,
  X,
} from "lucide";
import type {
  MusicTrack,
  PlayCueOptions,
  SoundContextState,
  SoundController,
  SoundStateChangeListener,
} from "@/audio";
import { CANONICAL_ORIGIN } from "@/config/site";
import { getLoadedNamesDb, getLoadedNamesTable, NAMES_DB_COUNT } from "@/data/namesMeta";
import {
  getDailyDateKey,
  getDailyPuzzleNumber,
  isValidDailyDateKey,
  validateDailyDateKey,
} from "@/engine/dailyDate";
import {
  applyDocumentLocale,
  ensureDeferredEnglishCatalog,
  getLocale,
  hasExtraHeCatalog,
  isDeferredEnglishCatalogLoaded,
  setLocale,
  subscribeLocale,
  t,
  tLocale,
} from "@/i18n";
import type { RulePresetDeepLink } from "@/network/rulePresets";
import {
  clearDailyCheckpoint,
  clearHostSession,
  clearPlayerSession,
  clearSoloCheckpoint,
  getDailyResultForDate,
  getEffectiveDailyStreak,
  loadDailyChallengeState,
  loadDailyCheckpoint,
  loadHomeCountry,
  loadHostSession,
  loadHostSettings,
  loadPlayerProfile,
  loadPlayerSession,
  loadSingleKeyShortcutsEnabled,
  loadSoloCareerStats,
  loadSoloCheckpoint,
  saveHomeCountry,
  saveHostSettings,
  savePlayerAvatar,
  savePlayerProfile,
  saveSingleKeyShortcutsEnabled,
} from "@/network/storage";
import {
  buildDailyChallengeUrl,
  type DailyChallengeDeepLink,
  detectSafeBaseUrl,
  extractCountryFromUrl,
  extractDailyChallengeFromUrl,
  extractLaunchModeFromUrl,
  extractRoomCodeFromUrl,
  sanitizeBaseUrl,
} from "@/network/url";
import { classifyErrorKind, reportDiagnostic, setRumScreenPhase } from "@/telemetry/bootBridge";
import {
  type AppScreen,
  type AudioCue,
  DEFAULT_COUNTRY_CODE,
  DEFAULT_PLAYER_AVATAR,
  type GameCountry,
  isValidAvatarColor,
  isValidAvatarEmoji,
  isValidGameCountry,
  isValidReconnectToken,
  isValidRoomCode,
  type PlayerAvatar,
  type RoundPhase,
  resolveGameCountry,
  sanitizeRoomCode,
  type UiLocale,
} from "@/types";
import { announcePolite, mountAnnouncerScope } from "./announcer";
import { createConnectivityController } from "./connectivity";
import { createDeferredPwaInstallController, isIosInstallMode } from "./deferredPwaInstall";
import { createDeferredSwUpdateCoordinator } from "./deferredSwUpdate";
import {
  decorativeIcon,
  el,
  icon,
  syncActionButton,
  syncSingleKeyShortcutsInTree,
  syncToggleButton,
} from "./dom";
import { replaceChildrenPreservingFocus } from "./domFocus";
import type { ModalHandle } from "./exitConfirmDialog";
import {
  audioLoader,
  dailyChallengeBannerLoader,
  databaseLoader,
  importedPresetBannerLoader,
  modalsLoader,
  runDeferredModule,
  sessionControllerLoader,
  soloCareerStripLoader,
} from "./lazyModules";
import type { PwaInstallController } from "./pwaInstall";
import { createHomeScreen, type HomeJoinErrorField, type HomeScreenView } from "./screens/home";
import type { AppShellContext, HomeErrorDescriptor, SessionController } from "./sessionController";
import type { SwUpdateCoordinator } from "./swUpdate";

export interface ToastAction {
  label: string;
  ariaLabel?: string;
  disabled?: boolean;
  onClick: () => void;
}

export interface ToastOptions {
  action?: ToastAction;
  durationMs?: number;
  persistAcrossNav?: boolean;
  onDismiss?: () => void;
  dismissAriaLabel?: string;
  tone?: "default" | "update";
  tag?: string;
}

export interface ToastController {
  element: HTMLDivElement;
  showToast: (message: string, options?: ToastOptions) => void;
  dismissToast: () => void;
  dismissToastByTag: (tag: string) => void;
  getActiveTag: () => string | null;
  handleScreenUnmount: () => void;
  syncBottomOffset: (mountedInModal: boolean) => void;
  dispose: () => void;
}

export interface ToastControllerOptions {
  onIdle?: (closedTag: string | null) => void;
}

const TOAST_STICKY_FOOTER_GAP_PX = 12;
const TOAST_BOTTOM_OFFSET_VAR = "--namesis-toast-bottom-offset";
const TOAST_SCROLL_OFFSET_VAR = "--namesis-toast-offset";
const TOAST_SCROLL_OFFSET_FALLBACK = "calc(5.5rem + env(safe-area-inset-bottom, 0px))";

export function createToastController(
  root: HTMLElement,
  modalRoot: HTMLElement,
  options?: ToastControllerOptions,
): ToastController {
  const onIdle = options?.onIdle;
  const doc = typeof document !== "undefined" ? document : null;
  interface ToastSlotState {
    el: HTMLElement;
    timeout: number | null;
    hideTimeout: number | null;
    visible: boolean;
    persistAcrossNav: boolean;
    persistent: boolean;
    tag: string | null;
  }

  let actionOnDismiss: (() => void) | null = null;
  let actionPreviouslyFocusedEl: HTMLElement | null = null;
  let isToastPopoverOpen = false;
  let disposed = false;
  let toastResizeObserver: ResizeObserver | null = null;
  let toastScrollOffsetRafId: number | null = null;
  let lastToastScrollOffsetValue: string | null = null;
  let lastMountedInModal = false;

  const TRANSITION_CLS = "transition-[opacity,transform] duration-200";
  const PILL_COMMON_CLS = `namesis-toast-pill font-bold text-white max-w-[min(28rem,calc(100vw-2rem))] ${TRANSITION_CLS}`;
  const FOCUS_RING_CLS =
    "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-400";
  // Visual toast overlay (`popover="manual"` in Top Layer anchored at bottom; screen-reader announcements go through the shared persistent announcer)
  const toastEl = el("div", {
    id: "toast-banner",
    className: `namesis-toast-popover ${TRANSITION_CLS} opacity-0 translate-y-2`,
    attrs: {
      popover: "manual",
    },
  });
  const INFO_PILL_BASE = `${PILL_COMMON_CLS} rounded-full px-5 py-2 text-sm text-center`;
  const ACTION_PILL_BASE = `${PILL_COMMON_CLS} w-full rounded-2xl sm:rounded-full py-1.5 ps-3.5 pe-1.5 text-xs sm:text-sm flex flex-wrap items-center justify-between gap-x-2.5 gap-y-2`;
  const HIDDEN_PILL_CLS = "pointer-events-none opacity-0 translate-y-2";
  const SHOWN_PILL_CLS = "pointer-events-auto opacity-100 translate-y-0";

  const infoToastInner = el("div", {
    className: `${HIDDEN_PILL_CLS} ${INFO_PILL_BASE}`,
    attrs: { hidden: true },
    dataset: { toastSlot: "info" },
  });
  const actionToastInner = el("div", {
    className: `${HIDDEN_PILL_CLS} ${ACTION_PILL_BASE}`,
    attrs: { hidden: true },
    dataset: { toastSlot: "action" },
  });
  toastEl.append(infoToastInner, actionToastInner);

  const makeSlot = (slotEl: HTMLElement): ToastSlotState => ({
    el: slotEl,
    timeout: null,
    hideTimeout: null,
    visible: false,
    persistAcrossNav: false,
    persistent: false,
    tag: null,
  });
  const infoSlot = makeSlot(infoToastInner);
  const actionSlot = makeSlot(actionToastInner);

  const toastRegion = el(
    "div",
    {
      id: "toast-region",
      attrs: {
        role: "region",
        "aria-label": t("nav.toastsAria"),
        hidden: true,
      },
    },
    toastEl,
  );

  const isToastOpenInTopLayer = (): boolean => {
    if (isToastPopoverOpen) return true;
    try {
      return toastEl.matches(":popover-open");
    } catch {
      // benign-catch: :popover-open selector unsupported in older browsers/jsdom
      return false;
    }
  };

  const safeHideToastPopover = (): void => {
    if (typeof toastEl.hidePopover !== "function") {
      isToastPopoverOpen = false;
      return;
    }
    if (isToastOpenInTopLayer()) {
      try {
        toastEl.hidePopover();
      } catch {
        // benign-catch: ignore when popover is already closed or unsupported
      }
    }
    isToastPopoverOpen = false;
  };

  const isAnyToastVisible = (): boolean => infoSlot.visible || actionSlot.visible;

  const clearToastScrollOffset = (): void => {
    if (toastScrollOffsetRafId !== null) {
      globalThis.cancelAnimationFrame?.(toastScrollOffsetRafId);
      toastScrollOffsetRafId = null;
    }
    toastResizeObserver?.disconnect();
    toastResizeObserver = null;
    if (lastToastScrollOffsetValue !== null) {
      doc?.documentElement.style.removeProperty(TOAST_SCROLL_OFFSET_VAR);
      lastToastScrollOffsetValue = null;
    }
  };

  const syncToastScrollOffset = (mountedInModal = lastMountedInModal): void => {
    lastMountedInModal = mountedInModal;
    if (disposed || !isAnyToastVisible()) {
      clearToastScrollOffset();
      return;
    }
    if (!doc) return;
    const toastHeight = toastEl.getBoundingClientRect().height || toastEl.offsetHeight;
    // 16px modal inset or 12px sticky-bar gap + 16px scroll-padding buffer
    const nextValue =
      toastHeight > 0
        ? `${Math.ceil(toastHeight) + (mountedInModal ? 32 : 28)}px`
        : TOAST_SCROLL_OFFSET_FALLBACK;
    if (nextValue === lastToastScrollOffsetValue) return;
    lastToastScrollOffsetValue = nextValue;
    doc.documentElement.style.setProperty(TOAST_SCROLL_OFFSET_VAR, nextValue);
  };

  const syncBottomOffset = (mountedInModal: boolean): void => {
    let barHeight = 0;
    if (!mountedInModal) {
      const startBar = root.querySelector<HTMLElement>("#lobby-start-bar");
      if (startBar && !startBar.hidden) {
        const computed = window.getComputedStyle(startBar);
        if (computed.display !== "none" && computed.visibility !== "hidden") {
          barHeight = startBar.getBoundingClientRect().height || startBar.offsetHeight;
        }
      }
    }
    if (barHeight > 0) {
      toastEl.style.setProperty(
        TOAST_BOTTOM_OFFSET_VAR,
        `${Math.ceil(barHeight) + TOAST_STICKY_FOOTER_GAP_PX}px`,
      );
    } else {
      toastEl.style.removeProperty(TOAST_BOTTOM_OFFSET_VAR);
    }
    syncToastScrollOffset(mountedInModal);
  };

  const syncToastMountTarget = (): { mountedInModal: boolean; reparented: boolean } => {
    const openDialog = modalRoot.querySelector<HTMLDialogElement>("dialog[open]");
    const mountedInModal = openDialog !== null;
    const targetParent: HTMLElement = openDialog ?? toastRegion;
    let reparented = false;
    if (toastEl.parentElement !== targetParent) {
      safeHideToastPopover();
      targetParent.appendChild(toastEl);
      reparented = true;
    }
    syncBottomOffset(mountedInModal);
    return { mountedInModal, reparented };
  };

  const clearSlotTimeouts = (slot: ToastSlotState): void => {
    if (slot.timeout !== null) {
      window.clearTimeout(slot.timeout);
      slot.timeout = null;
    }
    if (slot.hideTimeout !== null) {
      window.clearTimeout(slot.hideTimeout);
      slot.hideTimeout = null;
    }
  };

  const isFocusInsideActionToast = (): boolean =>
    doc !== null &&
    doc.activeElement instanceof Node &&
    actionToastInner.contains(doc.activeElement);

  const restoreFocusAfterDismiss = (candidate: HTMLElement | null): void => {
    if (!doc) return;
    if (
      candidate?.isConnected &&
      !toastEl.contains(candidate) &&
      !candidate.hasAttribute("disabled") &&
      candidate.getAttribute("aria-disabled") !== "true" &&
      !candidate.hidden &&
      candidate.closest("[hidden], [inert]") === null
    ) {
      candidate.focus();
      return;
    }
    const fallbackCandidates = root.querySelectorAll<HTMLElement>(
      'main button:not([disabled]), main a[href], main input:not([disabled]), main select:not([disabled]), main textarea:not([disabled]), main [tabindex]:not([tabindex="-1"]), button:not([disabled])',
    );
    for (const elCandidate of fallbackCandidates) {
      if (toastRegion.contains(elCandidate) || toastEl.contains(elCandidate)) continue;
      if (elCandidate.closest("[hidden], [inert]")) continue;
      elCandidate.focus();
      return;
    }
  };

  const syncToastTagAttr = (): void => {
    const activeTag = actionSlot.tag ?? infoSlot.tag;
    if (activeTag) {
      toastEl.dataset.toastTag = activeTag;
    } else {
      delete toastEl.dataset.toastTag;
    }
  };

  const syncContainerHide = (): void => {
    if (isAnyToastVisible()) return;
    toastEl.classList.remove("opacity-100", "translate-y-0");
    toastEl.classList.add("opacity-0", "translate-y-2");
    clearToastScrollOffset();
  };

  const dismissSlot = (slot: ToastSlotState, immediate: boolean, afterHide?: () => void): void => {
    const wasVisible = slot.visible;
    const closedTag = slot.tag;
    clearSlotTimeouts(slot);
    slot.visible = false;
    slot.persistAcrossNav = false;
    slot.persistent = false;
    slot.tag = null;
    slot.el.classList.remove("pointer-events-auto", "opacity-100", "translate-y-0");
    slot.el.classList.add("pointer-events-none", "opacity-0", "translate-y-2");
    syncToastTagAttr();
    const finishHide = (): void => {
      slot.el.hidden = true;
      slot.el.replaceChildren();
      slot.hideTimeout = null;
      if (isAnyToastVisible()) {
        syncToastScrollOffset();
      } else {
        safeHideToastPopover();
        toastRegion.hidden = true;
      }
      afterHide?.();
      if (wasVisible && !disposed && !slot.visible) {
        onIdle?.(closedTag);
      }
    };
    syncContainerHide();
    if (immediate) {
      finishHide();
      return;
    }
    slot.hideTimeout = window.setTimeout(finishHide, 200);
  };

  const dismissActionSlot = (userInitiated: boolean, immediate: boolean): void => {
    const shouldRestoreFocus = isFocusInsideActionToast();
    const focusTarget = actionPreviouslyFocusedEl;
    const onDismiss = userInitiated ? actionOnDismiss : null;
    actionOnDismiss = null;
    actionPreviouslyFocusedEl = null;
    dismissSlot(actionSlot, immediate, () => {
      if (shouldRestoreFocus) {
        restoreFocusAfterDismiss(focusTarget);
      }
      if (immediate) {
        onDismiss?.();
      }
    });
  };

  const dismissToast = (): void => {
    dismissSlot(infoSlot, true);
    dismissActionSlot(false, true);
  };

  const dismissToastByTag = (tag: string): void => {
    if (actionSlot.tag === tag) {
      dismissActionSlot(false, true);
    }
    if (infoSlot.tag === tag) {
      dismissSlot(infoSlot, true);
    }
  };

  const getActiveTag = (): string | null => actionSlot.tag ?? infoSlot.tag;

  const handleScreenUnmount = (): void => {
    if (infoSlot.visible && !infoSlot.persistent) {
      if (infoSlot.persistAcrossNav) {
        infoSlot.persistAcrossNav = false;
      } else {
        dismissSlot(infoSlot, true);
      }
    }
    if (actionSlot.visible && !actionSlot.persistent && !actionSlot.persistAcrossNav) {
      dismissActionSlot(false, true);
    }
  };

  const promoteToastContainer = (preserveActionFocus: boolean): void => {
    const { mountedInModal, reparented } = syncToastMountTarget();
    toastRegion.hidden = mountedInModal;
    if (typeof toastEl.showPopover === "function" && typeof toastEl.hidePopover === "function") {
      if (!(preserveActionFocus && isToastOpenInTopLayer() && !reparented)) {
        safeHideToastPopover();
        try {
          toastEl.showPopover();
          isToastPopoverOpen = true;
        } catch {
          // benign-catch: showPopover may fail when unsupported or toast is detached
          isToastPopoverOpen = false;
        }
      }
    }
    toastEl.classList.remove("opacity-0", "translate-y-2");
    toastEl.classList.add("opacity-100", "translate-y-0");
    if (!toastResizeObserver && typeof ResizeObserver === "function") {
      toastResizeObserver = new ResizeObserver(() => syncToastScrollOffset());
      toastResizeObserver.observe(toastEl);
    }
    syncToastScrollOffset(mountedInModal);
    if (typeof requestAnimationFrame === "function") {
      if (toastScrollOffsetRafId !== null) {
        globalThis.cancelAnimationFrame?.(toastScrollOffsetRafId);
      }
      toastScrollOffsetRafId = requestAnimationFrame(() => {
        toastScrollOffsetRafId = null;
        syncToastScrollOffset();
      });
    }
  };

  const activateSlot = (
    slot: ToastSlotState,
    opts: ToastOptions | undefined,
    durationMs: number,
    baseCls: string,
  ): void => {
    clearSlotTimeouts(slot);
    slot.visible = true;
    slot.persistAcrossNav = Boolean(opts?.persistAcrossNav);
    slot.persistent = Boolean(opts?.persistAcrossNav && durationMs === 0);
    slot.tag = opts?.tag ?? null;
    syncToastTagAttr();
    slot.el.hidden = false;
    slot.el.className = `${SHOWN_PILL_CLS} ${baseCls}`;
  };

  const showToast = (message: string, options?: ToastOptions): void => {
    if (disposed || !message) return;

    const action = options?.action;
    const durationMs = options?.durationMs ?? (action ? 0 : 3200);

    if (action) {
      if (doc?.activeElement instanceof HTMLElement && !toastEl.contains(doc.activeElement)) {
        actionPreviouslyFocusedEl = doc.activeElement;
      }

      actionOnDismiss = options?.onDismiss ?? null;
      activateSlot(actionSlot, options, durationMs, ACTION_PILL_BASE);
      const actionBtn = el(
        "button",
        {
          className: `min-h-[44px] px-3.5 rounded-full bg-amber-400/20 hover:bg-amber-400/30 border border-amber-400/40 text-amber-200 font-bold text-xs shrink-0 active:scale-95 disabled:opacity-60 disabled:cursor-wait disabled:hover:bg-amber-400/20 disabled:active:scale-100 transition inline-flex items-center justify-center whitespace-nowrap ${FOCUS_RING_CLS}`,
          attrs: {
            type: "button",
            ...(action.ariaLabel ? { "aria-label": action.ariaLabel } : {}),
            ...(action.disabled ? { disabled: true } : {}),
          },
          dataset: { toastAction: "true" },
          on: {
            click: () => {
              if (!action.disabled) action.onClick();
            },
          },
        },
        action.label,
      );
      const closeBtn = el(
        "button",
        {
          className: `min-h-[44px] min-w-[44px] shrink-0 rounded-full text-slate-300 hover:text-white hover:bg-white/10 active:scale-95 transition inline-flex items-center justify-center ${FOCUS_RING_CLS}`,
          attrs: {
            type: "button",
            "aria-label": options?.dismissAriaLabel ?? t("nav.dismissToastAria"),
          },
          dataset: { toastDismiss: "true" },
          on: {
            click: () => dismissActionSlot(true, true),
          },
        },
        icon(X, "w-4 h-4"),
      );
      const indicatorToneClass = options?.tone === "update" ? "bg-emerald-400" : "bg-rose-400";
      replaceChildrenPreservingFocus(
        actionToastInner,
        [
          el(
            "span",
            { className: "flex items-center gap-2 min-w-[10rem] flex-1 text-start leading-snug" },
            el("span", {
              className: `w-2 h-2 rounded-full ${indicatorToneClass} shrink-0`,
              attrs: { "aria-hidden": "true" },
            }),
            el("span", { className: "min-w-0 break-words", text: message }),
          ),
          el(
            "span",
            { className: "inline-flex items-center gap-1.5 shrink-0 ms-auto" },
            actionBtn,
            closeBtn,
          ),
        ],
        {
          itemSelector: "button[data-toast-action], button[data-toast-dismiss]",
          fallbacks: [closeBtn, actionPreviouslyFocusedEl],
        },
      );
      announcePolite(message);
      promoteToastContainer(isFocusInsideActionToast());

      if (durationMs > 0) {
        actionSlot.timeout = window.setTimeout(() => {
          actionSlot.timeout = null;
          dismissActionSlot(false, false);
        }, durationMs);
      }
      return;
    }

    activateSlot(infoSlot, options, durationMs, INFO_PILL_BASE);
    infoToastInner.textContent = message;
    announcePolite(message);
    promoteToastContainer(isFocusInsideActionToast());

    if (durationMs > 0) {
      infoSlot.timeout = window.setTimeout(() => {
        infoSlot.timeout = null;
        dismissSlot(infoSlot, false);
      }, durationMs);
    }
  };

  const handleDocumentKeyDown = (ev: KeyboardEvent): void => {
    if (ev.key !== "Escape" || ev.defaultPrevented || !actionSlot.visible) return;
    if (doc?.querySelector("dialog[open]")) return;
    if (!isFocusInsideActionToast() && doc?.querySelector("[data-kick-confirm-group]")) return;
    ev.preventDefault();
    ev.stopImmediatePropagation();
    dismissActionSlot(true, true);
  };

  doc?.addEventListener("keydown", handleDocumentKeyDown);

  const dispose = (): void => {
    disposed = true;
    doc?.removeEventListener("keydown", handleDocumentKeyDown);
    dismissToast();
  };

  return {
    element: toastRegion,
    showToast,
    dismissToast,
    dismissToastByTag,
    getActiveTag,
    handleScreenUnmount,
    syncBottomOffset,
    dispose,
  };
}

export const SEAT_CLAIM_TIMEOUT_MS = 10_000;

export interface DocumentTitleOptions {
  screen: AppScreen;
  phase?: RoundPhase | null;
  round?: number;
  roundsCount?: number;
  isSoloSession?: boolean;
}

/**
 * Formats a descriptive localized document title for the active screen and round phase
 * (WCAG 2.2 SC 2.4.2, Sufficient Technique G88 & Advisory Technique G127).
 * Places the active phase before the `Namesis` suffix so truncated tabs and
 * screen readers announce the current view first.
 */
export function formatDocumentTitle(options: DocumentTitleOptions): string {
  const { screen, phase, isSoloSession = false } = options;
  if (screen === "home" || !phase) {
    return t("title.home");
  }

  const suffix = t("title.suffix");
  const round =
    typeof options.round === "number" && Number.isFinite(options.round) && options.round > 0
      ? Math.floor(options.round)
      : 0;
  const roundsCount =
    typeof options.roundsCount === "number" &&
    Number.isFinite(options.roundsCount) &&
    options.roundsCount > 0
      ? Math.floor(options.roundsCount)
      : 0;
  const roundLabel =
    round > 0
      ? roundsCount > 0
        ? t("title.roundOf", { round, roundsCount })
        : t("title.round", { round })
      : "";

  switch (phase) {
    case "lobby":
      return `${isSoloSession ? t("title.soloLobby") : t("title.lobby")} — ${suffix}`;
    case "countdown":
      return roundLabel
        ? `${t("title.countdown")} • ${roundLabel} — ${suffix}`
        : `${t("title.countdown")} — ${suffix}`;
    case "input":
    case "finalizing":
      return roundLabel ? `${roundLabel} — ${suffix}` : `${t("title.chooseName")} — ${suffix}`;
    case "results":
      return roundLabel
        ? `${t("title.resultsWithRound", { roundLabel })} — ${suffix}`
        : `${t("title.results")} — ${suffix}`;
    case "podium":
      return `${t("title.podium")} — ${suffix}`;
  }
}

function mutateUrlSearchParams(mutate: (params: URLSearchParams) => boolean): void {
  try {
    const url = new URL(window.location.href);
    if (!mutate(url.searchParams)) {
      return;
    }
    window.history.replaceState(
      window.history.state,
      "",
      `${url.pathname}${url.search}${url.hash}`,
    );
  } catch {
    // benign-catch: ignore history API restrictions
  }
}

function updateUrlRoomParam(roomCode: string | null): void {
  mutateUrlSearchParams((params) => {
    if (roomCode && isValidRoomCode(roomCode)) {
      params.set("room", roomCode);
    } else {
      params.delete("room");
    }
    return true;
  });
}

function updateUrlCountryParam(country: GameCountry | null): void {
  mutateUrlSearchParams((params) => {
    if (country && isValidGameCountry(country)) {
      params.set("country", country);
    } else {
      params.delete("country");
    }
    return true;
  });
}

function clearUrlParams(keys: readonly string[]): void {
  mutateUrlSearchParams((params) => {
    if (!keys.some((key) => params.has(key))) {
      return false;
    }
    for (const key of keys) {
      params.delete(key);
    }
    return true;
  });
}

function clearUrlDailyParams(): void {
  clearUrlParams(["daily", "c", "target", "by"]);
}

function clearUrlPresetParams(): void {
  clearUrlParams(["preset", "c", "n"]);
}

export interface MountNamesisAppOptions {
  locale?: UiLocale;
  reloadPage?: () => void;
  pwaInstall?: PwaInstallController;
  swUpdate?: SwUpdateCoordinator;
}

export type NamesisAppHandle = (() => void) & {
  hasActiveUnpersistedSession: () => boolean;
  hasActiveRoomSession: () => boolean;
  notifyOfflinePreloadError: () => void;
};

export function mountNamesisApp(
  root: HTMLElement,
  options: MountNamesisAppOptions = {},
): NamesisAppHandle {
  const reloadPage =
    options.reloadPage ??
    (() => {
      window.location.reload();
    });
  root.replaceChildren();
  const getActiveUiLocale = (): UiLocale => options.locale ?? getLocale();

  const createLazySoundController = (): SoundController => {
    const preloaded = audioLoader.get();
    if (preloaded) {
      return preloaded.createSoundController();
    }
    let controller: SoundController | null = null;
    let soundDisposed = false;
    let unsubscribeInnerState: (() => void) | null = null;
    const stateListeners = new Set<SoundStateChangeListener>();
    const clampVol = (value: number, fallback: number): number =>
      Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : fallback;
    const isReducedMotion = (): boolean => {
      try {
        return (
          typeof window !== "undefined" &&
          typeof window.matchMedia === "function" &&
          Boolean(window.matchMedia("(prefers-reduced-motion: reduce)").matches)
        );
      } catch {
        // benign-catch: matchMedia may be unavailable in restricted environments
        return false;
      }
    };
    const readVol = (key: string, fallback: number): number => {
      try {
        if (typeof localStorage === "undefined") return fallback;
        const raw = localStorage.getItem(key);
        if (raw === null || raw.trim() === "") return fallback;
        const parsed = Number.parseFloat(raw);
        return Number.isFinite(parsed) ? clampVol(parsed, fallback) : fallback;
      } catch {
        // benign-catch: localStorage unavailable in restricted/private browsing
        return fallback;
      }
    };
    const persistVol = (key: string, val: number): void => {
      try {
        if (typeof localStorage !== "undefined") {
          localStorage.setItem(key, String(clampVol(val, 0)));
        }
      } catch {
        // benign-catch: ignore storage quota or private-browsing errors
      }
    };
    let muted = false;
    try {
      muted =
        typeof localStorage !== "undefined" && localStorage.getItem("namesis_muted") === "true";
    } catch {
      // benign-catch: localStorage unavailable in restricted/private browsing
      muted = false;
    }
    let sfxVolume = readVol("namesis_sfx_volume", 0.8);
    let musicVolume = readVol("namesis_music_volume", isReducedMotion() ? 0 : 0.35);
    let desiredTrack: MusicTrack = null;
    const persistMute = (next: boolean): void => {
      try {
        if (typeof localStorage !== "undefined") {
          localStorage.setItem("namesis_muted", String(next));
        }
      } catch {
        // benign-catch: ignore storage quota or private-browsing errors
      }
    };
    const bindInnerController = (created: SoundController): SoundController => {
      controller = created;
      controller.setMuted(muted);
      controller.setSfxVolume(sfxVolume);
      controller.setMusicVolume(musicVolume);
      if (desiredTrack !== null) {
        controller.setMusicTrack(desiredTrack);
      }
      unsubscribeInnerState = controller.onStateChange((state) => {
        for (const listener of [...stateListeners]) {
          try {
            listener(state);
          } catch {
            // benign-catch: never let audio state subscriber errors disrupt UI lifecycle
          }
        }
      });
      return controller;
    };
    const ensureController = (onReady?: (ctrl: SoundController) => void): void => {
      if (soundDisposed) return;
      if (controller) {
        onReady?.(controller);
        return;
      }
      const loaded = audioLoader.get();
      if (loaded) {
        const created = bindInnerController(loaded.createSoundController());
        onReady?.(created);
        return;
      }
      void audioLoader
        .load()
        .then((mod) => {
          if (soundDisposed) return;
          if (!controller) {
            bindInnerController(mod.createSoundController());
          }
          if (controller) {
            onReady?.(controller);
          }
        })
        .catch(() => {
          // benign-catch: best-effort audio module load
        });
    };
    return {
      isMuted: () => (controller ? controller.isMuted() : muted),
      setMuted: (next: boolean) => {
        muted = next;
        if (controller) {
          controller.setMuted(next);
        } else {
          persistMute(next);
        }
      },
      toggleMuted: () => {
        if (controller) {
          muted = controller.toggleMuted();
          return muted;
        }
        muted = !muted;
        persistMute(muted);
        return muted;
      },
      getSfxVolume: () => (controller ? controller.getSfxVolume() : sfxVolume),
      setSfxVolume: (next: number) => {
        sfxVolume = clampVol(next, sfxVolume);
        if (controller) {
          controller.setSfxVolume(sfxVolume);
        } else {
          persistVol("namesis_sfx_volume", sfxVolume);
        }
      },
      getMusicVolume: () => (controller ? controller.getMusicVolume() : musicVolume),
      setMusicVolume: (next: number) => {
        musicVolume = clampVol(next, musicVolume);
        if (controller) {
          controller.setMusicVolume(musicVolume);
        } else {
          persistVol("namesis_music_volume", musicVolume);
        }
      },
      setMusicTrack: (track: MusicTrack) => {
        desiredTrack = track;
        if (controller) {
          controller.setMusicTrack(track);
        }
      },
      stopMusic: () => {
        desiredTrack = null;
        if (controller) {
          controller.stopMusic();
        }
      },
      getState: () => (controller ? controller.getState() : "uninitialized"),
      onStateChange: (listener: SoundStateChangeListener) => {
        if (soundDisposed) return () => {};
        stateListeners.add(listener);
        return () => {
          stateListeners.delete(listener);
        };
      },
      unlock: () => {
        ensureController((ctrl) => ctrl.unlock());
      },
      play: (cue: AudioCue, options?: PlayCueOptions) => {
        if (muted || sfxVolume <= 0) return;
        ensureController((ctrl) => ctrl.play(cue, options));
      },
      dispose: () => {
        soundDisposed = true;
        desiredTrack = null;
        unsubscribeInnerState?.();
        unsubscribeInnerState = null;
        stateListeners.clear();
        controller?.dispose();
        controller = null;
      },
    };
  };

  const sound = createLazySoundController();

  // Home & Shell State
  let selectedHomeCountry: GameCountry = DEFAULT_COUNTRY_CODE;
  let isLocaleRerender = false;
  let reopenActiveModalForLocale: (() => void) | null = null;
  const publicBaseUrl = detectSafeBaseUrl() ?? "";
  let isJoining = false;
  let homeError: HomeErrorDescriptor | null = null;
  let homeErrorField: HomeJoinErrorField = null;
  let homeCanSpectate = false;
  let homeSpectatorCount = 0;

  // Deep-link & saved session hints (?room= takes priority over ?daily=, ?preset=, and ?mode=)
  const rawInitialSearch = window.location.search;
  const urlRoomCode = extractRoomCodeFromUrl(rawInitialSearch) ?? "";
  const rawInitialDailyChallenge: DailyChallengeDeepLink | null = urlRoomCode
    ? null
    : extractDailyChallengeFromUrl(rawInitialSearch);
  const initialDailyDateStatus = rawInitialDailyChallenge
    ? validateDailyDateKey(
        rawInitialDailyChallenge.dateKey,
        undefined,
        rawInitialDailyChallenge.country,
      )
    : null;
  let pendingDailyChallenge: DailyChallengeDeepLink | null =
    initialDailyDateStatus === "valid" ? rawInitialDailyChallenge : null;
  const rejectedInitialDailyDateStatus: "pre_launch" | "future" | null =
    initialDailyDateStatus === "pre_launch" || initialDailyDateStatus === "future"
      ? initialDailyDateStatus
      : null;
  const hasPresetQuery =
    !urlRoomCode && !pendingDailyChallenge && /[?&]preset=/.test(rawInitialSearch);
  const cachedPresetBannerMod = hasPresetQuery ? importedPresetBannerLoader.get() : null;
  let pendingRulePreset: RulePresetDeepLink | null = cachedPresetBannerMod
    ? cachedPresetBannerMod.extractRulePresetFromUrl(rawInitialSearch)
    : null;
  const invalidPresetQuerySync = Boolean(
    hasPresetQuery && cachedPresetBannerMod && !pendingRulePreset,
  );
  let pendingRulePresetSaved = false;
  const urlLaunchMode =
    urlRoomCode || pendingDailyChallenge || pendingRulePreset
      ? null
      : extractLaunchModeFromUrl(window.location.search);
  const urlCountry = rejectedInitialDailyDateStatus
    ? null
    : extractCountryFromUrl(window.location.search);
  const savedHomeCountry = loadHomeCountry() ?? loadHostSettings()?.country ?? null;
  if (pendingDailyChallenge) {
    selectedHomeCountry = pendingDailyChallenge.country;
  } else if (pendingRulePreset) {
    selectedHomeCountry = pendingRulePreset.country;
    clearUrlPresetParams();
  } else if (urlCountry) {
    selectedHomeCountry = urlCountry;
  } else if (savedHomeCountry) {
    selectedHomeCountry = savedHomeCountry;
  } else {
    selectedHomeCountry = DEFAULT_COUNTRY_CODE;
  }
  const savedSession = loadPlayerSession();
  const savedProfile = loadPlayerProfile();
  let preferredAvatar: PlayerAvatar = savedProfile.avatar
    ? { ...savedProfile.avatar }
    : savedSession &&
        isValidAvatarEmoji(savedSession.avatarEmoji) &&
        isValidAvatarColor(savedSession.avatarColor)
      ? { emoji: savedSession.avatarEmoji, color: savedSession.avatarColor }
      : { ...DEFAULT_PLAYER_AVATAR };
  let preferredNickname = savedProfile.nickname ?? "";
  let initialRoomCode =
    urlRoomCode || (savedSession ? sanitizeRoomCode(savedSession.roomCode) : "");
  let isDeepLinked = Boolean(urlRoomCode);

  let activeModal: ModalHandle | null = null;
  let modalGeneration = 0;
  let mountedHomeView: HomeScreenView | null = null;
  let sessionController: SessionController | null = null;
  let sessionControllerLoadGeneration = 0;
  let disposed = false;

  // Persistent DOM Shell
  const auroraLayer = el("div", {
    className: "namesis-aurora",
    attrs: { "aria-hidden": "true", "data-aurora-paused": "false" },
  });

  const modalRoot = el("div", { id: "modal-root" });

  const SW_UPDATE_TOAST_TAG = "sw-update";
  let lastUpdateToastApplying: boolean | null = null;
  const toastController = createToastController(root, modalRoot, {
    onIdle: (closedTag) => {
      if (
        closedTag !== SW_UPDATE_TOAST_TAG &&
        !toastController.getActiveTag()?.startsWith("kick-unblock:")
      ) {
        syncUpdateToastVisibility();
      }
    },
  });
  const toastRegion = toastController.element;
  const showToast = toastController.showToast;
  const syncToastBottomOffset = toastController.syncBottomOffset;
  const connectivity = createConnectivityController();
  const ownsPwaInstall = !options.pwaInstall;
  let deferredPwaInstall: ReturnType<typeof createDeferredPwaInstallController> | null = null;
  let pwaInstall: PwaInstallController;
  if (options.pwaInstall) {
    pwaInstall = options.pwaInstall;
  } else {
    deferredPwaInstall = createDeferredPwaInstallController();
    pwaInstall = deferredPwaInstall;
  }
  const ownsSwUpdate = !options.swUpdate;
  let deferredSwUpdate: ReturnType<typeof createDeferredSwUpdateCoordinator> | null = null;
  let swUpdate: SwUpdateCoordinator;
  if (options.swUpdate) {
    swUpdate = options.swUpdate;
  } else {
    deferredSwUpdate = createDeferredSwUpdateCoordinator({ reload: reloadPage });
    swUpdate = deferredSwUpdate;
  }

  const syncUpdateToastVisibility = (forceRefreshCopy = false): void => {
    if (disposed) return;
    const state = swUpdate.getState();
    if (state.shouldShowPrompt) {
      if (
        forceRefreshCopy ||
        toastController.getActiveTag() !== SW_UPDATE_TOAST_TAG ||
        lastUpdateToastApplying !== state.applyingUpdate
      ) {
        lastUpdateToastApplying = state.applyingUpdate;
        showToast(t("pwa.updateAvailableToast"), {
          action: {
            label: state.applyingUpdate ? t("pwa.updateApplyingAction") : t("pwa.updateAction"),
            ...(state.applyingUpdate ? {} : { ariaLabel: t("pwa.updateActionAria") }),
            disabled: state.applyingUpdate,
            onClick: () => {
              swUpdate.applyUpdate();
            },
          },
          durationMs: 0,
          persistAcrossNav: true,
          tone: "update",
          tag: SW_UPDATE_TOAST_TAG,
          dismissAriaLabel: t("pwa.updateDismissAria"),
          onDismiss: () => {
            swUpdate.dismissPrompt();
          },
        });
      } else {
        syncToastBottomOffset(Boolean(activeModal));
      }
      return;
    }
    lastUpdateToastApplying = null;
    toastController.dismissToastByTag(SW_UPDATE_TOAST_TAG);
  };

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
          sessionController?.openInviteModalForCurrentRoom();
        },
      },
    },
    headerRoomCodeLabel,
  );

  const openDeferredModal = (modalOptions: {
    guard?: () => boolean;
    open: (mod: typeof import("./modals")) => ModalHandle | null;
    reopenForLocale?: () => void;
    getErrorMessage: () => string;
  }): void => {
    const gen = ++modalGeneration;
    runDeferredModule(
      modalsLoader,
      (mod) => {
        if (disposed || gen !== modalGeneration || (modalOptions.guard && !modalOptions.guard())) {
          return;
        }
        if (activeModal) {
          activeModal.close();
          activeModal = null;
        }
        const modal = modalOptions.open(mod);
        if (!modal) {
          return;
        }
        activeModal = modal;
        if (modalOptions.reopenForLocale) {
          reopenActiveModalForLocale = modalOptions.reopenForLocale;
        }
      },
      () => {
        if (!disposed && gen === modalGeneration) {
          showToast(modalOptions.getErrorMessage());
        }
      },
    );
  };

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
      attrs: { title: t("offT"), hidden: !connectivity.isOffline() },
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
          sessionController?.openBlockedPlayersModalForCurrentRoom();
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
    const offline = connectivity.isOffline();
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
        sessionController?.toggleRoomLock();
      },
    },
  });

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
          openHowToPlayModalForCurrentContext();
        },
      },
    },
    icon(CircleHelp, "w-4 h-4 text-amber-300 shrink-0"),
    helpBtnLabel,
  );

  const clearActiveModalState = (): void => {
    activeModal = null;
    reopenActiveModalForLocale = null;
    syncToastBottomOffset(false);
  };

  const openHowToPlayModalForCurrentContext = (): void => {
    openDeferredModal({
      open: (mod) =>
        mod.openHowToPlayModal(
          modalRoot,
          clearActiveModalState,
          sessionController?.getRoomSnapshot().country ?? selectedHomeCountry,
        ),
      reopenForLocale: openHowToPlayModalForCurrentContext,
      getErrorMessage: () => t("nav.helpErr"),
    });
  };

  const openIosInstallGuideModalForCurrentContext = (): void => {
    openDeferredModal({
      guard: () => !pwaInstall.getState().isInstalled,
      open: (mod) =>
        mod.openIosInstallGuideModal(
          modalRoot,
          clearActiveModalState,
          pwaInstall.getState().iosBrowser ?? "safari",
        ),
      reopenForLocale: openIosInstallGuideModalForCurrentContext,
      getErrorMessage: () => t("pwa.guideLoadErr"),
    });
  };

  const handleInstallAction = (): void => {
    sound.unlock();
    const state = pwaInstall.getState();
    if (state.isInstalled) return;
    if (state.mode === "native") {
      void pwaInstall.triggerNativeInstall();
      return;
    }
    if (isIosInstallMode(state.mode)) {
      openIosInstallGuideModalForCurrentContext();
    }
  };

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
          const inRoom = sessionController?.isInRoom() ?? false;
          const hasDeferredHomeWidgets =
            !inRoom &&
            (Boolean(pendingDailyChallenge) ||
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
            Boolean(activeModal) ||
            hasDeferredHomeWidgets ||
            (nextLocale === "en" && hasExtraHeCatalog());
          const localeOptions = hasActiveDeferredUi ? { includeDeferred: true } : undefined;
          void setLocale(nextLocale, localeOptions)
            .then(() => {
              if (!disposed) {
                announcePolite(t("nav.langSwitched"));
              }
            })
            .catch((err) => {
              reportDiagnostic("i18n.locale_load", err, {
                failureStage: "locale_switch",
                errorKind: classifyErrorKind(err),
              });
              if (!disposed) {
                showToast(t("nav.langLoadErr"));
              }
            })
            .finally(() => {
              clearLocaleSwitchBusyState();
              if (!disposed) {
                syncLangSwitcherButton();
                if (switcherWasFocused && !activeModal) {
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
    const inRoom = sessionController?.isInRoom() ?? false;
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

  const muteBtn = el("button", {
    id: "btn-mute",
    className:
      "min-h-[44px] min-w-[44px] rounded-xl glass-pill hover:bg-slate-800/90 text-slate-100 inline-flex items-center justify-center shrink-0 transition",
    attrs: {
      type: "button",
      "aria-expanded": "false",
      "aria-controls": "audio-popover",
      "aria-haspopup": "dialog",
      "aria-keyshortcuts": "Alt+M",
    },
  });

  let audioPopoverOpen = false;

  const audioPopoverTitle = el("p", {
    id: "audio-popover-title",
    className: "text-sm font-black text-white tracking-tight",
  });

  const audioPopoverCloseBtn = el(
    "button",
    {
      id: "btn-audio-popover-close",
      className:
        "min-h-[44px] min-w-[44px] -my-2 -me-2 rounded-xl hover:bg-slate-800/90 text-slate-300 hover:text-white inline-flex items-center justify-center transition",
      attrs: { type: "button" },
    },
    icon(X, "w-4 h-4"),
  );

  const audioMuteAllBtn = el("button", {
    id: "btn-audio-mute-all",
    className:
      "min-h-[44px] w-full rounded-xl px-3.5 py-2 flex items-center justify-between gap-2 text-sm font-bold border transition",
    attrs: { type: "button", "aria-keyshortcuts": "Alt+M" },
  });

  const audioMusicLabel = el("label", {
    className: "text-xs font-bold text-slate-100 flex items-center gap-1.5",
    attrs: { for: "slider-audio-music" },
  });
  const audioMusicPct = el("span", {
    id: "audio-music-pct",
    className: "tabular-nums text-xs font-black text-amber-300",
    attrs: { dir: "ltr" },
  });
  const audioMusicHint = el("p", {
    id: "audio-music-hint",
    className: "text-[11px] text-slate-400 leading-snug",
  });
  const audioMusicSlider = el("input", {
    id: "slider-audio-music",
    className: "namesis-audio-slider",
    attrs: {
      type: "range",
      min: 0,
      max: 100,
      step: 1,
      "aria-describedby": "audio-music-hint",
    },
  });

  const audioSfxLabel = el("label", {
    className: "text-xs font-bold text-slate-100 flex items-center gap-1.5",
    attrs: { for: "slider-audio-sfx" },
  });
  const audioSfxPct = el("span", {
    id: "audio-sfx-pct",
    className: "tabular-nums text-xs font-black text-emerald-300",
    attrs: { dir: "ltr" },
  });
  const audioSfxSlider = el("input", {
    id: "slider-audio-sfx",
    className: "namesis-audio-slider",
    attrs: {
      type: "range",
      min: 0,
      max: 100,
      step: 1,
    },
  });

  const audioPopover = el(
    "div",
    {
      id: "audio-popover",
      className: "namesis-audio-popover rounded-2xl p-4 text-start space-y-3",
      attrs: {
        role: "dialog",
        "aria-labelledby": "audio-popover-title",
        hidden: true,
      },
    },
    el(
      "div",
      { className: "flex items-center justify-between gap-2 pb-1 border-b border-slate-700/60" },
      audioPopoverTitle,
      audioPopoverCloseBtn,
    ),
    audioMuteAllBtn,
    el(
      "div",
      { className: "space-y-0.5 pt-0.5" },
      el(
        "div",
        { className: "flex items-center justify-between gap-2" },
        audioMusicLabel,
        audioMusicPct,
      ),
      audioMusicHint,
      audioMusicSlider,
    ),
    el(
      "div",
      { className: "space-y-0.5" },
      el(
        "div",
        { className: "flex items-center justify-between gap-2" },
        audioSfxLabel,
        audioSfxPct,
      ),
      audioSfxSlider,
    ),
  );

  const audioAnchor = el("div", { className: "relative shrink-0" }, muteBtn, audioPopover);

  const syncMuteButton = (): void => {
    const muted = sound.isMuted();
    const musicPct = Math.round(sound.getMusicVolume() * 100);
    const sfxPct = Math.round(sound.getSfxVolume() * 100);
    const effectivelySilent = muted || (musicPct === 0 && sfxPct === 0);

    muteBtn.dataset.muted = String(muted);
    muteBtn.setAttribute("aria-expanded", String(audioPopoverOpen));
    syncActionButton(muteBtn, {
      ariaLabel: t("nav.audioControls"),
      title: t("nav.audioControlsTitle"),
    });
    muteBtn.replaceChildren(
      icon(
        effectivelySilent ? VolumeX : Volume2,
        effectivelySilent ? "w-5 h-5 text-rose-300" : "w-5 h-5 text-emerald-300",
      ),
    );

    audioPopoverTitle.textContent = t("nav.audioPopoverTitle");
    audioPopoverCloseBtn.setAttribute("aria-label", t("nav.audioCloseAria"));

    const muteAllLabel = t("nav.audioMuteAll");
    syncToggleButton(audioMuteAllBtn, {
      pressed: muted,
      ariaLabel: muteAllLabel,
      title: muted ? t("nav.unmuteTitle") : t("nav.muteTitle"),
    });
    audioMuteAllBtn.className = muted
      ? "min-h-[44px] w-full rounded-xl px-3.5 py-2 flex items-center justify-between gap-2 text-sm font-bold border bg-rose-500/20 border-rose-400/50 text-rose-100 hover:bg-rose-500/30 transition"
      : "min-h-[44px] w-full rounded-xl px-3.5 py-2 flex items-center justify-between gap-2 text-sm font-bold border bg-slate-800/80 border-slate-600/60 text-slate-100 hover:bg-slate-700/80 transition";
    audioMuteAllBtn.replaceChildren(
      el(
        "span",
        { className: "inline-flex items-center gap-2" },
        icon(
          muted ? VolumeX : Volume2,
          muted ? "w-4 h-4 text-rose-300" : "w-4 h-4 text-emerald-300",
        ),
        el("span", { text: muteAllLabel }),
      ),
      el("kbd", {
        className:
          "px-1.5 py-0.5 rounded-md bg-slate-950/70 border border-slate-600/60 text-[11px] font-semibold text-slate-300",
        attrs: { dir: "ltr" },
        text: "Alt+M",
      }),
    );

    audioMusicLabel.replaceChildren(
      icon(Music, "w-4 h-4 text-amber-300 shrink-0"),
      el("span", { text: t("nav.audioMusicLabel") }),
    );
    audioMusicHint.textContent = t("nav.audioMusicHint");
    audioMusicPct.textContent = `${musicPct}%`;
    audioMusicSlider.value = String(musicPct);
    audioMusicSlider.setAttribute("aria-valuetext", `${musicPct}%`);

    audioSfxLabel.replaceChildren(
      icon(Volume2, "w-4 h-4 text-emerald-300 shrink-0"),
      el("span", { text: t("nav.audioSfxLabel") }),
    );
    audioSfxPct.textContent = `${sfxPct}%`;
    audioSfxSlider.value = String(sfxPct);
    audioSfxSlider.setAttribute("aria-valuetext", `${sfxPct}%`);
  };

  const closeAudioPopover = (opts: { restoreFocus?: boolean } = {}): void => {
    if (!audioPopoverOpen) return;
    audioPopoverOpen = false;
    audioPopover.hidden = true;
    muteBtn.setAttribute("aria-expanded", "false");
    if (opts.restoreFocus && !disposed) {
      muteBtn.focus({ preventScroll: true });
    }
  };

  const openAudioPopover = (): void => {
    if (disposed) return;
    audioPopoverOpen = true;
    syncMuteButton();
    audioPopover.hidden = false;
    muteBtn.setAttribute("aria-expanded", "true");
    audioMuteAllBtn.focus({ preventScroll: true });
  };

  const toggleSoundMuted = (): void => {
    const nextMuted = sound.toggleMuted();
    syncMuteButton();
    showToast(nextMuted ? t("nav.mutedToast") : t("nav.unmutedToast"));
  };

  muteBtn.addEventListener("click", () => {
    sound.unlock();
    if (audioPopoverOpen) {
      closeAudioPopover({ restoreFocus: true });
    } else {
      openAudioPopover();
    }
  });

  audioPopoverCloseBtn.addEventListener("click", () => {
    closeAudioPopover({ restoreFocus: true });
  });

  audioMuteAllBtn.addEventListener("click", () => {
    sound.unlock();
    toggleSoundMuted();
  });

  audioMusicSlider.addEventListener("input", () => {
    sound.unlock();
    const nextPct = Number(audioMusicSlider.value);
    sound.setMusicVolume(nextPct / 100);
    syncMuteButton();
  });

  audioSfxSlider.addEventListener("input", () => {
    sound.unlock();
    const nextPct = Number(audioSfxSlider.value);
    sound.setSfxVolume(nextPct / 100);
    syncMuteButton();
  });

  const onAudioPopoverOutsidePointerDown = (ev: Event): void => {
    if (!audioPopoverOpen || disposed) return;
    const target = ev.target;
    if (target instanceof Node && audioAnchor.contains(target)) {
      return;
    }
    closeAudioPopover();
  };
  document.addEventListener("pointerdown", onAudioPopoverOutsidePointerDown);

  syncMuteButton();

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
          if (disposed) return;
          syncFullscreenButton();
          showToast(exiting ? t("nav.fullscreenExitedToast") : t("nav.fullscreenEnteredToast"));
        })
        .catch(() => {
          // benign-catch: Fullscreen API may reject without user gesture or inside restricted iframes
          if (disposed) return;
          syncFullscreenButton();
        });
    } catch {
      // benign-catch: Fullscreen API may throw synchronously in restricted browser contexts
      if (!disposed) {
        syncFullscreenButton();
      }
    }
  };

  const onFullscreenChange = (): void => {
    if (disposed) return;
    syncFullscreenButton();
  };

  fullscreenBtn.addEventListener("click", () => {
    sound.unlock();
    toggleFullscreen();
  });
  document.addEventListener("fullscreenchange", onFullscreenChange);
  syncFullscreenButton();

  let activeHostShortcutsModal: ModalHandle | null = null;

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

  const getShortcutsContext = (): {
    isHostInRoom: boolean;
    isSoloSession: boolean;
    isDailyChallenge: boolean;
    isMultiplayerHost: boolean;
    showShortcutsBtn: boolean;
  } => {
    const inRoom = sessionController?.isInRoom() ?? false;
    const snap = sessionController?.getRoomSnapshot();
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
    const isOpen = activeHostShortcutsModal !== null && activeModal === activeHostShortcutsModal;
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
    if (!showShortcutsBtn && activeHostShortcutsModal) {
      const shortcutsToClose = activeHostShortcutsModal;
      activeHostShortcutsModal = null;
      if (activeModal === shortcutsToClose) {
        activeModal = null;
        reopenActiveModalForLocale = null;
      }
      shortcutsToClose.close();
    }
    const activeEl = document.activeElement;
    if (
      hostShortcutsBtn.hidden &&
      activeEl instanceof HTMLElement &&
      hostShortcutsBtn.contains(activeEl)
    ) {
      focusMountedScreen(true);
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

  const openShortcutsModalForCurrentContext = (): void => {
    if (!getShortcutsContext().showShortcutsBtn) return;
    openDeferredModal({
      guard: () => getShortcutsContext().showShortcutsBtn,
      open: (mod) => {
        const currentCtx = getShortcutsContext();
        const shortcutsModal = mod.openHostShortcutsModal(modalRoot, {
          showFullscreenShortcut: isFullscreenSupported(),
          isHost: currentCtx.isHostInRoom,
          isSoloSession: currentCtx.isSoloSession,
          isDailyChallenge: currentCtx.isDailyChallenge,
          singleKeyShortcutsEnabled,
          onToggleSingleKeyShortcuts: (nextEnabled) => {
            setSingleKeyShortcutsEnabled(nextEnabled);
          },
          onClose: () => {
            if (activeHostShortcutsModal === shortcutsModal) {
              activeHostShortcutsModal = null;
            }
            clearActiveModalState();
            syncHostShortcutsButton();
          },
        });
        activeHostShortcutsModal = shortcutsModal;
        activeModal = shortcutsModal;
        syncHostShortcutsButton();
        return shortcutsModal;
      },
      reopenForLocale: openShortcutsModalForCurrentContext,
      getErrorMessage: () => t("nav.hostShortcutsErr"),
    });
  };

  const toggleShortcutsModal = (): void => {
    if (!getShortcutsContext().showShortcutsBtn) return;
    if (activeHostShortcutsModal && activeModal === activeHostShortcutsModal) {
      activeHostShortcutsModal.close();
      return;
    }
    openShortcutsModalForCurrentContext();
  };

  hostShortcutsBtn.addEventListener("click", () => {
    sound.unlock();
    toggleShortcutsModal();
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
        screenMount.focus();
      },
    },
  });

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
    helpBtn,
    hostShortcutsBtn,
    audioAnchor,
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

  const screenMount = el("main", {
    id: "main-content",
    className: "relative z-10 flex-1 flex flex-col safe-area-bottom",
    attrs: { tabindex: "-1" },
  });

  root.append(auroraLayer, skipLink, topNav, screenMount, toastRegion, modalRoot);
  const unmountRootAnnouncer = mountAnnouncerScope(root, "root");

  const syncHeaderChrome = (): void => {
    const inRoom = sessionController?.isInRoom() ?? false;
    const snap = sessionController?.getRoomSnapshot();
    headerStartGroup.hidden = !inRoom;
    backBtn.hidden = !inRoom;
    backBtnLabel.textContent = t("nav.exit");
    const exitAria = snap?.isSoloSession ? t("nav.exitGameAria") : t("nav.exitRoomAria");
    backBtn.setAttribute("aria-label", exitAria);
    backBtn.setAttribute("title", exitAria);
    headerBrand.hidden = !inRoom;
    // Keep "How to play?" label visible on Home (plenty of space) and icon-only on <lg inside a room so compact landscape viewports never overlap header controls
    helpBtnLabel.textContent = t("nav.help");
    helpBtn.setAttribute("aria-label", t("nav.help"));
    helpBtn.setAttribute("title", t("nav.help"));
    helpBtnLabel.className = inRoom ? "hidden lg:inline whitespace-nowrap" : "whitespace-nowrap";
    helpBtn.className = `min-h-[44px] min-w-[44px] ${inRoom ? "px-0 lg:px-3.5" : "px-3.5"} rounded-xl glass-pill hover:bg-slate-800/90 text-slate-100 text-xs lg:text-sm font-bold inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 transition`;
    syncLangSwitcherButton();
    syncHostShortcutsButton();
    if (sessionController) {
      sessionController.syncRoomHeaderChrome();
    } else {
      syncHeaderStatusStrip();
    }
  };

  const syncDocumentTitle = (): void => {
    if (typeof document === "undefined") return;
    const inRoom = sessionController?.isInRoom() ?? false;
    const snap = sessionController?.getRoomSnapshot();
    const nextTitle = formatDocumentTitle({
      screen: inRoom ? "room" : "home",
      phase: inRoom ? (snap?.phase ?? null) : null,
      round: inRoom ? (snap?.round ?? 0) : 0,
      roundsCount: inRoom ? (snap?.roundsCount ?? 0) : 0,
      isSoloSession: Boolean(snap?.isSoloSession),
    });
    if (document.title !== nextTitle) {
      document.title = nextTitle;
    }
  };

  // Reusable gesture-unlock lifecycle (handles iOS Safari interruptions & lazy audio load)
  let audioUnlockListenersArmed = false;

  const disarmAudioUnlockListeners = (): void => {
    if (!audioUnlockListenersArmed) return;
    audioUnlockListenersArmed = false;
    document.removeEventListener("pointerdown", onAudioUnlockGesture);
    document.removeEventListener("touchstart", onAudioUnlockGesture);
    document.removeEventListener("click", onAudioUnlockGesture);
    document.removeEventListener("keydown", onAudioUnlockGesture);
  };

  const armAudioUnlockListeners = (): void => {
    if (disposed || audioUnlockListenersArmed) return;
    audioUnlockListenersArmed = true;
    document.addEventListener("pointerdown", onAudioUnlockGesture, { passive: true });
    document.addEventListener("touchstart", onAudioUnlockGesture, { passive: true });
    document.addEventListener("click", onAudioUnlockGesture);
    document.addEventListener("keydown", onAudioUnlockGesture);
  };

  const syncAudioUnlockListeners = (state: SoundContextState = sound.getState()): void => {
    if (disposed) return;
    if (state === "running") {
      disarmAudioUnlockListeners();
    } else if (state === "suspended" || state === "interrupted" || state === "uninitialized") {
      armAudioUnlockListeners();
    }
  };

  const onAudioUnlockGesture = (): void => {
    if (disposed) return;
    sound.unlock();
    if (sound.getState() === "running") {
      disarmAudioUnlockListeners();
    }
  };

  const unsubscribeAudioState = sound.onStateChange((state) => {
    syncAudioUnlockListeners(state);
  });

  const onVisibilityChange = (): void => {
    if (disposed || document.visibilityState !== "visible") return;
    sound.unlock();
    syncAudioUnlockListeners();
    swUpdate.checkForUpdate();
  };

  armAudioUnlockListeners();
  document.addEventListener("visibilitychange", onVisibilityChange);

  const onGlobalKeyDown = (ev: KeyboardEvent): void => {
    if (ev.repeat) return;
    if (
      ev.key === "Escape" &&
      audioPopoverOpen &&
      !activeModal &&
      !modalRoot.querySelector("dialog[open]")
    ) {
      ev.preventDefault();
      closeAudioPopover({ restoreFocus: true });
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
        activeModal ||
        sessionController?.hasReconnectOverlay() ||
        modalRoot.querySelector("dialog[open]")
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
        toggleSoundMuted();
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
      if (sessionController?.hasReconnectOverlay()) {
        return;
      }
      if (activeHostShortcutsModal && activeModal === activeHostShortcutsModal) {
        ev.preventDefault();
        activeHostShortcutsModal.close();
        return;
      }
      if (activeModal || modalRoot.querySelector("dialog[open]")) {
        return;
      }
      ev.preventDefault();
      openShortcutsModalForCurrentContext();
      return;
    }

    sessionController?.handleGlobalKeyDown(ev, target, isEditableTarget);
  };
  document.addEventListener("keydown", onGlobalKeyDown);

  const onBeforeUnload = (ev: BeforeUnloadEvent): void => {
    sessionController?.handleBeforeUnload(ev);
  };
  const onPageHide = (): void => {
    sessionController?.handlePageHide();
  };
  window.addEventListener("beforeunload", onBeforeUnload);
  window.addEventListener("pagehide", onPageHide);

  const onPopState = (): void => {
    sessionController?.handlePopState();
  };
  window.addEventListener("popstate", onPopState);

  backBtn.addEventListener("click", () => {
    sound.unlock();
    sessionControllerLoadGeneration += 1;
    if (sessionController) {
      sessionController.requestRoomExit();
    } else if (isJoining) {
      isJoining = false;
      mountedHomeView?.updateJoinStatus(false, resolveHomeErrorMessage(), homeErrorField, {
        canSpectate: homeCanSpectate,
        spectatorCount: homeSpectatorCount,
      });
    }
  });

  const resetWindowScroll = (): void => {
    if (typeof window === "undefined" || typeof window.scrollTo !== "function") return;
    try {
      window.scrollTo(0, 0);
    } catch {
      // benign-catch: ignore in non-scrolling environments (e.g. jsdom)
    }
  };

  const focusMountedScreen = (shouldFocus: boolean): void => {
    const heading = screenMount.querySelector<HTMLElement>("h1");
    if (heading) {
      heading.tabIndex = -1;
      if (shouldFocus) {
        heading.focus({ preventScroll: true });
      }
      return;
    }
    if (shouldFocus) {
      screenMount.focus({ preventScroll: true });
    }
  };

  const unmountHomeView = (): void => {
    if (!mountedHomeView) return;
    mountedHomeView.dispose?.();
    mountedHomeView = null;
    toastController.handleScreenUnmount();
  };

  const resolveHomeErrorMessage = (error: HomeErrorDescriptor | null = homeError): string => {
    if (!error) return "";
    if (error.kind === "i18n") {
      return t(error.key);
    }
    return sessionController?.resolveHomeErrorMessage(error) ?? "";
  };

  let deferredEnIdleCancel: (() => void) | null = null;

  const prefetchDeferredEnglishIfNeeded = (): void => {
    if (getLocale() !== "en" || isDeferredEnglishCatalogLoaded()) {
      return;
    }
    void ensureDeferredEnglishCatalog().catch(() => {
      // benign-catch: best-effort deferred English catalog prefetch; retried on demand
    });
  };

  const cancelDeferredEnglishIdlePrefetch = (): void => {
    deferredEnIdleCancel?.();
    deferredEnIdleCancel = null;
  };

  const scheduleDeferredEnglishIdlePrefetch = (): void => {
    if (
      disposed ||
      deferredEnIdleCancel ||
      getLocale() !== "en" ||
      isDeferredEnglishCatalogLoaded()
    ) {
      return;
    }
    const run = (): void => {
      deferredEnIdleCancel = null;
      if (disposed) return;
      prefetchDeferredEnglishIfNeeded();
    };
    const ric = window.requestIdleCallback;
    const cic = window.cancelIdleCallback;
    if (typeof ric === "function" && typeof cic === "function") {
      const idleId = ric(run, { timeout: 2500 });
      deferredEnIdleCancel = () => {
        cic(idleId);
      };
      return;
    }
    const timerId = window.setTimeout(run, 1500);
    deferredEnIdleCancel = () => {
      window.clearTimeout(timerId);
    };
  };

  let usDatasetIdleCancel: (() => void) | null = null;

  const isSaveDataEnabled = (): boolean => {
    try {
      return (
        typeof navigator !== "undefined" &&
        (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData ===
          true
      );
    } catch {
      // benign-catch: ignore unsupported navigator.connection
      return false;
    }
  };

  const isUsDatasetLoaded = (): boolean =>
    Boolean(
      getLoadedNamesDb("US") ||
        getLoadedNamesTable("US") ||
        databaseLoader.get()?.getLoadedNameDatabase("US"),
    );

  const cancelUsDatasetIdlePrefetch = (): void => {
    usDatasetIdleCancel?.();
    usDatasetIdleCancel = null;
  };

  const prefetchUsDatasetIfNeeded = (): void => {
    if (
      disposed ||
      selectedHomeCountry !== "US" ||
      !connectivity.isOnline() ||
      isSaveDataEnabled() ||
      isUsDatasetLoaded()
    ) {
      return;
    }
    const cachedDbMod = databaseLoader.get();
    const loadPromise = cachedDbMod
      ? cachedDbMod.loadNameDatabaseForCountry("US")
      : databaseLoader.load().then((dbMod) => dbMod.loadNameDatabaseForCountry("US"));
    void loadPromise.catch(() => {
      // benign-catch: best-effort idle US dataset prefetch; failed promises clear only "US" for later retries
    });
  };

  const scheduleUsDatasetIdlePrefetch = (): void => {
    if (
      disposed ||
      usDatasetIdleCancel ||
      selectedHomeCountry !== "US" ||
      !connectivity.isOnline() ||
      isSaveDataEnabled() ||
      isUsDatasetLoaded()
    ) {
      return;
    }
    const run = (): void => {
      usDatasetIdleCancel = null;
      if (disposed) return;
      prefetchUsDatasetIfNeeded();
    };
    const ric = window.requestIdleCallback;
    const cic = window.cancelIdleCallback;
    if (typeof ric === "function" && typeof cic === "function") {
      const idleId = ric(run, { timeout: 2500 });
      usDatasetIdleCancel = () => {
        cic(idleId);
      };
      return;
    }
    const timerId = window.setTimeout(run, 1500);
    usDatasetIdleCancel = () => {
      window.clearTimeout(timerId);
    };
  };

  const openTodayDailySummaryModal = (
    country: GameCountry = DEFAULT_COUNTRY_CODE,
    dateKeyOrOptions?: string | { dateKey?: string; challenger?: DailyChallengeDeepLink | null },
  ): void => {
    const todayDateKey = getDailyDateKey(undefined, country);
    const requestedDateKey =
      typeof dateKeyOrOptions === "string" ? dateKeyOrOptions : dateKeyOrOptions?.dateKey;
    const challenger =
      typeof dateKeyOrOptions === "string" ? null : (dateKeyOrOptions?.challenger ?? null);
    const dateKey =
      requestedDateKey && isValidDailyDateKey(requestedDateKey) ? requestedDateKey : todayDateKey;
    const dailyStorage = loadDailyChallengeState(undefined, country);
    const targetResult = getDailyResultForDate(dailyStorage, dateKey);
    if (!targetResult) return;

    const baseShareUrl = sanitizeBaseUrl(publicBaseUrl) || CANONICAL_ORIGIN;
    const profileNick = (preferredNickname || loadPlayerProfile().nickname || "").trim();
    const defaultPlayerNick = t("app.defaultPlayerNick");
    const heDefaultPlayerNick = tLocale("he", "app.defaultPlayerNick");
    const challengerName =
      profileNick &&
      profileNick !== defaultPlayerNick &&
      profileNick !== heDefaultPlayerNick &&
      profileNick !== "Player"
        ? profileNick
        : undefined;
    const activeLocale = getActiveUiLocale();
    const shareUrl =
      buildDailyChallengeUrl(baseShareUrl, {
        dateKey: targetResult.dateKey,
        country,
        targetScore: targetResult.score,
        challengerName,
        locale: activeLocale,
      }) ?? baseShareUrl;
    openDeferredModal({
      open: (mod) =>
        mod.openDailySummaryModal(modalRoot, {
          result: targetResult,
          currentStreak: getEffectiveDailyStreak(dailyStorage, todayDateKey),
          bestStreak: dailyStorage.bestStreak,
          shareUrl,
          country,
          challenger,
          locale: activeLocale,
          isArchive: dateKey !== todayDateKey,
          onNotify: showToast,
          onOpenDailyHub: (initialTab) => openDailyHubModalForCountry(country, initialTab),
          onPlayTodayDaily: () => startDailyChallengeSession(country),
          onClose: () => {
            activeModal = null;
            reopenActiveModalForLocale = null;
          },
        }),
      reopenForLocale: () => openTodayDailySummaryModal(country, { dateKey, challenger }),
      getErrorMessage: () => t("app.dailySummaryLoadErr"),
    });
  };

  const openStatsBackupModal = (options?: { returnToDailyHubCountry?: GameCountry }): void => {
    const returnCountry = options?.returnToDailyHubCountry;
    openDeferredModal({
      open: (mod) =>
        mod.openStatsBackupModal(modalRoot, {
          onBack: returnCountry
            ? () => openDailyHubModalForCountry(returnCountry, "stats")
            : undefined,
          onRestored: () => {
            const restoredAvatar = loadPlayerProfile().avatar;
            if (restoredAvatar) {
              preferredAvatar = restoredAvatar;
            }
            if (mountedHomeView) {
              syncHomeScreenView();
            }
            if (returnCountry) {
              openDailyHubModalForCountry(returnCountry, "stats");
            }
          },
          onNotify: showToast,
          onClose: () => {
            activeModal = null;
            reopenActiveModalForLocale = null;
          },
        }),
      reopenForLocale: () => openStatsBackupModal(options),
      getErrorMessage: () => t("modals.backup.loadErr"),
    });
  };

  const openDailyHubModalForCountry = (
    country: GameCountry = DEFAULT_COUNTRY_CODE,
    initialTab: "stats" | "archive" = "stats",
  ): void => {
    const todayDateKey = getDailyDateKey(undefined, country);
    const dailyStorage = loadDailyChallengeState(undefined, country);
    let activeTab: "stats" | "archive" = initialTab;
    openDeferredModal({
      open: (mod) =>
        mod.openDailyHubModal(modalRoot, {
          country,
          todayDateKey,
          storage: dailyStorage,
          initialTab: activeTab,
          onTabChange: (tab) => {
            activeTab = tab;
          },
          onPlayDate: (dateKey) => startDailyChallengeSession(country, dateKey),
          onViewResult: (dateKey) => openTodayDailySummaryModal(country, dateKey),
          onOpenBackup: () => openStatsBackupModal({ returnToDailyHubCountry: country }),
          onClose: () => {
            activeModal = null;
            reopenActiveModalForLocale = null;
          },
        }),
      reopenForLocale: () => openDailyHubModalForCountry(country, activeTab),
      getErrorMessage: () => t("app.dailyArchiveLoadErr"),
    });
  };

  const shellContext: AppShellContext = {
    root,
    auroraLayer,
    screenMount,
    toastRegion,
    modalRoot,
    headerRoomPill,
    headerRoomCodeLabel,
    headerLockBtn,
    headerSpectatorPill,
    headerSpectatorCountLabel,
    headerBlockedPlayersBtn,
    headerBlockedPlayersLabel,
    hostShortcutsBtn,
    toastController,
    connectivity,
    sound,
    pwaInstall,
    swUpdate,
    reloadPage,
    publicBaseUrl,
    isDisposed: () => disposed,
    getActiveUiLocale,
    isFullscreenSupported,
    isSingleKeyShortcutsEnabled: () => singleKeyShortcutsEnabled,
    syncShortcutsChrome: syncHostShortcutsButton,
    getSelectedHomeCountry: () => selectedHomeCountry,
    setSelectedHomeCountry: (country) => {
      selectedHomeCountry = country;
    },
    getPreferredAvatar: () => preferredAvatar,
    setPreferredAvatar: (avatar) => {
      preferredAvatar = avatar;
    },
    getPreferredNickname: () => preferredNickname,
    setPreferredNickname: (nickname) => {
      preferredNickname = nickname;
    },
    clearPendingDailyChallenge: () => {
      pendingDailyChallenge = null;
    },
    getPendingRulePreset: () => pendingRulePreset,
    clearPendingRulePreset: () => {
      pendingRulePreset = null;
      pendingRulePresetSaved = false;
      clearUrlPresetParams();
    },
    prefetchDeferredEnglishIfNeeded,
    updateUrlCountryParam,
    closeActiveModal: () => {
      if (activeModal) {
        activeModal.close();
        activeModal = null;
      }
      reopenActiveModalForLocale = null;
    },
    clearDeepLinkState: () => {
      isDeepLinked = false;
      initialRoomCode = "";
    },
    clearHomeDeepLink: (clearOpts) => {
      mountedHomeView?.clearDeepLink(clearOpts);
    },
    clearHomeResumeSession: () => {
      mountedHomeView?.clearResumeSession();
    },
    setHomeOffline: (offline) => {
      mountedHomeView?.setOffline(offline);
    },
    getIsJoining: () => isJoining,
    getHomeError: () => homeError,
    setHomeJoinState: (next) => {
      if (next.isJoining !== undefined) isJoining = next.isJoining;
      if (next.error !== undefined) homeError = next.error;
      if (next.errorField !== undefined) homeErrorField = next.errorField;
      if (next.canSpectate !== undefined) homeCanSpectate = next.canSpectate;
      if (next.spectatorCount !== undefined) homeSpectatorCount = next.spectatorCount;
    },
    updateHomeJoinStatus: (joining, errorMessage, errorField, opts) => {
      mountedHomeView?.updateJoinStatus(joining, errorMessage, errorField, opts);
    },
    isLocaleRerender: () => isLocaleRerender,
    hasMountedHomeView: () => mountedHomeView !== null,
    unmountHomeView,
    showHomeScreen: () => {
      syncHomeScreenView();
    },
    focusMountedScreen,
    resetWindowScroll,
    syncHeaderChrome,
    syncHeaderStatusStrip,
    syncDocumentTitle,
    syncUpdateToastVisibility,
    openDeferredModal,
    getActiveModal: () => activeModal,
    setActiveModal: (modal, reopenForLocale) => {
      activeModal = modal;
      if (reopenForLocale !== undefined) {
        reopenActiveModalForLocale = reopenForLocale;
      }
    },
    clearActiveModalState,
    bumpModalGeneration: () => {
      modalGeneration += 1;
    },
    openTodayDailySummaryModal,
    openDailyHubModalForCountry,
    openStatsBackupModal,
    handleInstallAction,
    updateUrlRoomParam,
    clearUrlDailyParams,
  };

  const withSessionController = (
    action: (ctrl: SessionController) => void,
    loadOptions?: { isJoiningAction?: boolean },
  ): void => {
    if (disposed) return;
    if (sessionController) {
      action(sessionController);
      return;
    }
    const gen = ++sessionControllerLoadGeneration;
    const isColdAsyncLoad = sessionControllerLoader.get() === null;
    if (loadOptions?.isJoiningAction && isColdAsyncLoad && !connectivity.isOffline()) {
      isJoining = true;
      homeError = null;
      homeErrorField = null;
      homeCanSpectate = false;
      homeSpectatorCount = 0;
      mountedHomeView?.updateJoinStatus(true, "", null, {
        canSpectate: false,
        spectatorCount: 0,
      });
    }
    runDeferredModule(
      sessionControllerLoader,
      (mod) => {
        if (disposed || gen !== sessionControllerLoadGeneration) {
          return;
        }
        if (!sessionController) {
          sessionController = mod.createSessionController(shellContext);
        }
        action(sessionController);
      },
      (err) => {
        if (disposed || gen !== sessionControllerLoadGeneration) {
          return;
        }
        if (loadOptions?.isJoiningAction) {
          isJoining = false;
          homeError = { kind: "i18n", key: "app.screenLoadErr" };
          homeErrorField = "form";
          mountedHomeView?.updateJoinStatus(false, t("app.screenLoadErr"), "form", {
            canSpectate: false,
            spectatorCount: 0,
          });
        }
        reportDiagnostic("ui.session_controller_load", err, {
          failureStage: "chunk_load",
          errorKind: classifyErrorKind(err),
        });
        const errMsg = t("app.screenLoadErr");
        showToast(errMsg);
        announcePolite(errMsg);
      },
    );
  };

  const startDailyChallengeSession = (
    country: GameCountry = DEFAULT_COUNTRY_CODE,
    targetDateKey?: string,
  ): void => {
    withSessionController((ctrl) => ctrl.startDailyChallengeSession(country, targetDateKey));
  };

  const syncHomeScreenView = (): void => {
    auroraLayer.dataset.auroraPaused = "false";
    syncHeaderChrome();
    syncDocumentTitle();
    setRumScreenPhase("home", null);
    swUpdate.setScreenPhase("home", null);

    if (mountedHomeView) {
      mountedHomeView.setOffline(connectivity.isOffline());
      mountedHomeView.updateJoinStatus(isJoining, resolveHomeErrorMessage(), homeErrorField, {
        canSpectate: homeCanSpectate,
        spectatorCount: homeSpectatorCount,
      });
      return;
    }

    const hadMountedView = screenMount.childElementCount > 0;
    const activeSavedHostSession = !isDeepLinked ? loadHostSession() : null;
    const resumeHostSessionInfo = activeSavedHostSession
      ? {
          roomCode: sanitizeRoomCode(activeSavedHostSession.roomCode),
          phase: activeSavedHostSession.room.phase,
          round: activeSavedHostSession.room.round,
          roundsCount: activeSavedHostSession.room.settings.roundsCount,
          playerCount: Object.keys(activeSavedHostSession.room.players).length,
        }
      : null;
    const activeSavedSession = loadPlayerSession();
    const resumeSession =
      !isDeepLinked &&
      activeSavedSession &&
      (!activeSavedHostSession ||
        sanitizeRoomCode(activeSavedSession.roomCode) !==
          sanitizeRoomCode(activeSavedHostSession.roomCode))
        ? {
            roomCode: sanitizeRoomCode(activeSavedSession.roomCode),
            nickname: activeSavedSession.nickname,
          }
        : null;
    const todayDateKey = getDailyDateKey(undefined, selectedHomeCountry);
    const dailyStorage = loadDailyChallengeState(undefined, selectedHomeCountry);
    const todayDailyResult = getDailyResultForDate(dailyStorage, todayDateKey);
    const activeDailyCheckpoint =
      !isDeepLinked && !todayDailyResult ? loadDailyCheckpoint(selectedHomeCountry) : null;
    const todayDailyInProgress =
      activeDailyCheckpoint?.dailyChallenge &&
      activeDailyCheckpoint.dailyChallenge.dateKey === todayDateKey
        ? {
            round: Math.max(1, activeDailyCheckpoint.room.round),
            roundsCount: activeDailyCheckpoint.room.settings.roundsCount,
            score:
              activeDailyCheckpoint.room.players[activeDailyCheckpoint.localPlayerId]?.score ?? 0,
            completedOutcomes: activeDailyCheckpoint.completedRoundOutcomes,
            roundRemainingMs: activeDailyCheckpoint.roundRemainingMs,
          }
        : null;
    const homeDailyState = {
      dateKey: todayDateKey,
      puzzleNumber: getDailyPuzzleNumber(todayDateKey),
      currentStreak: getEffectiveDailyStreak(dailyStorage, todayDateKey),
      bestStreak: dailyStorage.bestStreak,
      todayResult: todayDailyResult,
      inProgress: todayDailyInProgress,
      country: selectedHomeCountry,
    };
    const activeSoloCheckpoint = !isDeepLinked ? loadSoloCheckpoint() : null;
    const soloCheckpointInfo = activeSoloCheckpoint
      ? {
          round: Math.max(1, activeSoloCheckpoint.room.round),
          roundsCount: activeSoloCheckpoint.room.settings.roundsCount,
          score: activeSoloCheckpoint.room.players[activeSoloCheckpoint.localPlayerId]?.score ?? 0,
          roundRemainingMs: activeSoloCheckpoint.roundRemainingMs,
        }
      : null;
    const activePendingDailyChallenge =
      !isDeepLinked &&
      pendingDailyChallenge &&
      pendingDailyChallenge.country === selectedHomeCountry
        ? pendingDailyChallenge
        : null;
    const pendingDailyChallengeCompleted = activePendingDailyChallenge
      ? Boolean(getDailyResultForDate(dailyStorage, activePendingDailyChallenge.dateKey))
      : false;
    const latestProfile = loadPlayerProfile();
    const homeView = createHomeScreen(
      {
        initialRoomCode:
          initialRoomCode ||
          (activeSavedSession ? sanitizeRoomCode(activeSavedSession.roomCode) : ""),
        initialNickname:
          activeSavedSession?.nickname || preferredNickname || latestProfile.nickname || "",
        initialAvatar: preferredAvatar,
        isDeepLinked,
        isJoining,
        errorMessage: resolveHomeErrorMessage(),
        errorField: homeErrorField,
        canSpectate: homeCanSpectate,
        spectatorCount: homeSpectatorCount,
        resumeSession,
        resumeHostSession: resumeHostSessionInfo,
        soloCheckpoint: soloCheckpointInfo,
        soloCareerStats: loadSoloCareerStats(selectedHomeCountry),
        dailyChallenge: homeDailyState,
        pendingDailyChallenge: activePendingDailyChallenge,
        pendingDailyChallengeCompleted,
        pendingRulePreset: !isDeepLinked ? pendingRulePreset : null,
        pendingRulePresetSaved,
        dbCount: sessionController?.getDefaultDbCount() ?? NAMES_DB_COUNT,
        selectedCountry: selectedHomeCountry,
        isOffline: connectivity.isOffline(),
        installMode: pwaInstall.getState().canInstallOnHome ? pwaInstall.getState().mode : "none",
      },
      {
        onSoloQuickPlay: (nickname) =>
          withSessionController((ctrl) =>
            ctrl.createHostSession({ soloMode: true, initialNickname: nickname }),
          ),
        onResumeSoloCheckpoint: () => {
          const latestSoloCheckpoint = loadSoloCheckpoint();
          if (latestSoloCheckpoint) {
            withSessionController((ctrl) => ctrl.resumeSoloDailyCheckpoint(latestSoloCheckpoint));
          } else {
            unmountHomeView();
            syncHomeScreenView();
          }
        },
        onDiscardSoloCheckpoint: () => {
          clearSoloCheckpoint();
          if (!(sessionController?.isInRoom() ?? false)) {
            unmountHomeView();
            syncHomeScreenView();
          }
        },
        onStartDailyChallenge: () => startDailyChallengeSession(selectedHomeCountry),
        onResumeDailyChallenge: () => startDailyChallengeSession(selectedHomeCountry),
        onDiscardDailyCheckpoint: () => {
          clearDailyCheckpoint(selectedHomeCountry);
          if (!(sessionController?.isInRoom() ?? false)) {
            unmountHomeView();
            syncHomeScreenView();
          }
        },
        onAcceptDailyChallenge: (challenge) =>
          withSessionController((ctrl) => ctrl.acceptDailyChallenge(challenge)),
        onDismissDailyChallenge: () => {
          pendingDailyChallenge = null;
          clearUrlDailyParams();
          if (!(sessionController?.isInRoom() ?? false)) {
            unmountHomeView();
            syncHomeScreenView();
          }
        },
        onHostImportedPreset: (preset) => {
          selectedHomeCountry = preset.country;
          withSessionController((ctrl) =>
            ctrl.createHostSession({ soloMode: false, initialCustomPreset: preset }),
          );
        },
        onImportedPresetSaveResult: (saved, toastMessage) => {
          if (saved) {
            pendingRulePresetSaved = true;
            clearUrlPresetParams();
          }
          if (toastMessage) showToast(toastMessage);
        },
        onDismissImportedPreset: () => {
          pendingRulePreset = null;
          pendingRulePresetSaved = false;
          clearUrlPresetParams();
          if (!(sessionController?.isInRoom() ?? false)) {
            unmountHomeView();
            syncHomeScreenView();
          }
        },
        onViewDailySummary: () => openTodayDailySummaryModal(selectedHomeCountry),
        onOpenDailyHub: () => openDailyHubModalForCountry(selectedHomeCountry),
        onDailyRollover: () => {
          if (!(sessionController?.isInRoom() ?? false)) {
            unmountHomeView();
            syncHomeScreenView();
          }
        },
        onCreateHostRoom: () =>
          withSessionController((ctrl) => ctrl.createHostSession({ soloMode: false })),
        onCountryChange: (country) => {
          const nextCountry = resolveGameCountry(country);
          if (nextCountry === selectedHomeCountry) return;
          selectedHomeCountry = nextCountry;
          saveHomeCountry(nextCountry);
          saveHostSettings({ country: nextCountry });
          updateUrlCountryParam(nextCountry);
          if (nextCountry === "US") {
            scheduleUsDatasetIdlePrefetch();
          } else {
            cancelUsDatasetIdlePrefetch();
          }
          if (!(sessionController?.isInRoom() ?? false)) {
            unmountHomeView();
            syncHomeScreenView();
            root
              .querySelector<HTMLButtonElement>(`#btn-home-country-${selectedHomeCountry}`)
              ?.focus();
          }
        },
        onJoinRoom: (code, nick, avatar, joinOpts) =>
          withSessionController(
            (ctrl) =>
              ctrl.joinExistingRoom(code, nick, avatar, { asSpectator: joinOpts?.asSpectator }),
            { isJoiningAction: true },
          ),
        onNicknameChange: (nickname) => {
          const trimmed = nickname.trim().slice(0, 18);
          if (!trimmed) return;
          preferredNickname = trimmed;
          savePlayerProfile({ nickname: trimmed });
        },
        onAvatarChange: (avatar) => {
          preferredAvatar = { ...avatar };
          savePlayerAvatar(preferredAvatar);
        },
        onNotify: showToast,
        onClearDeepLink: () => {
          isDeepLinked = false;
          initialRoomCode = "";
          updateUrlRoomParam(null);
        },
        onResumeSession: (code, nick) =>
          withSessionController((ctrl) => ctrl.joinExistingRoom(code, nick), {
            isJoiningAction: true,
          }),
        onDismissResumeSession: () => {
          clearPlayerSession();
          initialRoomCode = "";
        },
        onResumeHostSession: () => {
          const latestHostSession = loadHostSession();
          if (latestHostSession) {
            withSessionController((ctrl) => ctrl.resumeHostSession(latestHostSession));
          } else {
            syncHomeScreenView();
          }
        },
        onDismissResumeHostSession: () => {
          if (sessionController) {
            sessionController.clearHostSessionAndCancel();
          } else {
            clearHostSession();
          }
        },
        onInstallClick: () => {
          handleInstallAction();
        },
      },
    );
    screenMount.replaceChildren(homeView.element);
    mountedHomeView = homeView;
    resetWindowScroll();
    focusMountedScreen(hadMountedView);
    homeView.focusPrimaryInput();
    syncUpdateToastVisibility();
  };

  // Apply active locale metadata at mount and subscribe to live switches
  applyDocumentLocale(getLocale());
  const unsubscribeLocale = subscribeLocale(() => {
    if (disposed) return;
    scheduleDeferredEnglishIdlePrefetch();
    const switcherHadFocus = document.activeElement === langSwitcherBtn;
    const readDraft = (selector: string): string =>
      root.querySelector<HTMLInputElement>(selector)?.value ?? "";
    const restoreDraft = (selector: string, value: string): void => {
      const input = root.querySelector<HTMLInputElement>(selector);
      if (input && input.value !== value) {
        input.value = value;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }
    };
    const runLocaleRerender = (fn: () => void): void => {
      isLocaleRerender = true;
      try {
        fn();
      } finally {
        isLocaleRerender = false;
      }
    };

    const inRoom = sessionController?.isInRoom() ?? false;
    const draftRoom = readDraft("#inp-room");
    const draftNick = readDraft("#inp-nick");
    const hadVisibleHomeError =
      !inRoom && Boolean(root.querySelector("#home-error-banner:not([hidden])"));

    toastRegion.setAttribute("aria-label", t("nav.toastsAria"));
    skipLink.textContent = t("nav.skipToMain");
    topNav.setAttribute("aria-label", t("nav.topBarAria"));
    langHeSegment.textContent = t("nav.langHeCode");
    clearLocaleSwitchBusyState();
    syncLangSwitcherButton();
    syncMuteButton();
    syncFullscreenButton();
    syncHostShortcutsButton();
    syncOfflineIndicator();

    if (sessionController) {
      sessionController.handleLocaleChange({ readDraft, restoreDraft, runLocaleRerender });
    }
    if (!inRoom) {
      if (sessionController?.hasRecoveryView()) {
        syncHeaderChrome();
        syncDocumentTitle();
      } else {
        unmountHomeView();
        runLocaleRerender(() => {
          syncHomeScreenView();
        });
      }
    }

    if (draftRoom) restoreDraft("#inp-room", draftRoom);
    if (draftNick) restoreDraft("#inp-nick", draftNick);
    if (!inRoom && hadVisibleHomeError && homeError) {
      mountedHomeView?.updateJoinStatus(isJoining, resolveHomeErrorMessage(), homeErrorField, {
        canSpectate: homeCanSpectate,
        spectatorCount: homeSpectatorCount,
      });
    }

    let reopenedModal = false;
    if (activeModal && reopenActiveModalForLocale) {
      const reopen = reopenActiveModalForLocale;
      reopenActiveModalForLocale = null;
      activeModal.close();
      activeModal = null;
      reopen();
      reopenedModal = true;
    }

    if (toastController.getActiveTag() === SW_UPDATE_TOAST_TAG) {
      syncUpdateToastVisibility(true);
    }

    if (switcherHadFocus && !reopenedModal) {
      langSwitcherBtn.focus({ preventScroll: true });
    }
  });

  const unsubscribeSwUpdate = swUpdate.subscribe(() => {
    if (disposed) return;
    syncUpdateToastVisibility();
  });

  // Initial mount
  syncHomeScreenView();
  syncUpdateToastVisibility();
  void deferredPwaInstall?.hydrate();
  void deferredSwUpdate?.hydrate();
  scheduleDeferredEnglishIdlePrefetch();
  scheduleUsDatasetIdlePrefetch();

  // Lazily parse ?preset= deep links in production so preset storage & bitmask logic stay out of the initial entry bundle
  if (invalidPresetQuerySync) {
    clearUrlPresetParams();
    showToast(t("app.presetInvalidLink"));
  } else if (hasPresetQuery && !cachedPresetBannerMod) {
    void importedPresetBannerLoader
      .load()
      .then((presetBannerMod) => {
        if (disposed || (sessionController?.isInRoom() ?? false)) return;
        const parsedPreset = presetBannerMod.extractRulePresetFromUrl(rawInitialSearch);
        if (!parsedPreset) {
          clearUrlPresetParams();
          showToast(t("app.presetInvalidLink"));
          return;
        }
        pendingRulePreset = parsedPreset;
        selectedHomeCountry = parsedPreset.country;
        if (selectedHomeCountry === "US") {
          scheduleUsDatasetIdlePrefetch();
        } else {
          cancelUsDatasetIdlePrefetch();
        }
        clearUrlPresetParams();
        unmountHomeView();
        syncHomeScreenView();
      })
      .catch((err) => {
        reportDiagnostic("ui.preset_import", err, {
          failureStage: "chunk_load",
          errorKind: classifyErrorKind(err),
        });
        if (!disposed && !(sessionController?.isInRoom() ?? false)) {
          showToast(t("app.presetLoadErr"));
        }
      });
  }

  // If opened via an out-of-range ?daily= deep link, clear URL params and inform the player on Home
  if (rejectedInitialDailyDateStatus) {
    clearUrlDailyParams();
    showToast(
      t(
        rejectedInitialDailyDateStatus === "future"
          ? "app.dailyDateFuture"
          : "app.dailyDatePreLaunch",
      ),
    );
  }

  // If opened via a ?daily= deep link that the player already completed, open the comparison modal directly
  if (!urlRoomCode && pendingDailyChallenge) {
    const existingDailyStorage = loadDailyChallengeState(undefined, pendingDailyChallenge.country);
    if (getDailyResultForDate(existingDailyStorage, pendingDailyChallenge.dateKey)) {
      openTodayDailySummaryModal(pendingDailyChallenge.country, {
        dateKey: pendingDailyChallenge.dateKey,
        challenger: pendingDailyChallenge,
      });
    }
  } else if (!urlRoomCode && urlLaunchMode) {
    try {
      const parsedUrl = new URL(window.location.href);
      if (parsedUrl.searchParams.has("mode")) {
        parsedUrl.searchParams.delete("mode");
        const nextSearch = parsedUrl.searchParams.toString();
        const nextUrl = `${parsedUrl.pathname}${nextSearch ? `?${nextSearch}` : ""}${parsedUrl.hash}`;
        window.history.replaceState(window.history.state, "", nextUrl);
      }
    } catch {
      // benign-catch: ignore history API restrictions
    }
    if (urlLaunchMode === "daily") {
      startDailyChallengeSession(selectedHomeCountry);
    } else {
      withSessionController((ctrl) => ctrl.createHostSession({ soloMode: true }));
    }
  }

  // React to browser online/offline transitions without remounting `#screen-mount`
  const unsubscribeConnectivity = connectivity.subscribe((online) => {
    if (disposed) return;
    syncOfflineIndicator();
    announcePolite(t(online ? "onA" : "offA"));
    mountedHomeView?.setOffline(!online);
    if (online && homeError?.kind === "i18n" && homeError.key === "offJ") {
      homeError = null;
      homeErrorField = null;
      mountedHomeView?.updateJoinStatus(isJoining, "", null);
    }
    sessionController?.handleConnectivityChange(online);
    if (online) {
      swUpdate.checkForUpdate();
      if (!(sessionController?.isInRoom() ?? false) && selectedHomeCountry === "US") {
        scheduleUsDatasetIdlePrefetch();
      }
    } else {
      cancelUsDatasetIdlePrefetch();
    }
  });

  // React to PWA installability / standalone / appinstalled transitions in-place
  const unsubscribePwaInstall = pwaInstall.subscribe((installState) => {
    if (disposed) return;
    mountedHomeView?.setInstallMode(installState.canInstallOnHome ? installState.mode : "none");
    sessionController?.handlePwaInstallChange(installState);
    if (installState.isInstalled && activeModal?.element.id === "ios-install-guide-dialog") {
      activeModal.close();
      activeModal = null;
      reopenActiveModalForLocale = null;
    }
  });

  const unsubscribePwaInstalled = pwaInstall.onInstalled(() => {
    if (disposed) return;
    const msg = t("pwa.installedToast");
    showToast(msg);
    announcePolite(msg);
  });

  // Auto-rejoin seamlessly when URL ?room=CODE matches a confirmed saved player session
  if (
    savedSession &&
    isValidReconnectToken(savedSession.reconnectToken) &&
    urlRoomCode &&
    sanitizeRoomCode(savedSession.roomCode) === urlRoomCode
  ) {
    withSessionController(
      (ctrl) =>
        ctrl.joinExistingRoom(savedSession.roomCode, savedSession.nickname, undefined, {
          asSpectator: savedSession.role === "spectator",
        }),
      { isJoiningAction: true },
    );
  }

  const hasActiveUnpersistedSession = (): boolean =>
    !disposed && (sessionController?.hasActiveUnpersistedSession() ?? false);

  const hasActiveRoomSession = (): boolean =>
    !disposed && (sessionController?.hasActiveRoomSession() ?? false);

  const notifyOfflinePreloadError = (): void => {
    if (disposed) return;
    showToast(t("pwa.offlineChunkErr"));
  };

  const dispose = (): void => {
    disposed = true;
    sessionControllerLoadGeneration += 1;
    cancelDeferredEnglishIdlePrefetch();
    cancelUsDatasetIdlePrefetch();
    unsubscribeLocale();
    unsubscribeSwUpdate();
    unsubscribeConnectivity();
    unsubscribePwaInstall();
    unsubscribePwaInstalled();
    connectivity.dispose();
    if (ownsPwaInstall) {
      pwaInstall.dispose();
    }
    if (ownsSwUpdate) {
      swUpdate.dispose();
    }
    modalGeneration += 1;
    disarmAudioUnlockListeners();
    closeAudioPopover();
    document.removeEventListener("pointerdown", onAudioPopoverOutsidePointerDown);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    unsubscribeAudioState();
    document.removeEventListener("fullscreenchange", onFullscreenChange);
    document.removeEventListener("keydown", onGlobalKeyDown);
    window.removeEventListener("beforeunload", onBeforeUnload);
    window.removeEventListener("pagehide", onPageHide);
    window.removeEventListener("popstate", onPopState);
    toastController.dispose();
    activeModal?.close();
    activeModal = null;
    activeHostShortcutsModal = null;
    reopenActiveModalForLocale = null;
    unmountHomeView();
    sessionController?.dispose();
    sessionController = null;
    unmountRootAnnouncer();
    sound.dispose();
    root.replaceChildren();
  };

  return Object.assign(dispose, {
    hasActiveUnpersistedSession,
    hasActiveRoomSession,
    notifyOfflinePreloadError,
  });
}
