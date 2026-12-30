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
  QrCode,
  TriangleAlert,
  Volume2,
  VolumeX,
  WifiOff,
  X,
} from "lucide";
import type { PlayCueOptions, SoundController } from "@/audio";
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
import { getCountryNormalizer } from "@/engine/normalize";
import {
  applyDocumentLocale,
  ensureDeferredEnglishCatalog,
  getLocale,
  hasTranslationKey,
  isDeferredEnglishCatalogLoaded,
  setLocale,
  subscribeLocale,
  type TranslationKey,
  t,
  tLocale,
} from "@/i18n";
import type { ClientReconnectState, ClientTransport } from "@/network/clientTransport";
import type { HostTransport } from "@/network/hostTransport";
import {
  clearHostSession,
  clearPlayerSession,
  getDailyResultForDate,
  getEffectiveDailyStreak,
  loadDailyChallengeState,
  loadHostSession,
  loadPlayerAvatar,
  loadPlayerProfile,
  loadPlayerSession,
  loadSoloCareerStats,
  recordDailyChallengeResult,
  recordSoloGameResult,
  type SavedHostSession,
  type SoloMatchRecordResult,
  type SoloRarestNameRecord,
  saveHostSession,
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
import { classifyErrorKind, reportDiagnostic } from "@/telemetry/diagnostics";
import { setRumScreenPhase } from "@/telemetry/rum";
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
  isReservedLocalPlayerId,
  isSafeIdentifier,
  isValidAvatarColor,
  isValidAvatarEmoji,
  isValidReactionEmoji,
  isValidReconnectToken,
  isValidRoomCode,
  type JoinRejectReasonCode,
  type KickReasonCode,
  MAX_PLAYERS_PER_ROOM,
  MAX_SPECTATORS_PER_ROOM,
  type NameHighlightRecord,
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
  type ScoringErrorKind,
  type Spectator,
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
import { createConnectivityController } from "./connectivity";
import { el, icon, stopConfetti } from "./dom";
import {
  audioLoader,
  botsLoader,
  clientTransportLoader,
  constraintsLoader,
  countdownScreenLoader,
  dailyEngineLoader,
  databaseLoader,
  hostStatusBannerLoader,
  hostTransportLoader,
  inputScreenLoader,
  type LazyModuleLoader,
  lobbyScreenLoader,
  modalsLoader,
  podiumScreenLoader,
  reactionsLoader,
  resultsScreenLoader,
  roomEngineLoader,
  scoringLoader,
} from "./lazyModules";
import type {
  BlockedPlayersModalHandle,
  HostReconnectOverlayHandle,
  HostReconnectOverlayState,
  ModalHandle,
  RoomInviteModalHandle,
} from "./modals";
import { createPwaInstallController, type PwaInstallController } from "./pwaInstall";
import type { CountdownView } from "./screens/countdown";
import { createHomeScreen, type HomeJoinErrorField, type HomeScreenView } from "./screens/home";
import type { InputView } from "./screens/input";
import type { BlockedPlayerInfo, LobbyView } from "./screens/lobby";
import type { PodiumDailyChallengeInfo, PodiumView } from "./screens/podium";
import type { ResultsAutoAdvancePauseReason, ResultsView } from "./screens/results";
import { createSwUpdateCoordinator, type SwUpdateCoordinator } from "./swUpdate";

export interface ToastAction {
  label: string;
  ariaLabel?: string;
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

const TOAST_STICKY_FOOTER_GAP_PX = 12;

export function createToastController(root: HTMLElement, modalRoot: HTMLElement): ToastController {
  let infoTimeoutHandle: number | null = null;
  let infoHideTimeoutHandle: number | null = null;
  let infoVisible = false;
  let infoPersistAcrossNav = false;
  let infoPersistent = false;
  let infoToastTag: string | null = null;

  let actionTimeoutHandle: number | null = null;
  let actionHideTimeoutHandle: number | null = null;
  let actionVisible = false;
  let actionPersistAcrossNav = false;
  let actionPersistent = false;
  let actionToastTag: string | null = null;
  let actionOnDismiss: (() => void) | null = null;
  let actionPreviouslyFocusedEl: HTMLElement | null = null;

  let isToastPopoverOpen = false;
  let disposed = false;

  // Visual toast overlay (`popover="manual"` in Top Layer anchored at bottom; screen-reader announcements go through the shared persistent announcer)
  const toastEl = el("div", {
    id: "toast-banner",
    className:
      "namesis-toast-popover transition-[opacity,transform] duration-200 opacity-0 translate-y-2",
    attrs: {
      popover: "manual",
    },
  });
  const infoToastInner = el("div", {
    className:
      "pointer-events-none namesis-toast-pill rounded-full px-5 py-2 text-sm font-bold text-white max-w-md text-center transition-[opacity,transform] duration-200 opacity-0 translate-y-2",
    attrs: { hidden: true },
    dataset: { toastSlot: "info" },
  });
  const actionToastInner = el("div", {
    className:
      "pointer-events-none namesis-toast-pill w-full max-w-[min(28rem,calc(100vw-2rem))] rounded-2xl sm:rounded-full py-1.5 ps-3.5 pe-1.5 text-xs sm:text-sm font-bold text-white flex flex-wrap items-center justify-between gap-x-2.5 gap-y-2 transition-[opacity,transform] duration-200 opacity-0 translate-y-2",
    attrs: { hidden: true },
    dataset: { toastSlot: "action" },
  });
  toastEl.append(infoToastInner, actionToastInner);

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

  const syncBottomOffset = (mountedInModal: boolean): void => {
    if (mountedInModal) {
      toastEl.style.removeProperty("--namesis-toast-bottom-offset");
      return;
    }
    const startBar = root.querySelector<HTMLElement>("#lobby-start-bar");
    if (!startBar || startBar.hidden) {
      toastEl.style.removeProperty("--namesis-toast-bottom-offset");
      return;
    }
    const computed = window.getComputedStyle(startBar);
    if (computed.display === "none" || computed.visibility === "hidden") {
      toastEl.style.removeProperty("--namesis-toast-bottom-offset");
      return;
    }
    const rectHeight = startBar.getBoundingClientRect().height;
    const barHeight = rectHeight > 0 ? rectHeight : startBar.offsetHeight;
    if (barHeight <= 0) {
      toastEl.style.removeProperty("--namesis-toast-bottom-offset");
      return;
    }
    const bottomOffsetPx = Math.ceil(barHeight) + TOAST_STICKY_FOOTER_GAP_PX;
    toastEl.style.setProperty("--namesis-toast-bottom-offset", `${bottomOffsetPx}px`);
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

  const clearInfoTimeouts = (): void => {
    if (infoTimeoutHandle !== null) {
      window.clearTimeout(infoTimeoutHandle);
      infoTimeoutHandle = null;
    }
    if (infoHideTimeoutHandle !== null) {
      window.clearTimeout(infoHideTimeoutHandle);
      infoHideTimeoutHandle = null;
    }
  };

  const clearActionTimeouts = (): void => {
    if (actionTimeoutHandle !== null) {
      window.clearTimeout(actionTimeoutHandle);
      actionTimeoutHandle = null;
    }
    if (actionHideTimeoutHandle !== null) {
      window.clearTimeout(actionHideTimeoutHandle);
      actionHideTimeoutHandle = null;
    }
  };

  const isFocusInsideActionToast = (): boolean =>
    typeof document !== "undefined" &&
    document.activeElement instanceof Node &&
    actionToastInner.contains(document.activeElement);

  const restoreFocusAfterDismiss = (candidate: HTMLElement | null): void => {
    if (typeof document === "undefined") return;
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
    const activeTag = actionToastTag ?? infoToastTag;
    if (activeTag) {
      toastEl.dataset.toastTag = activeTag;
    } else {
      delete toastEl.dataset.toastTag;
    }
  };

  const syncContainerHide = (hideImmediately: boolean): void => {
    if (infoVisible || actionVisible) return;
    toastEl.classList.remove("opacity-100", "translate-y-0");
    toastEl.classList.add("opacity-0", "translate-y-2");
    if (hideImmediately) {
      safeHideToastPopover();
      toastRegion.hidden = true;
    }
  };

  const dismissInfoSlot = (immediate: boolean): void => {
    clearInfoTimeouts();
    infoVisible = false;
    infoPersistAcrossNav = false;
    infoPersistent = false;
    infoToastTag = null;
    infoToastInner.classList.remove("pointer-events-auto", "opacity-100", "translate-y-0");
    infoToastInner.classList.add("pointer-events-none", "opacity-0", "translate-y-2");
    syncToastTagAttr();
    if (immediate) {
      infoToastInner.hidden = true;
      infoToastInner.replaceChildren();
      syncContainerHide(true);
      return;
    }
    syncContainerHide(false);
    infoHideTimeoutHandle = window.setTimeout(() => {
      infoToastInner.hidden = true;
      infoToastInner.replaceChildren();
      infoHideTimeoutHandle = null;
      if (!infoVisible && !actionVisible) {
        safeHideToastPopover();
        toastRegion.hidden = true;
      }
    }, 200);
  };

  const dismissActionSlot = (userInitiated: boolean, immediate: boolean): void => {
    const shouldRestoreFocus = isFocusInsideActionToast();
    const focusTarget = actionPreviouslyFocusedEl;
    const onDismiss = userInitiated ? actionOnDismiss : null;
    clearActionTimeouts();
    actionVisible = false;
    actionPersistAcrossNav = false;
    actionPersistent = false;
    actionToastTag = null;
    actionOnDismiss = null;
    actionPreviouslyFocusedEl = null;
    actionToastInner.classList.remove("pointer-events-auto", "opacity-100", "translate-y-0");
    actionToastInner.classList.add("pointer-events-none", "opacity-0", "translate-y-2");
    syncToastTagAttr();
    if (immediate) {
      actionToastInner.hidden = true;
      actionToastInner.replaceChildren();
      syncContainerHide(true);
      if (shouldRestoreFocus) {
        restoreFocusAfterDismiss(focusTarget);
      }
      onDismiss?.();
      return;
    }
    syncContainerHide(false);
    actionHideTimeoutHandle = window.setTimeout(() => {
      actionToastInner.hidden = true;
      actionToastInner.replaceChildren();
      actionHideTimeoutHandle = null;
      if (!infoVisible && !actionVisible) {
        safeHideToastPopover();
        toastRegion.hidden = true;
      }
      if (shouldRestoreFocus) {
        restoreFocusAfterDismiss(focusTarget);
      }
    }, 200);
  };

  const dismissToast = (): void => {
    dismissInfoSlot(true);
    dismissActionSlot(false, true);
  };

  const dismissToastByTag = (tag: string): void => {
    if (actionToastTag === tag) {
      dismissActionSlot(false, true);
    }
    if (infoToastTag === tag) {
      dismissInfoSlot(true);
    }
  };

  const getActiveTag = (): string | null => actionToastTag ?? infoToastTag;

  const handleScreenUnmount = (): void => {
    if (infoVisible && !infoPersistent) {
      if (infoPersistAcrossNav) {
        infoPersistAcrossNav = false;
      } else {
        dismissInfoSlot(true);
      }
    }
    if (actionVisible && !actionPersistent && !actionPersistAcrossNav) {
      dismissActionSlot(false, true);
    }
  };

  const promoteToastContainer = (preserveActionFocus: boolean): void => {
    const { mountedInModal, reparented } = syncToastMountTarget();
    toastRegion.hidden = mountedInModal;
    const hasPopoverApi =
      typeof toastEl.showPopover === "function" && typeof toastEl.hidePopover === "function";
    if (hasPopoverApi) {
      const alreadyOpenInPlace = isToastOpenInTopLayer() && !reparented;
      if (!(preserveActionFocus && alreadyOpenInPlace)) {
        if (isToastOpenInTopLayer()) {
          try {
            toastEl.hidePopover();
          } catch {
            // benign-catch: ignore if toast popover is already closed
          }
          isToastPopoverOpen = false;
        }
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
  };

  const showToast = (message: string, options?: ToastOptions): void => {
    if (disposed || !message) return;

    const action = options?.action;
    const durationMs = options?.durationMs ?? (action ? 0 : 3200);

    if (action) {
      if (
        typeof document !== "undefined" &&
        document.activeElement instanceof HTMLElement &&
        !toastEl.contains(document.activeElement)
      ) {
        actionPreviouslyFocusedEl = document.activeElement;
      }

      clearActionTimeouts();
      actionVisible = true;
      actionPersistAcrossNav = Boolean(options?.persistAcrossNav);
      actionPersistent = Boolean(options?.persistAcrossNav && durationMs === 0);
      actionToastTag = options?.tag ?? null;
      actionOnDismiss = options?.onDismiss ?? null;
      syncToastTagAttr();

      actionToastInner.hidden = false;
      actionToastInner.className =
        "pointer-events-auto namesis-toast-pill w-full max-w-[min(28rem,calc(100vw-2rem))] rounded-2xl sm:rounded-full py-1.5 ps-3.5 pe-1.5 text-xs sm:text-sm font-bold text-white flex flex-wrap items-center justify-between gap-x-2.5 gap-y-2 transition-[opacity,transform] duration-200 opacity-100 translate-y-0";
      const actionBtn = el(
        "button",
        {
          className:
            "min-h-[44px] px-3.5 rounded-full bg-amber-400/20 hover:bg-amber-400/30 border border-amber-400/40 text-amber-200 font-bold text-xs shrink-0 active:scale-95 transition inline-flex items-center justify-center whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-400",
          attrs: {
            type: "button",
            ...(action.ariaLabel ? { "aria-label": action.ariaLabel } : {}),
          },
          dataset: { toastAction: "true" },
          on: {
            click: () => {
              action.onClick();
            },
          },
        },
        action.label,
      );
      const closeBtn = el(
        "button",
        {
          className:
            "min-h-[44px] min-w-[44px] shrink-0 rounded-full text-slate-300 hover:text-white hover:bg-white/10 active:scale-95 transition inline-flex items-center justify-center focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-400",
          attrs: {
            type: "button",
            "aria-label": options?.dismissAriaLabel ?? t("nav.dismissToastAria"),
          },
          dataset: { toastDismiss: "true" },
          on: {
            click: () => {
              dismissActionSlot(true, true);
            },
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
        actionTimeoutHandle = window.setTimeout(() => {
          actionTimeoutHandle = null;
          dismissActionSlot(false, false);
        }, durationMs);
      }
      return;
    }

    clearInfoTimeouts();
    infoVisible = true;
    infoPersistAcrossNav = Boolean(options?.persistAcrossNav);
    infoPersistent = Boolean(options?.persistAcrossNav && durationMs === 0);
    infoToastTag = options?.tag ?? null;
    syncToastTagAttr();

    infoToastInner.hidden = false;
    infoToastInner.className =
      "pointer-events-auto namesis-toast-pill rounded-full px-5 py-2 text-sm font-bold text-white max-w-[min(28rem,calc(100vw-2rem))] text-center transition-[opacity,transform] duration-200 opacity-100 translate-y-0";
    infoToastInner.textContent = message;
    announcePolite(message);
    promoteToastContainer(isFocusInsideActionToast());

    if (durationMs > 0) {
      infoTimeoutHandle = window.setTimeout(() => {
        infoTimeoutHandle = null;
        dismissInfoSlot(false);
      }, durationMs);
    }
  };

  const handleDocumentKeyDown = (ev: KeyboardEvent): void => {
    if (ev.key !== "Escape" || ev.defaultPrevented || !actionVisible) return;
    if (typeof document !== "undefined" && document.querySelector("dialog[open]")) {
      return;
    }
    const focusInsideToast = isFocusInsideActionToast();
    if (
      !focusInsideToast &&
      typeof document !== "undefined" &&
      document.querySelector("[data-kick-confirm-group]")
    ) {
      return;
    }
    ev.preventDefault();
    ev.stopImmediatePropagation();
    dismissActionSlot(true, true);
  };

  if (typeof document !== "undefined") {
    document.addEventListener("keydown", handleDocumentKeyDown);
  }

  const dispose = (): void => {
    disposed = true;
    if (typeof document !== "undefined") {
      document.removeEventListener("keydown", handleDocumentKeyDown);
    }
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

function updateUrlRoomParam(roomCode: string | null): void {
  try {
    const url = new URL(window.location.href);
    if (roomCode && isValidRoomCode(roomCode)) {
      url.searchParams.set("room", roomCode);
    } else {
      url.searchParams.delete("room");
    }
    const nextUrl = `${url.pathname}${url.search}${url.hash}`;
    window.history.replaceState(window.history.state, "", nextUrl);
  } catch {
    // benign-catch: ignore history API restrictions
  }
}

function clearUrlDailyParams(): void {
  try {
    const url = new URL(window.location.href);
    url.searchParams.delete("daily");
    url.searchParams.delete("c");
    url.searchParams.delete("target");
    url.searchParams.delete("by");
    const nextUrl = `${url.pathname}${url.search}${url.hash}`;
    window.history.replaceState(window.history.state, "", nextUrl);
  } catch {
    // benign-catch: ignore history API restrictions
  }
}

function createNameHighlightRecord(res: RoundResult, round: number): NameHighlightRecord {
  return {
    name: res.canonicalName || res.submittedName,
    count: res.count,
    playerId: res.playerId,
    nickname: res.nickname,
    round,
  };
}

function updateMostCommonHighlight(
  targetRoom: RoomState,
  res: RoundResult,
  targetRound: number,
): void {
  if (
    res.count > 0 &&
    (!targetRoom.mostCommonOverall || res.count > targetRoom.mostCommonOverall.count)
  ) {
    targetRoom.mostCommonOverall = createNameHighlightRecord(res, targetRound);
  }
}

function findPlayerRarestValidName(
  targetRoom: RoomState,
  playerId: string | null,
): SoloRarestNameRecord | null {
  if (!playerId) return null;
  let best: SoloRarestNameRecord | null = null;
  for (const roundEntries of Object.values(targetRoom.roundResults)) {
    for (const res of roundEntries) {
      if (res.playerId !== playerId || res.status !== "valid" || res.count <= 0) {
        continue;
      }
      const name = (res.canonicalName || res.submittedName).trim();
      if (!name) continue;
      if (!best || res.count < best.count) {
        best = { name, count: res.count };
      }
    }
  }
  return best;
}

function runDeferredModule<T>(
  loader: LazyModuleLoader<T>,
  onLoaded: (mod: T, isAsync: boolean) => void,
  onError: (err?: unknown) => void,
): void {
  const needsDeferredEn =
    Boolean(loader.requiresDeferredEn) && getLocale() === "en" && !isDeferredEnglishCatalogLoaded();
  const loaded = loader.get();
  if (loaded && !needsDeferredEn) {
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
    const ensureController = (onReady?: (ctrl: SoundController) => void): void => {
      if (soundDisposed) return;
      if (controller) {
        onReady?.(controller);
        return;
      }
      const loaded = audioLoader.get();
      if (loaded) {
        controller = loaded.createSoundController();
        controller.setMuted(muted);
        onReady?.(controller);
        return;
      }
      void audioLoader
        .load()
        .then((mod) => {
          if (soundDisposed) return;
          if (!controller) {
            controller = mod.createSoundController();
            controller.setMuted(muted);
          }
          onReady?.(controller);
        })
        .catch(() => {
          // Best-effort audio; ignore load failure.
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
      unlock: () => {
        ensureController((ctrl) => ctrl.unlock());
      },
      play: (cue: AudioCue, options?: PlayCueOptions) => {
        if (muted) return;
        ensureController((ctrl) => ctrl.play(cue, options));
      },
      dispose: () => {
        soundDisposed = true;
        controller?.dispose();
        controller = null;
      },
    };
  };

  const sound = createLazySoundController();

  const getActiveCountry = (activeDb?: NameDatabase | null) =>
    room?.settings.country ?? activeDb?.country ?? DEFAULT_COUNTRY_CODE;

  const getActiveNormalizer = (activeDb?: NameDatabase | null) =>
    getCountryNormalizer(getActiveCountry(activeDb));

  // Application State
  let screen: AppScreen = "home";
  let role: AppRole = "host";
  let room: RoomState | null = null;
  let selectedHomeCountry: GameCountry = "IL";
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

  // Deep-link & saved session hints (?room= takes priority over ?daily= and ?mode=)
  const urlRoomCode = extractRoomCodeFromUrl(window.location.search) ?? "";
  let pendingDailyChallenge: DailyChallengeDeepLink | null = urlRoomCode
    ? null
    : extractDailyChallengeFromUrl(window.location.search);
  const urlLaunchMode =
    urlRoomCode || pendingDailyChallenge ? null : extractLaunchModeFromUrl(window.location.search);
  const urlCountry = extractCountryFromUrl(window.location.search);
  if (pendingDailyChallenge) {
    selectedHomeCountry = pendingDailyChallenge.country;
  } else if (urlCountry) {
    selectedHomeCountry = urlCountry;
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

  const toastController = createToastController(root, modalRoot);
  const toastRegion = toastController.element;
  const showToast = toastController.showToast;
  const syncToastBottomOffset = toastController.syncBottomOffset;
  const connectivity = createConnectivityController();
  const ownsPwaInstall = !options.pwaInstall;
  const pwaInstall = options.pwaInstall ?? createPwaInstallController();
  const ownsSwUpdate = !options.swUpdate;
  const swUpdate = options.swUpdate ?? createSwUpdateCoordinator({ reload: reloadPage });
  const SW_UPDATE_TOAST_TAG = "sw-update";

  const syncUpdateToastVisibility = (forceRefreshCopy = false): void => {
    if (disposed) return;
    const state = swUpdate.getState();
    if (state.shouldShowPrompt) {
      if (forceRefreshCopy || toastController.getActiveTag() !== SW_UPDATE_TOAST_TAG) {
        showToast(t("pwa.updateAvailableToast"), {
          action: {
            label: t("pwa.updateAction"),
            ariaLabel: t("pwa.updateActionAria"),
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
            activeModal = null;
            reopenActiveModalForLocale = null;
            syncToastBottomOffset(false);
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
      mountedView?.lobby?.patch(room, peerStatus, activeBlocked);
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
      "aria-label": t("nav.openAria"),
      title: t("nav.open"),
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

  const openHowToPlayModalForCurrentContext = (): void => {
    openDeferredModal({
      open: (mod) =>
        mod.openHowToPlayModal(
          modalRoot,
          () => {
            activeModal = null;
            reopenActiveModalForLocale = null;
            syncToastBottomOffset(false);
          },
          room ? resolveGameCountry(room.settings.country) : selectedHomeCountry,
        ),
      reopenForLocale: openHowToPlayModalForCurrentContext,
      getErrorMessage: () => t("nav.helpErr"),
    });
  };

  const openIosInstallGuideModalForCurrentContext = (): void => {
    openDeferredModal({
      guard: () => !pwaInstall.getState().isInstalled,
      open: (mod) =>
        mod.openIosInstallGuideModal(modalRoot, () => {
          activeModal = null;
          reopenActiveModalForLocale = null;
          syncToastBottomOffset(false);
        }),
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

  const langHeSegment = el("span", { text: t("nav.langHeCode") });
  const langDivider = el("span", {
    className: "text-slate-500 font-normal",
    text: " | ",
  });
  const langEnSegment = el("span", { text: "EN" });

  const langSwitcherBtn = el(
    "button",
    {
      id: "btn-lang-switcher",
      className:
        "min-h-[44px] min-w-[44px] px-2.5 sm:px-3 rounded-xl glass-pill hover:bg-slate-800/90 text-xs font-bold inline-flex items-center justify-center gap-1 whitespace-nowrap shrink-0 transition",
      attrs: {
        type: "button",
        dir: "ltr",
        "aria-pressed": String(getLocale() === "en"),
        "aria-label": getLocale() === "en" ? t("nav.langHeAria") : t("nav.langEnAria"),
        title: t("nav.langTitle"),
      },
      dataset: { uiLocale: getLocale() },
      on: {
        click: () => {
          sound.unlock();
          const nextLocale: UiLocale = getLocale() === "en" ? "he" : "en";
          const localeOptions =
            nextLocale === "en" && (screen === "room" || Boolean(activeModal))
              ? { includeDeferred: true }
              : undefined;
          void setLocale(nextLocale, localeOptions)
            .then(() => {
              if (!disposed) {
                announcePolite(t("nav.langSwitched"));
              }
            })
            .catch(() => {
              // Locale chunk load failure; keep current locale active
            });
        },
      },
    },
    langHeSegment,
    langDivider,
    langEnSegment,
  );

  const syncLangSwitcherButton = (): void => {
    const locale = getLocale();
    const isEn = locale === "en";
    const inRoom = screen === "room" && room !== null;
    langSwitcherBtn.dataset.uiLocale = locale;
    langSwitcherBtn.setAttribute("aria-pressed", String(isEn));
    langSwitcherBtn.setAttribute("aria-label", isEn ? t("nav.langHeAria") : t("nav.langEnAria"));
    langSwitcherBtn.setAttribute("title", t("nav.langTitle"));
    langSwitcherBtn.className = `min-h-[44px] min-w-[44px] ${inRoom ? "px-0 sm:px-3" : "px-2.5 sm:px-3"} rounded-xl glass-pill hover:bg-slate-800/90 text-xs font-bold inline-flex items-center justify-center gap-1 whitespace-nowrap shrink-0 transition`;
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
    muteBtn.setAttribute("aria-pressed", String(muted));
    muteBtn.setAttribute("aria-label", muted ? t("nav.unmute") : t("nav.mute"));
    muteBtn.setAttribute("title", muted ? t("nav.unmuteTitle") : t("nav.muteTitle"));
    muteBtn.replaceChildren(
      icon(muted ? VolumeX : Volume2, muted ? "w-5 h-5 text-rose-300" : "w-5 h-5 text-emerald-300"),
    );
  };

  muteBtn.addEventListener("click", () => {
    sound.unlock();
    const nextMuted = sound.toggleMuted();
    syncMuteButton();
    showToast(nextMuted ? t("nav.mutedToast") : t("nav.unmutedToast"));
  });
  syncMuteButton();

  const skipLink = el("a", {
    id: "skip-to-main",
    className:
      "sr-only focus:not-sr-only focus:fixed focus:top-3 focus:start-3 focus:z-50 focus:inline-flex focus:items-center focus:justify-center focus:min-h-[44px] focus:px-4 focus:py-2 focus:rounded-xl focus:bg-amber-400 focus:text-slate-950 focus:font-black focus:text-sm focus:shadow-xl focus:outline-2 focus:outline-offset-2 focus:outline-white",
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
    muteBtn,
  );

  const topNav = el(
    "nav",
    {
      className:
        "relative z-20 w-full max-w-5xl mx-auto px-3 sm:px-4 pt-3 pb-1 flex flex-wrap sm:flex-nowrap items-center justify-between gap-x-1.5 gap-y-1.5 sm:gap-2",
      attrs: { "aria-label": t("nav.topBarAria") },
    },
    headerStartGroup,
    headerStatusStrip,
    headerEndGroup,
  );

  const handleHostReconnect = (): void => {
    if (disposed || !room || role !== "host" || isSoloSession || !hostTransport) return;
    sound.unlock();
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
    const alertStatus = isLiveMultiplayerHost && isHostAlertStatus(peerStatus) ? peerStatus : null;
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
        const latestAlert =
          screen === "room" &&
          room !== null &&
          role === "host" &&
          !isSoloSession &&
          isHostAlertStatus(peerStatus)
            ? peerStatus
            : null;
        ensureHostStatusBanner(mod.createHostStatusBanner).update(latestAlert);
      })
      .catch(() => {
        // Best-effort status banner; ignore load failure.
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
        // Best-effort ephemeral reaction overlay; ignore load failure.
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
        (headerLockBtn.hidden && headerLockBtn.contains(activeEl)))
    ) {
      const heading = screenMount.querySelector<HTMLElement>("h1");
      if (heading) {
        heading.tabIndex = -1;
        heading.focus({ preventScroll: true });
      } else {
        screenMount.focus({ preventScroll: true });
      }
    }
    if (showHeaderLock && room) {
      const locked = Boolean(room.isLocked);
      if (locked !== lastHeaderLockState) {
        lastHeaderLockState = locked;
        headerLockBtn.setAttribute("aria-pressed", String(locked));
        headerLockBtn.setAttribute("aria-label", locked ? t("nav.lockedAria") : t("nav.openAria"));
        headerLockBtn.setAttribute("title", locked ? t("nav.locked") : t("nav.open"));
        headerLockBtn.dataset.roomLocked = String(locked);
        const lockBase =
          "min-h-[44px] min-w-[44px] px-0 sm:px-3.5 rounded-xl text-xs sm:text-sm font-bold inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 transition";
        headerLockBtn.className = locked
          ? `${lockBase} bg-amber-400/20 hover:bg-amber-400/30 border border-amber-400/55 text-amber-200`
          : `${lockBase} glass-pill hover:bg-slate-800/90 text-slate-200`;
        headerLockBtn.replaceChildren(
          icon(
            locked ? Lock : LockOpen,
            locked ? "w-4 h-4 text-amber-300 shrink-0" : "w-4 h-4 text-slate-300 shrink-0",
          ),
          el("span", {
            className: "hidden sm:inline whitespace-nowrap",
            text: locked ? t("nav.locked") : t("nav.open"),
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

  // Global first-gesture Web Audio unlock & `Alt+M` mute shortcut
  const onFirstGesture = (): void => {
    sound.unlock();
  };
  document.addEventListener("pointerdown", onFirstGesture, { once: true });

  const onGlobalKeyDown = (ev: KeyboardEvent): void => {
    sound.unlock();
    if (ev.repeat) return;
    const isAltOnly = ev.altKey && !ev.ctrlKey && !ev.metaKey && !ev.shiftKey;
    const isMuteKey = ev.code === "KeyM" || ev.key === "m" || ev.key === "M" || ev.key === "\u05E6";
    if (isAltOnly && isMuteKey) {
      if (activeModal || reconnectOverlay || modalRoot.querySelector("dialog[open]")) {
        return;
      }
      const target = ev.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select" || target?.isContentEditable) {
        return;
      }
      ev.preventDefault();
      const nextMuted = sound.toggleMuted();
      syncMuteButton();
      showToast(nextMuted ? t("nav.mutedToast") : t("nav.unmutedToast"));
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
    mountedView = null;
    reactionOverlay?.clear();
    stopConfetti();
    toastController.handleScreenUnmount();
  };

  const isReactionPhase = (phase: RoundPhase | null | undefined): boolean =>
    phase === "results" || phase === "podium";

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
    } else if (senderId === localPlayerId) {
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
      const hostSenderId = localPlayerId ?? `host_${room.code}`;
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
    saveHostSession({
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
    const scoringForRanks = scoringLoader.get();
    previousRanks =
      room.round <= 1 || !scoringForRanks
        ? new Map()
        : new Map(
            scoringForRanks
              .rankLeaderboard(Object.values(room.players), undefined, room.settings.country)
              .map((e) => [e.player.id, e.rank]),
          );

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

    const targetRound = room.round;
    const roundSubs = room.submissions[targetRound] ?? {};
    const activePendingBots = Object.values(room.players).filter(
      (p) => p.isBot && !p.joinedMidRound && !getOwnRecordValue(roundSubs, p.id),
    );
    if (activePendingBots.length === 0) return;

    const resolvedDb = activeDb ?? getSyncDb(resolveGameCountry(room.settings.country));
    const normalizer = getActiveNormalizer(resolvedDb);
    const alreadyPicked = new Set<string>(
      Object.values(roundSubs).map((s) => normalizer.toDedupeKey(s.normalizedName)),
    );
    const now = Date.now();

    for (const bot of activePendingBots) {
      const preselected =
        room.round === pendingBotGuessesRound && room.roundToken === pendingBotGuessesToken
          ? pendingBotGuesses.get(bot.id)
          : undefined;
      const botsMod = botsLoader.get();
      const guess =
        preselected ??
        (resolvedDb && botsMod
          ? botsMod.pickBotGuess(
              room.constraint,
              bot.botDifficulty ?? room.settings.botDifficulty,
              resolvedDb,
              alreadyPicked,
              undefined,
              normalizer.country,
            )
          : undefined);
      if (!guess) continue;
      const trimmed = String(guess || "")
        .trim()
        .slice(0, 60);
      if (!trimmed) continue;

      const normalized = normalizer.normalize(trimmed);
      alreadyPicked.add(normalizer.toDedupeKey(normalized));
      roundSubs[bot.id] = {
        playerId: bot.id,
        rawName: trimmed,
        normalizedName: normalized,
        submittedAt: now,
      };
      if (!room.submittedPlayerIds.includes(bot.id)) {
        room.submittedPlayerIds = [...room.submittedPlayerIds, bot.id];
      }
      pendingBotGuesses.delete(bot.id);
    }

    room.submissions[targetRound] = roundSubs;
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
  };

  const togglePauseRound = (): void => {
    if (!room || role !== "host") return;
    if (room.isPaused) {
      resumeRound();
    } else {
      pauseRound();
    }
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
        startSyncedPhaseTimer("input", nextRemainingMs, nextTotalMs, room.roundToken);
      }
    } else {
      room.roundEndsAt = null;
      timerTotalDurationMs = Math.max(1000, nextTotalMs);
    }

    broadcastHostRoom();
    mountedView?.input?.patchRoom(room);
    mountedView?.input?.updateTimer(nextRemainingMs, nextTotalMs);
  };

  const canAutoAdvanceFromResults = (targetRoom: RoomState): boolean => {
    if (isSoloSession || activeDailyChallenge) return false;
    if (targetRoom.phase !== "results" || targetRoom.scoringError) return false;
    const autoAdvanceSec = resolveResultsAutoAdvanceSec(targetRoom.settings, {
      soloMode: isSoloSession,
      dailyChallenge: Boolean(activeDailyChallenge),
    });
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
    broadcastHostRoom();
    mountedView?.results?.patch(room);
    mountedView?.results?.updateAutoAdvanceTimer(0, 0);
  };

  const startResultsAutoAdvanceIfEligible = (): void => {
    if (!room || role !== "host") return;
    if (!canAutoAdvanceFromResults(room)) return;
    if (resultsAutoAdvanceStartedToken === room.roundToken) return;

    const autoAdvanceSec = resolveResultsAutoAdvanceSec(room.settings, {
      soloMode: isSoloSession,
      dailyChallenge: Boolean(activeDailyChallenge),
    });
    const durationMs = autoAdvanceSec * 1000;
    if (durationMs <= 0) return;

    resultsAutoAdvanceStartedToken = room.roundToken;
    resultsAutoAdvancePauseReason = null;
    room.isPaused = false;
    room.roundRemainingMs = durationMs;
    room.roundTotalDurationMs = durationMs;
    room.roundEndsAt = Date.now() + durationMs;

    startSyncedPhaseTimer("results", durationMs, durationMs, room.roundToken);
    broadcastHostRoom();
    mountedView?.results?.patch(room);
    mountedView?.results?.updateAutoAdvanceTimer(durationMs, durationMs);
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

    broadcastHostRoom();
    mountedView?.results?.patch(room);
    mountedView?.results?.updateAutoAdvanceTimer(remainingMs, room.roundTotalDurationMs);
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
    const autoAdvanceSec = resolveResultsAutoAdvanceSec(room.settings, {
      soloMode: isSoloSession,
      dailyChallenge: Boolean(activeDailyChallenge),
    });
    const totalMs = Math.max(1000, room.roundTotalDurationMs || autoAdvanceSec * 1000);

    room.isPaused = false;
    resultsAutoAdvancePauseReason = null;

    if (remainingMs <= 0) {
      advanceFromResults();
      return;
    }

    room.roundEndsAt = Date.now() + remainingMs;
    startSyncedPhaseTimer("results", remainingMs, totalMs, room.roundToken);
    broadcastHostRoom();
    mountedView?.results?.patch(room);
    mountedView?.results?.updateAutoAdvanceTimer(remainingMs, totalMs);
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
    const autoAdvanceSec = resolveResultsAutoAdvanceSec(room.settings, {
      soloMode: isSoloSession,
      dailyChallenge: Boolean(activeDailyChallenge),
    });
    const baseTotalMs =
      room.roundTotalDurationMs > 0 ? room.roundTotalDurationMs : autoAdvanceSec * 1000;
    const nextTotalMs = baseTotalMs + RESULTS_AUTO_ADVANCE_EXTENSION_MS;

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
        startSyncedPhaseTimer("results", nextRemainingMs, nextTotalMs, room.roundToken);
      }
    } else {
      room.roundEndsAt = null;
      timerTotalDurationMs = Math.max(1000, nextTotalMs);
    }

    broadcastHostRoom();
    mountedView?.results?.patch(room);
    mountedView?.results?.updateAutoAdvanceTimer(nextRemainingMs, nextTotalMs);
  };

  const maybeAdvanceInputRound = (): void => {
    if (!room) return;
    if (roomEngineLoader.get()?.areAllActiveSubmitted(room)) {
      void finalizeRound();
    } else if (areAllActiveHumansSubmitted(room)) {
      fastForwardPendingBots();
    }
  };

  const syncHostAfterPlayerDeparture = (): void => {
    if (
      room &&
      room.phase === "results" &&
      !canAutoAdvanceFromResults(room) &&
      (phaseTimerInterval !== null || room.roundTotalDurationMs > 0 || room.isPaused)
    ) {
      stopResultsAutoAdvance();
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

  const applyRoundResultsToRoom = (
    targetRoom: RoomState,
    targetRound: number,
    results: readonly RoundResult[],
  ): void => {
    targetRoom.roundResults[targetRound] = [...results];

    const duplicateGroups = new Set<string>();
    for (const res of results) {
      const player = getOwnRecordValue(targetRoom.players, res.playerId);
      if (!player) continue;

      player.score += res.points;

      if (res.status === "valid") {
        player.validRounds += 1;
        if (res.rank === 1) {
          player.streak += 1;
          player.firstPlaceCount += 1;
        } else {
          player.streak = 0;
        }
        if (res.count > 0) {
          player.bestRarityCount =
            player.bestRarityCount === null
              ? res.count
              : Math.min(player.bestRarityCount, res.count);

          if (!targetRoom.rarestOverall || res.count < targetRoom.rarestOverall.count) {
            targetRoom.rarestOverall = createNameHighlightRecord(res, targetRound);
          }
          updateMostCommonHighlight(targetRoom, res, targetRound);
        }
      } else {
        player.streak = 0;
        if (res.status === "duplicate") {
          duplicateGroups.add(res.canonicalName || res.submittedName);
          updateMostCommonHighlight(targetRoom, res, targetRound);
        }
      }
    }

    targetRoom.totalDuplicateCollisions += duplicateGroups.size;
    const scoringForAwards = scoringLoader.get();
    if (scoringForAwards) {
      targetRoom.mostConsistentPlayer = scoringForAwards.computeMostConsistent(targetRoom);
    }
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
    let failureStage: ScoringErrorKind = "db_load_failed";
    try {
      const activeDb = await ensureHostDb(resolveGameCountry(room.settings.country));
      if (isStaleFinalizingRound()) {
        return;
      }
      failureStage = "scoring_failed";
      const scoringMod = await scoringLoader.load();
      if (isStaleFinalizingRound()) {
        return;
      }
      if (shouldFlushBots) {
        flushPendingBotGuesses(activeDb, true);
      }
      const submissions = room.submissions[targetRound] ?? {};
      results = await scoringMod.scoreRound(
        activePlayers,
        submissions,
        room.constraint,
        activeDb,
        getActiveCountry(activeDb),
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
    applyRoundResultsToRoom(room, targetRound, results);
    room.isFinalizingRound = false;
    room.isPaused = false;
    room.roundRemainingMs = 0;
    room.roundTotalDurationMs = 0;
    room.roundEndsAt = null;
    resultsAutoAdvancePauseReason = null;
    room.phase = "results";
    broadcastHostRoom({ immediateStorage: true });
    syncScreenView();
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
    applyRoundResultsToRoom(room, targetRound, []);
    room.isFinalizingRound = false;
    room.isPaused = false;
    room.roundRemainingMs = 0;
    room.roundTotalDurationMs = 0;
    room.roundEndsAt = null;
    resultsAutoAdvancePauseReason = null;
    room.phase = "results";
    broadcastHostRoom({ immediateStorage: true });
    syncScreenView();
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
      if (activeDailyChallenge && localPlayerId) {
        const soloPlayer = getOwnRecordValue(room.players, localPlayerId);
        if (soloPlayer) {
          const standings = scoringMod
            ? scoringMod.rankLeaderboard(
                Object.values(room.players),
                undefined,
                room.settings.country,
              )
            : [];
          const soloEntry = standings.find((entry) => entry.player.id === localPlayerId);
          const rounds = scoringMod
            ? scoringMod.extractDailyRoundOutcomes(room, localPlayerId, DAILY_ROUNDS_COUNT)
            : [];
          const recorded = recordDailyChallengeResult(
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
          lastDailyPodiumInfo = {
            dateKey: activeDailyChallenge.dateKey,
            puzzleNumber: activeDailyChallenge.puzzleNumber,
            score: recorded.result.score,
            streak: getEffectiveDailyStreak(recorded.state, todayDateKey),
            bestStreak: recorded.state.bestStreak,
            rounds: recorded.result.rounds,
            challenger: activeDailyChallenge.challenger ?? null,
          };
        }
      } else if (isSoloSession && localPlayerId) {
        const soloPlayer = getOwnRecordValue(room.players, localPlayerId);
        if (soloPlayer) {
          const standings = scoringMod
            ? scoringMod.rankLeaderboard(
                Object.values(room.players),
                undefined,
                room.settings.country,
              )
            : [];
          const soloEntry = standings.find((entry) => entry.player.id === localPlayerId);
          const matchRarest = findPlayerRarestValidName(room, localPlayerId);
          lastSoloMatchRarest = matchRarest;
          lastSoloPodiumRecord = recordSoloGameResult(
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
    lastDailyPodiumInfo = null;
    lastSoloPodiumRecord = null;
    lastSoloMatchRarest = null;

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
        mountedView?.lobby?.patch(room, peerStatus);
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
      if (
        !canAutoAdvanceFromResults(room) &&
        (phaseTimerInterval !== null || room.roundTotalDurationMs > 0 || room.isPaused)
      ) {
        stopResultsAutoAdvance();
      } else {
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
        mountedView?.lobby?.patch(room, peerStatus, getActiveBlockedPlayers());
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

  const createAppHostTransport = (
    createTransport: typeof import("@/network/hostTransport").createHostTransport,
  ): HostTransport =>
    createTransport({
      onBatchStart: () => {
        hostBatchDepth += 1;
      },
      onBatchEnd: () => {
        if (hostBatchDepth <= 0) return;
        hostBatchDepth -= 1;
        if (hostBatchDepth > 0) return;

        const shouldPersistImmediately = hostBatchPendingImmediateStorage;
        const shouldScheduleStorage = hostBatchPendingScheduledStorage;
        const shouldPatchView = hostBatchPendingViewPatch;
        resetHostBatchPending();

        if (disposed || !room || role !== "host") return;

        if (!isSoloSession) {
          if (shouldPersistImmediately) {
            persistHostSessionNow();
          } else if (shouldScheduleStorage) {
            scheduleHostStorageSave();
          }
        }

        if (shouldPatchView) {
          applyActiveRoomViewPatch();
        }
      },
      onPeerStatusChange: (status, activeCode) => {
        if (disposed || !room || role !== "host") return;
        const wasDropped = hostHadConnectionDrop;
        peerStatus = status;
        if (isHostAlertStatus(status)) {
          hostHadConnectionDrop = true;
        } else if (status === "ready" && wasDropped) {
          hostHadConnectionDrop = false;
          if (!isSoloSession) {
            showToast(t("app.reconnected"));
          }
        }
        if (activeCode && room.code !== activeCode) {
          room.code = activeCode;
          syncHeaderChrome();
        } else {
          syncHostStatusBanner();
        }
        mountedView?.lobby?.patch(room, peerStatus);
      },
      onRoomCodeChanged: (newCode) => {
        if (disposed || !room || role !== "host") return;
        const oldHostId = hostPlayerIdFor(room.code);
        const newHostId = hostPlayerIdFor(newCode);
        const existingHost = getOwnRecordValue(room.players, oldHostId);
        if (existingHost) {
          delete room.players[oldHostId];
          room.players[newHostId] = { ...existingHost, id: newHostId };
          localPlayerId = newHostId;
        }
        room.code = newCode;
        syncHeaderChrome();
        broadcastHostRoom({ immediateStorage: true });
        mountedView?.lobby?.patch(room, peerStatus);
      },
      onClientJoin: (playerId, nickname, isRejoin, avatar, asSpectator) => {
        const reject = (
          reasonCode: JoinRejectReasonCode,
          extra?: { canSpectate?: boolean; spectatorCount?: number },
        ) => ({
          accepted: false as const,
          reasonCode,
          reason: localizeJoinRejectCode(reasonCode, Boolean(extra?.canSpectate)),
          ...extra,
        });
        if (!room || role !== "host") return reject("ROOM_INACTIVE");
        if (!isSafeIdentifier(playerId, 2, 64)) return reject("INVALID_PLAYER_ID");
        if (isReservedLocalPlayerId(playerId)) return reject("RESERVED_PLAYER_ID");
        if (!room.spectators) {
          room.spectators = {};
        }

        // 1. Returning player authenticated via REJOIN: restore connected without touching joinedMidRound/score/streak
        const existing = getOwnRecordValue(room.players, playerId);
        if (existing) {
          if (existing.isHost || existing.isBot) return reject("RESERVED_PLAYER_ID");
          if (!isRejoin) return reject("DUPLICATE_PLAYER_ID");
          existing.connected = true;
          existing.ready = false;
          if (room.phase === "lobby" && avatar) {
            if (isValidAvatarEmoji(avatar.emoji)) existing.avatarEmoji = avatar.emoji;
            if (isValidAvatarColor(avatar.color)) existing.avatarColor = avatar.color;
          }
          broadcastHostRoom({ immediateStorage: true });
          patchActiveRoomView();
          const roomEngine = roomEngineLoader.get();
          if (!roomEngine) return reject("ROOM_INACTIVE");
          return {
            accepted: true,
            role: "player",
            assignedNickname: existing.nickname,
            room: roomEngine.sanitizeRoomForPeer(room, playerId),
          };
        }

        // 2. Returning spectator authenticated via REJOIN
        const existingSpectator = getOwnRecordValue(room.spectators, playerId);
        if (existingSpectator) {
          if (!isRejoin) return reject("DUPLICATE_SPECTATOR_ID");
          if (isPlayerBlockedFromRoom(playerId, existingSpectator.nickname)) {
            return reject("PLAYER_BLOCKED", { canSpectate: false });
          }
          existingSpectator.connected = true;
          broadcastHostRoom({ immediateStorage: true });
          if (hostBatchDepth === 0) {
            syncHeaderChrome();
          }
          patchActiveRoomView();
          const roomEngine = roomEngineLoader.get();
          if (!roomEngine) return reject("ROOM_INACTIVE");
          return {
            accepted: true,
            role: "spectator",
            assignedNickname: existingSpectator.nickname,
            room: roomEngine.sanitizeRoomForPeer(room, playerId),
          };
        }

        // 3. Enforce kick blocklist for both players and spectators
        if (isPlayerBlockedFromRoom(playerId, nickname)) {
          return reject("PLAYER_BLOCKED", { canSpectate: false });
        }

        const roomEngine = roomEngineLoader.get();
        if (!roomEngine) return reject("ROOM_INACTIVE");
        const allowSpectators = room.settings.allowSpectators !== false;
        const totalSpectators = Object.keys(room.spectators).length;
        const connectedSpectators = roomEngine.getConnectedSpectatorCount(room);
        const canAcceptSpectator = allowSpectators && totalSpectators < MAX_SPECTATORS_PER_ROOM;

        // 4. Explicit spectator join request
        if (asSpectator) {
          if (!allowSpectators) {
            return reject("SPECTATORS_DISABLED", {
              canSpectate: false,
              spectatorCount: connectedSpectators,
            });
          }
          if (totalSpectators >= MAX_SPECTATORS_PER_ROOM) {
            return reject("SPECTATORS_FULL", {
              canSpectate: false,
              spectatorCount: connectedSpectators,
            });
          }
          const assignedNickname = roomEngine.disambiguateNickname(
            nickname || getDefaultSpectatorNickname(),
            room.players,
            undefined,
            getActiveUiLocale(),
          );
          const spectator: Spectator = {
            id: playerId,
            nickname: assignedNickname,
            connected: true,
            joinedAt: Date.now(),
          };
          room.spectators[playerId] = spectator;
          broadcastHostRoom({ immediateStorage: true });
          if (hostBatchDepth === 0) {
            syncHeaderChrome();
          }
          patchActiveRoomView();
          return {
            accepted: true,
            role: "spectator",
            assignedNickname,
            room: roomEngine.sanitizeRoomForPeer(room, playerId),
          };
        }

        if (room.isLocked) {
          return reject("ROOM_LOCKED", {
            canSpectate: canAcceptSpectator,
            spectatorCount: connectedSpectators,
          });
        }

        if (Object.keys(room.players).length >= MAX_PLAYERS_PER_ROOM) {
          return reject("ROOM_FULL", {
            canSpectate: canAcceptSpectator,
            spectatorCount: connectedSpectators,
          });
        }

        const assignedNickname = roomEngine.disambiguateNickname(
          nickname,
          room.players,
          undefined,
          getActiveUiLocale(),
        );
        const midRound =
          room.phase === "countdown" || room.phase === "input" || room.phase === "finalizing";
        const fallbackAvatar = getFallbackAvatar(playerId);

        const player: Player = {
          id: playerId,
          nickname: assignedNickname,
          score: 0,
          isBot: false,
          isHost: false,
          avatarEmoji: isValidAvatarEmoji(avatar?.emoji) ? avatar.emoji : fallbackAvatar.emoji,
          avatarColor: isValidAvatarColor(avatar?.color) ? avatar.color : fallbackAvatar.color,
          connected: true,
          joinedMidRound: midRound,
          ready: false,
          streak: 0,
          validRounds: 0,
          firstPlaceCount: 0,
          bestRarityCount: null,
        };
        room.players[playerId] = player;
        playCue("join");
        broadcastHostRoom({ immediateStorage: true });
        patchActiveRoomView();

        return {
          accepted: true,
          role: "player",
          assignedNickname,
          room: roomEngine.sanitizeRoomForPeer(room, playerId),
        };
      },
      onClientUpdateAvatar: (playerId, avatarEmoji, avatarColor) => {
        if (!room || role !== "host" || room.phase !== "lobby") return;
        if (isReservedLocalPlayerId(playerId)) return;
        if (getOwnRecordValue(room.spectators, playerId)) return;
        if (!isValidAvatarEmoji(avatarEmoji) || !isValidAvatarColor(avatarColor)) return;
        const target = getOwnRecordValue(room.players, playerId);
        if (!target || target.isHost || target.isBot) return;
        if (target.avatarEmoji === avatarEmoji && target.avatarColor === avatarColor) return;
        target.avatarEmoji = avatarEmoji;
        target.avatarColor = avatarColor;
        broadcastHostRoom();
        patchActiveRoomView();
      },
      onClientUpdateNickname: (playerId, nextNickname) => {
        if (!room || role !== "host" || room.phase !== "lobby") return;
        if (isReservedLocalPlayerId(playerId)) return;
        if (getOwnRecordValue(room.spectators, playerId)) return;
        const trimmed = nextNickname.trim().slice(0, 18);
        if (trimmed.length < 2) return;
        const target = getOwnRecordValue(room.players, playerId);
        if (!target || target.isHost || target.isBot) return;
        const roomEngine = roomEngineLoader.get();
        if (!roomEngine) return;
        const resolved = roomEngine.disambiguateNickname(
          trimmed,
          room.players,
          playerId,
          getActiveUiLocale(),
        );
        if (target.nickname === resolved && trimmed === resolved) return;
        target.nickname = resolved;
        broadcastHostRoom();
        patchActiveRoomView();
      },
      onClientSetReady: (playerId, ready) => {
        if (!room || role !== "host" || room.phase !== "lobby") return;
        if (isReservedLocalPlayerId(playerId)) return;
        if (getOwnRecordValue(room.spectators, playerId)) return;
        const target = getOwnRecordValue(room.players, playerId);
        if (!target || target.isHost || target.isBot || !target.connected) return;
        if (Boolean(target.ready) === ready) return;
        target.ready = ready;
        broadcastHostRoom();
        patchActiveRoomView();
      },
      onClientClaimSeat: (playerId, requestedNickname, avatar) => {
        const rejectClaim = (reasonCode: JoinRejectReasonCode) => ({
          accepted: false as const,
          reasonCode,
          reason: localizeJoinRejectCode(reasonCode, false),
        });
        if (!room || role !== "host") return rejectClaim("ROOM_INACTIVE");
        const roomEngine = roomEngineLoader.get();
        if (!roomEngine) return rejectClaim("ROOM_INACTIVE");
        if (!isSafeIdentifier(playerId, 2, 64)) return rejectClaim("INVALID_PLAYER_ID");
        if (isReservedLocalPlayerId(playerId)) return rejectClaim("RESERVED_PLAYER_ID");
        if (room.phase !== "lobby") return rejectClaim("CLAIM_SEAT_LOBBY_ONLY");
        if (room.isLocked) return rejectClaim("ROOM_LOCKED");
        const existingSpectator = getOwnRecordValue(room.spectators, playerId);
        if (!existingSpectator) return rejectClaim("CLAIM_SEAT_SPECTATORS_ONLY");
        const trimmedRequested = requestedNickname?.trim().slice(0, 18) ?? "";
        const desiredNickname =
          trimmedRequested.length >= 2 ? trimmedRequested : existingSpectator.nickname;
        if (
          isPlayerBlockedFromRoom(playerId, desiredNickname) ||
          isPlayerBlockedFromRoom(playerId, existingSpectator.nickname)
        ) {
          return rejectClaim("PLAYER_BLOCKED");
        }
        if (Object.keys(room.players).length >= MAX_PLAYERS_PER_ROOM) {
          return rejectClaim("ROOM_FULL");
        }

        const assignedNickname = roomEngine.disambiguateNickname(
          desiredNickname,
          room.players,
          undefined,
          getActiveUiLocale(),
        );
        const fallbackAvatar = getFallbackAvatar(playerId);
        if (room.spectators) {
          delete room.spectators[playerId];
        }
        const player: Player = {
          id: playerId,
          nickname: assignedNickname,
          score: 0,
          isBot: false,
          isHost: false,
          avatarEmoji: isValidAvatarEmoji(avatar?.emoji) ? avatar.emoji : fallbackAvatar.emoji,
          avatarColor: isValidAvatarColor(avatar?.color) ? avatar.color : fallbackAvatar.color,
          connected: true,
          ready: false,
          joinedMidRound: false,
          streak: 0,
          validRounds: 0,
          firstPlaceCount: 0,
          bestRarityCount: null,
        };
        room.players[playerId] = player;
        playCue("join");
        broadcastHostRoom({ immediateStorage: true });
        if (hostBatchDepth === 0) {
          syncHeaderChrome();
        }
        patchActiveRoomView();
        return {
          accepted: true,
          role: "player",
          assignedNickname,
          room: roomEngine.sanitizeRoomForPeer(room, playerId),
        };
      },
      onClientSubmit: (playerId, targetRound, guess) => {
        if (!room || role !== "host") return;
        if (isReservedLocalPlayerId(playerId)) return;
        if (getOwnRecordValue(room.spectators, playerId)) return;
        const sender = getOwnRecordValue(room.players, playerId);
        if (!sender || sender.isHost || sender.isBot) return;
        recordHostSubmission(playerId, targetRound, guess);
      },
      onClientReaction: (playerId, emoji) => {
        if (!room || role !== "host") return;
        if (isReservedLocalPlayerId(playerId)) return;
        dispatchHostReactionBurst(playerId, emoji);
      },
      onClientLeave: (playerId) => {
        if (!room || role !== "host") return;
        if (isReservedLocalPlayerId(playerId)) return;
        if (room.spectators && getOwnRecordValue(room.spectators, playerId)) {
          delete room.spectators[playerId];
          broadcastHostRoom();
          if (hostBatchDepth === 0) {
            syncHeaderChrome();
          }
          patchActiveRoomView();
          return;
        }
        const leaving = getOwnRecordValue(room.players, playerId);
        if (!leaving || leaving.isHost || leaving.isBot) return;
        delete room.players[playerId];
        room.submittedPlayerIds = room.submittedPlayerIds.filter((id) => id !== playerId);
        syncHostAfterPlayerDeparture();
      },
      onPeerDisconnected: (playerId) => {
        if (!room || role !== "host") return;
        if (isReservedLocalPlayerId(playerId)) return;
        const spec = getOwnRecordValue(room.spectators, playerId);
        if (spec) {
          spec.connected = false;
          broadcastHostRoom();
          if (hostBatchDepth === 0) {
            syncHeaderChrome();
          }
          patchActiveRoomView();
          return;
        }
        const p = getOwnRecordValue(room.players, playerId);
        if (!p || p.isHost || p.isBot) return;
        p.connected = false;
        p.ready = false;
        syncHostAfterPlayerDeparture();
      },
    });

  const startDeferredHostTransport = (startTransport: (transport: HostTransport) => void): void => {
    const transportGen = ++transportGeneration;
    runDeferredModule(
      hostTransportLoader,
      (mod, isAsync) => {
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
        const transport = createAppHostTransport(mod.createHostTransport);
        hostTransport = transport;
        startTransport(transport);
        if (isAsync) {
          broadcastHostRoom({ immediateStorage: true });
        }
      },
      (err) => {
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
          mountedView?.lobby?.patch(room, peerStatus);
        }
        showToast(t("app.transportLoadErr"));
      },
    );
  };

  const showSessionLoadRecovery = (recoveryKey: string, onRetry: () => void): void => {
    if (mountedView?.key === recoveryKey && mountedView.recovery) {
      mountedView.recovery.setBusy(false);
      mountedView.recovery.resetAnnouncement();
      mountedView.recovery.announceError();
      showToast(t("app.screenLoadErr"));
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
      const sessionCountry: GameCountry = preserved
        ? resolveGameCountry(preserved.settings.country)
        : resolveGameCountry(options.dailyChallenge?.country ?? selectedHomeCountry);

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

      const initialSettings: Partial<GameSettings> = options.dailyChallenge
        ? {
            country: sessionCountry,
            hostPlays: true,
            roundsCount: DAILY_ROUNDS_COUNT,
            roundDurationSec: 30,
            constraintMode: "classic",
            botDifficulty: "medium",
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
              country: sessionCountry,
              hostPlays: options.soloMode,
              botDifficulty: "medium",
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
      lastDailyPodiumInfo = null;
      lastSoloPodiumRecord = null;
      lastSoloMatchRarest = null;
      peerStatus = options.soloMode ? "offline" : "connecting";
      hostDisconnected = false;
      hostHadConnectionDrop = false;
      pendingPlayerSubmitRound = null;
      submittedSoundRound = -1;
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
              "medium",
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
                mountedView?.lobby?.patch(room, peerStatus);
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
      const restoredRoom = JSON.parse(JSON.stringify(saved.room)) as RoomState;
      restoredRoom.settings = {
        ...restoredRoom.settings,
        country: resolveGameCountry(restoredRoom.settings?.country),
      };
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
      restoredRoom.isLocked = Boolean(restoredRoom.isLocked);
      restoredRoom.spectators = restoredRoom.spectators ?? {};
      clearKickBlocklist();
      for (const player of Object.values(restoredRoom.players)) {
        if (!player.isBot && !player.isHost) {
          player.connected = false;
        } else {
          player.connected = true;
        }
      }
      for (const spectator of Object.values(restoredRoom.spectators)) {
        spectator.connected = false;
      }

      role = "host";
      room = restoredRoom;
      screen = "room";
      isSoloSession = false;
      activeDailyChallenge = null;
      lastDailyPodiumInfo = null;
      lastSoloPodiumRecord = null;
      lastSoloMatchRarest = null;
      peerStatus = "connecting";
      hostDisconnected = false;
      hostHadConnectionDrop = false;
      pendingPlayerSubmitRound = null;
      submittedSoundRound = -1;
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
      const scoringForResume = scoringLoader.get();
      previousRanks = scoringForResume
        ? new Map(
            scoringForResume
              .rankLeaderboard(
                Object.values(restoredRoom.players),
                undefined,
                restoredRoom.settings.country,
              )
              .map((e) => [e.player.id, e.rank]),
          )
        : new Map();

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
      homeError = { kind: "i18n", key: "offJ" };
      homeErrorField = null;
      homeCanSpectate = false;
      homeSpectatorCount = 0;
      const errorMessage = resolveHomeErrorMessage();
      mountedView?.home?.setOffline(true);
      mountedView?.home?.updateJoinStatus(false, errorMessage, null);
      showToast(errorMessage);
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
      homeError = { kind: "i18n", key: "app.invalidRoomCode" };
      homeErrorField = "room";
      homeCanSpectate = false;
      homeSpectatorCount = 0;
      mountedView?.home?.updateJoinStatus(false, resolveHomeErrorMessage(), homeErrorField);
      return;
    }
    if (!asSpectator && (nickname.length < 2 || nickname.length > 18)) {
      homeError = { kind: "i18n", key: "app.invalidNickname" };
      homeErrorField = "nick";
      homeCanSpectate = false;
      homeSpectatorCount = 0;
      mountedView?.home?.updateJoinStatus(false, resolveHomeErrorMessage(), homeErrorField);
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

    const startClientWithModule = (mod: typeof import("@/network/clientTransport")): void => {
      if (disposed || transportGen !== transportGeneration || !isJoining) {
        return;
      }
      clientTransport = mod.createClientTransport({
        onStatusChange: (status) => {
          if (disposed) return;
          peerStatus = status;
          if (status === "ready") {
            setReconnectOverlayVisible(false);
          } else {
            clearSeatClaimTimeout();
            if (status === "reconnecting" && screen === "room") {
              syncReconnectOverlay(
                clientTransport?.reconnectState ?? {
                  state: "reconnecting",
                  attempt: 1,
                  maxAttempts: 3,
                  reason: null,
                },
              );
            }
          }
          if (room && room.phase === "lobby") {
            mountedView?.lobby?.patch(room, peerStatus);
          }
        },
        onReconnectStateChange: (state) => {
          if (disposed) return;
          syncReconnectOverlay(state);
        },
        onJoinAck: (ack) => {
          if (disposed) return;
          clearJoinTimeout();
          clearSeatClaimTimeout();
          isJoining = false;

          if (!ack.accepted) {
            if (isRejoin) {
              clearPlayerSession();
              mountedView?.home?.clearResumeSession();
              if (allowFreshFallback && isInvalidReconnectTokenReason(ack)) {
                teardownTransports();
                joinExistingRoom(code, nickname, hasExplicitAvatar ? activeAvatar : undefined, {
                  allowFreshFallback: false,
                  asSpectator,
                });
                return;
              }
              updateUrlRoomParam(null);
              isDeepLinked = false;
              initialRoomCode = "";
              mountedView?.home?.clearDeepLink({ preserveRoomCode: true });
            }
            teardownTransports();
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
            return;
          }

          const prevRole = role;
          const resolvedClientRole: "player" | "spectator" =
            ack.role === "spectator"
              ? "spectator"
              : ack.role === "player"
                ? "player"
                : asSpectator
                  ? "spectator"
                  : "player";
          const promotedFromSpectator = prevRole === "spectator" && resolvedClientRole === "player";
          role = resolvedClientRole;
          const existingSession = loadPlayerSession();
          const finalNick = ack.assignedNickname || existingSession?.nickname || nickname;
          localPlayerId = ack.playerId;
          const syncedPromotedPlayer = ack.room
            ? getOwnRecordValue(ack.room.players, ack.playerId)
            : undefined;
          const resolvedAvatarEmoji =
            syncedPromotedPlayer?.avatarEmoji ??
            (promotedFromSpectator ? preferredAvatar.emoji : activeAvatar.emoji);
          const resolvedAvatarColor =
            syncedPromotedPlayer?.avatarColor ??
            (promotedFromSpectator ? preferredAvatar.color : activeAvatar.color);
          savePlayerSession({
            playerId: ack.playerId,
            roomCode: code,
            nickname: finalNick,
            role: resolvedClientRole,
            avatarEmoji: resolvedAvatarEmoji,
            avatarColor: resolvedAvatarColor,
            reconnectToken:
              ack.reconnectToken ?? existingSession?.reconnectToken ?? savedReconnectToken,
            savedAt: Date.now(),
          });
          updateUrlRoomParam(code);

          if (promotedFromSpectator) {
            syncHeaderChrome();
            showToast(t("app.seatClaimed"));
          }

          if (ack.room) {
            applyIncomingRoomSync(ack.room);
          } else {
            screen = "room";
            syncScreenView();
          }
        },
        onRoomSync: (incomingRoom, serverNow) => {
          if (disposed) return;
          clearJoinTimeout();
          isJoining = false;
          setReconnectOverlayVisible(false);
          applyIncomingRoomSync(incomingRoom, serverNow);
        },
        onKicked: (reason, reasonCode) => {
          if (disposed) return;
          clearPlayerSession();
          updateUrlRoomParam(null);
          isDeepLinked = false;
          initialRoomCode = "";
          leaveToHome();
          showToast(localizeKickReason(reason, reasonCode));
        },
        onReactionBurst: (burst) => {
          if (disposed || !room || !isReactionPhase(room.phase)) return;
          pushReactionBurst(burst);
        },
        onError: (errCode, message) => {
          if (disposed) return;
          clearJoinTimeout();
          clearSeatClaimTimeout();
          if (screen === "home") {
            if (errCode === "JOIN_REJECTED") {
              return;
            }
            isJoining = false;
            homeError = { kind: "wireError", code: errCode, message };
            homeErrorField = "form";
            homeCanSpectate = false;
            homeSpectatorCount = 0;
            mountedView?.home?.updateJoinStatus(false, resolveHomeErrorMessage(), homeErrorField);
          } else {
            mountedView?.lobby?.resetClaimPending?.();
            showToast(localizeWireError(errCode, message, "room"));
          }
        },
        onHostDisconnected: () => {
          if (disposed) return;
          clearSeatClaimTimeout();
          mountedView?.lobby?.resetClaimPending?.();
          if (screen === "room") {
            const transportState = clientTransport?.reconnectState;
            syncReconnectOverlay(
              transportState && transportState.state === "offline"
                ? transportState
                : {
                    state: "offline",
                    attempt: transportState?.attempt ?? 0,
                    maxAttempts: transportState?.maxAttempts ?? 3,
                    reason: transportState?.reason ?? "connection_lost",
                  },
            );
          }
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
    if (loadedClientTransport) {
      startClientWithModule(loadedClientTransport);
    } else {
      void clientTransportLoader
        .load()
        .then(startClientWithModule)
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
          homeError = { kind: "i18n", key: "app.clientLoadErr" };
          homeErrorField = "form";
          homeCanSpectate = false;
          homeSpectatorCount = 0;
          const errorMessage = resolveHomeErrorMessage();
          mountedView?.home?.updateJoinStatus(false, errorMessage, homeErrorField);
          showToast(errorMessage);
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

    const prevPhase = room?.phase ?? null;
    const prevRound = room?.round ?? 0;

    scoringLoader.prefetch();
    reactionsLoader.prefetch();
    if (room && prevPhase !== "results" && incoming.phase === "results") {
      const scoringForSync = scoringLoader.get();
      previousRanks =
        incoming.round <= 1 || !scoringForSync
          ? new Map()
          : new Map(
              scoringForSync
                .rankLeaderboard(Object.values(room.players), undefined, room.settings.country)
                .map((e) => [e.player.id, e.rank]),
            );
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
    lastDailyPodiumInfo = null;
    lastSoloPodiumRecord = null;
    lastSoloMatchRarest = null;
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
    openDeferredModal({
      guard: () =>
        screen === "room" && Boolean(room) && !modalRoot.querySelector("#modal-exit-confirm"),
      open: (mod) =>
        mod.openExitConfirmModal(modalRoot, {
          isHost: role === "host",
          soloMode: isSoloSession,
          onConfirm: () => {
            activeModal = null;
            reopenActiveModalForLocale = null;
            exitRoomToHome();
          },
          onCancel: () => {
            activeModal = null;
            reopenActiveModalForLocale = null;
            syncToastBottomOffset(false);
          },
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
        peerStatus,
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
    const shareUrl =
      buildDailyChallengeUrl(baseShareUrl, {
        dateKey: targetResult.dateKey,
        country,
        targetScore: targetResult.score,
        challengerName,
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
          locale: getActiveUiLocale(),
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
    openDeferredModal({
      open: (mod) =>
        mod.openDailyHubModal(modalRoot, {
          country,
          todayDateKey,
          storage: dailyStorage,
          initialTab,
          onPlayDate: (dateKey) => startDailyChallengeSession(country, dateKey),
          onViewResult: (dateKey) => openTodayDailySummaryModal(country, dateKey),
          onClose: () => {
            activeModal = null;
            reopenActiveModalForLocale = null;
          },
        }),
      reopenForLocale: () => openDailyHubModalForCountry(country, initialTab),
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
      if (mountedView?.key === recoveryKey && mountedView.recovery) {
        mountedView.recovery.setBusy(false);
        mountedView.recovery.resetAnnouncement();
        mountedView.recovery.announceError();
        showToast(t("app.screenLoadErr"));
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
      const mountLobby = (mod: typeof import("./screens/lobby")): void => {
        if (!isMountCurrent() || !room) return;
        const lobbyView = mod.createLobbyScreen(
          room,
          role,
          localPlayerId,
          peerStatus,
          publicBaseUrl,
          isSoloSession ? soloNicknameInputValue : hostNickname,
          {
            onUpdateSettings: (patch: Partial<GameSettings>) => {
              if (!room || role !== "host") return;
              const prevCountry = resolveGameCountry(room.settings.country);
              const nextCountry = resolveGameCountry(patch.country ?? room.settings.country);
              room.settings = {
                ...room.settings,
                ...patch,
                country: nextCountry,
              };
              if (nextCountry !== prevCountry) {
                const constraintsMod = constraintsLoader.get();
                if (constraintsMod) {
                  const remappedPool = constraintsMod.normalizeCustomConstraintPool(
                    room.settings.customConstraintPool,
                    nextCountry,
                  );
                  const nextPool =
                    remappedPool.length > 0
                      ? remappedPool
                      : [...constraintsMod.getAllActiveConstraintIds(nextCountry)];
                  room.settings = {
                    ...room.settings,
                    customConstraintPool: nextPool,
                    customConstraintId: nextPool[0] ?? "none",
                  };
                }
                const syncBots = botsLoader.get();
                if (syncBots) {
                  room.players = syncBots.relocalizeBotsForCountry(
                    room.players,
                    nextCountry,
                    getActiveUiLocale(),
                  );
                } else if (Object.values(room.players).some((p) => p.isBot)) {
                  const targetRoomCode = room.code;
                  void botsLoader
                    .load()
                    .then((botsMod) => {
                      if (disposed || !room || role !== "host" || room.code !== targetRoomCode) {
                        return;
                      }
                      room.players = botsMod.relocalizeBotsForCountry(
                        room.players,
                        room.settings.country,
                        getActiveUiLocale(),
                      );
                      broadcastHostRoom();
                      mountedView?.lobby?.patch(room, peerStatus);
                    })
                    .catch(() => {
                      if (disposed || !room || role !== "host" || room.code !== targetRoomCode) {
                        return;
                      }
                      showToast(t("app.botsLoadErr"));
                    });
                }
                selectedHomeCountry = nextCountry;
                void ensureHostDb(nextCountry).catch(() => {
                  if (!disposed && screen === "room" && role === "host") {
                    showToast(getNamesDbLoadErrToast());
                  }
                });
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
              broadcastHostRoom();
              lobbyView.patch(room, peerStatus);
            },
            onToggleHostPlays: (enabled, nick) => {
              if (!room || role !== "host") return;
              ensureHostPlayer(room, enabled, nick);
              broadcastHostRoom();
              lobbyView.patch(room, peerStatus);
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
                lobbyView.patch(room, peerStatus);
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
                  lobbyView.patch(room, peerStatus);
                }
                return;
              }

              if (role === "player" && localPlayerId && clientTransport) {
                clientTransport.updateAvatar?.(nextAvatar.emoji, nextAvatar.color);
                const selfPlayer = getOwnRecordValue(room.players, localPlayerId);
                if (selfPlayer) {
                  selfPlayer.avatarEmoji = nextAvatar.emoji;
                  selfPlayer.avatarColor = nextAvatar.color;
                  lobbyView.patch(room, peerStatus);
                }
                const currentSession = loadPlayerSession();
                if (currentSession && sanitizeRoomCode(currentSession.roomCode) === room.code) {
                  savePlayerSession({
                    ...currentSession,
                    avatarEmoji: nextAvatar.emoji,
                    avatarColor: nextAvatar.color,
                    savedAt: Date.now(),
                  });
                }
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
                lobbyView.patch(room, peerStatus);
              }
              const currentSession = loadPlayerSession();
              if (currentSession && sanitizeRoomCode(currentSession.roomCode) === room.code) {
                savePlayerSession({
                  ...currentSession,
                  nickname: trimmed,
                  savedAt: Date.now(),
                });
              }
            },
            onToggleReady: (ready) => {
              if (room?.phase !== "lobby") return;
              if (role !== "player" || !localPlayerId || !clientTransport) return;
              const sent = clientTransport.setReady?.(ready);
              if (sent === false) return;
              const selfPlayer = getOwnRecordValue(room.players, localPlayerId);
              if (selfPlayer && !selfPlayer.isHost && !selfPlayer.isBot) {
                selfPlayer.ready = ready;
                lobbyView.patch(room, peerStatus);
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
            onUnblockPlayer: (pid) => {
              unblockPlayerFromRoom(pid);
            },
            onUnblockAllPlayers: () => {
              unblockAllPlayersFromRoom();
            },
            onToggleRoomLock: () => toggleRoomLock(),
            onStartGame: () => startRound(),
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
      const mountCountdown = (mod: typeof import("./screens/countdown")): void => {
        if (!isMountCurrent() || !room) return;
        const countdownView = mod.createCountdownScreen(
          room,
          Math.max(1, Math.ceil(room.roundRemainingMs / 1000) || room.settings.countdownSec),
          { locale: getActiveUiLocale() },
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
      const shouldSkipReveal = isLocaleRerender && resultsRevealCompletedToken === room.roundToken;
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
            onNotify: showToast,
            onPlayCue: (cue) => playCue(cue),
            onKickPlayer: (pid) => kickPlayerFromRoom(pid),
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
      // Best-effort prefetch; deferred UI loaders and locale switches retry on demand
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
    const draftRoom = root.querySelector<HTMLInputElement>("#inp-room")?.value ?? "";
    const draftNick = root.querySelector<HTMLInputElement>("#inp-nick")?.value ?? "";
    const draftGuess = root.querySelector<HTMLInputElement>("#inp-guess")?.value ?? "";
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

      if (Object.values(room.players).some((p) => p.isBot)) {
        const syncBots = botsLoader.get();
        if (syncBots) {
          room.players = syncBots.relocalizeBotsForCountry(
            room.players,
            room.settings.country,
            getActiveUiLocale(),
          );
          roomPlayersChanged = true;
        } else {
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
              broadcastHostRoom();
              patchActiveRoomView();
            })
            .catch(() => {
              if (disposed || !room || role !== "host" || room.code !== targetRoomCode) {
                return;
              }
              showToast(t("app.botsLoadErr"));
            });
        }
      }

      if (roomPlayersChanged) {
        broadcastHostRoom();
      }
    }

    toastRegion.setAttribute("aria-label", t("nav.toastsAria"));
    skipLink.textContent = t("nav.skipToMain");
    topNav.setAttribute("aria-label", t("nav.topBarAria"));
    langHeSegment.textContent = t("nav.langHeCode");
    lastHeaderLockState = null;
    syncLangSwitcherButton();
    syncMuteButton();
    syncOfflineIndicator();
    unmountCurrentView();

    isLocaleRerender = true;
    try {
      syncScreenView();
    } finally {
      isLocaleRerender = false;
    }

    if (draftRoom) {
      const nextRoomInput = root.querySelector<HTMLInputElement>("#inp-room");
      if (nextRoomInput && nextRoomInput.value !== draftRoom) {
        nextRoomInput.value = draftRoom;
        nextRoomInput.dispatchEvent(new Event("input", { bubbles: true }));
      }
    }
    if (draftNick) {
      const nextNickInput = root.querySelector<HTMLInputElement>("#inp-nick");
      if (nextNickInput && nextNickInput.value !== draftNick) {
        nextNickInput.value = draftNick;
        nextNickInput.dispatchEvent(new Event("input", { bubbles: true }));
      }
    }
    if (screen === "home" && hadVisibleHomeError && homeError) {
      mountedView?.home?.updateJoinStatus(isJoining, resolveHomeErrorMessage(), homeErrorField, {
        canSpectate: homeCanSpectate,
        spectatorCount: homeSpectatorCount,
      });
    }
    if (draftGuess) {
      const nextGuessInput = root.querySelector<HTMLInputElement>("#inp-guess");
      if (nextGuessInput && nextGuessInput.value !== draftGuess) {
        nextGuessInput.value = draftGuess;
        nextGuessInput.dispatchEvent(new Event("input", { bubbles: true }));
      }
    }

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
  scheduleDeferredEnglishIdlePrefetch();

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
    document.removeEventListener("pointerdown", onFirstGesture);
    document.removeEventListener("keydown", onGlobalKeyDown);
    window.removeEventListener("beforeunload", onBeforeUnload);
    window.removeEventListener("pagehide", onPageHide);
    window.removeEventListener("popstate", onPopState);
    cancelPendingHostStorageSave();
    clearBlockedPlayersExpiryTimer();
    toastController.dispose();
    stopConfetti();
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
