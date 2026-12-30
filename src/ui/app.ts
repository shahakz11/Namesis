/**
 * Stateful Namesis Application Controller.
 *
 * Orchestrates:
 * - Persistent chrome (header bar, mute toggle that NEVER re-renders `#screen-mount`, toast region, modals)
 * - Targeted view mounting (only remounts when `screen` or `room.phase` changes; patches live regions in-place)
 * - Smooth synced timers on BOTH host and remote clients derived from `roundRemainingMs` + `performance.now()`
 * - Race-free host round lifecycle (`countdown` -> `input` -> `finalizing` mutex with `roundToken` -> `results` -> `podium`)
 * - Solo Quick Play, Host-Also-Plays toggle, Smart Bots, PeerJS/local transports
 */

import {
  ArrowRight,
  CircleHelp,
  Eye,
  Lock,
  LockOpen,
  Maximize2,
  Minimize2,
  QrCode,
  TriangleAlert,
  Volume2,
  VolumeX,
  WifiOff,
  X,
} from "lucide";
import type {
  PlayCueOptions,
  SoundContextState,
  SoundController,
  SoundStateChangeListener,
} from "@/audio";
import { CANONICAL_ORIGIN } from "@/config/site";
import { getLoadedNamesDb, NAMES_DB_COUNT } from "@/data/namesMeta";
import {
  DAILY_LAUNCH_DATE_KEY,
  DAILY_ROUNDS_COUNT,
  getDailyDateKey,
  getDailyPuzzleNumber,
  isValidDailyDateKey,
} from "@/engine/dailyDate";
import type { NameDatabase } from "@/engine/database";
import {
  applyDocumentLocale,
  ensureDeferredEnglishCatalog,
  getLocale,
  hasExtraHeCatalog,
  hasTranslationKey,
  isDeferredEnglishCatalogLoaded,
  isDeferredHebrewCatalogLoaded,
  setLocale,
  subscribeLocale,
  type TranslationKey,
  t,
  tLocale,
} from "@/i18n";
import type { ClientReconnectState, ClientTransport } from "@/network/clientTransport";
import type { HostTransport } from "@/network/hostTransport";
import type { HostPromotionPayload } from "@/network/protocol";
import type { RulePresetDeepLink } from "@/network/rulePresets";
import {
  clearHostSession,
  clearPlayerSession,
  getDailyResultForDate,
  getEffectiveDailyStreak,
  loadDailyChallengeState,
  loadHomeCountry,
  loadHostSession,
  loadHostSettings,
  loadPlayerAvatar,
  loadPlayerProfile,
  loadPlayerSession,
  loadSoloCareerStats,
  type SavedHostSession,
  type SoloMatchRecordResult,
  type SoloRarestNameRecord,
  saveHomeCountry,
  saveHostSettings,
  savePlayerAvatar,
  savePlayerProfile,
  savePlayerSession,
} from "@/network/storage";
import { INVALID_REJOIN_REASON } from "@/network/storageKeys";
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
  type AppRole,
  type AppScreen,
  type AudioCue,
  type ConstraintId,
  DEFAULT_COUNTRY_CODE,
  DEFAULT_PLAYER_AVATAR,
  type GameCountry,
  type GameSettings,
  getFallbackAvatar,
  getOwnRecordValue,
  type HostToClientMessage,
  isValidAvatarColor,
  isValidAvatarEmoji,
  isValidGameCountry,
  isValidReactionEmoji,
  isValidReconnectToken,
  isValidRoomCode,
  type JoinRejectReasonCode,
  type KickReasonCode,
  MAX_PLAYERS_PER_ROOM,
  MAX_SPECTATORS_PER_ROOM,
  type PeerStatus,
  type Player,
  type PlayerAvatar,
  type ReactionBurst,
  type ReactionEmoji,
  type RoomState,
  type RoundPhase,
  type RoundResult,
  resolveGameCountry,
  resolveResultsAutoAdvanceSec,
  resolveRoundMultiplier,
  type ScoringErrorKind,
  sanitizeRoomCode,
  type UiLocale,
} from "@/types";
import { announcePolite, mountAnnouncerScope } from "./announcer";
import type { HostBannerAlertStatus, HostStatusBannerView } from "./components/hostStatusBanner";
import type { ReactionOverlayHandle } from "./components/reactions";
import {
  createScreenRecoveryCard,
  type ScreenRecoveryCardView,
} from "./components/screenRecoveryCard";
import { stopActiveConfetti } from "./confettiStop";
import { createConnectivityController } from "./connectivity";
import { createDeferredPwaInstallController } from "./deferredPwaInstall";
import { createDeferredSwUpdateCoordinator } from "./deferredSwUpdate";
import { decorativeIcon, el, icon, syncActionButton, syncToggleButton } from "./dom";
import {
  audioLoader,
  botsLoader,
  clientTransportLoader,
  constraintsLoader,
  countdownScreenLoader,
  dailyChallengeBannerLoader,
  dailyEngineLoader,
  databaseLoader,
  hostStatusBannerLoader,
  hostTransportBridgeLoader,
  hostTransportLoader,
  importedPresetBannerLoader,
  inputScreenLoader,
  type LazyModuleLoader,
  lobbyScreenLoader,
  modalsLoader,
  podiumScreenLoader,
  reactionsLoader,
  resultsScreenLoader,
  roomEngineLoader,
  scoringLoader,
  soloCareerStripLoader,
} from "./lazyModules";
import type {
  BlockedPlayersModalHandle,
  HostReconnectOverlayHandle,
  HostReconnectOverlayState,
  ModalHandle,
  RoomInviteModalHandle,
} from "./modals";
import type { PwaInstallController } from "./pwaInstall";
import type { CountdownView } from "./screens/countdown";
import { createHomeScreen, type HomeJoinErrorField, type HomeScreenView } from "./screens/home";
import type { InputView } from "./screens/input";
import type { BlockedPlayerInfo, LobbyView } from "./screens/lobby";
import type { PodiumDailyChallengeInfo, PodiumView } from "./screens/podium";
import type { ResultsAutoAdvancePauseReason, ResultsView } from "./screens/results";
import { clearShadowGuess } from "./shadowGuessStore";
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
      actionToastInner.replaceChildren(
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
      );
      announcePolite(message);
      promoteToastContainer(false);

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

interface MountedView {
  key: string;
  screen: AppScreen;
  phase: RoundPhase | null;
  round: number;
  home?: HomeScreenView;
  lobby?: LobbyView;
  countdown?: CountdownView;
  input?: InputView;
  results?: ResultsView;
  podium?: PodiumView;
  recovery?: ScreenRecoveryCardView;
}

const JOIN_TIMEOUT_MS = 18_000;
export const SEAT_CLAIM_TIMEOUT_MS = 10_000;
const ROUND_EXTENSION_MS = 15_000;
const MAX_ROUND_EXTENSIONS = 3;
const HOST_STORAGE_DEBOUNCE_MS = 250;
const KICK_BLOCKLIST_TTL_MS = 5 * 60 * 1000;

function normalizeBlockedNickname(nickname: string): string {
  return String(nickname || "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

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

interface ScheduledBotSubmission {
  botId: string;
  guess: string;
  targetRound: number;
  expectedToken: number;
  roomCode: string;
  remainingDelayMs: number;
  scheduledAtPerfMs: number;
  handle: number | null;
}

function generatePlayerId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return `p_${crypto.randomUUID().slice(0, 12)}`;
    }
  } catch {
    // benign-catch: crypto.randomUUID unavailable in insecure contexts; fall back below
  }
  return `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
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

function runDeferredModule<T>(
  loader: LazyModuleLoader<T>,
  onLoaded: (mod: T, isAsync: boolean) => void,
  onError: (err?: unknown) => void,
): void {
  const needsDeferredEn =
    Boolean(loader.requiresDeferredEn) && getLocale() === "en" && !isDeferredEnglishCatalogLoaded();
  const needsDeferredHe =
    Boolean(loader.requiresDeferredHe) && getLocale() === "he" && !isDeferredHebrewCatalogLoaded();
  const loaded = loader.get();
  if (loaded && !needsDeferredEn && !needsDeferredHe) {
    onLoaded(loaded, false);
    return;
  }
  void loader
    .load()
    .then((mod) => onLoaded(mod, true))
    .catch(onError);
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

  const dbByCountry = new Map<GameCountry, NameDatabase>();
  const dbLoadPromises = new Map<GameCountry, Promise<NameDatabase>>();
  const getSyncDb = (country: GameCountry = DEFAULT_COUNTRY_CODE): NameDatabase | null => {
    const existing = dbByCountry.get(country);
    if (existing) {
      return existing;
    }
    const loadedRaw = getLoadedNamesDb(country);
    const dbMod = databaseLoader.get();
    if (loadedRaw && dbMod) {
      const created = dbMod.createNameDatabase(loadedRaw, { preNormalized: true, country });
      dbByCountry.set(country, created);
      return created;
    }
    return null;
  };
  const ensureHostDb = (country: GameCountry = DEFAULT_COUNTRY_CODE): Promise<NameDatabase> => {
    const syncDb = getSyncDb(country);
    if (syncDb) {
      return Promise.resolve(syncDb);
    }
    const existingPromise = dbLoadPromises.get(country);
    if (existingPromise) {
      return existingPromise;
    }
    const cachedDbMod = databaseLoader.get();
    const loaderPromise = cachedDbMod
      ? country === "IL"
        ? cachedDbMod.loadDefaultNameDatabase()
        : cachedDbMod.loadNameDatabaseForCountry(country)
      : databaseLoader
          .load()
          .then((dbMod) =>
            country === "IL"
              ? dbMod.loadDefaultNameDatabase()
              : dbMod.loadNameDatabaseForCountry(country),
          );
    const pending = loaderPromise
      .then((loaded) => {
        dbByCountry.set(country, loaded);
        return loaded;
      })
      .catch((err) => {
        if (dbLoadPromises.get(country) === pending) {
          dbLoadPromises.delete(country);
        }
        throw err;
      });
    dbLoadPromises.set(country, pending);
    return pending;
  };
  const getNamesDbLoadErrToast = (): string =>
    t(connectivity.isOffline() ? "app.namesDbOfflineErr" : "app.namesDbLoadErr");

  const createLazySoundController = (): SoundController => {
    const preloaded = audioLoader.get();
    if (preloaded) {
      return preloaded.createSoundController();
    }
    let controller: SoundController | null = null;
    let soundDisposed = false;
    let unsubscribeInnerState: (() => void) | null = null;
    const stateListeners = new Set<SoundStateChangeListener>();
    let muted = false;
    try {
      muted =
        typeof localStorage !== "undefined" && localStorage.getItem("namesis_muted") === "true";
    } catch {
      // benign-catch: localStorage unavailable in restricted/private browsing
      muted = false;
    }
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
        if (muted) return;
        ensureController((ctrl) => ctrl.play(cue, options));
      },
      dispose: () => {
        soundDisposed = true;
        unsubscribeInnerState?.();
        unsubscribeInnerState = null;
        stateListeners.clear();
        controller?.dispose();
        controller = null;
      },
    };
  };

  const sound = createLazySoundController();

  const getActiveCountry = (activeDb?: NameDatabase | null) =>
    room?.settings.country ?? activeDb?.country ?? DEFAULT_COUNTRY_CODE;

  const getActiveNormalizer = (activeDb?: NameDatabase | null) => {
    const country = getActiveCountry(activeDb);
    const dbMod = databaseLoader.get();
    if (dbMod) {
      return dbMod.getCountryNormalizer(country);
    }
    return {
      country,
      normalize: (raw: string) => raw.trim(),
      toDedupeKey: (raw: string) => raw.trim().toLowerCase(),
    };
  };

  // Application State
  let screen: AppScreen = "home";
  let role: AppRole = "host";
  let room: RoomState | null = null;
  let selectedHomeCountry: GameCountry = DEFAULT_COUNTRY_CODE;
  let localPlayerId: string | null = null;
  const getDefaultHostNickname = (): string => t("role.host");
  const getDefaultSpectatorNickname = (): string => t("role.spectator");

  const relocalizeDefaultNickname = (value: string): string | null => {
    const trimmed = value.trim();
    if (
      trimmed === tLocale("he", "role.host") ||
      trimmed === tLocale("en", "role.host") ||
      trimmed === "Host"
    ) {
      return getDefaultHostNickname();
    }
    if (
      trimmed === tLocale("he", "app.defaultPlayerNick") ||
      trimmed === tLocale("en", "app.defaultPlayerNick") ||
      trimmed === "Player"
    ) {
      return t("app.defaultPlayerNick");
    }
    return null;
  };

  const syncStoredPlayerNicknames = (targetRoom: RoomState): void => {
    for (const results of Object.values(targetRoom.roundResults)) {
      if (!Array.isArray(results)) continue;
      for (const res of results) {
        const currentPlayer = getOwnRecordValue(targetRoom.players, res.playerId);
        if (currentPlayer && res.nickname !== currentPlayer.nickname) {
          res.nickname = currentPlayer.nickname;
        }
      }
    }

    const syncHighlight = (record: { playerId: string; nickname: string } | null): void => {
      if (!record) return;
      const currentPlayer = getOwnRecordValue(targetRoom.players, record.playerId);
      if (currentPlayer && record.nickname !== currentPlayer.nickname) {
        record.nickname = currentPlayer.nickname;
      }
    };

    syncHighlight(targetRoom.rarestOverall);
    syncHighlight(targetRoom.mostCommonOverall);
    syncHighlight(targetRoom.mostConsistentPlayer);
  };

  let hostNickname = getDefaultHostNickname();
  let isLocaleRerender = false;
  let reopenActiveModalForLocale: (() => void) | null = null;
  let isSoloSession = false;
  let activeDailyChallenge: {
    dateKey: string;
    puzzleNumber: number;
    constraints: readonly ConstraintId[];
    challenger?: DailyChallengeDeepLink | null;
  } | null = null;
  let lastDailyPodiumInfo: PodiumDailyChallengeInfo | null = null;
  let soloNicknameInputValue = "";
  let lastSoloPodiumRecord: SoloMatchRecordResult | null = null;
  let lastSoloMatchRarest: SoloRarestNameRecord | null = null;
  let peerStatus: PeerStatus = "idle";
  const publicBaseUrl = detectSafeBaseUrl() ?? "";
  let isJoining = false;
  type HomeJoinRejectDescriptor = Pick<
    Extract<HostToClientMessage, { type: "JOIN_ACK" }>,
    "reasonCode" | "reason" | "canSpectate"
  >;
  type HomeErrorDescriptor =
    | { kind: "i18n"; key: TranslationKey }
    | { kind: "joinReject"; ack: HomeJoinRejectDescriptor }
    | { kind: "wireError"; code: string; message: string };
  let homeError: HomeErrorDescriptor | null = null;
  let homeErrorField: HomeJoinErrorField = null;
  let homeCanSpectate = false;
  let homeSpectatorCount = 0;
  let hostDisconnected = false;
  let hostHadConnectionDrop = false;
  let previousRanks = new Map<string, number>();
  let hasRoomHistoryGuard = false;

  const pushRoomHistoryGuard = (): void => {
    try {
      const currentState =
        window.history.state && typeof window.history.state === "object"
          ? (window.history.state as Record<string, unknown>)
          : {};
      window.history.pushState(
        { ...currentState, __namesisRoomGuard: true },
        "",
        window.location.href,
      );
      hasRoomHistoryGuard = true;
    } catch {
      // benign-catch: ignore history API restrictions
    }
  };

  // Deep-link & saved session hints (?room= takes priority over ?daily=, ?preset=, and ?mode=)
  const rawInitialSearch = window.location.search;
  const urlRoomCode = extractRoomCodeFromUrl(rawInitialSearch) ?? "";
  let pendingDailyChallenge: DailyChallengeDeepLink | null = urlRoomCode
    ? null
    : extractDailyChallengeFromUrl(rawInitialSearch);
  const hasPresetQuery =
    !urlRoomCode && !pendingDailyChallenge && /[?&]preset=/.test(rawInitialSearch);
  const cachedPresetBannerMod = hasPresetQuery ? importedPresetBannerLoader.get() : null;
  let pendingRulePreset: RulePresetDeepLink | null = cachedPresetBannerMod
    ? cachedPresetBannerMod.extractRulePresetFromUrl(rawInitialSearch)
    : null;
  let pendingRulePresetSaved = false;
  let activeLobbyPresetName = "";
  const urlLaunchMode =
    urlRoomCode || pendingDailyChallenge || pendingRulePreset
      ? null
      : extractLaunchModeFromUrl(window.location.search);
  const urlCountry = extractCountryFromUrl(window.location.search);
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

  // Transports & timers
  let hostTransport: HostTransport | null = null;
  let clientTransport: ClientTransport | null = null;
  let phaseTimerInterval: number | null = null;
  let timerAnchorPerfMs = 0;
  let timerAnchorRemainingMs = 0;
  let timerTotalDurationMs = 0;
  let lastTickWholeSec = -1;
  let scheduledBotSubmissions: ScheduledBotSubmission[] = [];
  let roundExtensionsUsed = 0;
  const RESULTS_AUTO_ADVANCE_EXTENSION_MS = 10_000;
  let resultsAutoAdvanceStartedToken = -1;
  let resultsRevealCompletedToken = -1;
  let resultsAutoAdvancePauseReason: ResultsAutoAdvancePauseReason | null = null;
  let pendingFlushBotsOnRetry = false;
  const pendingBotGuesses = new Map<string, string>();
  let pendingBotGuessesRound = -1;
  let pendingBotGuessesToken = -1;
  let botsFastForwarding = false;
  let joinTimeoutHandle: number | null = null;
  let seatClaimTimeoutHandle: number | null = null;
  let hostStorageDebounceTimer: number | null = null;
  let pendingHostStorageSave = false;
  let activeModal: ModalHandle | null = null;
  let activeInviteModal: RoomInviteModalHandle | null = null;
  let activeHostShortcutsModal: ModalHandle | null = null;
  let activeBlockedPlayersModal: BlockedPlayersModalHandle | null = null;
  let blockedPlayersExpiryTimer: number | null = null;
  let reconnectOverlay: HostReconnectOverlayHandle | null = null;
  let screenMountGeneration = 0;
  let transportGeneration = 0;
  let hostSessionGeneration = 0;
  let modalGeneration = 0;
  let reconnectOverlayWanted = false;
  let latestReconnectOverlayState: HostReconnectOverlayState | null = null;
  const blockedPlayerIds = new Map<string, number>();
  const blockedNicknames = new Map<string, number>();
  const blockedPlayers = new Map<
    string,
    { playerId: string; nickname: string; normalizedNickname: string; expiresAt: number }
  >();

  const KICK_UNBLOCK_TOAST_PREFIX = "kick-unblock:";
  const getKickUnblockToastTag = (playerId: string): string =>
    `${KICK_UNBLOCK_TOAST_PREFIX}${playerId}`;

  const clearBlockedPlayersExpiryTimer = (): void => {
    if (blockedPlayersExpiryTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(blockedPlayersExpiryTimer);
      blockedPlayersExpiryTimer = null;
    }
  };

  const dismissActiveKickUnblockToast = (playerId?: string): void => {
    const activeTag = toastController.getActiveTag();
    if (!activeTag) return;
    if (playerId !== undefined) {
      toastController.dismissToastByTag(getKickUnblockToastTag(playerId));
      return;
    }
    if (activeTag.startsWith(KICK_UNBLOCK_TOAST_PREFIX)) {
      toastController.dismissToastByTag(activeTag);
    }
  };

  const clearKickBlocklist = (): void => {
    clearBlockedPlayersExpiryTimer();
    blockedPlayerIds.clear();
    blockedNicknames.clear();
    blockedPlayers.clear();
    dismissActiveKickUnblockToast();
  };

  const pruneKickBlocklist = (now = Date.now()): void => {
    for (const [id, expiresAt] of blockedPlayerIds.entries()) {
      if (expiresAt <= now) {
        blockedPlayerIds.delete(id);
      }
    }
    for (const [nick, expiresAt] of blockedNicknames.entries()) {
      if (expiresAt <= now) {
        blockedNicknames.delete(nick);
      }
    }
    for (const [id, entry] of blockedPlayers.entries()) {
      if (entry.expiresAt <= now) {
        blockedPlayers.delete(id);
      }
    }
  };

  const blockKickedPlayer = (player: Player, now = Date.now()): void => {
    const expiresAt = now + KICK_BLOCKLIST_TTL_MS;
    blockedPlayerIds.set(player.id, expiresAt);
    const normalizedNick = normalizeBlockedNickname(player.nickname);
    if (normalizedNick) {
      blockedNicknames.set(normalizedNick, expiresAt);
    }
    blockedPlayers.set(player.id, {
      playerId: player.id,
      nickname: player.nickname,
      normalizedNickname: normalizedNick,
      expiresAt,
    });
  };

  const getActiveBlockedPlayers = (now = Date.now()): BlockedPlayerInfo[] => {
    pruneKickBlocklist(now);
    return Array.from(blockedPlayers.values())
      .sort((a, b) => b.expiresAt - a.expiresAt)
      .map(({ playerId, nickname, expiresAt }) => ({ playerId, nickname, expiresAt }));
  };

  const isPlayerBlockedFromRoom = (
    playerId: string,
    nickname: string,
    now = Date.now(),
  ): boolean => {
    pruneKickBlocklist(now);
    const idExpiry = blockedPlayerIds.get(playerId);
    if (idExpiry !== undefined && idExpiry > now) {
      return true;
    }
    const normalizedNick = normalizeBlockedNickname(nickname);
    if (normalizedNick) {
      const nickExpiry = blockedNicknames.get(normalizedNick);
      if (nickExpiry !== undefined && nickExpiry > now) {
        return true;
      }
    }
    return false;
  };
  let pendingPlayerSubmitRound: number | null = null;
  let submittedSoundRound = -1;
  let mountedView: MountedView | null = null;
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
    className: "hidden sm:inline",
    text: t("nav.exit"),
  });
  const backBtn = el(
    "button",
    {
      id: "btn-exit-room",
      className:
        "min-h-[44px] min-w-[44px] px-0 sm:px-3 rounded-xl glass-pill hover:bg-slate-800/90 text-slate-100 text-xs sm:text-sm font-bold inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 transition",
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
          openInviteModalForCurrentRoom();
        },
      },
    },
    icon(QrCode, "w-4 h-4 shrink-0"),
    headerRoomCodeLabel,
  );

  const openDeferredModal = (options: {
    guard?: () => boolean;
    open: (mod: typeof import("./modals")) => ModalHandle | null;
    reopenForLocale?: () => void;
    getErrorMessage: () => string;
  }): void => {
    const gen = ++modalGeneration;
    runDeferredModule(
      modalsLoader,
      (mod) => {
        if (disposed || gen !== modalGeneration || (options.guard && !options.guard())) {
          return;
        }
        if (activeModal) {
          activeModal.close();
          activeModal = null;
        }
        const modal = options.open(mod);
        if (!modal) {
          return;
        }
        activeModal = modal;
        if (options.reopenForLocale) {
          reopenActiveModalForLocale = options.reopenForLocale;
        }
      },
      () => {
        if (!disposed && gen === modalGeneration) {
          showToast(options.getErrorMessage());
        }
      },
    );
  };

  const openInviteModalForCurrentRoom = (): void => {
    if (!room || isSoloSession || room.phase === "lobby") return;
    openDeferredModal({
      guard: () => Boolean(room && !isSoloSession && room.phase !== "lobby"),
      open: (mod) => {
        if (!room) return null;
        const inviteModal = mod.openRoomInviteModal(modalRoot, {
          roomCode: room.code,
          baseUrl: publicBaseUrl,
          country: room.settings.country,
          onNotify: showToast,
          canToggleLock: role === "host" && !isSoloSession,
          isLocked: Boolean(room.isLocked),
          onToggleLock: () => toggleRoomLock(),
          canToggleSpectators: role === "host" && !isSoloSession,
          allowSpectators: room.settings.allowSpectators !== false,
          onToggleSpectators: () => toggleAllowSpectators(),
          onClose: () => {
            if (activeInviteModal === inviteModal) {
              activeInviteModal = null;
            }
            clearActiveModalState();
          },
        });
        activeInviteModal = inviteModal;
        return inviteModal;
      },
      reopenForLocale: openInviteModalForCurrentRoom,
      getErrorMessage: () => t("app.inviteLoadErr"),
    });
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
    icon(Eye, "w-3.5 h-3.5 text-cyan-300 shrink-0"),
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
          openBlockedPlayersModalForCurrentRoom();
        },
      },
    },
    icon(TriangleAlert, "w-3.5 h-3.5 text-amber-300 shrink-0"),
    headerBlockedPlayersLabel,
  );

  const isActiveMatchPhaseForBlockedSheet = (phase: RoundPhase | null | undefined): boolean =>
    phase === "input" || phase === "finalizing" || phase === "results" || phase === "podium";

  const focusScreenFallbackAfterHeaderHide = (): void => {
    const heading = screenMount.querySelector<HTMLElement>("h1");
    if (heading) {
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    } else {
      screenMount.focus({ preventScroll: true });
    }
  };

  const openBlockedPlayersModalForCurrentRoom = (): void => {
    if (
      !room ||
      role !== "host" ||
      isSoloSession ||
      !isActiveMatchPhaseForBlockedSheet(room.phase)
    ) {
      return;
    }
    const activeBlocked = getActiveBlockedPlayers();
    if (activeBlocked.length === 0) {
      syncBlockedPlayersChrome();
      return;
    }
    openDeferredModal({
      guard: () =>
        Boolean(
          room &&
            role === "host" &&
            !isSoloSession &&
            isActiveMatchPhaseForBlockedSheet(room.phase) &&
            getActiveBlockedPlayers().length > 0,
        ),
      open: (mod) => {
        const latestBlocked = getActiveBlockedPlayers();
        if (latestBlocked.length === 0) return null;
        const blockedModal = mod.openBlockedPlayersModal(modalRoot, {
          blockedPlayers: latestBlocked,
          onUnblockPlayer: (playerId) => {
            unblockPlayerFromRoom(playerId);
          },
          onUnblockAllPlayers: () => {
            unblockAllPlayersFromRoom();
          },
          onClose: () => {
            if (activeBlockedPlayersModal === blockedModal) {
              activeBlockedPlayersModal = null;
            }
            if (activeModal === blockedModal) {
              activeModal = null;
            }
            reopenActiveModalForLocale = null;
            syncToastBottomOffset(false);
            if (headerBlockedPlayersBtn.hidden && document.activeElement === document.body) {
              focusScreenFallbackAfterHeaderHide();
            }
          },
        });
        activeBlockedPlayersModal = blockedModal;
        return blockedModal;
      },
      reopenForLocale: openBlockedPlayersModalForCurrentRoom,
      getErrorMessage: () => t("app.blockedLoadErr"),
    });
  };

  const headerStatusStrip = el(
    "div",
    {
      id: "header-status-strip",
      className:
        "order-3 basis-full flex flex-wrap items-center gap-1.5 sm:order-2 sm:basis-auto sm:flex-nowrap sm:gap-2",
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

  const syncBlockedPlayersChrome = (): void => {
    clearBlockedPlayersExpiryTimer();
    const now = Date.now();
    const expiredIds: string[] = [];
    for (const [id, entry] of blockedPlayers.entries()) {
      if (entry.expiresAt <= now) {
        expiredIds.push(id);
      }
    }
    const activeBlocked = getActiveBlockedPlayers(now);
    for (const expiredId of expiredIds) {
      dismissActiveKickUnblockToast(expiredId);
    }

    const canShowMidMatchTrigger =
      screen === "room" &&
      room !== null &&
      role === "host" &&
      !isSoloSession &&
      isActiveMatchPhaseForBlockedSheet(room.phase) &&
      activeBlocked.length > 0;

    headerBlockedPlayersBtn.hidden = !canShowMidMatchTrigger;
    if (canShowMidMatchTrigger) {
      const label = t("nav.blockedBtn", { count: activeBlocked.length });
      const aria = t("nav.blockedBtnAria", { count: activeBlocked.length });
      headerBlockedPlayersLabel.textContent = label;
      headerBlockedPlayersBtn.setAttribute("aria-label", aria);
      headerBlockedPlayersBtn.setAttribute("title", aria);
      headerBlockedPlayersBtn.dataset.blockedCount = String(activeBlocked.length);
    } else {
      headerBlockedPlayersLabel.textContent = "";
      delete headerBlockedPlayersBtn.dataset.blockedCount;
    }

    if (activeBlockedPlayersModal) {
      if (!canShowMidMatchTrigger) {
        const modalToClose = activeBlockedPlayersModal;
        activeBlockedPlayersModal = null;
        if (activeModal === modalToClose) {
          activeModal = null;
        }
        modalToClose.close();
      } else {
        activeBlockedPlayersModal.updateBlockedPlayers(activeBlocked);
      }
    }

    const activeEl = document.activeElement;
    if (
      activeEl instanceof HTMLElement &&
      headerBlockedPlayersBtn.hidden &&
      headerBlockedPlayersBtn.contains(activeEl)
    ) {
      focusScreenFallbackAfterHeaderHide();
    }

    if (room && role === "host" && !isSoloSession && room.phase === "lobby") {
      mountedView?.lobby?.patch(room, getEffectiveRoomPeerStatus(), activeBlocked);
    }

    syncHeaderStatusStrip();

    if (activeBlocked.length > 0 && typeof window !== "undefined") {
      const soonestExpiry = activeBlocked.reduce(
        (min, entry) => Math.min(min, entry.expiresAt),
        Number.POSITIVE_INFINITY,
      );
      const delayMs = Math.max(100, soonestExpiry - now + 50);
      blockedPlayersExpiryTimer = window.setTimeout(() => {
        blockedPlayersExpiryTimer = null;
        if (!disposed) {
          syncBlockedPlayersChrome();
        }
      }, delayMs);
    }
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
      "min-h-[44px] min-w-[44px] px-0 sm:px-3.5 rounded-xl glass-pill hover:bg-slate-800/90 text-slate-100 text-xs sm:text-sm font-bold inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 transition",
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
        toggleRoomLock();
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
          room ? resolveGameCountry(room.settings.country) : selectedHomeCountry,
        ),
      reopenForLocale: openHowToPlayModalForCurrentContext,
      getErrorMessage: () => t("nav.helpErr"),
    });
  };

  const openIosInstallGuideModalForCurrentContext = (): void => {
    openDeferredModal({
      guard: () => !pwaInstall.getState().isInstalled,
      open: (mod) => mod.openIosInstallGuideModal(modalRoot, clearActiveModalState),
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
    if (state.mode === "ios-safari") {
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
        "aria-label": getLocale() === "en" ? t("nav.langHeAria") : t("nav.langEnAria"),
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
          const hasDeferredHomeWidgets =
            screen === "home" &&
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
            screen === "room" ||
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
  );

  const syncLangSwitcherButton = (): void => {
    const locale = getLocale();
    const isEn = locale === "en";
    const inRoom = screen === "room" && room !== null;
    langSwitcherBtn.dataset.uiLocale = locale;
    syncActionButton(langSwitcherBtn, {
      ariaLabel: isEn ? t("nav.langHeAria") : t("nav.langEnAria"),
      title: t("nav.langTitle"),
    });
    langSwitcherBtn.className = `min-h-[44px] min-w-[44px] ${inRoom ? "px-0 sm:px-3" : "px-2.5 sm:px-3"} rounded-xl glass-pill hover:bg-slate-800/90 text-xs font-bold inline-flex items-center justify-center gap-1 whitespace-nowrap shrink-0 transition disabled:opacity-60 disabled:cursor-wait`;
    langHeSegment.className = isEn
      ? inRoom
        ? "hidden sm:inline text-slate-400 font-semibold"
        : "text-slate-400 font-semibold"
      : "text-amber-300 font-black";
    langDivider.className = inRoom
      ? "hidden sm:inline text-slate-500 font-normal"
      : "text-slate-500 font-normal";
    langEnSegment.className = isEn
      ? "text-amber-300 font-black"
      : inRoom
        ? "hidden sm:inline text-slate-400 font-semibold"
        : "text-slate-400 font-semibold";
    if (isEn) {
      langHeSegment.setAttribute("aria-hidden", "true");
      langEnSegment.removeAttribute("aria-hidden");
    } else {
      langHeSegment.removeAttribute("aria-hidden");
      langEnSegment.setAttribute("aria-hidden", "true");
    }
  };
  syncLangSwitcherButton();

  const muteBtn = el("button", {
    id: "btn-mute",
    className:
      "min-h-[44px] min-w-[44px] rounded-xl glass-pill hover:bg-slate-800/90 text-slate-100 inline-flex items-center justify-center shrink-0 transition",
    attrs: { type: "button", "aria-keyshortcuts": "Alt+M" },
  });

  const syncMuteButton = (): void => {
    const muted = sound.isMuted();
    syncToggleButton(muteBtn, {
      pressed: muted,
      ariaLabel: t("nav.mute"),
      title: muted ? t("nav.unmuteTitle") : t("nav.muteTitle"),
    });
    muteBtn.replaceChildren(
      icon(muted ? VolumeX : Volume2, muted ? "w-5 h-5 text-rose-300" : "w-5 h-5 text-emerald-300"),
    );
  };

  const toggleSoundMuted = (): void => {
    const nextMuted = sound.toggleMuted();
    syncMuteButton();
    showToast(nextMuted ? t("nav.mutedToast") : t("nav.unmutedToast"));
  };

  muteBtn.addEventListener("click", () => {
    sound.unlock();
    toggleSoundMuted();
  });
  syncMuteButton();

  const isFullscreenSupported = (): boolean =>
    typeof document !== "undefined" &&
    Boolean(document.fullscreenEnabled) &&
    typeof document.documentElement?.requestFullscreen === "function";

  const fullscreenBtn = el("button", {
    id: "btn-fullscreen",
    className:
      "min-h-[44px] min-w-[44px] rounded-xl glass-pill hover:bg-slate-800/90 text-slate-100 inline-flex items-center justify-center shrink-0 transition",
    attrs: { type: "button", "aria-keyshortcuts": "F" },
  });

  const syncFullscreenButton = (): void => {
    fullscreenBtn.hidden = !isFullscreenSupported();
    const isFullscreen = Boolean(document.fullscreenElement);
    syncToggleButton(fullscreenBtn, {
      pressed: isFullscreen,
      ariaLabel: isFullscreen ? t("nav.fullscreenExit") : t("nav.fullscreenEnter"),
      title: isFullscreen ? t("nav.fullscreenExitTitle") : t("nav.fullscreenEnterTitle"),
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

  const hostShortcutsBtn = el(
    "button",
    {
      id: "btn-host-shortcuts",
      className:
        "host-shortcut-hint hidden sm:inline-flex min-h-[44px] min-w-[44px] rounded-xl glass-pill hover:bg-slate-800/90 text-slate-100 items-center justify-center shrink-0 transition font-bold text-sm",
      attrs: {
        type: "button",
        "aria-expanded": "false",
        "aria-keyshortcuts": "?",
        "aria-label": t("nav.hostShortcuts"),
        title: t("nav.hostShortcutsTitle"),
        hidden: true,
      },
    },
    el("span", { text: "?", attrs: { dir: "ltr", "aria-hidden": "true" } }),
  );

  const syncHostShortcutsButton = (): void => {
    const isOpen = activeHostShortcutsModal !== null && activeModal === activeHostShortcutsModal;
    hostShortcutsBtn.setAttribute("aria-expanded", String(isOpen));
    hostShortcutsBtn.setAttribute("aria-label", t("nav.hostShortcuts"));
    hostShortcutsBtn.setAttribute("title", t("nav.hostShortcutsTitle"));
    hostShortcutsBtn.className = isOpen
      ? "host-shortcut-hint hidden sm:inline-flex min-h-[44px] min-w-[44px] rounded-xl bg-indigo-500/20 border border-indigo-400/70 shadow-[0_0_12px_rgba(99,102,241,0.25)] text-indigo-200 hover:bg-indigo-500/30 items-center justify-center shrink-0 transition font-bold text-sm"
      : "host-shortcut-hint hidden sm:inline-flex min-h-[44px] min-w-[44px] rounded-xl glass-pill hover:bg-slate-800/90 text-slate-100 items-center justify-center shrink-0 transition font-bold text-sm";
  };

  const openHostShortcutsModalForCurrentContext = (): void => {
    if (screen !== "room" || !room || role !== "host") return;
    openDeferredModal({
      guard: () => screen === "room" && room !== null && role === "host",
      open: (mod) => {
        const shortcutsModal = mod.openHostShortcutsModal(modalRoot, {
          showFullscreenShortcut: isFullscreenSupported(),
          onClose: () => {
            if (activeHostShortcutsModal === shortcutsModal) {
              activeHostShortcutsModal = null;
            }
            clearActiveModalState();
            syncHostShortcutsButton();
          },
        });
        activeHostShortcutsModal = shortcutsModal;
        // Set activeModal ahead of syncHostShortcutsButton so aria-expanded reflects open state immediately
        activeModal = shortcutsModal;
        syncHostShortcutsButton();
        return shortcutsModal;
      },
      reopenForLocale: openHostShortcutsModalForCurrentContext,
      getErrorMessage: () => t("nav.hostShortcutsErr"),
    });
  };

  const toggleHostShortcutsModal = (): void => {
    if (screen !== "room" || !room || role !== "host") return;
    if (activeHostShortcutsModal && activeModal === activeHostShortcutsModal) {
      activeHostShortcutsModal.close();
      return;
    }
    openHostShortcutsModalForCurrentContext();
  };

  hostShortcutsBtn.addEventListener("click", () => {
    sound.unlock();
    toggleHostShortcutsModal();
  });
  syncHostShortcutsButton();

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
      className: "flex items-center gap-1.5 sm:gap-2 min-w-0 order-1",
      attrs: { hidden: true },
    },
    backBtn,
    headerBrand,
    headerRoomPill,
  );

  const headerEndGroup = el(
    "div",
    { className: "flex items-center gap-1.5 sm:gap-2 shrink-0 order-2 ms-auto sm:order-3" },
    headerLockBtn,
    langSwitcherBtn,
    helpBtn,
    hostShortcutsBtn,
    muteBtn,
    fullscreenBtn,
  );

  const topNav = el(
    "nav",
    {
      className:
        "relative z-20 w-full max-w-5xl mx-auto safe-area-top-nav pb-1 flex flex-wrap sm:flex-nowrap items-center justify-between gap-x-1.5 gap-y-1.5 sm:gap-2",
      attrs: { "aria-label": t("nav.topBarAria") },
    },
    headerStartGroup,
    headerStatusStrip,
    headerEndGroup,
  );

  const getEffectiveRoomPeerStatus = (): PeerStatus =>
    !isSoloSession && connectivity.isOffline() ? "offline" : peerStatus;

  const handleHostReconnect = (): void => {
    if (disposed || !room || role !== "host" || isSoloSession || !hostTransport) return;
    sound.unlock();
    if (connectivity.isOffline()) {
      showToast(t("offP"));
      return;
    }
    hostHadConnectionDrop = true;
    hostTransport.reconnect();
  };

  const isHostAlertStatus = (status: PeerStatus): status is HostBannerAlertStatus =>
    status === "reconnecting" || status === "offline" || status === "error";

  const preloadedHostStatusBanner = hostStatusBannerLoader.get();
  let hostStatusBanner: HostStatusBannerView | null = preloadedHostStatusBanner
    ? preloadedHostStatusBanner.createHostStatusBanner({ onReconnect: handleHostReconnect })
    : null;

  const ensureHostStatusBanner = (
    createBanner: typeof import("./components/hostStatusBanner").createHostStatusBanner,
  ): HostStatusBannerView => {
    if (!hostStatusBanner) {
      hostStatusBanner = createBanner({ onReconnect: handleHostReconnect });
      if (!disposed && screenMount.parentNode === root) {
        root.insertBefore(hostStatusBanner.element, screenMount);
      }
    }
    return hostStatusBanner;
  };

  const syncHostStatusBanner = (): void => {
    const isLiveMultiplayerHost =
      screen === "room" && room !== null && role === "host" && !isSoloSession;
    if (isLiveMultiplayerHost && !hostStatusBanner && !hostStatusBannerLoader.get()) {
      hostStatusBannerLoader.prefetch();
    }
    const effectivePeerStatus = getEffectiveRoomPeerStatus();
    const alertStatus =
      isLiveMultiplayerHost && isHostAlertStatus(effectivePeerStatus) ? effectivePeerStatus : null;
    if (hostStatusBanner) {
      hostStatusBanner.update(alertStatus);
      return;
    }
    if (!alertStatus) return;
    const loaded = hostStatusBannerLoader.get();
    if (loaded) {
      ensureHostStatusBanner(loaded.createHostStatusBanner).update(alertStatus);
      return;
    }
    void hostStatusBannerLoader
      .load()
      .then((mod) => {
        if (disposed) return;
        const latestPeerStatus = getEffectiveRoomPeerStatus();
        const latestAlert =
          screen === "room" &&
          room !== null &&
          role === "host" &&
          !isSoloSession &&
          isHostAlertStatus(latestPeerStatus)
            ? latestPeerStatus
            : null;
        ensureHostStatusBanner(mod.createHostStatusBanner).update(latestAlert);
      })
      .catch(() => {
        // benign-catch: best-effort host status banner load
      });
  };

  const screenMount = el("main", {
    id: "main-content",
    className: "relative z-10 flex-1 flex flex-col safe-area-bottom",
    attrs: { tabindex: "-1" },
  });

  let reactionOverlay: ReactionOverlayHandle | null = null;
  const ensureReactionOverlay = (
    createOverlay: typeof import("./components/reactions").createReactionOverlay,
  ): ReactionOverlayHandle => {
    if (!reactionOverlay) {
      reactionOverlay = createOverlay();
      if (!disposed && toastRegion.parentNode === root) {
        root.insertBefore(reactionOverlay.element, toastRegion);
      }
    }
    return reactionOverlay;
  };
  const pushReactionBurst = (burst: ReactionBurst): void => {
    if (disposed) return;
    if (reactionOverlay) {
      reactionOverlay.pushBurst(burst);
      return;
    }
    const loaded = reactionsLoader.get();
    if (loaded) {
      ensureReactionOverlay(loaded.createReactionOverlay).pushBurst(burst);
      return;
    }
    void reactionsLoader
      .load()
      .then((mod) => {
        if (disposed || !room || !isReactionPhase(room.phase)) return;
        ensureReactionOverlay(mod.createReactionOverlay).pushBurst(burst);
      })
      .catch(() => {
        // benign-catch: best-effort ephemeral reaction overlay load
      });
  };
  const localHostReactionTimestamps: number[] = [];
  const LOCAL_HOST_REACTION_MIN_INTERVAL_MS = 700;
  const LOCAL_HOST_REACTION_WINDOW_MS = 10_000;
  const LOCAL_HOST_REACTION_MAX_PER_WINDOW = 6;

  root.append(
    auroraLayer,
    skipLink,
    topNav,
    ...(hostStatusBanner ? [hostStatusBanner.element] : []),
    screenMount,
    toastRegion,
    modalRoot,
  );
  const unmountRootAnnouncer = mountAnnouncerScope(root, "root");

  let lastHeaderLockState: boolean | null = null;
  let lastAnnouncedSpectatorCount: number | null = null;

  const syncHeaderChrome = (): void => {
    const inRoom = screen === "room" && room !== null;
    const isLobbyPhase = inRoom && room !== null && room.phase === "lobby";
    headerStartGroup.hidden = !inRoom;
    backBtn.hidden = !inRoom;
    backBtnLabel.textContent = t("nav.exit");
    const exitAria = isSoloSession ? t("nav.exitGameAria") : t("nav.exitRoomAria");
    backBtn.setAttribute("aria-label", exitAria);
    backBtn.setAttribute("title", exitAria);
    headerBrand.hidden = !inRoom;
    const showHeaderRoomPill = inRoom && !isSoloSession && !isLobbyPhase;
    headerRoomPill.hidden = !showHeaderRoomPill;
    const showHeaderLock = inRoom && role === "host" && !isSoloSession && !isLobbyPhase;
    headerLockBtn.hidden = !showHeaderLock;
    const showHostShortcuts = inRoom && role === "host";
    hostShortcutsBtn.hidden = !showHostShortcuts;
    syncHostShortcutsButton();
    if (!showHostShortcuts && activeHostShortcutsModal) {
      const shortcutsToClose = activeHostShortcutsModal;
      activeHostShortcutsModal = null;
      if (activeModal === shortcutsToClose) {
        activeModal = null;
      }
      shortcutsToClose.close();
    }
    if (isLobbyPhase && activeInviteModal) {
      const modalToClose = activeInviteModal;
      activeInviteModal = null;
      if (activeModal === modalToClose) {
        activeModal = null;
      }
      modalToClose.close();
    }
    const activeEl = document.activeElement;
    if (
      activeEl instanceof HTMLElement &&
      ((headerRoomPill.hidden && headerRoomPill.contains(activeEl)) ||
        (headerLockBtn.hidden && headerLockBtn.contains(activeEl)) ||
        (hostShortcutsBtn.hidden && hostShortcutsBtn.contains(activeEl)))
    ) {
      focusMountedScreen(true);
    }
    if (showHeaderLock && room) {
      const locked = Boolean(room.isLocked);
      if (locked !== lastHeaderLockState) {
        lastHeaderLockState = locked;
        const lockLabel = t("nav.lockRoom");
        syncToggleButton(headerLockBtn, {
          pressed: locked,
          ariaLabel: lockLabel,
          title: lockLabel,
        });
        headerLockBtn.dataset.roomLocked = String(locked);
        const lockBase =
          "min-h-[44px] min-w-[44px] px-0 sm:px-3.5 rounded-xl text-xs sm:text-sm font-bold inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 transition";
        headerLockBtn.className = locked
          ? `${lockBase} bg-amber-400/20 hover:bg-amber-400/30 border border-amber-400/55 ring-1 ring-amber-400/40 text-amber-200`
          : `${lockBase} glass-pill hover:bg-slate-800/90 text-slate-200`;
        headerLockBtn.replaceChildren(
          icon(
            locked ? Lock : LockOpen,
            locked ? "w-4 h-4 text-amber-300 shrink-0" : "w-4 h-4 text-slate-300 shrink-0",
          ),
          el("span", {
            className: "hidden sm:inline whitespace-nowrap",
            text: lockLabel,
          }),
        );
      }
    }
    // Keep "How to play?" label visible on Home (plenty of space) and icon-only on <sm inside a room so 360px+ mobile never overlaps header controls
    helpBtnLabel.textContent = t("nav.help");
    helpBtn.setAttribute("aria-label", t("nav.help"));
    helpBtn.setAttribute("title", t("nav.help"));
    helpBtnLabel.className = inRoom ? "hidden sm:inline whitespace-nowrap" : "whitespace-nowrap";
    helpBtn.className = `min-h-[44px] min-w-[44px] ${inRoom ? "px-0 sm:px-3.5" : "px-3.5"} rounded-xl glass-pill hover:bg-slate-800/90 text-slate-100 text-xs sm:text-sm font-bold inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 transition`;
    syncLangSwitcherButton();
    if (inRoom && room && !isSoloSession) {
      headerRoomCodeLabel.textContent = room.code;
      headerRoomPill.setAttribute("aria-label", t("nav.inviteCodeAria", { code: room.code }));
      headerRoomPill.setAttribute("title", t("nav.inviteTitle"));
      const roomEngine = roomEngineLoader.get();
      const spectatorCount = roomEngine
        ? roomEngine.getConnectedSpectatorCount(room)
        : Object.values(room.spectators ?? {}).filter((s) => s.connected).length;
      headerSpectatorPill.hidden = spectatorCount <= 0;
      if (spectatorCount > 0) {
        headerSpectatorCountLabel.textContent = t("nav.specs", { count: spectatorCount });
        headerSpectatorPill.setAttribute(
          "aria-label",
          t("nav.specsAria", { count: spectatorCount }),
        );
      } else {
        headerSpectatorCountLabel.textContent = "";
      }
      if (lastAnnouncedSpectatorCount === null) {
        lastAnnouncedSpectatorCount = spectatorCount;
      } else if (lastAnnouncedSpectatorCount !== spectatorCount) {
        lastAnnouncedSpectatorCount = spectatorCount;
        announcePolite(
          spectatorCount === 0
            ? t("nav.specsNoneAria")
            : spectatorCount === 1
              ? t("nav.specsOneAria")
              : t("nav.specsAria", { count: spectatorCount }),
        );
      }
    } else {
      headerRoomCodeLabel.textContent = "";
      headerSpectatorPill.hidden = true;
      headerSpectatorCountLabel.textContent = "";
      lastAnnouncedSpectatorCount = null;
    }
    syncBlockedPlayersChrome();
    syncHostStatusBanner();
  };

  const syncDocumentTitle = (): void => {
    if (typeof document === "undefined") return;
    const nextTitle = formatDocumentTitle({
      screen,
      phase: room?.phase ?? null,
      round: room?.round ?? 0,
      roundsCount: room?.settings.roundsCount ?? 0,
      isSoloSession,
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
  };

  armAudioUnlockListeners();
  document.addEventListener("visibilitychange", onVisibilityChange);

  const onGlobalKeyDown = (ev: KeyboardEvent): void => {
    if (ev.repeat) return;
    const target =
      ev.target instanceof HTMLElement
        ? ev.target
        : document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
    const tag = target?.tagName?.toLowerCase();
    const isEditableTarget =
      tag === "input" ||
      tag === "textarea" ||
      tag === "select" ||
      Boolean(target?.isContentEditable);

    const isAltOnly = ev.altKey && !ev.ctrlKey && !ev.metaKey && !ev.shiftKey;
    const isMuteKey = ev.code === "KeyM" || ev.key === "m" || ev.key === "M" || ev.key === "\u05E6";
    const isNoModifiers = !ev.altKey && !ev.ctrlKey && !ev.metaKey && !ev.shiftKey;
    const isFullscreenKey = isNoModifiers && ev.code === "KeyF";

    if ((isAltOnly && isMuteKey) || (isFullscreenKey && isFullscreenSupported())) {
      if (activeModal || reconnectOverlay || modalRoot.querySelector("dialog[open]")) {
        return;
      }
      if (isEditableTarget) {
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

    // Host presentation shortcuts (layout-independent via ev.code)
    if (
      role !== "host" ||
      screen !== "room" ||
      !room ||
      reconnectOverlay ||
      ev.ctrlKey ||
      ev.metaKey ||
      ev.altKey ||
      isEditableTarget
    ) {
      return;
    }

    const isShortcutsToggleKey = ev.key === "?" || (ev.shiftKey && ev.code === "Slash");
    if (isShortcutsToggleKey) {
      if (activeHostShortcutsModal && activeModal === activeHostShortcutsModal) {
        ev.preventDefault();
        activeHostShortcutsModal.close();
        return;
      }
      if (activeModal || modalRoot.querySelector("dialog[open]")) {
        return;
      }
      ev.preventDefault();
      openHostShortcutsModalForCurrentContext();
      return;
    }

    if (activeModal || modalRoot.querySelector("dialog[open]")) {
      return;
    }

    const isSpaceKey = !ev.shiftKey && ev.code === "Space";
    const isEnterKey = !ev.shiftKey && (ev.code === "Enter" || ev.code === "NumpadEnter");
    const isInteractiveTriggerFocused = Boolean(
      target?.closest('button, a, summary, [role="button"]'),
    );

    if (room.phase === "lobby") {
      if (isEnterKey && !isInteractiveTriggerFocused) {
        const startBtn = screenMount.querySelector<HTMLButtonElement>("#btn-start-game");
        if (startBtn && !startBtn.disabled) {
          ev.preventDefault();
          startBtn.click();
        }
      }
      return;
    }

    if (room.phase === "input") {
      if (!ev.shiftKey && ev.code === "KeyP") {
        if (!room.isFinalizingRound) {
          ev.preventDefault();
          togglePauseRound();
        }
        return;
      }
      if (ev.code === "Equal" || ev.code === "NumpadAdd") {
        if (!room.isFinalizingRound && roundExtensionsUsed < MAX_ROUND_EXTENSIONS) {
          ev.preventDefault();
          extendRoundTimer();
        }
      }
      return;
    }

    if (room.phase === "results") {
      if ((isSpaceKey || isEnterKey) && !isInteractiveTriggerFocused) {
        if (mountedView?.results?.skipReveal()) {
          ev.preventDefault();
          return;
        }
        const nextRoundBtn = screenMount.querySelector<HTMLButtonElement>("#btn-next-round");
        if (
          resultsRevealCompletedToken === room.roundToken &&
          nextRoundBtn &&
          !nextRoundBtn.disabled
        ) {
          ev.preventDefault();
          advanceFromResults();
        }
        return;
      }

      const isResultsAutoAdvanceActive =
        resultsRevealCompletedToken === room.roundToken &&
        canAutoAdvanceFromResults(room) &&
        (room.roundTotalDurationMs > 0 || phaseTimerInterval !== null || Boolean(room.isPaused));

      if (!ev.shiftKey && ev.code === "KeyP") {
        if (isResultsAutoAdvanceActive) {
          ev.preventDefault();
          togglePauseResultsAutoAdvance();
        }
        return;
      }

      if (ev.code === "Equal" || ev.code === "NumpadAdd") {
        if (isResultsAutoAdvanceActive) {
          ev.preventDefault();
          extendResultsAutoAdvance();
        }
      }
      return;
    }

    if (room.phase === "podium") {
      if ((isSpaceKey || isEnterKey) && !isInteractiveTriggerFocused) {
        const playAgainBtn = screenMount.querySelector<HTMLButtonElement>("#btn-play-again");
        if (playAgainBtn && !playAgainBtn.disabled) {
          ev.preventDefault();
          playAgainBtn.click();
        }
      }
    }
  };
  document.addEventListener("keydown", onGlobalKeyDown);

  const onBeforeUnload = (ev: BeforeUnloadEvent): void => {
    flushPendingHostStorageSave();
    if (screen === "room" && room !== null && room.phase !== "lobby" && room.phase !== "podium") {
      ev.preventDefault();
    }
  };
  const onPageHide = (): void => {
    flushPendingHostStorageSave();
  };
  window.addEventListener("beforeunload", onBeforeUnload);
  window.addEventListener("pagehide", onPageHide);

  /* ------------------------------------------------------------------------ */
  /* Timers & Cleanup                                                         */
  /* ------------------------------------------------------------------------ */

  const clearBotTimeouts = (): void => {
    for (const entry of scheduledBotSubmissions) {
      if (entry.handle !== null) {
        window.clearTimeout(entry.handle);
        entry.handle = null;
      }
    }
    scheduledBotSubmissions = [];
  };

  const pauseBotTimeouts = (): void => {
    const now = performance.now();
    for (const entry of scheduledBotSubmissions) {
      if (entry.handle !== null) {
        window.clearTimeout(entry.handle);
        entry.handle = null;
        const elapsed = Math.max(0, now - entry.scheduledAtPerfMs);
        entry.remainingDelayMs = Math.max(0, entry.remainingDelayMs - elapsed);
      }
    }
  };

  const clearPendingBotGuesses = (): void => {
    pendingBotGuesses.clear();
    pendingBotGuessesRound = -1;
    pendingBotGuessesToken = -1;
    botsFastForwarding = false;
  };

  const stopPhaseTimer = (): void => {
    if (phaseTimerInterval !== null) {
      window.clearInterval(phaseTimerInterval);
      phaseTimerInterval = null;
    }
    lastTickWholeSec = -1;
  };

  const clearJoinTimeout = (): void => {
    if (joinTimeoutHandle !== null) {
      window.clearTimeout(joinTimeoutHandle);
      joinTimeoutHandle = null;
    }
  };

  const clearSeatClaimTimeout = (): void => {
    if (seatClaimTimeoutHandle !== null) {
      window.clearTimeout(seatClaimTimeoutHandle);
      seatClaimTimeoutHandle = null;
    }
  };

  const setReconnectOverlayVisible = (visible: boolean, state?: ClientReconnectState): void => {
    hostDisconnected = visible;
    if (visible) {
      const overlayState: HostReconnectOverlayState =
        state && state.state !== "idle"
          ? {
              status: state.state,
              attempt: state.attempt,
              maxAttempts: state.maxAttempts,
              reason: state.reason,
            }
          : {
              status: "offline" as const,
              reason: "connection_lost" as const,
            };

      reconnectOverlayWanted = true;
      latestReconnectOverlayState = overlayState;

      if (reconnectOverlay) {
        reconnectOverlay.update(overlayState);
        return;
      }

      runDeferredModule(
        modalsLoader,
        (mod) => {
          if (
            disposed ||
            !reconnectOverlayWanted ||
            !latestReconnectOverlayState ||
            reconnectOverlay
          ) {
            return;
          }
          reconnectOverlay = mod.createHostReconnectingOverlay(modalRoot, {
            onReturnHome: () => {
              leaveToHome();
            },
            onRetry: () => {
              clientTransport?.reconnect();
            },
            initialState: latestReconnectOverlayState,
          });
        },
        () => {
          if (!disposed && reconnectOverlayWanted) {
            showToast(t("app.hostConnectionLost"));
          }
        },
      );
    } else {
      reconnectOverlayWanted = false;
      latestReconnectOverlayState = null;
      if (reconnectOverlay) {
        const handle = reconnectOverlay;
        reconnectOverlay = null;
        handle.close();
      }
    }
  };

  const syncReconnectOverlay = (state: ClientReconnectState): void => {
    if (screen !== "room" || (role !== "player" && role !== "spectator")) {
      if (state.state === "idle") {
        setReconnectOverlayVisible(false);
      }
      return;
    }
    if (state.state === "idle") {
      setReconnectOverlayVisible(false);
      return;
    }
    setReconnectOverlayVisible(true, state);
  };

  const unmountCurrentView = (): void => {
    clearSeatClaimTimeout();
    mountedView?.home?.dispose?.();
    mountedView?.lobby?.dispose();
    mountedView?.input?.dispose();
    mountedView?.results?.dispose();
    mountedView?.podium?.dispose?.();
    mountedView?.recovery?.dispose();
    mountedView = null;
    reactionOverlay?.clear();
    stopActiveConfetti();
    toastController.handleScreenUnmount();
  };

  const isReactionPhase = (phase: RoundPhase | null | undefined): boolean =>
    phase === "lobby" || phase === "results" || phase === "podium";

  const dispatchHostReactionBurst = (senderId: string, emoji: ReactionEmoji): void => {
    if (!room || role !== "host" || isSoloSession) return;
    if (!isReactionPhase(room.phase) || !isValidReactionEmoji(emoji)) return;

    const player = getOwnRecordValue(room.players, senderId);
    const spectator = getOwnRecordValue(room.spectators, senderId);
    let senderNickname = "";
    let avatarEmoji = preferredAvatar.emoji;
    let avatarColor = preferredAvatar.color;

    if (player && !player.isBot) {
      senderNickname = player.nickname;
      const fallback = getFallbackAvatar(player.id);
      avatarEmoji = isValidAvatarEmoji(player.avatarEmoji) ? player.avatarEmoji : fallback.emoji;
      avatarColor = isValidAvatarColor(player.avatarColor) ? player.avatarColor : fallback.color;
    } else if (spectator) {
      senderNickname = spectator.nickname;
      const fallback = getFallbackAvatar(spectator.id);
      avatarEmoji = fallback.emoji;
      avatarColor = fallback.color;
    } else if (senderId === localPlayerId || senderId === hostPlayerIdFor(room.code)) {
      senderNickname = hostNickname.trim() || getDefaultHostNickname();
      const fallback = getFallbackAvatar(senderId);
      avatarEmoji = isValidAvatarEmoji(preferredAvatar.emoji)
        ? preferredAvatar.emoji
        : fallback.emoji;
      avatarColor = isValidAvatarColor(preferredAvatar.color)
        ? preferredAvatar.color
        : fallback.color;
    } else {
      return;
    }

    const burst: ReactionBurst = {
      playerId: senderId,
      nickname: senderNickname,
      avatarEmoji,
      avatarColor,
      emoji,
      sentAt: Date.now(),
    };
    pushReactionBurst(burst);
    hostTransport?.broadcastReaction?.(burst);
  };

  const sendLocalReaction = (emoji: ReactionEmoji): void => {
    if (!room || isSoloSession || !isReactionPhase(room.phase)) return;
    if (!isValidReactionEmoji(emoji)) return;

    if (role === "host") {
      const now = Date.now();
      const cutoff = now - LOCAL_HOST_REACTION_WINDOW_MS;
      while (
        localHostReactionTimestamps.length > 0 &&
        (localHostReactionTimestamps[0] ?? Number.POSITIVE_INFINITY) <= cutoff
      ) {
        localHostReactionTimestamps.shift();
      }
      const lastAt = localHostReactionTimestamps[localHostReactionTimestamps.length - 1];
      if (lastAt !== undefined && now - lastAt < LOCAL_HOST_REACTION_MIN_INTERVAL_MS) {
        return;
      }
      if (localHostReactionTimestamps.length >= LOCAL_HOST_REACTION_MAX_PER_WINDOW) {
        return;
      }
      localHostReactionTimestamps.push(now);
      const hostSenderId = localPlayerId ?? hostPlayerIdFor(room.code);
      dispatchHostReactionBurst(hostSenderId, emoji);
      return;
    }

    clientTransport?.sendReaction?.(emoji);
  };

  const playCue = (cue: AudioCue, stepIndex?: number): void => {
    sound.play(cue, stepIndex !== undefined ? { stepIndex } : undefined);
  };

  /* ------------------------------------------------------------------------ */
  /* Broadcast & Synced Timer Engine (Host + Remote Clients)                  */
  /* ------------------------------------------------------------------------ */

  const computeCurrentRemainingMs = (): number => {
    if (!room) return 0;
    if (room.phase !== "countdown" && room.phase !== "input" && room.phase !== "results") return 0;
    if (phaseTimerInterval !== null) {
      return Math.max(
        0,
        Math.round(timerAnchorRemainingMs - (performance.now() - timerAnchorPerfMs)),
      );
    }
    return Math.max(0, room.roundRemainingMs);
  };

  const cancelPendingHostStorageSave = (): void => {
    if (hostStorageDebounceTimer !== null) {
      window.clearTimeout(hostStorageDebounceTimer);
      hostStorageDebounceTimer = null;
    }
    pendingHostStorageSave = false;
  };

  const persistHostSessionNow = (): void => {
    cancelPendingHostStorageSave();
    if (disposed || !room || role !== "host" || isSoloSession) return;
    roomEngineLoader.get()?.saveHostSession({
      roomCode: room.code,
      relayHostToken: hostTransport?.relayHostToken ?? "",
      relayPlayerSenders: hostTransport?.relayPlayerSenders,
      playerReconnectTokens: hostTransport?.playerReconnectTokens,
      hostNickname,
      localPlayerId,
      isSolo: false,
      room,
      savedAt: room.updatedAt,
    });
  };

  const scheduleHostStorageSave = (): void => {
    if (disposed || !room || role !== "host" || isSoloSession) return;
    pendingHostStorageSave = true;
    if (hostStorageDebounceTimer !== null) {
      window.clearTimeout(hostStorageDebounceTimer);
    }
    hostStorageDebounceTimer = window.setTimeout(() => {
      hostStorageDebounceTimer = null;
      if (!pendingHostStorageSave) return;
      persistHostSessionNow();
    }, HOST_STORAGE_DEBOUNCE_MS);
  };

  const flushPendingHostStorageSave = (): void => {
    if (!pendingHostStorageSave) return;
    persistHostSessionNow();
  };

  const clearHostSessionAndCancel = (): void => {
    cancelPendingHostStorageSave();
    clearHostSession();
  };

  let hostBatchDepth = 0;
  let hostBatchPendingImmediateStorage = false;
  let hostBatchPendingScheduledStorage = false;
  let hostBatchPendingViewPatch = false;

  const resetHostBatchPending = (): void => {
    hostBatchPendingImmediateStorage = false;
    hostBatchPendingScheduledStorage = false;
    hostBatchPendingViewPatch = false;
  };

  const broadcastHostRoom = (options?: { immediateStorage?: boolean }): void => {
    if (!room || role !== "host") return;
    room.roundRemainingMs = computeCurrentRemainingMs();
    room.version += 1;
    room.updatedAt = Date.now();
    if (isSoloSession) return;
    const roomEngine = roomEngineLoader.get();
    if (roomEngine) {
      hostTransport?.broadcast(room, roomEngine.sanitizeRoomForPeer);
    }
    if (hostBatchDepth > 0) {
      if (options?.immediateStorage) {
        hostBatchPendingImmediateStorage = true;
      } else {
        hostBatchPendingScheduledStorage = true;
      }
      return;
    }
    if (options?.immediateStorage) {
      persistHostSessionNow();
    } else {
      scheduleHostStorageSave();
    }
  };

  const startSyncedPhaseTimer = (
    phase: "countdown" | "input" | "results",
    remainingMs: number,
    totalMs: number,
    expectedToken: number,
  ): void => {
    stopPhaseTimer();
    timerAnchorPerfMs = performance.now();
    timerAnchorRemainingMs = Math.max(0, remainingMs);
    timerTotalDurationMs = Math.max(1000, totalMs);
    lastTickWholeSec = Math.ceil(timerAnchorRemainingMs / 1000);

    const tick = (): void => {
      if (disposed || !room) {
        stopPhaseTimer();
        return;
      }
      if (room.phase !== phase || ((phase === "input" || phase === "results") && room.isPaused)) {
        stopPhaseTimer();
        return;
      }

      const elapsed = performance.now() - timerAnchorPerfMs;
      const leftMs = Math.max(0, timerAnchorRemainingMs - elapsed);
      const wholeSec = Math.ceil(leftMs / 1000);

      if (phase === "countdown") {
        mountedView?.countdown?.updateSeconds(Math.max(1, wholeSec));
        if (wholeSec < lastTickWholeSec && wholeSec >= 1) {
          playCue("countdown_tick");
        }
        lastTickWholeSec = wholeSec;
        if (leftMs <= 0) {
          stopPhaseTimer();
          if (role === "host") {
            beginInputPhase(expectedToken);
          }
        }
      } else if (phase === "input") {
        mountedView?.input?.updateTimer(leftMs, timerTotalDurationMs);
        if (wholeSec < lastTickWholeSec && wholeSec <= 5 && wholeSec >= 1) {
          playCue("timer_urgent");
        }
        lastTickWholeSec = wholeSec;
        if (leftMs <= 0) {
          stopPhaseTimer();
          if (role === "host") {
            void finalizeRound();
          }
        }
      } else {
        if (role === "host" && !canAutoAdvanceFromResults(room)) {
          stopResultsAutoAdvance();
          return;
        }
        mountedView?.results?.updateAutoAdvanceTimer(leftMs, timerTotalDurationMs);
        lastTickWholeSec = wholeSec;
        if (leftMs <= 0) {
          stopPhaseTimer();
          if (
            role === "host" &&
            room.roundToken === expectedToken &&
            room.phase === "results" &&
            canAutoAdvanceFromResults(room)
          ) {
            advanceFromResults();
          }
        }
      }
    };

    // Initial paint
    if (phase === "countdown") {
      mountedView?.countdown?.updateSeconds(Math.max(1, lastTickWholeSec));
      playCue("countdown_tick");
    } else if (phase === "input") {
      mountedView?.input?.updateTimer(timerAnchorRemainingMs, timerTotalDurationMs);
    } else {
      mountedView?.results?.updateAutoAdvanceTimer(timerAnchorRemainingMs, timerTotalDurationMs);
    }

    phaseTimerInterval = window.setInterval(tick, 100);
  };

  /* ------------------------------------------------------------------------ */
  /* Host Round State Machine (Mutex + Token Guarded)                         */
  /* ------------------------------------------------------------------------ */

  const countActivePlayers = (targetRoom: RoomState): number =>
    Object.values(targetRoom.players).filter((p) => p.connected || p.isBot).length;

  const startRound = (targetRound?: number): void => {
    if (!room || role !== "host") return;

    const constraintsMod = constraintsLoader.get();
    if (!constraintsMod) {
      void constraintsLoader.load().then(() => {
        if (!disposed && room && role === "host") {
          startRound(targetRound);
        }
      });
      return;
    }

    if (countActivePlayers(room) < 2) {
      showToast(t("app.minPlayersToStart"));
      return;
    }

    if (!activeDailyChallenge && room.settings.constraintMode === "custom") {
      const roomCountry = resolveGameCountry(room.settings.country);
      const activeCustomPool = constraintsMod.normalizeCustomConstraintPool(
        room.settings.customConstraintPool,
        roomCountry,
      );
      if (activeCustomPool.length === 0) {
        showToast(t("app.customRuleRequired"));
        return;
      }
    }

    clearBotTimeouts();
    clearPendingBotGuesses();
    stopPhaseTimer();

    if (typeof targetRound === "number") {
      room.round = targetRound;
    }

    // Snapshot ranks before this round for leaderboard arrows (skip Round 1 where all players start tied at 0)
    scoringLoader.prefetch();
    databaseLoader.prefetch();
    previousRanks = room.round <= 1 ? new Map() : buildRankMap(room);

    // Admit any mid-round joiners cleanly for the upcoming round and clear lobby readiness
    for (const p of Object.values(room.players)) {
      p.joinedMidRound = false;
      p.ready = false;
    }

    room.roundToken += 1;
    room.isFinalizingRound = false;
    room.scoringError = null;
    room.isPaused = false;
    resultsAutoAdvancePauseReason = null;
    roundExtensionsUsed = 0;
    pendingFlushBotsOnRetry = false;
    const token = room.roundToken;

    const roomCountry = room.settings.country ?? DEFAULT_COUNTRY_CODE;
    const nextConstraint = activeDailyChallenge
      ? (activeDailyChallenge.constraints[room.round - 1] ??
        constraintsMod.selectNextConstraint(room, room.round, Math.random, roomCountry))
      : constraintsMod.selectNextConstraint(room, room.round, Math.random, roomCountry);
    room.constraint = nextConstraint;
    room.roundConstraints = {
      ...(room.roundConstraints ?? {}),
      [room.round]: nextConstraint,
    };
    if (nextConstraint !== "none" && !room.usedConstraints.includes(nextConstraint)) {
      room.usedConstraints = [...room.usedConstraints, nextConstraint];
    }

    room.submissions[room.round] = {};
    room.submittedPlayerIds = [];

    const countdownMs = Math.max(1, room.settings.countdownSec) * 1000;
    room.phase = "countdown";
    room.phaseStartedAt = Date.now();
    room.roundRemainingMs = countdownMs;
    room.roundTotalDurationMs = countdownMs;
    room.roundEndsAt = room.phaseStartedAt + countdownMs;

    broadcastHostRoom({ immediateStorage: true });
    syncScreenView();
    startSyncedPhaseTimer("countdown", countdownMs, countdownMs, token);
    const preloadCountry = resolveGameCountry(room.settings.country);
    void ensureHostDb(preloadCountry).catch((err) => {
      reportDiagnostic("ui.db_preload", err, {
        failureStage: "preload",
        country: preloadCountry,
        errorKind: classifyErrorKind(err),
      });
    });
  };

  const scheduleBotEntry = (entry: ScheduledBotSubmission): void => {
    entry.scheduledAtPerfMs = performance.now();
    entry.handle = window.setTimeout(
      () => {
        entry.handle = null;
        scheduledBotSubmissions = scheduledBotSubmissions.filter((item) => item !== entry);
        if (
          disposed ||
          !room ||
          role !== "host" ||
          room.code !== entry.roomCode ||
          room.phase !== "input" ||
          room.isPaused ||
          room.round !== entry.targetRound ||
          room.roundToken !== entry.expectedToken ||
          room.isFinalizingRound
        ) {
          return;
        }
        recordHostSubmission(entry.botId, entry.targetRound, entry.guess);
      },
      Math.max(0, entry.remainingDelayMs),
    );
  };

  const enqueueBotSubmission = (
    botId: string,
    guess: string,
    targetRound: number,
    expectedToken: number,
    roomCode: string,
    remainingDelayMs: number,
  ): void => {
    const entry: ScheduledBotSubmission = {
      botId,
      guess,
      targetRound,
      expectedToken,
      roomCode,
      remainingDelayMs,
      scheduledAtPerfMs: performance.now(),
      handle: null,
    };
    scheduledBotSubmissions.push(entry);
    if (room && !room.isPaused) {
      scheduleBotEntry(entry);
    }
  };

  const resumeBotTimeouts = (): void => {
    if (!room || role !== "host" || room.phase !== "input" || room.isPaused) return;
    const remainingEntries: ScheduledBotSubmission[] = [];
    for (const entry of scheduledBotSubmissions) {
      if (
        entry.roomCode !== room.code ||
        entry.targetRound !== room.round ||
        entry.expectedToken !== room.roundToken ||
        !room.players[entry.botId] ||
        room.submissions[entry.targetRound]?.[entry.botId]
      ) {
        continue;
      }
      remainingEntries.push(entry);
    }
    scheduledBotSubmissions = remainingEntries;
    for (const entry of scheduledBotSubmissions) {
      if (entry.handle === null) {
        scheduleBotEntry(entry);
      }
    }
  };

  const areAllActiveHumansSubmitted = (targetRoom: RoomState): boolean => {
    const activeHumans = Object.values(targetRoom.players).filter(
      (p) => !p.isBot && !p.joinedMidRound && p.connected,
    );
    if (activeHumans.length === 0) return false;
    const subs = targetRoom.submissions[targetRoom.round] ?? {};
    return activeHumans.every((p) => getOwnRecordValue(subs, p.id) !== undefined);
  };

  const scheduleBotSubmissions = (expectedToken: number, overrideDurationSec?: number): void => {
    clearBotTimeouts();
    clearPendingBotGuesses();
    if (!room || role !== "host") return;

    const roomCode = room.code;
    const targetRound = room.round;
    pendingBotGuessesRound = targetRound;
    pendingBotGuessesToken = expectedToken;
    botsFastForwarding = false;

    const existingRoundSubs = room.submissions[targetRound] ?? {};
    const bots = Object.values(room.players).filter(
      (p) => p.isBot && !p.joinedMidRound && !getOwnRecordValue(existingRoundSubs, p.id),
    );
    if (bots.length === 0) return;
    const effectiveDurationSec = overrideDurationSec ?? room.settings.roundDurationSec;

    const scheduleWithDb = (
      activeDb: NameDatabase,
      botsMod: typeof import("@/engine/bots"),
    ): void => {
      if (
        disposed ||
        !room ||
        role !== "host" ||
        room.code !== roomCode ||
        room.phase !== "input" ||
        room.round !== targetRound ||
        room.roundToken !== expectedToken ||
        room.isFinalizingRound
      ) {
        return;
      }

      const normalizer = getActiveNormalizer(activeDb);
      const currentRoundSubs = room.submissions[targetRound] ?? {};
      const alreadyPicked = new Set<string>(
        Object.values(currentRoundSubs).map((s) => normalizer.toDedupeKey(s.normalizedName)),
      );
      bots.forEach((bot, idx) => {
        if (!room || getOwnRecordValue(currentRoundSubs, bot.id)) return;
        const guess = botsMod.pickBotGuess(
          room.constraint,
          bot.botDifficulty ?? room.settings.botDifficulty,
          activeDb,
          alreadyPicked,
          undefined,
          normalizer.country,
        );
        alreadyPicked.add(normalizer.toDedupeKey(guess));
        pendingBotGuesses.set(bot.id, guess);

        const delayMs = botsMod.computeBotDelayMs(effectiveDurationSec, idx, bots.length);
        enqueueBotSubmission(bot.id, guess, targetRound, expectedToken, roomCode, delayMs);
      });

      if (room && !room.isPaused && areAllActiveHumansSubmitted(room)) {
        fastForwardPendingBots();
      }
    };

    const activeCountry = resolveGameCountry(room.settings.country);
    const syncDb = getSyncDb(activeCountry);
    const syncBots = botsLoader.get();
    if (syncDb && syncBots) {
      scheduleWithDb(syncDb, syncBots);
      return;
    }

    void Promise.all([ensureHostDb(activeCountry), botsLoader.load()])
      .then(([loadedDb, botsMod]) => {
        scheduleWithDb(loadedDb, botsMod);
      })
      .catch((err) => {
        reportDiagnostic("ui.db_preload", err, {
          failureStage: "country_preload",
          country: resolveGameCountry(room?.settings.country),
          errorKind: classifyErrorKind(err),
        });
        if (!disposed && room && role === "host" && room.code === roomCode) {
          showToast(getNamesDbLoadErrToast());
        }
      });
  };

  const fastForwardPendingBots = (): void => {
    if (
      disposed ||
      !room ||
      role !== "host" ||
      room.phase !== "input" ||
      room.isPaused ||
      room.isFinalizingRound ||
      botsFastForwarding
    ) {
      return;
    }
    if (room.round !== pendingBotGuessesRound || room.roundToken !== pendingBotGuessesToken) {
      return;
    }
    if (!areAllActiveHumansSubmitted(room)) return;

    const roomCode = room.code;
    const targetRound = room.round;
    const expectedToken = room.roundToken;
    const roundSubs = room.submissions[targetRound] ?? {};
    const pendingBots = Object.values(room.players).filter(
      (p) =>
        p.isBot &&
        !p.joinedMidRound &&
        !getOwnRecordValue(roundSubs, p.id) &&
        pendingBotGuesses.has(p.id),
    );
    if (pendingBots.length === 0) return;

    botsFastForwarding = true;
    clearBotTimeouts();

    const stepMs =
      pendingBots.length > 1 ? Math.min(90, Math.floor(260 / (pendingBots.length - 1))) : 0;

    pendingBots.forEach((bot, idx) => {
      const guess = pendingBotGuesses.get(bot.id);
      if (!guess) return;
      const delayMs = 80 + idx * stepMs;
      enqueueBotSubmission(bot.id, guess, targetRound, expectedToken, roomCode, delayMs);
    });
  };

  const flushPendingBotGuesses = (
    activeDb?: NameDatabase | null,
    allowDuringFinalizing = false,
  ): void => {
    if (!room || role !== "host") return;
    if (!allowDuringFinalizing && (room.phase !== "input" || room.isFinalizingRound)) return;
    const botsMod = botsLoader.get();
    if (!botsMod) return;
    const resolvedDb = activeDb ?? getSyncDb(resolveGameCountry(room.settings.country));
    botsMod.flushPendingBotGuessesForRoom(
      room,
      pendingBotGuesses,
      room.round === pendingBotGuessesRound && room.roundToken === pendingBotGuessesToken,
      resolvedDb,
      getActiveNormalizer(resolvedDb),
    );
  };

  const beginInputPhase = (expectedToken: number): void => {
    if (!room || role !== "host") return;
    if (room.phase !== "countdown" || room.roundToken !== expectedToken) return;

    const durationMs = room.settings.roundDurationSec * 1000;
    room.phase = "input";
    room.isPaused = false;
    roundExtensionsUsed = 0;
    room.phaseStartedAt = Date.now();
    room.roundRemainingMs = durationMs;
    room.roundTotalDurationMs = durationMs;
    room.roundEndsAt = room.phaseStartedAt + durationMs;

    playCue("round_start");
    broadcastHostRoom({ immediateStorage: true });
    syncScreenView();
    mountedView?.input?.focusInput();

    startSyncedPhaseTimer("input", durationMs, durationMs, expectedToken);
    scheduleBotSubmissions(expectedToken);
  };

  const pauseRound = (): void => {
    if (!room || role !== "host") return;
    if (room.phase !== "input" || room.isFinalizingRound || room.isPaused) return;

    const remainingMs = computeCurrentRemainingMs();
    stopPhaseTimer();
    pauseBotTimeouts();

    room.isPaused = true;
    room.roundRemainingMs = remainingMs;
    room.roundEndsAt = null;

    broadcastHostRoom();
    mountedView?.input?.patchRoom(room);
    mountedView?.input?.updateTimer(
      room.roundRemainingMs,
      room.roundTotalDurationMs || room.settings.roundDurationSec * 1000,
    );
    announcePolite(t("input.roundPausedSr"));
  };

  const resumeRound = (): void => {
    if (!room || role !== "host") return;
    if (room.phase !== "input" || room.isFinalizingRound || !room.isPaused) return;

    const remainingMs = Math.max(0, room.roundRemainingMs);
    const totalMs = Math.max(
      1000,
      room.roundTotalDurationMs || room.settings.roundDurationSec * 1000,
    );

    room.isPaused = false;
    room.roundEndsAt = Date.now() + remainingMs;

    if (roomEngineLoader.get()?.areAllActiveSubmitted(room) || remainingMs <= 0) {
      void finalizeRound();
      return;
    }

    startSyncedPhaseTimer("input", remainingMs, totalMs, room.roundToken);
    if (areAllActiveHumansSubmitted(room) && !botsFastForwarding) {
      fastForwardPendingBots();
    } else {
      resumeBotTimeouts();
    }
    broadcastHostRoom();
    mountedView?.input?.patchRoom(room);
    mountedView?.input?.updateTimer(remainingMs, totalMs);
    mountedView?.input?.focusInput();
    announcePolite(t("input.roundResumedSr"));
  };

  const togglePauseRound = (): void => {
    if (!room || role !== "host") return;
    if (room.isPaused) {
      resumeRound();
    } else {
      pauseRound();
    }
  };

  const applyExtendedPhaseTimer = (
    phase: "input" | "results",
    nextRemainingMs: number,
    nextTotalMs: number,
  ): void => {
    if (!room) return;
    room.roundRemainingMs = nextRemainingMs;
    room.roundTotalDurationMs = nextTotalMs;

    if (!room.isPaused) {
      room.roundEndsAt = Date.now() + nextRemainingMs;
      if (phaseTimerInterval !== null) {
        timerAnchorPerfMs = performance.now();
        timerAnchorRemainingMs = nextRemainingMs;
        timerTotalDurationMs = Math.max(1000, nextTotalMs);
        lastTickWholeSec = Math.ceil(nextRemainingMs / 1000);
      } else {
        startSyncedPhaseTimer(phase, nextRemainingMs, nextTotalMs, room.roundToken);
      }
    } else {
      room.roundEndsAt = null;
      timerTotalDurationMs = Math.max(1000, nextTotalMs);
    }
  };

  const getEffectiveResultsAutoAdvanceSec = (settings: GameSettings): number =>
    resolveResultsAutoAdvanceSec(settings, {
      soloMode: isSoloSession,
      dailyChallenge: Boolean(activeDailyChallenge),
    });

  const syncResultsAutoAdvanceView = (remainingMs: number, totalMs: number): void => {
    if (!room) return;
    broadcastHostRoom();
    mountedView?.results?.patch(room);
    mountedView?.results?.updateAutoAdvanceTimer(remainingMs, totalMs);
  };

  const extendRoundTimer = (): void => {
    if (!room || role !== "host") return;
    if (room.phase !== "input" || room.isFinalizingRound) return;
    if (roundExtensionsUsed >= MAX_ROUND_EXTENSIONS) return;

    roundExtensionsUsed += 1;
    const currentRemainingMs = computeCurrentRemainingMs();
    const nextRemainingMs = currentRemainingMs + ROUND_EXTENSION_MS;
    const baseTotalMs =
      room.roundTotalDurationMs > 0
        ? room.roundTotalDurationMs
        : room.settings.roundDurationSec * 1000;
    const nextTotalMs = baseTotalMs + ROUND_EXTENSION_MS;

    applyExtendedPhaseTimer("input", nextRemainingMs, nextTotalMs);

    broadcastHostRoom();
    mountedView?.input?.patchRoom(room);
    mountedView?.input?.updateTimer(nextRemainingMs, nextTotalMs);
  };

  const canAutoAdvanceFromResults = (targetRoom: RoomState): boolean => {
    if (isSoloSession || activeDailyChallenge) return false;
    if (targetRoom.phase !== "results" || targetRoom.scoringError) return false;
    const autoAdvanceSec = getEffectiveResultsAutoAdvanceSec(targetRoom.settings);
    if (autoAdvanceSec <= 0) return false;
    const isFinalRound = targetRoom.round >= targetRoom.settings.roundsCount;
    return isFinalRound || countActivePlayers(targetRoom) >= 2;
  };

  const stopResultsAutoAdvance = (): void => {
    stopPhaseTimer();
    resultsAutoAdvancePauseReason = null;
    if (!room || role !== "host") return;
    room.isPaused = false;
    room.roundRemainingMs = 0;
    room.roundTotalDurationMs = 0;
    room.roundEndsAt = null;
    syncResultsAutoAdvanceView(0, 0);
  };

  const startResultsAutoAdvanceIfEligible = (): void => {
    if (!room || role !== "host") return;
    if (!canAutoAdvanceFromResults(room)) return;
    if (resultsAutoAdvanceStartedToken === room.roundToken) return;

    const autoAdvanceSec = getEffectiveResultsAutoAdvanceSec(room.settings);
    const durationMs = autoAdvanceSec * 1000;
    if (durationMs <= 0) return;

    resultsAutoAdvanceStartedToken = room.roundToken;
    resultsAutoAdvancePauseReason = null;
    room.isPaused = false;
    room.roundRemainingMs = durationMs;
    room.roundTotalDurationMs = durationMs;
    room.roundEndsAt = Date.now() + durationMs;

    startSyncedPhaseTimer("results", durationMs, durationMs, room.roundToken);
    syncResultsAutoAdvanceView(durationMs, durationMs);
  };

  const pauseResultsAutoAdvance = (reason?: ResultsAutoAdvancePauseReason): void => {
    if (!room || role !== "host" || room.phase !== "results" || room.isPaused) return;
    if (!canAutoAdvanceFromResults(room)) return;
    if (room.roundTotalDurationMs <= 0 && phaseTimerInterval === null) return;

    const remainingMs = computeCurrentRemainingMs();
    stopPhaseTimer();

    room.isPaused = true;
    room.roundRemainingMs = remainingMs;
    room.roundEndsAt = null;
    resultsAutoAdvancePauseReason = reason ?? null;

    syncResultsAutoAdvanceView(remainingMs, room.roundTotalDurationMs);
    const remainingSec = Math.max(0, Math.ceil(remainingMs / 1000));
    announcePolite(
      reason === "insights"
        ? t("results.srPausedInsights")
        : reason === "kick"
          ? t("results.srPausedKick")
          : t("results.srPausedManual", { sec: remainingSec }),
    );
  };

  const clearResultsAutoAdvanceKickPauseReason = (): void => {
    if (resultsAutoAdvancePauseReason !== "kick") return;
    resultsAutoAdvancePauseReason = null;
    if (room && role === "host" && room.phase === "results") {
      mountedView?.results?.patch(room);
    }
  };

  const resumeResultsAutoAdvance = (): void => {
    if (!room || role !== "host" || room.phase !== "results" || !room.isPaused) return;
    if (!canAutoAdvanceFromResults(room)) return;

    const remainingMs = Math.max(0, room.roundRemainingMs);
    const autoAdvanceSec = getEffectiveResultsAutoAdvanceSec(room.settings);
    const totalMs = Math.max(1000, room.roundTotalDurationMs || autoAdvanceSec * 1000);

    room.isPaused = false;
    resultsAutoAdvancePauseReason = null;

    if (remainingMs <= 0) {
      advanceFromResults();
      return;
    }

    room.roundEndsAt = Date.now() + remainingMs;
    startSyncedPhaseTimer("results", remainingMs, totalMs, room.roundToken);
    syncResultsAutoAdvanceView(remainingMs, totalMs);
    const remainingSec = Math.max(0, Math.ceil(remainingMs / 1000));
    announcePolite(t("results.srResumed", { sec: remainingSec }));
  };

  const togglePauseResultsAutoAdvance = (): void => {
    if (!room || role !== "host" || room.phase !== "results") return;
    if (room.isPaused) {
      resumeResultsAutoAdvance();
    } else {
      pauseResultsAutoAdvance();
    }
  };

  const extendResultsAutoAdvance = (): void => {
    if (!room || role !== "host" || room.phase !== "results") return;
    if (!canAutoAdvanceFromResults(room)) return;
    if (room.roundTotalDurationMs <= 0 && phaseTimerInterval === null) return;

    const currentRemainingMs = computeCurrentRemainingMs();
    const nextRemainingMs = currentRemainingMs + RESULTS_AUTO_ADVANCE_EXTENSION_MS;
    const autoAdvanceSec = getEffectiveResultsAutoAdvanceSec(room.settings);
    const baseTotalMs =
      room.roundTotalDurationMs > 0 ? room.roundTotalDurationMs : autoAdvanceSec * 1000;
    const nextTotalMs = baseTotalMs + RESULTS_AUTO_ADVANCE_EXTENSION_MS;

    applyExtendedPhaseTimer("results", nextRemainingMs, nextTotalMs);
    syncResultsAutoAdvanceView(nextRemainingMs, nextTotalMs);
    const remainingSec = Math.max(0, Math.ceil(nextRemainingMs / 1000));
    announcePolite(t("results.srExtended10s", { sec: remainingSec }));
  };

  const maybeAdvanceInputRound = (): void => {
    if (!room) return;
    if (roomEngineLoader.get()?.areAllActiveSubmitted(room)) {
      void finalizeRound();
    } else if (areAllActiveHumansSubmitted(room)) {
      fastForwardPendingBots();
    }
  };

  const stopResultsAutoAdvanceIfIneligible = (targetRoom: RoomState): boolean => {
    if (
      !canAutoAdvanceFromResults(targetRoom) &&
      (phaseTimerInterval !== null || targetRoom.roundTotalDurationMs > 0 || targetRoom.isPaused)
    ) {
      stopResultsAutoAdvance();
      return true;
    }
    return false;
  };

  const syncHostAfterPlayerDeparture = (): void => {
    if (room && room.phase === "results" && stopResultsAutoAdvanceIfIneligible(room)) {
      return;
    }
    broadcastHostRoom();
    patchActiveRoomView();
    if (room && room.phase === "input" && !room.isPaused) {
      maybeAdvanceInputRound();
    }
  };

  const recordHostSubmission = (playerId: string, targetRound: number, rawGuess: string): void => {
    if (!room || role !== "host") return;
    if (
      room.phase !== "input" ||
      room.isFinalizingRound ||
      room.isPaused ||
      room.round !== targetRound ||
      computeCurrentRemainingMs() <= 0
    ) {
      return;
    }

    const player = getOwnRecordValue(room.players, playerId);
    if (!player || player.joinedMidRound) return;

    const roundSubs = room.submissions[targetRound] ?? {};

    const trimmed = String(rawGuess || "")
      .trim()
      .slice(0, 60);
    if (!trimmed) return;

    const normalizer = getActiveNormalizer();
    roundSubs[playerId] = {
      playerId,
      rawName: trimmed,
      normalizedName: normalizer.normalize(trimmed),
      submittedAt: Date.now(),
    };
    room.submissions[targetRound] = roundSubs;
    if (!room.submittedPlayerIds.includes(playerId)) {
      room.submittedPlayerIds = [...room.submittedPlayerIds, playerId];
    }
    pendingBotGuesses.delete(playerId);

    if (playerId === localPlayerId) {
      playCue("submit");
    }

    broadcastHostRoom();
    patchInputRoomView();

    maybeAdvanceInputRound();
  };

  const transitionRoomToResultsPhase = (targetRoom: RoomState): void => {
    targetRoom.isFinalizingRound = false;
    targetRoom.isPaused = false;
    targetRoom.roundRemainingMs = 0;
    targetRoom.roundTotalDurationMs = 0;
    targetRoom.roundEndsAt = null;
    resultsAutoAdvancePauseReason = null;
    targetRoom.phase = "results";
    broadcastHostRoom({ immediateStorage: true });
    syncScreenView();
  };

  const finalizeRound = async (options?: {
    flushPendingBots?: boolean;
    allowRetry?: boolean;
  }): Promise<void> => {
    if (!room || role !== "host") return;
    if (room.isFinalizingRound) return;
    const canRetryFinalizing =
      room.phase === "finalizing" && (Boolean(room.scoringError) || Boolean(options?.allowRetry));
    if (room.phase !== "input" && !canRetryFinalizing) return;

    const shouldFlushBots = Boolean(options?.flushPendingBots) || pendingFlushBotsOnRetry;
    pendingFlushBotsOnRetry = shouldFlushBots;

    // Immediate mutex lock & phase transition BEFORE any await (fixes #6 P0-4!)
    room.isFinalizingRound = true;
    room.scoringError = null;
    room.isPaused = false;
    room.phase = "finalizing";
    room.roundRemainingMs = 0;
    room.roundEndsAt = null;
    roundExtensionsUsed = 0;
    const token = room.roundToken;
    const targetRound = room.round;
    const roomCode = room.code;
    const isStaleFinalizingRound = (): boolean =>
      disposed ||
      !room ||
      role !== "host" ||
      room.code !== roomCode ||
      room.roundToken !== token ||
      room.round !== targetRound;

    clearBotTimeouts();
    clearPendingBotGuesses();
    stopPhaseTimer();
    broadcastHostRoom({ immediateStorage: true });
    patchInputRoomView();

    const activePlayers = Object.values(room.players).filter((p) => !p.joinedMidRound);

    let results: RoundResult[] = [];
    let scoringModForApply: typeof import("@/engine/scoring") | null = null;
    let failureStage: ScoringErrorKind = "db_load_failed";
    try {
      const activeDb = await ensureHostDb(resolveGameCountry(room.settings.country));
      if (isStaleFinalizingRound()) {
        return;
      }
      failureStage = "scoring_failed";
      const scoringMod = await scoringLoader.load();
      scoringModForApply = scoringMod;
      if (isStaleFinalizingRound()) {
        return;
      }
      if (shouldFlushBots) {
        flushPendingBotGuesses(activeDb, true);
      }
      const submissions = room.submissions[targetRound] ?? {};
      const roundMultiplier = resolveRoundMultiplier(
        { round: targetRound, settings: room.settings },
        { dailyChallenge: Boolean(activeDailyChallenge) },
      );
      results = await scoringMod.scoreRound(
        activePlayers,
        submissions,
        room.constraint,
        activeDb,
        getActiveCountry(activeDb),
        { multiplier: roundMultiplier },
      );
    } catch (err) {
      reportDiagnostic("ui.round_scoring", err, {
        level: "error",
        failureStage,
        country: resolveGameCountry(room.settings.country),
        phase: "room:finalizing",
        errorKind: classifyErrorKind(err),
      });
      if (isStaleFinalizingRound()) {
        return;
      }
      // Hold in `finalizing` with preserved submissions and broadcast synced error state for recovery
      room.phase = "finalizing";
      room.isFinalizingRound = false;
      room.scoringError = {
        kind: failureStage,
        message:
          failureStage === "db_load_failed"
            ? connectivity.isOffline()
              ? t("se.dbOffline")
              : t("se.db")
            : t("se.calc"),
        occurredAt: Date.now(),
      };
      broadcastHostRoom({ immediateStorage: true });
      mountedView?.input?.patchRoom(room);
      return;
    }

    // Post-await guard: ensure host did not exit, reset, or start another round mid-await
    if (isStaleFinalizingRound()) {
      return;
    }

    pendingFlushBotsOnRetry = false;
    room.scoringError = null;
    scoringModForApply?.applyRoundResultsToRoom(room, targetRound, results);
    transitionRoomToResultsPhase(room);
  };

  const retryFinalizeRound = (): void => {
    if (!room || role !== "host") return;
    if (room.phase !== "finalizing" || room.isFinalizingRound || !room.scoringError) return;
    void finalizeRound({ allowRetry: true, flushPendingBots: pendingFlushBotsOnRetry });
  };

  const skipFailedRound = (): void => {
    if (!room || role !== "host") return;
    if (room.phase !== "finalizing" || room.isFinalizingRound || !room.scoringError) return;

    const targetRound = room.round;
    pendingFlushBotsOnRetry = false;
    room.scoringError = null;
    const existingSkipped = room.skippedRounds ?? [];
    if (!existingSkipped.includes(targetRound)) {
      room.skippedRounds = [...existingSkipped, targetRound];
    }
    const scoringForSkip = scoringLoader.get();
    if (scoringForSkip) {
      scoringForSkip.applyRoundResultsToRoom(room, targetRound, []);
    } else {
      room.roundResults[targetRound] = [];
    }
    transitionRoomToResultsPhase(room);
  };

  const advanceFromResults = (): void => {
    if (!room || role !== "host" || room.phase !== "results") return;
    stopPhaseTimer();
    room.isPaused = false;
    room.roundEndsAt = null;
    room.roundRemainingMs = 0;
    room.roundTotalDurationMs = 0;
    resultsAutoAdvancePauseReason = null;
    if (room.round >= room.settings.roundsCount) {
      const activeCountry = room.settings.country ?? DEFAULT_COUNTRY_CODE;
      const scoringMod = scoringLoader.get();
      const targetRoom = room;
      const resolveLocalPodiumStanding = (playerId: string) => {
        const soloPlayer = getOwnRecordValue(targetRoom.players, playerId);
        if (!soloPlayer || !scoringMod) return null;
        const standings = scoringMod.rankLeaderboard(
          Object.values(targetRoom.players),
          undefined,
          targetRoom.settings.country,
        );
        const soloEntry = standings.find((entry) => entry.player.id === playerId);
        return { soloPlayer, soloEntry, scoringMod };
      };
      if (activeDailyChallenge && localPlayerId) {
        const standing = resolveLocalPodiumStanding(localPlayerId);
        if (standing) {
          const { soloPlayer, soloEntry, scoringMod: activeScoring } = standing;
          const rounds = activeScoring.extractDailyRoundOutcomes(
            room,
            localPlayerId,
            DAILY_ROUNDS_COUNT,
          );
          const recorded = activeScoring.recordDailyChallengeResult(
            {
              dateKey: activeDailyChallenge.dateKey,
              puzzleNumber: activeDailyChallenge.puzzleNumber,
              score: soloPlayer.score,
              rank: soloEntry?.rank ?? 1,
              rounds,
            },
            undefined,
            activeCountry,
          );
          const todayDateKey = getDailyDateKey(undefined, activeCountry);
          const isArchive = activeDailyChallenge.dateKey !== todayDateKey;
          lastDailyPodiumInfo = {
            dateKey: activeDailyChallenge.dateKey,
            puzzleNumber: activeDailyChallenge.puzzleNumber,
            score: recorded.result.score,
            streak: isArchive ? 0 : getEffectiveDailyStreak(recorded.state, todayDateKey),
            bestStreak: recorded.state.bestStreak,
            rounds: recorded.result.rounds,
            challenger: activeDailyChallenge.challenger ?? null,
            isArchive,
          };
        }
      } else if (isSoloSession && localPlayerId) {
        const standing = resolveLocalPodiumStanding(localPlayerId);
        if (standing) {
          const { soloPlayer, soloEntry, scoringMod: activeScoring } = standing;
          const matchRarest = activeScoring.findPlayerRarestValidName(room, localPlayerId);
          lastSoloMatchRarest = matchRarest;
          lastSoloPodiumRecord = activeScoring.recordSoloGameResult(
            {
              won: soloEntry?.rank === 1,
              score: soloPlayer.score,
              rarestName: matchRarest,
            },
            undefined,
            activeCountry,
          );
        }
      }
      room.phase = "podium";
      room.roundRemainingMs = 0;
      broadcastHostRoom({ immediateStorage: true });
      syncScreenView();
      return;
    }
    startRound(room.round + 1);
  };

  const restartSameRoom = (): void => {
    if (!room || role !== "host") return;
    clearBotTimeouts();
    clearPendingBotGuesses();
    stopPhaseTimer();
    resultsAutoAdvanceStartedToken = -1;
    resultsRevealCompletedToken = -1;
    resultsAutoAdvancePauseReason = null;
    activeDailyChallenge = null;
    clearPodiumRecords();

    room.roundToken += 1;
    room.isFinalizingRound = false;
    room.scoringError = null;
    room.skippedRounds = [];
    room.isPaused = false;
    roundExtensionsUsed = 0;
    pendingFlushBotsOnRetry = false;
    room.phase = "lobby";
    room.round = 1;
    room.constraint = "none";
    room.usedConstraints = [];
    room.roundConstraints = {};
    room.submissions = {};
    room.submittedPlayerIds = [];
    room.roundResults = {};
    room.rarestOverall = null;
    room.mostCommonOverall = null;
    room.mostConsistentPlayer = null;
    room.totalDuplicateCollisions = 0;
    room.roundRemainingMs = 0;
    room.roundTotalDurationMs = room.settings.roundDurationSec * 1000;
    room.roundEndsAt = null;
    room.phaseStartedAt = null;
    previousRanks = new Map();

    for (const [id, p] of Object.entries(room.players)) {
      if (!p.isHost && !p.isBot && !p.connected) {
        delete room.players[id];
        continue;
      }
      p.score = 0;
      p.streak = 0;
      p.validRounds = 0;
      p.firstPlaceCount = 0;
      p.bestRarityCount = null;
      p.joinedMidRound = false;
      p.ready = false;
    }

    if (room.spectators) {
      for (const [id, spec] of Object.entries(room.spectators)) {
        if (!spec.connected) {
          delete room.spectators[id];
        }
      }
    }

    broadcastHostRoom({ immediateStorage: true });
    syncScreenView();
    showToast(isSoloSession ? t("app.readyNewGameSolo") : t("app.readyNewGameParty"));
  };

  /* ------------------------------------------------------------------------ */
  /* Host Room Setup, Host-Plays, Bots, Kick, Custom DB                       */
  /* ------------------------------------------------------------------------ */

  const hostPlayerIdFor = (code: string): string => `host_${code}`;

  const ensureHostPlayer = (targetRoom: RoomState, enabled: boolean, rawNick: string): void => {
    const hId = hostPlayerIdFor(targetRoom.code);
    targetRoom.settings.hostPlays = enabled;

    if (enabled) {
      const existing = getOwnRecordValue(targetRoom.players, hId);
      const desired = rawNick.trim().slice(0, 18) || getDefaultHostNickname();
      hostNickname = desired;
      const roomEngine = roomEngineLoader.get();
      const safeNick = roomEngine
        ? roomEngine.disambiguateNickname(desired, targetRoom.players, hId, getActiveUiLocale())
        : desired;
      targetRoom.players[hId] = existing
        ? {
            ...existing,
            nickname: safeNick,
            avatarEmoji: existing.avatarEmoji ?? preferredAvatar.emoji,
            avatarColor: existing.avatarColor ?? preferredAvatar.color,
            connected: true,
            isHost: true,
          }
        : {
            id: hId,
            nickname: safeNick,
            score: 0,
            isBot: false,
            isHost: true,
            avatarEmoji: preferredAvatar.emoji,
            avatarColor: preferredAvatar.color,
            connected: true,
            joinedMidRound: false,
            streak: 0,
            validRounds: 0,
            firstPlaceCount: 0,
            bestRarityCount: null,
          };
      localPlayerId = hId;
    } else {
      delete targetRoom.players[hId];
      localPlayerId = null;
    }
  };

  const addBotsToRoom = (count: number): void => {
    if (!room || role !== "host") return;
    const applyAddBots = (botsMod: typeof import("@/engine/bots")): void => {
      if (!room || role !== "host") return;
      let added = 0;
      let hitRoomCap = false;
      for (let i = 0; i < count; i += 1) {
        const botCount = Object.values(room.players).filter((p) => p.isBot).length;
        if (botCount >= 6) break;
        if (Object.keys(room.players).length >= MAX_PLAYERS_PER_ROOM) {
          hitRoomCap = true;
          break;
        }
        const bot = botsMod.createBotPlayer(
          room.players,
          room.settings.botDifficulty,
          false,
          room.settings.country,
          getActiveUiLocale(),
        );
        if (!bot) break;
        room.players[bot.id] = bot;
        added += 1;
      }
      if (added > 0) {
        playCue("join");
        broadcastHostRoom();
        mountedView?.lobby?.patch(room, getEffectiveRoomPeerStatus());
      } else if (hitRoomCap) {
        showToast(t("app.roomFullMax", { max: MAX_PLAYERS_PER_ROOM }));
      } else {
        showToast(isSoloSession ? t("app.maxBotsSolo") : t("app.maxBotsParty"));
      }
    };
    const syncBots = botsLoader.get();
    if (syncBots) {
      applyAddBots(syncBots);
      return;
    }
    const targetRoomCode = room.code;
    void botsLoader
      .load()
      .then((botsMod) => {
        if (disposed || !room || role !== "host" || room.code !== targetRoomCode) return;
        applyAddBots(botsMod);
      })
      .catch((err) => {
        reportDiagnostic("ui.bots_load", err, {
          failureStage: "bots_load",
          errorKind: classifyErrorKind(err),
        });
        if (disposed || !room || role !== "host" || room.code !== targetRoomCode) return;
        showToast(t("app.botsLoadErr"));
      });
  };

  const unblockPlayerFromRoom = (playerId: string): boolean => {
    if (!room || role !== "host") return false;
    pruneKickBlocklist();
    const entry = blockedPlayers.get(playerId);
    const hadId = blockedPlayerIds.delete(playerId);
    blockedPlayers.delete(playerId);
    if (entry?.normalizedNickname) {
      const stillBlockedByOther = Array.from(blockedPlayers.values()).some(
        (other) => other.normalizedNickname === entry.normalizedNickname,
      );
      if (!stillBlockedByOther) {
        blockedNicknames.delete(entry.normalizedNickname);
      }
    }
    if (!entry && !hadId) {
      dismissActiveKickUnblockToast(playerId);
      syncBlockedPlayersChrome();
      return false;
    }
    dismissActiveKickUnblockToast(playerId);
    syncBlockedPlayersChrome();
    const label = entry?.nickname ?? t("app.defaultKickedLabel");
    showToast(t("app.playerUnblocked", { name: label }));
    return true;
  };

  const unblockAllPlayersFromRoom = (): void => {
    if (!room || role !== "host") return;
    pruneKickBlocklist();
    const count = blockedPlayers.size;
    clearKickBlocklist();
    syncBlockedPlayersChrome();
    if (count > 0) {
      showToast(count === 1 ? t("app.singleBlockCleared") : t("app.allBlocksCleared", { count }));
    }
  };

  const toggleRoomLock = (): void => {
    if (!room || role !== "host" || isSoloSession) return;
    const nextLocked = !room.isLocked;
    room.isLocked = nextLocked;
    let clearedActiveBlocks = false;
    if (!nextLocked) {
      pruneKickBlocklist();
      clearedActiveBlocks =
        blockedPlayers.size > 0 || blockedPlayerIds.size > 0 || blockedNicknames.size > 0;
      clearKickBlocklist();
    }
    broadcastHostRoom({ immediateStorage: true });
    syncHeaderChrome();
    patchActiveRoomView();
    activeInviteModal?.updateLockState(nextLocked);
    showToast(
      nextLocked
        ? t("app.roomLockedToast")
        : clearedActiveBlocks
          ? t("app.roomUnlockedWithBlocks")
          : t("app.roomUnlockedToast"),
    );
  };

  const toggleAllowSpectators = (): void => {
    if (!room || role !== "host" || isSoloSession) return;
    const nextAllowed = room.settings.allowSpectators === false;
    room.settings = { ...room.settings, allowSpectators: nextAllowed };
    broadcastHostRoom({ immediateStorage: true });
    patchActiveRoomView();
    activeInviteModal?.updateSpectatorsAllowed(nextAllowed);
    showToast(nextAllowed ? t("app.spectatorsEnabled") : t("app.spectatorsDisabled"));
  };

  const kickPlayerFromRoom = (playerId: string): void => {
    if (!room || role !== "host") return;
    if (isSoloSession && room.phase !== "lobby") return;
    const target = getOwnRecordValue(room.players, playerId);
    if (!target || target.isHost) return;

    delete room.players[playerId];
    pendingBotGuesses.delete(playerId);
    const roundSubs = room.submissions[room.round];
    if (roundSubs) {
      delete roundSubs[playerId];
    }
    room.submittedPlayerIds = room.submittedPlayerIds.filter((id) => id !== playerId);

    if (!target.isBot) {
      blockKickedPlayer(target);
      hostTransport?.kickPeer(playerId, t("wk.host"), "HOST_KICKED");
    }

    if (room.phase === "results") {
      if (!stopResultsAutoAdvanceIfIneligible(room)) {
        broadcastHostRoom();
        if (resultsAutoAdvancePauseReason === "kick") {
          clearResultsAutoAdvanceKickPauseReason();
        } else {
          mountedView?.results?.patch(room);
        }
      }
    } else {
      broadcastHostRoom();
      if (room.phase === "lobby") {
        mountedView?.lobby?.patch(room, getEffectiveRoomPeerStatus(), getActiveBlockedPlayers());
      } else if (room.phase === "input") {
        mountedView?.input?.patchRoom(room);
        if (!room.isPaused) {
          maybeAdvanceInputRound();
        }
      } else if (room.phase === "podium") {
        mountedView?.podium?.patch(room);
      }
    }
    if (isSoloSession) {
      showToast(t("app.playerRemovedGame", { name: target.nickname }));
    } else if (target.isBot) {
      showToast(t("app.playerRemovedRoom", { name: target.nickname }));
    } else {
      syncBlockedPlayersChrome();
      showToast(t("app.playerRemovedBlocked", { name: target.nickname }), {
        persistAcrossNav: true,
        tag: getKickUnblockToastTag(target.id),
        action: {
          label: t("app.unblock"),
          ariaLabel: t("app.unblockAria", { name: target.nickname }),
          onClick: () => {
            unblockPlayerFromRoom(target.id);
          },
        },
      });
    }
  };

  const isRelayFailoverActive = (): boolean =>
    Boolean(role === "host" && !isSoloSession && hostTransport?.isRelayActive);

  const hasConnectedHumanGuests = (): boolean => {
    if (!room) return false;
    return Object.values(room.players).some((p) => !p.isHost && !p.isBot && p.connected);
  };

  const handleHostSuperseded = (): void => {
    if (disposed || role !== "host" || isSoloSession) return;
    clearHostSessionAndCancel();
    leaveToHome();
    showToast(t("app.hostSupersededToast"));
  };

  const handleManualHostTransfer = (targetPlayerId: string): void => {
    if (disposed || role !== "host" || isSoloSession || !room || !hostTransport?.transferHost) {
      return;
    }
    const target = getOwnRecordValue(room.players, targetPlayerId);
    if (!target || target.isHost || target.isBot || !target.connected) {
      return;
    }
    const roomCode = room.code;
    const wasPlaying = Boolean(room.settings.hostPlays);
    const rejoinNick = (hostNickname || preferredNickname || getDefaultHostNickname())
      .trim()
      .slice(0, 18);
    const rejoinAvatar: PlayerAvatar = { ...preferredAvatar };

    void hostTransport.transferHost(targetPlayerId).then((ok) => {
      if (disposed) return;
      if (!ok) {
        showToast(t("app.hostTransferFailed"));
        return;
      }
      clearHostSessionAndCancel();
      showToast(t("app.hostTransferStarted", { nickname: target.nickname }));
      teardownTransports();
      room = null;
      joinExistingRoom(roomCode, rejoinNick, rejoinAvatar, {
        asSpectator: !wasPlaying,
      });
    });
  };

  const handleHostPromotion = (promotion: HostPromotionPayload): void => {
    if (disposed || screen !== "room" || (role !== "player" && role !== "spectator")) {
      return;
    }
    const bridgeMod = hostTransportBridgeLoader.get();
    if (!bridgeMod) return;
    const hydrated = bridgeMod.hydratePromotedRoomState(promotion, room);
    if (!hydrated) return;

    clearJoinTimeout();
    clearSeatClaimTimeout();
    setReconnectOverlayVisible(false);

    if (clientTransport) {
      clientTransport.dispose();
      clientTransport = null;
    }
    clearPlayerSession();
    clearKickBlocklist();

    const promotedRoom = hydrated.room;
    role = "host";
    room = promotedRoom;
    localPlayerId = promotion.promotedPlayerId;
    hostNickname = hydrated.promotedNickname;
    isSoloSession = false;
    activeDailyChallenge = null;
    resetHostSessionTransientState();
    peerStatus = "connecting";
    previousRanks = buildRankMap(promotedRoom);

    void ensureHostDb(promotedRoom.settings.country).catch(() => {
      // benign-catch: best-effort dataset preload during automatic host failover
    });

    constraintsLoader.prefetch();
    scoringLoader.prefetch();
    hostStatusBannerLoader.prefetch();
    reactionsLoader.prefetch();

    startDeferredHostTransport((transport) => {
      transport.start(promotedRoom.code, promotion.hostToken, hydrated.relayPlayerSenders);
    });

    if (promotedRoom.phase === "finalizing") {
      promotedRoom.isFinalizingRound = false;
      promotedRoom.scoringError = null;
      promotedRoom.isPaused = false;
      promotedRoom.roundRemainingMs = 0;
      roundExtensionsUsed = 0;
      pendingFlushBotsOnRetry = false;
      syncHeaderChrome();
      syncScreenView();
      showToast(t("app.hostPromotedSelf"));
      void finalizeRound({ allowRetry: true });
      return;
    }

    if (promotedRoom.phase === "countdown") {
      const totalMs = Math.max(1, promotedRoom.settings.countdownSec) * 1000;
      const remainingMs = Math.min(totalMs, computeSyncedRemainingMs(promotedRoom));
      promotedRoom.isPaused = false;
      promotedRoom.roundRemainingMs = remainingMs;
      promotedRoom.roundTotalDurationMs = totalMs;
      promotedRoom.roundEndsAt = Date.now() + remainingMs;
      roundExtensionsUsed = 0;
      broadcastHostRoom({ immediateStorage: true });
      syncHeaderChrome();
      syncScreenView();
      showToast(t("app.hostPromotedSelf"));
      if (remainingMs <= 0) {
        beginInputPhase(promotedRoom.roundToken);
      } else {
        startSyncedPhaseTimer("countdown", remainingMs, totalMs, promotedRoom.roundToken);
      }
      return;
    }

    if (promotedRoom.phase === "input") {
      const baseDurationMs = promotedRoom.settings.roundDurationSec * 1000;
      const totalMs =
        promotedRoom.roundTotalDurationMs > 0 ? promotedRoom.roundTotalDurationMs : baseDurationMs;
      promotedRoom.roundTotalDurationMs = totalMs;
      roundExtensionsUsed = Math.max(
        0,
        Math.min(
          MAX_ROUND_EXTENSIONS,
          Math.round(Math.max(0, totalMs - baseDurationMs) / ROUND_EXTENSION_MS),
        ),
      );
      if (promotedRoom.isPaused) {
        const remainingMs = Math.max(0, Math.min(totalMs, promotedRoom.roundRemainingMs));
        promotedRoom.roundRemainingMs = remainingMs;
        promotedRoom.roundEndsAt = null;
        broadcastHostRoom({ immediateStorage: true });
        syncHeaderChrome();
        syncScreenView();
        mountedView?.input?.updateTimer(remainingMs, totalMs);
        showToast(t("app.hostPromotedSelf"));
        return;
      }
      const remainingMs = Math.max(0, Math.min(totalMs, computeSyncedRemainingMs(promotedRoom)));
      promotedRoom.roundRemainingMs = remainingMs;
      promotedRoom.roundEndsAt = Date.now() + remainingMs;
      broadcastHostRoom({ immediateStorage: true });
      syncHeaderChrome();
      syncScreenView();
      showToast(t("app.hostPromotedSelf"));
      if (remainingMs <= 0) {
        void finalizeRound({ allowRetry: true });
      } else {
        startSyncedPhaseTimer("input", remainingMs, totalMs, promotedRoom.roundToken);
      }
      return;
    }

    broadcastHostRoom({ immediateStorage: true });
    syncHeaderChrome();
    syncScreenView();
    showToast(t("app.hostPromotedSelf"));
  };

  const createAppHostTransportContext =
    (): import("./hostTransportBridge").AppHostTransportContext => ({
      isDisposed: () => disposed,
      getRoom: () => room,
      getRole: () => role,
      isSoloSession: () => isSoloSession,
      getHostBatchDepth: () => hostBatchDepth,
      setHostBatchDepth: (depth) => {
        hostBatchDepth = depth;
      },
      consumeHostBatchFlags: () => {
        const flags = {
          shouldPersistImmediately: hostBatchPendingImmediateStorage,
          shouldScheduleStorage: hostBatchPendingScheduledStorage,
          shouldPatchView: hostBatchPendingViewPatch,
        };
        resetHostBatchPending();
        return flags;
      },
      persistHostSessionNow,
      scheduleHostStorageSave,
      applyActiveRoomViewPatch,
      getPeerStatus: () => peerStatus,
      setPeerStatus: (status) => {
        peerStatus = status;
      },
      getHostHadConnectionDrop: () => hostHadConnectionDrop,
      setHostHadConnectionDrop: (dropped) => {
        hostHadConnectionDrop = dropped;
      },
      isHostAlertStatus,
      showToast,
      syncHeaderChrome,
      syncHostStatusBanner,
      patchLobbyView: (activeRoom) => {
        mountedView?.lobby?.patch(
          activeRoom,
          getEffectiveRoomPeerStatus(),
          undefined,
          isRelayFailoverActive(),
        );
      },
      hostPlayerIdFor,
      setLocalPlayerId: (id) => {
        localPlayerId = id;
      },
      broadcastHostRoom,
      patchActiveRoomView,
      localizeJoinRejectCode,
      isPlayerBlockedFromRoom,
      getDefaultSpectatorNickname,
      getActiveUiLocale,
      playCue,
      recordHostSubmission,
      dispatchHostReactionBurst,
      syncHostAfterPlayerDeparture,
      onHostSuperseded: () => {
        handleHostSuperseded();
      },
    });

  const startDeferredHostTransport = (startTransport: (transport: HostTransport) => void): void => {
    const transportGen = ++transportGeneration;
    const finishStart = (
      transportMod: typeof import("@/network/hostTransport"),
      bridgeMod: typeof import("./hostTransportBridge"),
      isAsync: boolean,
    ): void => {
      if (
        disposed ||
        transportGen !== transportGeneration ||
        screen !== "room" ||
        role !== "host" ||
        !room ||
        isSoloSession
      ) {
        return;
      }
      const transport = bridgeMod.createAppHostTransportWithBridge(
        transportMod.createHostTransport,
        createAppHostTransportContext(),
      );
      hostTransport = transport;
      startTransport(transport);
      if (isAsync) {
        broadcastHostRoom({ immediateStorage: true });
      }
    };

    const handleLoadError = (err: unknown): void => {
      reportDiagnostic("ui.transport_import", err, {
        level: "error",
        failureStage: "host_transport_import",
        transportMode: "host",
        errorKind: classifyErrorKind(err),
      });
      if (
        disposed ||
        transportGen !== transportGeneration ||
        screen !== "room" ||
        role !== "host"
      ) {
        return;
      }
      peerStatus = "offline";
      syncHostStatusBanner();
      if (room) {
        mountedView?.lobby?.patch(room, getEffectiveRoomPeerStatus());
      }
      showToast(t("app.transportLoadErr"));
    };

    const cachedTransport = hostTransportLoader.get();
    const cachedBridge = hostTransportBridgeLoader.get();
    if (cachedTransport && cachedBridge) {
      finishStart(cachedTransport, cachedBridge, false);
      return;
    }

    void Promise.all([hostTransportLoader.load(), hostTransportBridgeLoader.load()])
      .then(([transportMod, bridgeMod]) => {
        finishStart(transportMod, bridgeMod, true);
      })
      .catch(handleLoadError);
  };

  const notifyExistingScreenRecoveryError = (recoveryKey: string): boolean => {
    if (mountedView?.key !== recoveryKey || !mountedView.recovery) {
      return false;
    }
    mountedView.recovery.setBusy(false);
    mountedView.recovery.resetAnnouncement();
    mountedView.recovery.announceError();
    showToast(t("app.screenLoadErr"));
    return true;
  };

  const clearPodiumRecords = (): void => {
    lastDailyPodiumInfo = null;
    lastSoloPodiumRecord = null;
    lastSoloMatchRarest = null;
  };

  const buildRankMap = (targetRoom: RoomState): Map<string, number> => {
    const scoring = scoringLoader.get();
    if (!scoring) return new Map();
    return new Map(
      scoring
        .rankLeaderboard(Object.values(targetRoom.players), undefined, targetRoom.settings.country)
        .map((e) => [e.player.id, e.rank]),
    );
  };

  const resetHostSessionTransientState = (): void => {
    clearPodiumRecords();
    hostDisconnected = false;
    hostHadConnectionDrop = false;
    pendingPlayerSubmitRound = null;
    submittedSoundRound = -1;
  };

  const setHomeJoinError = (error: HomeErrorDescriptor, field: HomeJoinErrorField): string => {
    homeError = error;
    homeErrorField = field;
    homeCanSpectate = false;
    homeSpectatorCount = 0;
    const errorMessage = resolveHomeErrorMessage();
    mountedView?.home?.updateJoinStatus(false, errorMessage, homeErrorField);
    return errorMessage;
  };

  const relocalizeHostBots = (
    country: GameCountry,
    onAsyncApplied: () => void,
    failureStage: "country_relocalize" | "locale_relocalize",
  ): boolean => {
    if (!room) return false;
    const syncBots = botsLoader.get();
    if (syncBots) {
      room.players = syncBots.relocalizeBotsForCountry(room.players, country, getActiveUiLocale());
      return true;
    }
    if (Object.values(room.players).some((p) => p.isBot)) {
      const targetRoomCode = room.code;
      void botsLoader
        .load()
        .then((botsMod) => {
          if (disposed || !room || role !== "host" || room.code !== targetRoomCode) {
            return;
          }
          if (!Object.values(room.players).some((p) => p.isBot)) {
            return;
          }
          room.players = botsMod.relocalizeBotsForCountry(
            room.players,
            room.settings.country,
            getActiveUiLocale(),
          );
          if (failureStage === "locale_relocalize") {
            syncStoredPlayerNicknames(room);
          }
          broadcastHostRoom();
          onAsyncApplied();
        })
        .catch((err) => {
          reportDiagnostic("ui.bots_load", err, {
            failureStage,
            ...(failureStage === "country_relocalize" ? { country } : {}),
            errorKind: classifyErrorKind(err),
          });
          if (disposed || !room || role !== "host" || room.code !== targetRoomCode) {
            return;
          }
          showToast(t("app.botsLoadErr"));
        });
    }
    return false;
  };

  const patchCurrentPlayerSession = (
    patch: Partial<
      Pick<
        NonNullable<ReturnType<typeof loadPlayerSession>>,
        "avatarEmoji" | "avatarColor" | "nickname"
      >
    >,
  ): void => {
    if (!room) return;
    const currentSession = loadPlayerSession();
    if (currentSession && sanitizeRoomCode(currentSession.roomCode) === room.code) {
      savePlayerSession({
        ...currentSession,
        ...patch,
        savedAt: Date.now(),
      });
    }
  };

  const showSessionLoadRecovery = (recoveryKey: string, onRetry: () => void): void => {
    if (notifyExistingScreenRecoveryError(recoveryKey)) {
      return;
    }
    const hadPreviousView = mountedView !== null;
    const recoveryView = createScreenRecoveryCard({
      onRetry: () => {
        if (disposed) return;
        recoveryView.setBusy(true);
        onRetry();
      },
      onReturnHome: () => {
        sound.unlock();
        leaveToHome();
      },
      onReloadPage: () => {
        reloadPage();
      },
    });
    unmountCurrentView();
    screenMount.replaceChildren(recoveryView.element);
    mountedView = {
      key: recoveryKey,
      screen: "room",
      phase: "lobby",
      round: 0,
      recovery: recoveryView,
    };
    resetWindowScroll();
    focusMountedScreen(hadPreviousView);
    recoveryView.announceError();
    showToast(t("app.screenLoadErr"));
  };

  const blockOfflinePartyAction = (): boolean => {
    if (!connectivity.isOffline()) return false;
    sound.unlock();
    mountedView?.home?.setOffline(true);
    showToast(t("offP"));
    return true;
  };

  const createHostSession = (options: {
    soloMode: boolean;
    initialNickname?: string;
    dailyChallenge?: {
      dateKey: string;
      puzzleNumber: number;
      country?: GameCountry;
      challenger?: DailyChallengeDeepLink | null;
    };
    preserveFromSolo?: {
      settings: GameSettings;
      nickname: string;
    };
    initialCustomPreset?: RulePresetDeepLink | null;
  }): void => {
    if (!options.soloMode && blockOfflinePartyAction()) return;
    sound.unlock();
    teardownTransports();
    clearKickBlocklist();
    prefetchDeferredEnglishIfNeeded();

    const finishCreateHostSession = (
      roomEngineMod: typeof import("@/engine/room"),
      dailyEngineMod: typeof import("@/engine/daily") | null,
    ): void => {
      const code = roomEngineMod.generateRoomCode();
      const preserved = !options.soloMode ? options.preserveFromSolo : undefined;
      const presetToApply =
        options.initialCustomPreset ??
        (!options.soloMode &&
        !options.dailyChallenge &&
        !preserved &&
        pendingRulePreset &&
        pendingRulePreset.country === selectedHomeCountry
          ? pendingRulePreset
          : null);
      const sessionCountry: GameCountry = preserved
        ? resolveGameCountry(preserved.settings.country)
        : resolveGameCountry(
            options.dailyChallenge?.country ?? presetToApply?.country ?? selectedHomeCountry,
          );

      // Begin loading the active country's names dataset in parallel
      void ensureHostDb(sessionCountry).catch((err) => {
        reportDiagnostic("ui.db_preload", err, {
          failureStage: "session_start",
          country: sessionCountry,
          errorKind: classifyErrorKind(err),
        });
        if (!disposed && screen === "room" && role === "host") {
          showToast(getNamesDbLoadErrToast());
        }
      });

      const savedHostSettings =
        !options.dailyChallenge && !preserved ? loadHostSettings(sessionCountry) : null;

      if (presetToApply) {
        activeLobbyPresetName = presetToApply.name ?? "";
        pendingRulePreset = null;
        pendingRulePresetSaved = false;
        clearUrlPresetParams();
      } else {
        activeLobbyPresetName = "";
      }

      const initialSettings: Partial<GameSettings> = options.dailyChallenge
        ? {
            country: sessionCountry,
            hostPlays: true,
            roundsCount: DAILY_ROUNDS_COUNT,
            roundDurationSec: 30,
            constraintMode: "classic",
            botDifficulty: "medium",
            finalRoundMultiplier: false,
          }
        : preserved
          ? {
              ...preserved.settings,
              country: sessionCountry,
              customConstraintPool: preserved.settings.customConstraintPool
                ? [...preserved.settings.customConstraintPool]
                : undefined,
              hostPlays: true,
            }
          : {
              ...savedHostSettings,
              country: sessionCountry,
              hostPlays: options.soloMode ? true : (savedHostSettings?.hostPlays ?? false),
              botDifficulty: savedHostSettings?.botDifficulty ?? "medium",
              ...(presetToApply
                ? {
                    constraintMode: "custom" as const,
                    customConstraintPool: [...presetToApply.ruleIds],
                    customConstraintId: presetToApply.ruleIds[0] ?? "none",
                  }
                : {}),
            };
      const newRoom = roomEngineMod.createRoomState(code, initialSettings);

      role = "host";
      room = newRoom;
      screen = "room";
      isSoloSession = options.soloMode;
      scoringLoader.prefetch();
      botsLoader.prefetch();
      if (!options.soloMode) {
        hostStatusBannerLoader.prefetch();
        reactionsLoader.prefetch();
      }
      const newRoomCountry = newRoom.settings.country ?? DEFAULT_COUNTRY_CODE;
      activeDailyChallenge =
        options.dailyChallenge && dailyEngineMod
          ? {
              dateKey: options.dailyChallenge.dateKey,
              puzzleNumber: options.dailyChallenge.puzzleNumber,
              constraints: dailyEngineMod.generateDailyConstraints(
                options.dailyChallenge.dateKey,
                newRoomCountry,
              ),
              challenger: options.dailyChallenge.challenger ?? null,
            }
          : null;
      resetHostSessionTransientState();
      peerStatus = options.soloMode ? "offline" : "connecting";
      previousRanks = new Map();

      if (options.soloMode) {
        const providedNick =
          typeof options.initialNickname === "string"
            ? options.initialNickname.trim().slice(0, 18)
            : "";
        const savedProfileNick = loadPlayerProfile().nickname;
        const effectiveSavedNick = providedNick || savedProfileNick || "";
        if (providedNick) {
          preferredNickname = providedNick;
          savePlayerProfile({ nickname: providedNick });
        }
        soloNicknameInputValue = effectiveSavedNick;
        const nick = effectiveSavedNick || t("app.defaultPlayerNick");
        ensureHostPlayer(newRoom, true, nick);
        const populateSoloBots = (botsMod: typeof import("@/engine/bots")): void => {
          for (let i = 0; i < 3; i += 1) {
            const bot = botsMod.createBotPlayer(
              newRoom.players,
              newRoom.settings.botDifficulty,
              false,
              newRoom.settings.country,
              getActiveUiLocale(),
            );
            if (bot) {
              newRoom.players[bot.id] = bot;
            }
          }
        };
        const syncBots = botsLoader.get();
        if (syncBots) {
          populateSoloBots(syncBots);
          if (activeDailyChallenge) {
            startRound();
          } else {
            syncScreenView();
          }
        } else {
          const targetRoomCode = newRoom.code;
          if (!activeDailyChallenge) {
            syncScreenView();
          }
          void botsLoader
            .load()
            .then((botsMod) => {
              if (disposed || !room || role !== "host" || room.code !== targetRoomCode) return;
              populateSoloBots(botsMod);
              if (activeDailyChallenge) {
                startRound();
              } else {
                mountedView?.lobby?.patch(room, getEffectiveRoomPeerStatus());
              }
            })
            .catch((err) => {
              reportDiagnostic("ui.bots_load", err, {
                failureStage: "solo_bots_load",
                errorKind: classifyErrorKind(err),
              });
              if (disposed || !room || role !== "host" || room.code !== targetRoomCode) return;
              if (activeDailyChallenge) {
                leaveToHome();
              }
              showToast(t("app.botsLoadErr"));
            });
        }
        return;
      }

      if (preserved) {
        const preservedNick = preserved.nickname.trim().slice(0, 18) || getDefaultHostNickname();
        ensureHostPlayer(newRoom, true, preservedNick);
      } else if (newRoom.settings.hostPlays) {
        const persistedHostNick = preferredNickname.trim().slice(0, 18) || getDefaultHostNickname();
        ensureHostPlayer(newRoom, true, persistedHostNick);
      } else {
        localPlayerId = null;
        hostNickname = getDefaultHostNickname();
      }

      lobbyScreenLoader.prefetch();
      startDeferredHostTransport((transport) => {
        transport.start(newRoom.code);
      });

      broadcastHostRoom({ immediateStorage: true });
      syncScreenView();
      if (preserved) {
        showToast(t("app.partyOpened"));
      }
    };

    const syncRoomEngine = roomEngineLoader.get();
    const syncConstraints = constraintsLoader.get();
    const syncDailyEngine = options.dailyChallenge ? dailyEngineLoader.get() : null;
    if (syncRoomEngine && syncConstraints && (!options.dailyChallenge || syncDailyEngine)) {
      finishCreateHostSession(syncRoomEngine, syncDailyEngine);
      return;
    }

    const sessionGen = ++hostSessionGeneration;
    scoringLoader.prefetch();
    botsLoader.prefetch();
    void Promise.all([
      roomEngineLoader.load(),
      constraintsLoader.load(),
      options.dailyChallenge ? dailyEngineLoader.load() : Promise.resolve(null),
    ]).then(
      ([roomEngineMod, _constraintsMod, dailyEngineMod]) => {
        if (disposed || sessionGen !== hostSessionGeneration) return;
        finishCreateHostSession(roomEngineMod, dailyEngineMod);
      },
      () => {
        if (disposed || sessionGen !== hostSessionGeneration) return;
        showSessionLoadRecovery("recovery:session:create", () => {
          createHostSession(options);
        });
      },
    );
  };

  const resumeHostSession = (saved: SavedHostSession): void => {
    if (blockOfflinePartyAction()) return;
    sound.unlock();
    teardownTransports();

    const finishResumeHostSession = (): void => {
      const roomEngine = roomEngineLoader.get();
      if (!roomEngine) return;
      const restoredRoom = roomEngine.cloneSavedHostRoomForResume(saved.room);
      // Begin loading the restored room's country dataset in parallel
      void ensureHostDb(restoredRoom.settings.country).catch((err) => {
        reportDiagnostic("ui.db_preload", err, {
          failureStage: "session_restore",
          country: restoredRoom.settings.country,
          errorKind: classifyErrorKind(err),
        });
        if (!disposed && screen === "room" && role === "host") {
          showToast(getNamesDbLoadErrToast());
        }
      });
      clearKickBlocklist();

      role = "host";
      room = restoredRoom;
      screen = "room";
      isSoloSession = false;
      activeDailyChallenge = null;
      resetHostSessionTransientState();
      peerStatus = "connecting";
      hostNickname = saved.hostNickname || getDefaultHostNickname();
      if (restoredRoom.settings.hostPlays) {
        const defaultHostId = hostPlayerIdFor(restoredRoom.code);
        if (saved.localPlayerId && getOwnRecordValue(restoredRoom.players, saved.localPlayerId)) {
          localPlayerId = saved.localPlayerId;
        } else if (getOwnRecordValue(restoredRoom.players, defaultHostId)) {
          localPlayerId = defaultHostId;
        } else {
          localPlayerId = saved.localPlayerId;
        }
      } else {
        localPlayerId = null;
      }

      scoringLoader.prefetch();
      hostStatusBannerLoader.prefetch();
      reactionsLoader.prefetch();
      previousRanks = buildRankMap(restoredRoom);

      startDeferredHostTransport((transport) => {
        transport.start(
          restoredRoom.code,
          saved.relayHostToken,
          saved.relayPlayerSenders,
          saved.playerReconnectTokens,
        );
      });

      if (restoredRoom.phase === "finalizing") {
        restoredRoom.isFinalizingRound = false;
        restoredRoom.scoringError = null;
        restoredRoom.isPaused = false;
        restoredRoom.roundRemainingMs = 0;
        roundExtensionsUsed = 0;
        pendingFlushBotsOnRetry = false;
        syncScreenView();
        void finalizeRound({ allowRetry: true });
        return;
      }

      if (restoredRoom.phase === "countdown") {
        const totalMs = Math.max(1, restoredRoom.settings.countdownSec) * 1000;
        const remainingMs = Math.min(totalMs, computeSyncedRemainingMs(restoredRoom));
        restoredRoom.isPaused = false;
        restoredRoom.roundRemainingMs = remainingMs;
        restoredRoom.roundTotalDurationMs = totalMs;
        restoredRoom.roundEndsAt = Date.now() + remainingMs;
        roundExtensionsUsed = 0;
        broadcastHostRoom({ immediateStorage: true });
        syncScreenView();
        if (remainingMs <= 0) {
          beginInputPhase(restoredRoom.roundToken);
        } else {
          startSyncedPhaseTimer("countdown", remainingMs, totalMs, restoredRoom.roundToken);
        }
        return;
      }

      if (restoredRoom.phase === "input") {
        const baseDurationMs = restoredRoom.settings.roundDurationSec * 1000;
        const totalMs =
          restoredRoom.roundTotalDurationMs > 0
            ? restoredRoom.roundTotalDurationMs
            : baseDurationMs;
        restoredRoom.roundTotalDurationMs = totalMs;
        roundExtensionsUsed = Math.max(
          0,
          Math.min(
            MAX_ROUND_EXTENSIONS,
            Math.round(Math.max(0, totalMs - baseDurationMs) / ROUND_EXTENSION_MS),
          ),
        );
        if (restoredRoom.isPaused) {
          const remainingMs = Math.max(0, Math.min(totalMs, restoredRoom.roundRemainingMs));
          restoredRoom.roundRemainingMs = remainingMs;
          restoredRoom.roundEndsAt = null;
          broadcastHostRoom({ immediateStorage: true });
          syncScreenView();
          mountedView?.input?.updateTimer(remainingMs, totalMs);
          const botWindowSec = Math.max(2, Math.ceil(remainingMs / 1000));
          scheduleBotSubmissions(restoredRoom.roundToken, botWindowSec);
          return;
        }
        const remainingMs = Math.min(totalMs, computeSyncedRemainingMs(restoredRoom));
        restoredRoom.roundRemainingMs = remainingMs;
        restoredRoom.roundEndsAt = Date.now() + remainingMs;
        broadcastHostRoom({ immediateStorage: true });
        syncScreenView();
        mountedView?.input?.focusInput();
        if (remainingMs <= 0) {
          void finalizeRound();
        } else {
          startSyncedPhaseTimer("input", remainingMs, totalMs, restoredRoom.roundToken);
          const botWindowSec = Math.min(
            Math.ceil(totalMs / 1000),
            Math.max(2, Math.ceil(remainingMs / 1000)),
          );
          scheduleBotSubmissions(restoredRoom.roundToken, botWindowSec);
        }
        return;
      }

      roundExtensionsUsed = 0;
      broadcastHostRoom({ immediateStorage: true });
      syncScreenView();
    };

    if (roomEngineLoader.get() && constraintsLoader.get()) {
      finishResumeHostSession();
      return;
    }

    const sessionGen = ++hostSessionGeneration;
    void Promise.all([roomEngineLoader.load(), constraintsLoader.load()]).then(
      () => {
        if (disposed || sessionGen !== hostSessionGeneration) return;
        finishResumeHostSession();
      },
      () => {
        if (disposed || sessionGen !== hostSessionGeneration) return;
        showSessionLoadRecovery("recovery:session:resume", () => {
          resumeHostSession(saved);
        });
      },
    );
  };

  /* ------------------------------------------------------------------------ */
  /* Client (Player) Joining & Sync                                           */
  /* ------------------------------------------------------------------------ */

  const isInvalidReconnectTokenReason = (
    ack: Pick<Extract<HostToClientMessage, { type: "JOIN_ACK" }>, "reasonCode" | "reason">,
  ): boolean => {
    if (ack.reasonCode !== undefined) {
      return ack.reasonCode === "INVALID_REJOIN";
    }
    const reason = ack.reason;
    if (!reason) return false;
    return (
      reason === INVALID_REJOIN_REASON ||
      reason === t("wj.INVALID_REJOIN") ||
      reason.includes("\u05D0\u05E1\u05D9\u05DE\u05D5\u05DF") ||
      reason.toLowerCase().includes("reconnect token") ||
      reason.includes(
        "\u05DC\u05E9\u05D7\u05D6\u05E8 \u05D0\u05EA \u05D4\u05D7\u05D9\u05D1\u05D5\u05E8 \u05D4\u05E7\u05D5\u05D3\u05DD",
      )
    );
  };

  const localizeJoinRejectCode = (code: JoinRejectReasonCode, canSpectate: boolean): string => {
    if (code === "ROOM_LOCKED") return t(canSpectate ? "wj.ROOM_LOCKED_SPEC" : "wj.ROOM_LOCKED");
    if (code === "ROOM_FULL") {
      return t(canSpectate ? "wj.ROOM_FULL_SPEC" : "wj.ROOM_FULL", { max: MAX_PLAYERS_PER_ROOM });
    }
    if (code === "SPECTATORS_FULL") {
      return t("wj.SPECTATORS_FULL", { max: MAX_SPECTATORS_PER_ROOM });
    }
    return t(`wj.${code}` as TranslationKey);
  };

  const localizeJoinRejectReason = (
    ack: Pick<
      Extract<HostToClientMessage, { type: "JOIN_ACK" }>,
      "reasonCode" | "reason" | "canSpectate"
    >,
  ): string => {
    if (ack.reasonCode && hasTranslationKey(`wj.${ack.reasonCode}`)) {
      return localizeJoinRejectCode(ack.reasonCode, Boolean(ack.canSpectate));
    }
    if (isInvalidReconnectTokenReason(ack)) {
      return t("wj.INVALID_REJOIN");
    }
    return ack.reason || t("we.JOIN_REJECTED");
  };

  const localizeKickReason = (reason?: string, reasonCode?: KickReasonCode): string => {
    if (reasonCode === "HOST_KICKED") return t("wk.host");
    return reason || t("wk.default");
  };

  const localizeWireError = (
    code: string,
    fallbackMessage: string,
    context: "home" | "room",
  ): string => {
    if (code === "UNSUPPORTED") return t("we.CLAIM_SEAT_REJECTED");
    const errKey = `we.${code}`;
    if (hasTranslationKey(errKey)) return t(errKey);
    if (hasTranslationKey(`wj.${code}`)) {
      return localizeJoinRejectCode(code as JoinRejectReasonCode, false);
    }
    return fallbackMessage || t(context === "home" ? "we.homeDef" : "we.roomDef");
  };

  const resolveHomeErrorMessage = (error: HomeErrorDescriptor | null = homeError): string => {
    if (!error) return "";
    switch (error.kind) {
      case "i18n":
        return t(error.key);
      case "joinReject":
        return localizeJoinRejectReason(error.ack);
      case "wireError":
        return localizeWireError(error.code, error.message, "home");
    }
  };

  const joinExistingRoom = (
    rawCode: string,
    rawNickname: string,
    chosenAvatar?: PlayerAvatar,
    options: { allowFreshFallback?: boolean; asSpectator?: boolean } = {},
  ): void => {
    if (connectivity.isOffline()) {
      sound.unlock();
      mountedView?.home?.setOffline(true);
      showToast(setHomeJoinError({ kind: "i18n", key: "offJ" }, null));
      return;
    }
    const allowFreshFallback = options.allowFreshFallback ?? true;
    const asSpectator = Boolean(options.asSpectator);
    sound.unlock();
    const code = sanitizeRoomCode(rawCode);
    const trimmedNickname = rawNickname.trim();
    const nickname =
      asSpectator && trimmedNickname.length < 2 ? getDefaultSpectatorNickname() : trimmedNickname;
    const validChosenAvatar: PlayerAvatar | null =
      chosenAvatar &&
      isValidAvatarEmoji(chosenAvatar.emoji) &&
      isValidAvatarColor(chosenAvatar.color)
        ? { emoji: chosenAvatar.emoji, color: chosenAvatar.color }
        : null;
    const hasExplicitAvatar = validChosenAvatar !== null;
    const activeAvatar: PlayerAvatar = validChosenAvatar ?? { ...preferredAvatar };
    if (hasExplicitAvatar) {
      preferredAvatar = { ...activeAvatar };
      savePlayerAvatar(preferredAvatar);
    }

    if (!isValidRoomCode(code)) {
      setHomeJoinError({ kind: "i18n", key: "app.invalidRoomCode" }, "room");
      return;
    }
    if (!asSpectator && (nickname.length < 2 || nickname.length > 18)) {
      setHomeJoinError({ kind: "i18n", key: "app.invalidNickname" }, "nick");
      return;
    }

    const persistableJoinNick =
      !asSpectator || trimmedNickname.length >= 2 ? trimmedNickname.slice(0, 18) : "";
    if (persistableJoinNick) {
      preferredNickname = persistableJoinNick;
      savePlayerProfile({ nickname: persistableJoinNick });
    }

    teardownTransports();
    isJoining = true;
    homeError = null;
    homeErrorField = null;
    homeCanSpectate = false;
    homeSpectatorCount = 0;
    mountedView?.home?.updateJoinStatus(true, "", null);

    const latestSession = loadPlayerSession();
    const savedSessionRoleMatches = asSpectator
      ? latestSession?.role === "spectator"
      : latestSession?.role !== "spectator";
    const isRejoin = Boolean(
      latestSession &&
        savedSessionRoleMatches &&
        sanitizeRoomCode(latestSession.roomCode) === code &&
        isValidReconnectToken(latestSession.reconnectToken),
    );
    const playerId = isRejoin && latestSession ? latestSession.playerId : generatePlayerId();
    const savedReconnectToken =
      isRejoin && latestSession ? latestSession.reconnectToken : undefined;
    localPlayerId = playerId;
    role = asSpectator ? "spectator" : "player";
    peerStatus = "connecting";

    clearJoinTimeout();
    joinTimeoutHandle = window.setTimeout(() => {
      if (isJoining && screen === "home") {
        isJoining = false;
        teardownTransports();
        homeError = { kind: "i18n", key: "app.joinFailedHelp" };
        homeErrorField = "form";
        mountedView?.home?.updateJoinStatus(false, resolveHomeErrorMessage(), homeErrorField);
      }
    }, JOIN_TIMEOUT_MS);

    const transportGen = ++transportGeneration;
    prefetchDeferredEnglishIfNeeded();
    lobbyScreenLoader.prefetch();
    roomEngineLoader.prefetch();

    const shouldSendAvatar =
      hasExplicitAvatar ||
      Boolean(loadPlayerAvatar()) ||
      Boolean(
        latestSession &&
          isValidAvatarEmoji(latestSession.avatarEmoji) &&
          isValidAvatarColor(latestSession.avatarColor),
      );

    const startClientWithModules = (
      mod: typeof import("@/network/clientTransport"),
      bridgeMod: typeof import("./hostTransportBridge"),
    ): void => {
      if (disposed || transportGen !== transportGeneration || !isJoining) {
        return;
      }
      clientTransport = bridgeMod.createAppClientTransportWithBridge(mod.createClientTransport, {
        code,
        nickname,
        isRejoin,
        allowFreshFallback,
        asSpectator,
        hasExplicitAvatar,
        activeAvatar,
        savedReconnectToken,
        isDisposed: () => disposed,
        getScreen: () => screen,
        setScreen: (next) => {
          screen = next;
        },
        getRoom: () => room,
        getRole: () => role,
        setRole: (next) => {
          role = next;
        },
        getPreferredAvatar: () => preferredAvatar,
        getClientTransport: () => clientTransport,
        setPeerStatus: (status) => {
          peerStatus = status;
        },
        setIsJoining: (joining) => {
          isJoining = joining;
        },
        setLocalPlayerId: (id) => {
          localPlayerId = id;
        },
        setReconnectOverlayVisible,
        syncReconnectOverlay,
        clearJoinTimeout,
        clearSeatClaimTimeout,
        patchLobbyView: (activeRoom) => {
          mountedView?.lobby?.patch(activeRoom, getEffectiveRoomPeerStatus());
        },
        resetLobbyClaimPending: () => {
          mountedView?.lobby?.resetClaimPending?.();
        },
        clearHomeResumeSession: () => {
          mountedView?.home?.clearResumeSession();
        },
        clearHomeDeepLink: () => {
          mountedView?.home?.clearDeepLink({ preserveRoomCode: true });
        },
        isInvalidReconnectTokenReason,
        teardownTransports,
        retryFreshJoin: () => {
          joinExistingRoom(code, nickname, hasExplicitAvatar ? activeAvatar : undefined, {
            allowFreshFallback: false,
            asSpectator,
          });
        },
        updateUrlRoomParam,
        clearDeepLinkState: () => {
          isDeepLinked = false;
          initialRoomCode = "";
        },
        setJoinRejectError: (ack) => {
          homeError = {
            kind: "joinReject",
            ack: {
              reasonCode: ack.reasonCode,
              reason: ack.reason,
              canSpectate: ack.canSpectate,
            },
          };
          homeErrorField = "form";
          homeCanSpectate = Boolean(ack.canSpectate);
          homeSpectatorCount =
            typeof ack.spectatorCount === "number" && ack.spectatorCount > 0
              ? ack.spectatorCount
              : 0;
          mountedView?.home?.updateJoinStatus(false, resolveHomeErrorMessage(), homeErrorField, {
            canSpectate: homeCanSpectate,
            spectatorCount: homeSpectatorCount,
          });
        },
        setWireErrorOnHome: (errCode, message) => {
          setHomeJoinError({ kind: "wireError", code: errCode, message }, "form");
        },
        syncHeaderChrome,
        showToast,
        applyIncomingRoomSync,
        syncScreenView,
        leaveToHome,
        localizeKickReason,
        isReactionPhase,
        pushReactionBurst,
        localizeWireError,
        onHostPromotion: (promotion) => {
          handleHostPromotion(promotion);
        },
      });

      if (asSpectator) {
        clientTransport.connect(
          code,
          playerId,
          nickname,
          isRejoin,
          savedReconnectToken,
          shouldSendAvatar ? activeAvatar : undefined,
          true,
        );
      } else if (shouldSendAvatar) {
        clientTransport.connect(
          code,
          playerId,
          nickname,
          isRejoin,
          savedReconnectToken,
          activeAvatar,
        );
      } else {
        clientTransport.connect(code, playerId, nickname, isRejoin, savedReconnectToken);
      }
    };

    const loadedClientTransport = clientTransportLoader.get();
    const loadedBridge = hostTransportBridgeLoader.get();
    if (
      loadedClientTransport &&
      loadedBridge &&
      (getLocale() !== "en" || isDeferredEnglishCatalogLoaded())
    ) {
      startClientWithModules(loadedClientTransport, loadedBridge);
    } else {
      void Promise.all([clientTransportLoader.load(), hostTransportBridgeLoader.load()])
        .then(([mod, bridgeMod]) => {
          startClientWithModules(mod, bridgeMod);
        })
        .catch((err) => {
          reportDiagnostic("ui.transport_import", err, {
            level: "error",
            failureStage: "client_transport_import",
            transportMode: "client",
            errorKind: classifyErrorKind(err),
          });
          if (disposed || transportGen !== transportGeneration) return;
          clearJoinTimeout();
          isJoining = false;
          showToast(setHomeJoinError({ kind: "i18n", key: "app.clientLoadErr" }, "form"));
        });
    }
  };

  const getInputTotalDurationMs = (target: RoomState): number =>
    target.roundTotalDurationMs > 0
      ? target.roundTotalDurationMs
      : target.settings.roundDurationSec * 1000;

  const computeSyncedRemainingMs = (incoming: RoomState, serverNow?: number): number => {
    if (incoming.isPaused) {
      return Math.max(0, incoming.roundRemainingMs);
    }
    if (typeof incoming.roundEndsAt === "number" && Number.isFinite(incoming.roundEndsAt)) {
      const now =
        typeof serverNow === "number" && Number.isFinite(serverNow) ? serverNow : Date.now();
      return Math.max(0, incoming.roundEndsAt - now);
    }
    return Math.max(0, incoming.roundRemainingMs);
  };

  const freezePausedInputTimer = (incoming: RoomState, totalMs: number): void => {
    stopPhaseTimer();
    const frozenRemainingMs = Math.min(totalMs, Math.max(0, incoming.roundRemainingMs));
    timerTotalDurationMs = Math.max(1000, totalMs);
    mountedView?.input?.updateTimer(frozenRemainingMs, totalMs);
  };

  const syncIncomingResultsTimer = (incoming: RoomState, serverNow?: number): void => {
    const autoAdvanceSec = resolveResultsAutoAdvanceSec(incoming.settings);
    const hasSyncedTimer =
      autoAdvanceSec > 0 &&
      (incoming.roundRemainingMs > 0 ||
        incoming.roundEndsAt !== null ||
        (incoming.isPaused && incoming.roundTotalDurationMs > 0));

    if (!hasSyncedTimer) {
      stopPhaseTimer();
      mountedView?.results?.updateAutoAdvanceTimer(0, 0);
      return;
    }

    const totalMs = Math.max(1000, incoming.roundTotalDurationMs || autoAdvanceSec * 1000);
    if (incoming.isPaused) {
      stopPhaseTimer();
      const frozenRemainingMs = Math.min(totalMs, Math.max(0, incoming.roundRemainingMs));
      timerTotalDurationMs = totalMs;
      mountedView?.results?.updateAutoAdvanceTimer(frozenRemainingMs, totalMs);
      return;
    }

    const syncedRemainingMs = Math.min(totalMs, computeSyncedRemainingMs(incoming, serverNow));
    if (phaseTimerInterval === null) {
      startSyncedPhaseTimer("results", syncedRemainingMs, totalMs, incoming.roundToken);
    } else {
      const currentLocalRemainingMs = computeCurrentRemainingMs();
      if (
        totalMs !== timerTotalDurationMs ||
        Math.abs(syncedRemainingMs - currentLocalRemainingMs) > 1500
      ) {
        timerAnchorPerfMs = performance.now();
        timerAnchorRemainingMs = syncedRemainingMs;
        timerTotalDurationMs = totalMs;
        lastTickWholeSec = Math.ceil(syncedRemainingMs / 1000);
        mountedView?.results?.updateAutoAdvanceTimer(syncedRemainingMs, timerTotalDurationMs);
      }
    }
  };

  const didCoreMatchRulesChange = (prev: GameSettings, next: GameSettings): boolean => {
    if (resolveGameCountry(prev.country) !== resolveGameCountry(next.country)) return true;
    if (prev.constraintMode !== next.constraintMode) return true;
    if (prev.roundsCount !== next.roundsCount) return true;
    if (prev.roundDurationSec !== next.roundDurationSec) return true;
    const prevPoolKey = prev.customConstraintPool
      ? [...new Set(prev.customConstraintPool)].sort().join(",")
      : "";
    const nextPoolKey = next.customConstraintPool
      ? [...new Set(next.customConstraintPool)].sort().join(",")
      : "";
    if (prevPoolKey !== nextPoolKey) return true;
    if (
      (prev.constraintMode === "custom" || next.constraintMode === "custom") &&
      prev.customConstraintId !== next.customConstraintId
    ) {
      return true;
    }
    return false;
  };

  const applyIncomingRoomSync = (incoming: RoomState, serverNow?: number): void => {
    if (room && room.code === incoming.code) {
      // Reject out-of-order stale versions for the same room
      if (incoming.version < room.version) {
        return;
      }
      // Drop duplicate equal-version snapshots once mounted on the same phase, round & role
      if (
        incoming.version === room.version &&
        incoming.updatedAt === room.updatedAt &&
        room.phase === incoming.phase &&
        room.round === incoming.round &&
        mountedView?.screen === "room" &&
        mountedView.key.includes(`:${role}:`)
      ) {
        return;
      }
    }

    const prevRoom = room;
    const prevPhase = prevRoom?.phase ?? null;
    const prevRound = prevRoom?.round ?? 0;

    if (prevRoom && prevRoom.code === incoming.code && role !== "host") {
      const prevHostPlayer = Object.values(prevRoom.players).find((p) => p.isHost);
      const nextHostPlayer = Object.values(incoming.players).find((p) => p.isHost);
      if (
        prevHostPlayer &&
        nextHostPlayer &&
        prevHostPlayer.id !== nextHostPlayer.id &&
        nextHostPlayer.id !== localPlayerId
      ) {
        showToast(t("app.hostChangedToast", { nickname: nextHostPlayer.nickname }));
      }
    }

    const shouldNotifyGuestRulesReset =
      role === "player" &&
      Boolean(localPlayerId) &&
      prevRoom !== null &&
      prevRoom.code === incoming.code &&
      prevRoom.phase === "lobby" &&
      incoming.phase === "lobby" &&
      getOwnRecordValue(prevRoom.players, localPlayerId ?? "")?.ready === true &&
      getOwnRecordValue(incoming.players, localPlayerId ?? "")?.ready !== true &&
      didCoreMatchRulesChange(prevRoom.settings, incoming.settings);

    scoringLoader.prefetch();
    reactionsLoader.prefetch();
    if (room && prevPhase !== "results" && incoming.phase === "results") {
      previousRanks = incoming.round <= 1 ? new Map() : buildRankMap(room);
    }

    room = incoming;
    screen = "room";

    let promotedInSync = false;
    if (role === "spectator" && localPlayerId) {
      const promotedSelf = getOwnRecordValue(incoming.players, localPlayerId);
      const stillSpectator = Boolean(getOwnRecordValue(incoming.spectators, localPlayerId));
      if (promotedSelf && !stillSpectator) {
        clearSeatClaimTimeout();
        role = "player";
        promotedInSync = true;
        const currentSession = loadPlayerSession();
        savePlayerSession({
          playerId: localPlayerId,
          roomCode: incoming.code,
          nickname: promotedSelf.nickname,
          role: "player",
          avatarEmoji:
            promotedSelf.avatarEmoji ?? currentSession?.avatarEmoji ?? preferredAvatar.emoji,
          avatarColor:
            promotedSelf.avatarColor ?? currentSession?.avatarColor ?? preferredAvatar.color,
          reconnectToken:
            currentSession &&
            sanitizeRoomCode(currentSession.roomCode) === incoming.code &&
            currentSession.playerId === localPlayerId
              ? currentSession.reconnectToken
              : undefined,
          savedAt: Date.now(),
        });
        syncHeaderChrome();
        showToast(t("app.seatClaimed"));
      }
    }

    if (role === "player" && localPlayerId && !promotedInSync) {
      if (shouldNotifyGuestRulesReset) {
        showToast(t("app.rulesChangedReadyResetGuest"));
      }
      const syncedSelf = getOwnRecordValue(incoming.players, localPlayerId);
      if (syncedSelf?.nickname) {
        const currentSession = loadPlayerSession();
        if (
          currentSession &&
          sanitizeRoomCode(currentSession.roomCode) === incoming.code &&
          currentSession.playerId === localPlayerId &&
          (currentSession.nickname !== syncedSelf.nickname || currentSession.role !== "player")
        ) {
          savePlayerSession({
            ...currentSession,
            nickname: syncedSelf.nickname,
            role: "player",
            savedAt: Date.now(),
          });
        }
      }
    }

    if (
      role === "player" &&
      localPlayerId &&
      pendingPlayerSubmitRound === incoming.round &&
      (incoming.submittedPlayerIds.includes(localPlayerId) ||
        Boolean(getOwnRecordValue(incoming.submissions[incoming.round], localPlayerId)))
    ) {
      pendingPlayerSubmitRound = null;
      if (submittedSoundRound !== incoming.round) {
        submittedSoundRound = incoming.round;
        playCue("submit");
      }
    }

    if (
      role === "spectator" &&
      (incoming.phase !== "lobby" ||
        Boolean(incoming.isLocked) ||
        Object.keys(incoming.players).length >= MAX_PLAYERS_PER_ROOM)
    ) {
      clearSeatClaimTimeout();
    }

    const phaseChanged = prevPhase !== incoming.phase || prevRound !== incoming.round;
    const roleViewMismatch = Boolean(
      mountedView?.screen === "room" && !mountedView.key.includes(`:${role}:`),
    );

    if (
      phaseChanged ||
      promotedInSync ||
      roleViewMismatch ||
      !mountedView ||
      mountedView.screen !== "room"
    ) {
      syncScreenView();

      if (
        role === "spectator" &&
        prevPhase === "podium" &&
        incoming.phase === "lobby" &&
        !incoming.isLocked &&
        Object.keys(incoming.players).length < MAX_PLAYERS_PER_ROOM
      ) {
        showToast(t("app.newGameSeatsAvailable"));
      }

      if (incoming.phase === "countdown") {
        const totalMs = Math.max(1, incoming.settings.countdownSec) * 1000;
        const remainingMs = Math.min(totalMs, computeSyncedRemainingMs(incoming, serverNow));
        startSyncedPhaseTimer("countdown", remainingMs, totalMs, incoming.roundToken);
      } else if (incoming.phase === "input") {
        const totalMs = getInputTotalDurationMs(incoming);
        if (incoming.isPaused) {
          freezePausedInputTimer(incoming, totalMs);
        } else {
          playCue("round_start");
          const remainingMs = Math.min(totalMs, computeSyncedRemainingMs(incoming, serverNow));
          startSyncedPhaseTimer("input", remainingMs, totalMs, incoming.roundToken);
          mountedView?.input?.focusInput();
        }
      } else if (incoming.phase === "results") {
        syncIncomingResultsTimer(incoming, serverNow);
      } else {
        stopPhaseTimer();
      }
    } else {
      // Same screen & phase -> patch ONLY dynamic sub-regions (ZERO input focus loss!)
      patchActiveRoomView();
      if (incoming.phase === "countdown") {
        const totalMs = Math.max(1, incoming.settings.countdownSec) * 1000;
        const syncedRemainingMs = Math.min(totalMs, computeSyncedRemainingMs(incoming, serverNow));

        if (phaseTimerInterval === null) {
          startSyncedPhaseTimer("countdown", syncedRemainingMs, totalMs, incoming.roundToken);
        } else {
          const currentLocalRemainingMs = computeCurrentRemainingMs();
          if (Math.abs(syncedRemainingMs - currentLocalRemainingMs) > 1500) {
            timerAnchorPerfMs = performance.now();
            timerAnchorRemainingMs = syncedRemainingMs;
          }
        }
      } else if (incoming.phase === "input") {
        const totalMs = getInputTotalDurationMs(incoming);
        if (incoming.isPaused) {
          freezePausedInputTimer(incoming, totalMs);
        } else {
          const syncedRemainingMs = Math.min(
            totalMs,
            computeSyncedRemainingMs(incoming, serverNow),
          );

          if (phaseTimerInterval === null) {
            startSyncedPhaseTimer("input", syncedRemainingMs, totalMs, incoming.roundToken);
          } else {
            const currentLocalRemainingMs = computeCurrentRemainingMs();
            const normalizedTotalMs = Math.max(1000, totalMs);
            if (
              normalizedTotalMs !== timerTotalDurationMs ||
              Math.abs(syncedRemainingMs - currentLocalRemainingMs) > 1500
            ) {
              timerAnchorPerfMs = performance.now();
              timerAnchorRemainingMs = syncedRemainingMs;
              timerTotalDurationMs = normalizedTotalMs;
              lastTickWholeSec = Math.ceil(syncedRemainingMs / 1000);
              mountedView?.input?.updateTimer(syncedRemainingMs, timerTotalDurationMs);
            }
          }
        }
      } else if (incoming.phase === "results") {
        syncIncomingResultsTimer(incoming, serverNow);
      }
    }
  };

  /* ------------------------------------------------------------------------ */
  /* Teardown & Navigation                                                    */
  /* ------------------------------------------------------------------------ */

  const teardownTransports = (): void => {
    transportGeneration += 1;
    hostSessionGeneration += 1;
    clearBotTimeouts();
    clearPendingBotGuesses();
    stopPhaseTimer();
    clearJoinTimeout();
    clearSeatClaimTimeout();
    cancelPendingHostStorageSave();
    resetHostBatchPending();
    setReconnectOverlayVisible(false);

    if (hostTransport) {
      hostTransport.dispose();
      hostTransport = null;
    }
    if (clientTransport) {
      clientTransport.dispose();
      clientTransport = null;
    }
  };

  const leaveToHome = (): void => {
    modalGeneration += 1;
    if (activeModal) {
      activeModal.close();
      activeModal = null;
    }
    activeInviteModal = null;
    activeBlockedPlayersModal = null;
    reopenActiveModalForLocale = null;
    clearKickBlocklist();
    if ((role === "player" || role === "spectator") && clientTransport) {
      clientTransport.leave();
    }
    teardownTransports();
    room = null;
    roundExtensionsUsed = 0;
    resultsRevealCompletedToken = -1;
    screen = "home";
    hasRoomHistoryGuard = false;
    isSoloSession = false;
    activeDailyChallenge = null;
    clearPodiumRecords();
    peerStatus = "idle";
    hostHadConnectionDrop = false;
    isJoining = false;
    homeError = null;
    homeErrorField = null;
    homeCanSpectate = false;
    homeSpectatorCount = 0;
    localPlayerId = null;
    previousRanks = new Map();
    syncScreenView();
  };

  const exitRoomToHome = (): void => {
    if (role === "player" || role === "spectator") {
      clearPlayerSession();
    }
    if (role === "host" && !isSoloSession) {
      if (isRelayFailoverActive() && hasConnectedHumanGuests()) {
        void hostTransport?.leaveRoom?.({ handoff: true });
      }
      clearHostSessionAndCancel();
    }
    updateUrlRoomParam(null);
    isDeepLinked = false;
    initialRoomCode = "";
    leaveToHome();
  };

  const requestRoomExit = (): void => {
    if (!room || (isSoloSession && (room.phase === "lobby" || room.phase === "podium"))) {
      exitRoomToHome();
      return;
    }
    if (modalRoot.querySelector("#modal-exit-confirm")) {
      return;
    }
    const willTransferHost = isRelayFailoverActive() && hasConnectedHumanGuests();
    openDeferredModal({
      guard: () =>
        screen === "room" && Boolean(room) && !modalRoot.querySelector("#modal-exit-confirm"),
      open: (mod) =>
        mod.openExitConfirmModal(modalRoot, {
          isHost: role === "host",
          soloMode: isSoloSession,
          willTransferHost,
          onConfirm: () => {
            activeModal = null;
            reopenActiveModalForLocale = null;
            exitRoomToHome();
          },
          onCancel: clearActiveModalState,
        }),
      reopenForLocale: () => requestRoomExit(),
      getErrorMessage: () => t("app.exitModalLoadErr"),
    });
  };

  backBtn.addEventListener("click", () => {
    sound.unlock();
    requestRoomExit();
  });

  const onPopState = (): void => {
    if (disposed || screen !== "room" || !hasRoomHistoryGuard) {
      return;
    }
    if (!room || (isSoloSession && (room.phase === "lobby" || room.phase === "podium"))) {
      hasRoomHistoryGuard = false;
      exitRoomToHome();
      return;
    }
    pushRoomHistoryGuard();
    if (!modalRoot.querySelector("#modal-exit-confirm")) {
      requestRoomExit();
    }
  };
  window.addEventListener("popstate", onPopState);

  /* ------------------------------------------------------------------------ */
  /* View Mounting & Targeted Patching                                        */
  /* ------------------------------------------------------------------------ */

  const resetWindowScroll = (): void => {
    if (typeof window === "undefined" || typeof window.scrollTo !== "function") return;
    try {
      window.scrollTo(0, 0);
    } catch {
      // benign-catch: ignore in non-scrolling environments (e.g. jsdom)
    }
  };

  const applyActiveRoomViewPatch = (): void => {
    if (!room || !mountedView || mountedView.screen !== "room") return;
    syncHeaderChrome();
    if (room.phase === "lobby" && mountedView.lobby) {
      mountedView.lobby.patch(
        room,
        getEffectiveRoomPeerStatus(),
        role === "host" && !isSoloSession ? getActiveBlockedPlayers() : [],
      );
    } else if ((room.phase === "input" || room.phase === "finalizing") && mountedView.input) {
      mountedView.input.patchRoom(room);
    } else if (room.phase === "results" && mountedView.results) {
      mountedView.results.patch(room);
    } else if (room.phase === "podium" && mountedView.podium) {
      mountedView.podium.patch(room);
    }
  };

  const patchActiveRoomView = (): void => {
    if (hostBatchDepth > 0) {
      hostBatchPendingViewPatch = true;
      return;
    }
    applyActiveRoomViewPatch();
  };

  const patchInputRoomView = (): void => {
    if (!room) return;
    if (hostBatchDepth > 0) {
      hostBatchPendingViewPatch = true;
      return;
    }
    mountedView?.input?.patchRoom(room);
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
          onClose: () => {
            activeModal = null;
            reopenActiveModalForLocale = null;
          },
        }),
      reopenForLocale: () => openTodayDailySummaryModal(country, { dateKey, challenger }),
      getErrorMessage: () => t("app.dailySummaryLoadErr"),
    });
  };

  const acceptDailyChallenge = (challenge: DailyChallengeDeepLink): void => {
    selectedHomeCountry = challenge.country;
    const dailyStorage = loadDailyChallengeState(undefined, challenge.country);
    if (getDailyResultForDate(dailyStorage, challenge.dateKey)) {
      openTodayDailySummaryModal(challenge.country, {
        dateKey: challenge.dateKey,
        challenger: challenge,
      });
      return;
    }
    pendingDailyChallenge = null;
    clearUrlDailyParams();
    createHostSession({
      soloMode: true,
      dailyChallenge: {
        dateKey: challenge.dateKey,
        puzzleNumber: getDailyPuzzleNumber(challenge.dateKey),
        country: challenge.country,
        challenger: challenge,
      },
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
          onClose: () => {
            activeModal = null;
            reopenActiveModalForLocale = null;
          },
        }),
      reopenForLocale: () => openDailyHubModalForCountry(country, activeTab),
      getErrorMessage: () => t("app.dailyArchiveLoadErr"),
    });
  };

  const startDailyChallengeSession = (
    country: GameCountry = DEFAULT_COUNTRY_CODE,
    targetDateKey?: string,
  ): void => {
    const todayDateKey = getDailyDateKey(undefined, country);
    const dateKey =
      targetDateKey && isValidDailyDateKey(targetDateKey) ? targetDateKey : todayDateKey;
    if (dateKey < DAILY_LAUNCH_DATE_KEY || dateKey > todayDateKey) {
      return;
    }
    const dailyStorage = loadDailyChallengeState(undefined, country);
    if (getDailyResultForDate(dailyStorage, dateKey)) {
      openTodayDailySummaryModal(country, dateKey);
      return;
    }
    createHostSession({
      soloMode: true,
      dailyChallenge: {
        dateKey,
        puzzleNumber: getDailyPuzzleNumber(dateKey),
        country,
      },
    });
  };

  const syncScreenView = (): void => {
    const shouldPauseAurora = screen !== "home" && room !== null && room.phase !== "lobby";
    auroraLayer.dataset.auroraPaused = shouldPauseAurora ? "true" : "false";
    syncHeaderChrome();
    syncDocumentTitle();
    setRumScreenPhase(screen, room?.phase ?? null);
    swUpdate.setScreenPhase(screen, room?.phase ?? null);

    if (screen === "home" || !room) {
      screenMountGeneration += 1;
      const targetKey = "home";
      if (mountedView?.key === targetKey) {
        mountedView.home?.setOffline(connectivity.isOffline());
        mountedView.home?.updateJoinStatus(isJoining, resolveHomeErrorMessage(), homeErrorField, {
          canSpectate: homeCanSpectate,
          spectatorCount: homeSpectatorCount,
        });
        return;
      }
      const hadMountedView = mountedView !== null;
      unmountCurrentView();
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
      const homeDailyState = {
        dateKey: todayDateKey,
        puzzleNumber: getDailyPuzzleNumber(todayDateKey),
        currentStreak: getEffectiveDailyStreak(dailyStorage, todayDateKey),
        bestStreak: dailyStorage.bestStreak,
        todayResult: getDailyResultForDate(dailyStorage, todayDateKey),
        country: selectedHomeCountry,
      };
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
          soloCareerStats: loadSoloCareerStats(selectedHomeCountry),
          dailyChallenge: homeDailyState,
          pendingDailyChallenge: activePendingDailyChallenge,
          pendingDailyChallengeCompleted,
          pendingRulePreset: !isDeepLinked ? pendingRulePreset : null,
          pendingRulePresetSaved,
          dbCount: dbByCountry.get(DEFAULT_COUNTRY_CODE)?.getCount() ?? NAMES_DB_COUNT,
          selectedCountry: selectedHomeCountry,
          isOffline: connectivity.isOffline(),
          installMode: pwaInstall.getState().canInstallOnHome ? pwaInstall.getState().mode : "none",
        },
        {
          onSoloQuickPlay: (nickname) =>
            createHostSession({ soloMode: true, initialNickname: nickname }),
          onStartDailyChallenge: () => startDailyChallengeSession(selectedHomeCountry),
          onAcceptDailyChallenge: (challenge) => acceptDailyChallenge(challenge),
          onDismissDailyChallenge: () => {
            pendingDailyChallenge = null;
            clearUrlDailyParams();
            if (screen === "home" && !room) {
              unmountCurrentView();
              syncScreenView();
            }
          },
          onHostImportedPreset: (preset) => {
            selectedHomeCountry = preset.country;
            createHostSession({ soloMode: false, initialCustomPreset: preset });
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
            if (screen === "home" && !room) {
              unmountCurrentView();
              syncScreenView();
            }
          },
          onViewDailySummary: () => openTodayDailySummaryModal(selectedHomeCountry),
          onOpenDailyHub: () => openDailyHubModalForCountry(selectedHomeCountry),
          onDailyRollover: () => {
            if (screen === "home" && !room) {
              unmountCurrentView();
              syncScreenView();
            }
          },
          onCreateHostRoom: () => createHostSession({ soloMode: false }),
          onCountryChange: (country) => {
            const nextCountry = resolveGameCountry(country);
            if (nextCountry === selectedHomeCountry) return;
            selectedHomeCountry = nextCountry;
            saveHomeCountry(nextCountry);
            saveHostSettings({ country: nextCountry });
            updateUrlCountryParam(nextCountry);
            if (screen === "home" && !room) {
              unmountCurrentView();
              syncScreenView();
              root
                .querySelector<HTMLButtonElement>(`#btn-home-country-${selectedHomeCountry}`)
                ?.focus();
            }
          },
          onJoinRoom: (code, nick, avatar, opts) =>
            joinExistingRoom(code, nick, avatar, { asSpectator: opts?.asSpectator }),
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
          onResumeSession: (code, nick) => joinExistingRoom(code, nick),
          onDismissResumeSession: () => {
            clearPlayerSession();
            initialRoomCode = "";
          },
          onResumeHostSession: () => {
            const latestHostSession = loadHostSession();
            if (latestHostSession) {
              resumeHostSession(latestHostSession);
            } else {
              syncScreenView();
            }
          },
          onDismissResumeHostSession: () => {
            clearHostSessionAndCancel();
          },
          onInstallClick: () => {
            handleInstallAction();
          },
        },
      );
      screenMount.replaceChildren(homeView.element);
      mountedView = { key: targetKey, screen: "home", phase: null, round: 0, home: homeView };
      resetWindowScroll();
      focusMountedScreen(hadMountedView);
      homeView.focusPrimaryInput();
      syncUpdateToastVisibility();
      return;
    }

    if (!hasRoomHistoryGuard) {
      pushRoomHistoryGuard();
    }

    // Keep InputView mounted across `input` -> `finalizing` so DOM never flashes
    const effectivePhase: RoundPhase = room.phase === "finalizing" ? "input" : room.phase;
    const viewKey = `room:${room.code}:${effectivePhase}:${room.round}:${role}:${isSoloSession ? "solo" : "party"}`;

    if (mountedView?.key === viewKey) {
      screenMountGeneration += 1;
      patchActiveRoomView();
      return;
    }

    const mountGen = ++screenMountGeneration;

    const finishRoomMount = (nextView: MountedView, element: HTMLElement): void => {
      const hadPreviousView = mountedView !== null;
      unmountCurrentView();
      screenMount.replaceChildren(element);
      mountedView = nextView;
      resetWindowScroll();
      focusMountedScreen(hadPreviousView);
      syncUpdateToastVisibility();
    };

    const isMountCurrent = (): boolean => {
      if (disposed || mountGen !== screenMountGeneration || screen !== "room" || !room) {
        return false;
      }
      const currentEffective: RoundPhase = room.phase === "finalizing" ? "input" : room.phase;
      return currentEffective === effectivePhase;
    };

    const recoveryKey = `recovery:${viewKey}`;

    const handleScreenLoadError = (): void => {
      if (!isMountCurrent() || !room) return;
      if (notifyExistingScreenRecoveryError(recoveryKey)) {
        return;
      }
      const recoveryView = createScreenRecoveryCard({
        onRetry: () => {
          if (disposed || screen !== "room" || !room) return;
          recoveryView.setBusy(true);
          syncScreenView();
        },
        onReturnHome: () => {
          sound.unlock();
          requestRoomExit();
        },
        onReloadPage: () => {
          reloadPage();
        },
      });
      finishRoomMount(
        {
          key: recoveryKey,
          screen: "room",
          phase: effectivePhase,
          round: room.round,
          recovery: recoveryView,
        },
        recoveryView.element,
      );
      recoveryView.announceError();
      showToast(t("app.screenLoadErr"));
    };

    if (effectivePhase === "lobby") {
      clearShadowGuess();
      const mountLobby = (mod: typeof import("./screens/lobby")): void => {
        if (!isMountCurrent() || !room) return;
        const lobbyView = mod.createLobbyScreen(
          room,
          role,
          localPlayerId,
          getEffectiveRoomPeerStatus(),
          publicBaseUrl,
          isSoloSession ? soloNicknameInputValue : hostNickname,
          {
            onUpdateSettings: (patch: Partial<GameSettings>) => {
              if (!room || role !== "host") return;
              const prevSettings = room.settings;
              const prevCountry = resolveGameCountry(prevSettings.country);
              const nextCountry = resolveGameCountry(patch.country ?? prevSettings.country);
              room.settings = {
                ...prevSettings,
                ...patch,
                country: nextCountry,
              };
              const persistRoomSettings = (settings: GameSettings): void => {
                if (activeDailyChallenge) return;
                if (isSoloSession) {
                  const { hostPlays: _ignoredHostPlays, ...soloPersistableSettings } = settings;
                  saveHostSettings(soloPersistableSettings);
                } else {
                  saveHostSettings(settings);
                }
              };
              if (nextCountry !== prevCountry) {
                const applyPoolReconciliation = (
                  mod: typeof import("@/engine/constraints"),
                  target: RoomState,
                ): void => {
                  const { nextPool } = mod.reconcileCustomConstraintPoolForCountrySwitch(
                    target.settings.customConstraintPool,
                    prevCountry,
                    nextCountry,
                  );
                  target.settings = {
                    ...target.settings,
                    customConstraintPool: nextPool,
                    customConstraintId: nextPool[0] ?? "none",
                  };
                };
                const constraintsMod = constraintsLoader.get();
                if (constraintsMod) {
                  applyPoolReconciliation(constraintsMod, room);
                } else {
                  const targetRoom = room;
                  const expectedPool = room.settings.customConstraintPool;
                  void constraintsLoader
                    .load()
                    .then((loadedMod) => {
                      if (
                        disposed ||
                        room !== targetRoom ||
                        role !== "host" ||
                        resolveGameCountry(room.settings.country) !== nextCountry ||
                        room.settings.customConstraintPool !== expectedPool
                      ) {
                        return;
                      }
                      applyPoolReconciliation(loadedMod, room);
                      persistRoomSettings(room.settings);
                      broadcastHostRoom();
                      mountedView?.lobby?.patch(room, getEffectiveRoomPeerStatus());
                    })
                    .catch(() => {
                      // benign-catch: best-effort async pool reconciliation; startRound retries constraintsLoader.load()
                    });
                }
                relocalizeHostBots(
                  nextCountry,
                  () => {
                    if (room) mountedView?.lobby?.patch(room, getEffectiveRoomPeerStatus());
                  },
                  "country_relocalize",
                );
                selectedHomeCountry = nextCountry;
                saveHomeCountry(nextCountry);
                updateUrlCountryParam(nextCountry);
                void ensureHostDb(nextCountry).catch((err) => {
                  reportDiagnostic("ui.db_preload", err, {
                    failureStage: "country_change",
                    country: nextCountry,
                    errorKind: classifyErrorKind(err),
                  });
                  if (!disposed && screen === "room" && role === "host") {
                    showToast(getNamesDbLoadErrToast());
                  }
                });
              }
              if (didCoreMatchRulesChange(prevSettings, room.settings)) {
                let resetGuestReadyCount = 0;
                for (const p of Object.values(room.players)) {
                  if (!p.isHost && !p.isBot && p.connected) {
                    if (p.ready === true) {
                      resetGuestReadyCount += 1;
                    }
                    p.ready = false;
                  }
                }
                if (resetGuestReadyCount > 0) {
                  lobbyView.showRulesResetNotice?.();
                  showToast(t("app.rulesChangedReadyResetHost"));
                }
              }
              if (patch.botDifficulty) {
                for (const p of Object.values(room.players)) {
                  if (p.isBot) p.botDifficulty = patch.botDifficulty;
                }
              }
              if (patch.allowSpectators !== undefined) {
                activeInviteModal?.updateSpectatorsAllowed(patch.allowSpectators !== false);
                showToast(
                  patch.allowSpectators !== false
                    ? t("app.spectatorsEnabled")
                    : t("app.spectatorsDisabled"),
                );
              }
              if (patch.finalRoundMultiplier !== undefined) {
                showToast(
                  patch.finalRoundMultiplier !== false
                    ? t("app.finalRoundMultiplierEnabled")
                    : t("app.finalRoundMultiplierDisabled"),
                );
              }
              persistRoomSettings(room.settings);
              broadcastHostRoom();
              lobbyView.patch(room, getEffectiveRoomPeerStatus());
            },
            onToggleHostPlays: (enabled, nick) => {
              if (!room || role !== "host") return;
              ensureHostPlayer(room, enabled, nick);
              if (!activeDailyChallenge && !isSoloSession) {
                saveHostSettings(room.settings);
              }
              broadcastHostRoom();
              lobbyView.patch(room, getEffectiveRoomPeerStatus());
            },
            onHostNicknameChange: (nick) => {
              if (!room || role !== "host") return;
              const trimmed = nick.trim().slice(0, 18);
              if (isSoloSession) {
                soloNicknameInputValue = nick.slice(0, 18);
                preferredNickname = trimmed;
                savePlayerProfile({ nickname: trimmed || null });
                hostNickname = trimmed || t("app.defaultPlayerNick");
              } else {
                hostNickname = trimmed || getDefaultHostNickname();
              }
              const hId = hostPlayerIdFor(room.code);
              const hostPlayer = getOwnRecordValue(room.players, hId);
              if (hostPlayer) {
                const roomEngine = roomEngineLoader.get();
                hostPlayer.nickname = roomEngine
                  ? roomEngine.disambiguateNickname(
                      hostNickname,
                      room.players,
                      hId,
                      getActiveUiLocale(),
                    )
                  : hostNickname;
                broadcastHostRoom();
                lobbyView.patch(room, getEffectiveRoomPeerStatus());
              }
            },
            onUpdateAvatar: (nextAvatar) => {
              if (room?.phase !== "lobby") return;
              if (!isValidAvatarEmoji(nextAvatar.emoji) || !isValidAvatarColor(nextAvatar.color)) {
                return;
              }
              preferredAvatar = { ...nextAvatar };
              savePlayerAvatar(preferredAvatar);

              if (role === "host") {
                const hId = hostPlayerIdFor(room.code);
                const hostPlayer = getOwnRecordValue(room.players, hId);
                if (hostPlayer) {
                  hostPlayer.avatarEmoji = nextAvatar.emoji;
                  hostPlayer.avatarColor = nextAvatar.color;
                  broadcastHostRoom();
                  lobbyView.patch(room, getEffectiveRoomPeerStatus());
                }
                return;
              }

              if (role === "player" && localPlayerId && clientTransport) {
                clientTransport.updateAvatar?.(nextAvatar.emoji, nextAvatar.color);
                const selfPlayer = getOwnRecordValue(room.players, localPlayerId);
                if (selfPlayer) {
                  selfPlayer.avatarEmoji = nextAvatar.emoji;
                  selfPlayer.avatarColor = nextAvatar.color;
                  lobbyView.patch(room, getEffectiveRoomPeerStatus());
                }
                patchCurrentPlayerSession({
                  avatarEmoji: nextAvatar.emoji,
                  avatarColor: nextAvatar.color,
                });
              }
            },
            onUpdateNickname: (nextNickname) => {
              if (room?.phase !== "lobby") return;
              if (role !== "player" || !localPlayerId || !clientTransport) return;
              const trimmed = nextNickname.trim().slice(0, 18);
              if (trimmed.length < 2) return;
              const sent = clientTransport.updateNickname?.(trimmed);
              if (sent === false) return;
              const selfPlayer = getOwnRecordValue(room.players, localPlayerId);
              if (selfPlayer) {
                selfPlayer.nickname = trimmed;
                lobbyView.patch(room, getEffectiveRoomPeerStatus());
              }
              patchCurrentPlayerSession({ nickname: trimmed });
            },
            onToggleReady: (ready) => {
              if (room?.phase !== "lobby") return;
              if (role !== "player" || !localPlayerId || !clientTransport) return;
              const sent = clientTransport.setReady?.(ready);
              if (sent === false) {
                showToast(t("app.readySendFailed"));
                return;
              }
              const selfPlayer = getOwnRecordValue(room.players, localPlayerId);
              if (selfPlayer && !selfPlayer.isHost && !selfPlayer.isBot) {
                selfPlayer.ready = ready;
                lobbyView.patch(room, getEffectiveRoomPeerStatus());
              }
            },
            onClaimSeat: (nextNickname, nextAvatar) => {
              if (room?.phase !== "lobby") return false;
              if (role !== "spectator" || !localPlayerId || !clientTransport?.claimSeat) {
                return false;
              }
              const trimmed = nextNickname.trim().slice(0, 18);
              if (trimmed.length < 2) {
                return false;
              }
              const chosenAvatar: PlayerAvatar =
                nextAvatar &&
                isValidAvatarEmoji(nextAvatar.emoji) &&
                isValidAvatarColor(nextAvatar.color)
                  ? { ...nextAvatar }
                  : { ...preferredAvatar };
              preferredNickname = trimmed;
              savePlayerProfile({ nickname: trimmed });
              preferredAvatar = { ...chosenAvatar };
              savePlayerAvatar(preferredAvatar);
              clearSeatClaimTimeout();
              const sent = clientTransport.claimSeat(trimmed, chosenAvatar);
              if (!sent) {
                showToast(t("app.seatClaimRetry"));
                return false;
              }
              seatClaimTimeoutHandle = window.setTimeout(() => {
                seatClaimTimeoutHandle = null;
                if (
                  disposed ||
                  screen !== "room" ||
                  role !== "spectator" ||
                  room?.phase !== "lobby"
                ) {
                  return;
                }
                mountedView?.lobby?.resetClaimPending?.();
                showToast(t("app.seatClaimRetry"));
              }, SEAT_CLAIM_TIMEOUT_MS);
              return true;
            },
            onAddBot: (count) => addBotsToRoom(count),
            onKickPlayer: (pid) => kickPlayerFromRoom(pid),
            onTransferHost: (pid) => handleManualHostTransfer(pid),
            onUnblockPlayer: (pid) => {
              unblockPlayerFromRoom(pid);
            },
            onUnblockAllPlayers: () => {
              unblockAllPlayersFromRoom();
            },
            onToggleRoomLock: () => toggleRoomLock(),
            onStartGame: () => startRound(),
            onSendReaction: isSoloSession ? undefined : (emoji) => sendLocalReaction(emoji),
            onNotify: showToast,
            onReconnect: handleHostReconnect,
            onSwitchToParty: () => {
              if (!room) {
                createHostSession({ soloMode: false });
                return;
              }
              createHostSession({
                soloMode: false,
                preserveFromSolo: {
                  settings: { ...room.settings },
                  nickname: hostNickname,
                },
              });
            },
          },
          {
            soloMode: isSoloSession,
            blockedPlayers: role === "host" && !isSoloSession ? getActiveBlockedPlayers() : [],
            spectatorAvatar: role === "spectator" ? { ...preferredAvatar } : undefined,
            locale: getActiveUiLocale(),
            initialPresetName: activeLobbyPresetName || undefined,
            relayFailoverActive: isRelayFailoverActive(),
          },
        );
        finishRoomMount(
          {
            key: viewKey,
            screen: "room",
            phase: "lobby",
            round: room.round,
            lobby: lobbyView,
          },
          lobbyView.element,
        );
        countdownScreenLoader.prefetch();
        inputScreenLoader.prefetch();
      };

      runDeferredModule(lobbyScreenLoader, mountLobby, handleScreenLoadError);
      return;
    }

    if (effectivePhase === "countdown") {
      clearShadowGuess();
      const mountCountdown = (mod: typeof import("./screens/countdown")): void => {
        if (!isMountCurrent() || !room) return;
        const countdownView = mod.createCountdownScreen(
          room,
          Math.max(1, Math.ceil(room.roundRemainingMs / 1000) || room.settings.countdownSec),
          { locale: getActiveUiLocale(), dailyChallenge: Boolean(activeDailyChallenge) },
        );
        finishRoomMount(
          {
            key: viewKey,
            screen: "room",
            phase: "countdown",
            round: room.round,
            countdown: countdownView,
          },
          countdownView.element,
        );
        inputScreenLoader.prefetch();
      };

      runDeferredModule(countdownScreenLoader, mountCountdown, handleScreenLoadError);
      return;
    }

    if (effectivePhase === "input") {
      const mountInput = (mod: typeof import("./screens/input"), isAsync: boolean): void => {
        if (!isMountCurrent() || !room) return;
        const inputView = mod.createInputScreen(
          room,
          role,
          localPlayerId,
          {
            onSubmitGuess: (guess) => {
              if (!room) return false;
              const targetRound = room.round;
              if (role === "host" && localPlayerId) {
                recordHostSubmission(localPlayerId, targetRound, guess);
                return true;
              }
              if (role === "player" && clientTransport) {
                const wasAlreadySoundedThisRound = submittedSoundRound === targetRound;
                if (!wasAlreadySoundedThisRound) {
                  pendingPlayerSubmitRound = targetRound;
                }
                return clientTransport.submitGuess(targetRound, guess).then((delivered) => {
                  const playedDuringSync =
                    !wasAlreadySoundedThisRound && submittedSoundRound === targetRound;
                  if (pendingPlayerSubmitRound === targetRound) {
                    pendingPlayerSubmitRound = null;
                  }
                  if (
                    delivered &&
                    !disposed &&
                    room &&
                    room.round === targetRound &&
                    !playedDuringSync
                  ) {
                    submittedSoundRound = targetRound;
                    playCue("submit");
                  }
                  return delivered;
                });
              }
              return false;
            },
            onFinishRoundEarly: () => {
              flushPendingBotGuesses();
              void finalizeRound({ flushPendingBots: true });
            },
            onTogglePause: () => {
              togglePauseRound();
            },
            onExtendTimer: () => {
              extendRoundTimer();
            },
            onRetryScoring: () => {
              retryFinalizeRound();
            },
            onSkipRound: () => {
              skipFailedRound();
            },
            onKickPlayer: (pid) => kickPlayerFromRoom(pid),
          },
          {
            soloMode: isSoloSession,
            dailyChallenge: Boolean(activeDailyChallenge),
            locale: getActiveUiLocale(),
            isOffline: () => connectivity.isOffline(),
          },
        );
        finishRoomMount(
          {
            key: viewKey,
            screen: "room",
            phase: "input",
            round: room.round,
            input: inputView,
          },
          inputView.element,
        );
        if (isAsync && room.phase === "input") {
          const totalMs = getInputTotalDurationMs(room);
          inputView.updateTimer(computeCurrentRemainingMs(), totalMs);
          if (!room.isPaused) {
            inputView.focusInput();
          }
        }
        resultsScreenLoader.prefetch();
      };

      runDeferredModule(inputScreenLoader, mountInput, handleScreenLoadError);
      return;
    }

    if (effectivePhase === "results") {
      const shouldSkipReveal = isLocaleRerender;
      const mountResults = (mod: typeof import("./screens/results")): void => {
        if (!isMountCurrent() || !room) return;
        const resultsView = mod.createResultsScreen(
          room,
          role,
          localPlayerId,
          previousRanks,
          {
            onNextRound: () => advanceFromResults(),
            onPlayCue: playCue,
            onKickPlayer: (pid) => kickPlayerFromRoom(pid),
            onSendReaction: isSoloSession ? undefined : (emoji) => sendLocalReaction(emoji),
            onRevealComplete: () => {
              if (room) {
                resultsRevealCompletedToken = room.roundToken;
              }
              startResultsAutoAdvanceIfEligible();
            },
            onTogglePauseAutoAdvance: () => togglePauseResultsAutoAdvance(),
            onExtendAutoAdvance: () => extendResultsAutoAdvance(),
            onSmartPauseAutoAdvance: (reason) => pauseResultsAutoAdvance(reason),
            onClearAutoAdvanceKickPause: () => clearResultsAutoAdvanceKickPauseReason(),
          },
          {
            soloMode: isSoloSession,
            dailyChallenge: Boolean(activeDailyChallenge),
            getAutoAdvancePauseReason: () => resultsAutoAdvancePauseReason,
            locale: getActiveUiLocale(),
            skipReveal: shouldSkipReveal,
          },
        );
        finishRoomMount(
          {
            key: viewKey,
            screen: "room",
            phase: "results",
            round: room.round,
            results: resultsView,
          },
          resultsView.element,
        );
        if (room.phase === "results") {
          const totalMs = room.roundTotalDurationMs;
          const remainingMs = computeCurrentRemainingMs();
          if (totalMs > 0 || remainingMs > 0 || room.isPaused) {
            resultsView.patch(room);
            resultsView.updateAutoAdvanceTimer(remainingMs, totalMs);
          }
        }
        if (room.round >= room.settings.roundsCount) {
          podiumScreenLoader.prefetch();
        }
      };

      runDeferredModule(resultsScreenLoader, mountResults, handleScreenLoadError);
      return;
    }

    if (effectivePhase === "podium") {
      clearShadowGuess();
      const mountPodium = (mod: typeof import("./screens/podium")): void => {
        if (!isMountCurrent() || !room) return;
        const shareUrl = sanitizeBaseUrl(publicBaseUrl) || CANONICAL_ORIGIN;
        const podiumCountry = room.settings.country ?? DEFAULT_COUNTRY_CODE;
        const soloCareerStats = isSoloSession
          ? (lastSoloPodiumRecord?.stats ?? loadSoloCareerStats(podiumCountry))
          : null;
        const podiumView = mod.createPodiumScreen(
          room,
          role,
          localPlayerId,
          shareUrl,
          {
            onPlayAgain: () => {
              if (activeDailyChallenge) {
                createHostSession({ soloMode: true });
              } else {
                restartSameRoom();
              }
            },
            onReturnHome: () => {
              sound.unlock();
              requestRoomExit();
            },
            onOpenDailyHub: activeDailyChallenge
              ? (initialTab) =>
                  openDailyHubModalForCountry(
                    room?.settings.country ?? DEFAULT_COUNTRY_CODE,
                    initialTab,
                  )
              : undefined,
            onNotify: showToast,
            onPlayCue: (cue) => playCue(cue),
            onKickPlayer: (pid) => kickPlayerFromRoom(pid),
            onToggleReady: (ready) => {
              if (room?.phase !== "podium") return;
              if (role !== "player" || !localPlayerId || !clientTransport) return;
              const sent = clientTransport.setReady?.(ready);
              if (sent === false) return;
              const selfPlayer = getOwnRecordValue(room.players, localPlayerId);
              if (selfPlayer && !selfPlayer.isHost && !selfPlayer.isBot) {
                selfPlayer.ready = ready;
                podiumView.patch(room);
              }
            },
            onSendReaction: isSoloSession ? undefined : (emoji) => sendLocalReaction(emoji),
            onInstallClick: () => {
              handleInstallAction();
            },
            onDismissInstallPrompt: () => {
              pwaInstall.dismissPodiumPrompt();
            },
          },
          {
            soloMode: isSoloSession,
            locale: getActiveUiLocale(),
            soloCareerStats: activeDailyChallenge ? null : soloCareerStats,
            isNewBestScore:
              isSoloSession && !activeDailyChallenge
                ? Boolean(lastSoloPodiumRecord?.isNewBestScore)
                : false,
            isNewRarestName:
              isSoloSession && !activeDailyChallenge
                ? Boolean(lastSoloPodiumRecord?.isNewRarestName)
                : false,
            soloMatchRarestName:
              isSoloSession && !activeDailyChallenge ? lastSoloMatchRarest : undefined,
            dailyChallenge: lastDailyPodiumInfo,
            suppressCelebration: isLocaleRerender,
            installMode: pwaInstall.getState().mode,
            showInstallPrompt: pwaInstall.getState().canShowPodiumPrompt,
          },
        );
        finishRoomMount(
          {
            key: viewKey,
            screen: "room",
            phase: "podium",
            round: room.round,
            podium: podiumView,
          },
          podiumView.element,
        );
      };

      runDeferredModule(podiumScreenLoader, mountPodium, handleScreenLoadError);
    }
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

  // Apply active locale metadata at mount and subscribe to live switches
  applyDocumentLocale(getLocale());
  const unsubscribeLocale = subscribeLocale(() => {
    if (disposed) return;
    scheduleDeferredEnglishIdlePrefetch();
    const switcherHadFocus = document.activeElement === langSwitcherBtn;
    const readDraft = (selector: string): string =>
      root.querySelector<HTMLInputElement>(selector)?.value ?? "";
    const draftRoom = readDraft("#inp-room");
    const draftNick = readDraft("#inp-nick");
    const draftGuess = readDraft("#inp-guess");
    const hostNickEl = root.querySelector<HTMLInputElement>("#inp-host-nick");
    const draftHostNick =
      hostNickEl && (hostNickEl.value === "" || !relocalizeDefaultNickname(hostNickEl.value))
        ? hostNickEl.value
        : null;
    const guestNickEl = root.querySelector<HTMLInputElement>("#inp-guest-nick");
    const draftGuestNick = guestNickEl ? guestNickEl.value : null;
    const specNickEl = root.querySelector<HTMLInputElement>("#inp-spectator-claim-nick");
    const draftSpecNick = specNickEl ? specNickEl.value : null;
    const hadVisibleHomeError =
      screen === "home" && Boolean(root.querySelector("#home-error-banner:not([hidden])"));

    const nextDefaultHostNick = relocalizeDefaultNickname(hostNickname);
    if (nextDefaultHostNick) {
      hostNickname = nextDefaultHostNick;
    }

    if (role === "host" && room) {
      let roomPlayersChanged = false;
      const hId = hostPlayerIdFor(room.code);
      const hostPlayer = getOwnRecordValue(room.players, hId);
      if (hostPlayer) {
        const nextPlayerDefaultNick = relocalizeDefaultNickname(hostPlayer.nickname);
        if (nextPlayerDefaultNick && nextPlayerDefaultNick !== hostPlayer.nickname) {
          const roomEngine = roomEngineLoader.get();
          hostPlayer.nickname = roomEngine
            ? roomEngine.disambiguateNickname(
                nextPlayerDefaultNick,
                room.players,
                hId,
                getActiveUiLocale(),
              )
            : nextPlayerDefaultNick;
          roomPlayersChanged = true;
        }
      }

      if (
        Object.values(room.players).some((p) => p.isBot) &&
        relocalizeHostBots(
          room.settings.country,
          () => {
            if (
              room &&
              screen === "room" &&
              (room.phase === "results" || room.phase === "podium")
            ) {
              unmountCurrentView();
              isLocaleRerender = true;
              try {
                syncScreenView();
              } finally {
                isLocaleRerender = false;
              }
            } else {
              patchActiveRoomView();
            }
          },
          "locale_relocalize",
        )
      ) {
        roomPlayersChanged = true;
      }

      if (roomPlayersChanged) {
        syncStoredPlayerNicknames(room);
        broadcastHostRoom();
      }
    }

    toastRegion.setAttribute("aria-label", t("nav.toastsAria"));
    skipLink.textContent = t("nav.skipToMain");
    topNav.setAttribute("aria-label", t("nav.topBarAria"));
    langHeSegment.textContent = t("nav.langHeCode");
    lastHeaderLockState = null;
    clearLocaleSwitchBusyState();
    syncLangSwitcherButton();
    syncMuteButton();
    syncFullscreenButton();
    syncOfflineIndicator();
    if (mountedView?.recovery) {
      syncHeaderChrome();
      syncDocumentTitle();
    } else {
      unmountCurrentView();

      isLocaleRerender = true;
      try {
        syncScreenView();
      } finally {
        isLocaleRerender = false;
      }
    }

    const restoreDraft = (selector: string, value: string): void => {
      const input = root.querySelector<HTMLInputElement>(selector);
      if (input && input.value !== value) {
        input.value = value;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }
    };
    if (draftRoom) restoreDraft("#inp-room", draftRoom);
    if (draftNick) restoreDraft("#inp-nick", draftNick);
    if (screen === "home" && hadVisibleHomeError && homeError) {
      mountedView?.home?.updateJoinStatus(isJoining, resolveHomeErrorMessage(), homeErrorField, {
        canSpectate: homeCanSpectate,
        spectatorCount: homeSpectatorCount,
      });
    }
    if (draftGuess) restoreDraft("#inp-guess", draftGuess);
    if (draftHostNick !== null) restoreDraft("#inp-host-nick", draftHostNick);
    if (draftGuestNick !== null) {
      if (!root.querySelector<HTMLInputElement>("#inp-guest-nick")) {
        root.querySelector<HTMLButtonElement>("#btn-edit-guest-nickname")?.click();
      }
      restoreDraft("#inp-guest-nick", draftGuestNick);
    }
    if (draftSpecNick !== null) restoreDraft("#inp-spectator-claim-nick", draftSpecNick);

    let reopenedModal = false;
    if (activeModal && reopenActiveModalForLocale) {
      const reopen = reopenActiveModalForLocale;
      reopenActiveModalForLocale = null;
      activeModal.close();
      activeModal = null;
      activeInviteModal = null;
      activeBlockedPlayersModal = null;
      reopen();
      reopenedModal = true;
    }

    if (reconnectOverlay && latestReconnectOverlayState) {
      const overlayState = latestReconnectOverlayState;
      reconnectOverlay.close();
      reconnectOverlay = null;
      setReconnectOverlayVisible(true, {
        state: overlayState.status === "offline" ? "offline" : overlayState.status,
        attempt: overlayState.attempt ?? 0,
        maxAttempts: overlayState.maxAttempts ?? 3,
        reason: overlayState.reason ?? null,
      });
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
  syncScreenView();
  syncUpdateToastVisibility();
  void deferredPwaInstall?.hydrate();
  void deferredSwUpdate?.hydrate();
  scheduleDeferredEnglishIdlePrefetch();

  // Lazily parse ?preset= deep links in production so preset storage & bitmask logic stay out of the initial entry bundle
  if (hasPresetQuery && !cachedPresetBannerMod) {
    void importedPresetBannerLoader
      .load()
      .then((presetBannerMod) => {
        if (disposed || screen !== "home" || room) return;
        const parsedPreset = presetBannerMod.extractRulePresetFromUrl(rawInitialSearch);
        if (!parsedPreset) return;
        pendingRulePreset = parsedPreset;
        selectedHomeCountry = parsedPreset.country;
        clearUrlPresetParams();
        unmountCurrentView();
        syncScreenView();
      })
      .catch((err) => {
        reportDiagnostic("ui.preset_import", err, {
          failureStage: "chunk_load",
          errorKind: classifyErrorKind(err),
        });
      });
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
      createHostSession({ soloMode: true });
    }
  }

  // React to browser online/offline transitions without remounting `#screen-mount`
  const unsubscribeConnectivity = connectivity.subscribe((online) => {
    if (disposed) return;
    syncOfflineIndicator();
    announcePolite(t(online ? "onA" : "offA"));
    mountedView?.home?.setOffline(!online);
    if (online && homeError?.kind === "i18n" && homeError.key === "offJ") {
      homeError = null;
      homeErrorField = null;
      mountedView?.home?.updateJoinStatus(isJoining, "", null);
    }
    if (screen === "room" && room !== null && !isSoloSession) {
      if (!online && role === "host") {
        hostHadConnectionDrop = true;
      } else if (online && role === "host" && hostTransport) {
        hostHadConnectionDrop = true;
        hostTransport.reconnect();
      }
      mountedView?.lobby?.patch(room, getEffectiveRoomPeerStatus());
      syncHostStatusBanner();
    }
  });

  // React to PWA installability / standalone / appinstalled transitions in-place
  const unsubscribePwaInstall = pwaInstall.subscribe((installState) => {
    if (disposed) return;
    mountedView?.home?.setInstallMode(installState.canInstallOnHome ? installState.mode : "none");
    mountedView?.podium?.setInstallPromptState(installState.mode, installState.canShowPodiumPrompt);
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
    joinExistingRoom(savedSession.roomCode, savedSession.nickname, undefined, {
      asSpectator: savedSession.role === "spectator",
    });
  }

  // Keep variable referenced for host disconnect state inspection
  void hostDisconnected;

  const hasActiveUnpersistedSession = (): boolean =>
    !disposed &&
    screen === "room" &&
    room !== null &&
    (isSoloSession || activeDailyChallenge !== null);

  const hasActiveRoomSession = (): boolean => !disposed && screen === "room" && room !== null;

  const notifyOfflinePreloadError = (): void => {
    if (disposed) return;
    showToast(t("pwa.offlineChunkErr"));
  };

  const dispose = (): void => {
    disposed = true;
    cancelDeferredEnglishIdlePrefetch();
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
    screenMountGeneration += 1;
    modalGeneration += 1;
    transportGeneration += 1;
    reconnectOverlayWanted = false;
    latestReconnectOverlayState = null;
    disarmAudioUnlockListeners();
    document.removeEventListener("visibilitychange", onVisibilityChange);
    unsubscribeAudioState();
    document.removeEventListener("fullscreenchange", onFullscreenChange);
    document.removeEventListener("keydown", onGlobalKeyDown);
    window.removeEventListener("beforeunload", onBeforeUnload);
    window.removeEventListener("pagehide", onPageHide);
    window.removeEventListener("popstate", onPopState);
    cancelPendingHostStorageSave();
    clearBlockedPlayersExpiryTimer();
    toastController.dispose();
    stopActiveConfetti();
    activeModal?.close();
    activeModal = null;
    reopenActiveModalForLocale = null;
    unmountCurrentView();
    reactionOverlay?.dispose();
    reactionOverlay = null;
    unmountRootAnnouncer();
    teardownTransports();
    sound.dispose();
    root.replaceChildren();
  };

  return Object.assign(dispose, {
    hasActiveUnpersistedSession,
    hasActiveRoomSession,
    notifyOfflinePreloadError,
  });
}
