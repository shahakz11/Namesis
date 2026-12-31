/**
 * Active Input & Finalizing Screen (`room.phase === "input" | "finalizing"`).
 *
 * CRITICAL GUARANTEE (Fixes #6 P0-2 & P0-3):
 * - Mounted ONCE per round when entering `input`.
 * - `#inp-guess` is NEVER destroyed or recreated on timer ticks or incoming `SYNC_ROOM` packets!
 * - Timer (`#timer-seconds`, `#timer-bar-fill`), submission chips (`#submission-status-chips`),
 *   host early-finish enablement, and `finalizing` overlay patch strictly in-place.
 */

import {
  Calendar,
  Check,
  CheckCircle2,
  ChevronDown,
  Clock,
  Eye,
  LoaderCircle,
  Lock,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Send,
  SkipForward,
  Sparkles,
  TriangleAlert,
  X,
  Zap,
} from "lucide";
import { getCountryMeta } from "@/data/countryMeta";
import { getConstraintById, validateLiveInput } from "@/engine/constraints";
import { getLocale, t } from "@/i18n";
import { loadSingleKeyShortcutsEnabled } from "@/network/storage";
import { classifyErrorKind, reportDiagnostic } from "@/telemetry/diagnostics";
import {
  type AppRole,
  DEFAULT_COUNTRY_CODE,
  getOwnRecordValue,
  type LiveInputValidation,
  type Player,
  type RoomState,
  resolveGameCountry,
  resolveRoundMultiplier,
  type UiLocale,
} from "@/types";
import { announceAssertive, announcePolite } from "../announcer";
import {
  applyCountryNameAttributes,
  applyUiLocaleAttributes,
  isolateCountryNameText,
  syncCountryInputAttributes,
} from "../bidi";
import { createPlayerAvatarBadge } from "../components/avatarBadge";
import {
  createKickConfirmationController,
  createKickPlayerControls,
  requiresKickConfirmation,
} from "../components/kickPlayerButton";
import { createRecoveryActionButton, createRecoveryBanner } from "../components/recoveryBanner";
import { createSpectatorSeatBanner } from "../components/spectatorSeatBanner";
import { isBrowserOffline } from "../connectivity";
import {
  decorativeIcon,
  el,
  focusFirstAvailable,
  icon,
  isFocusWithin,
  mutateContainerPreservingFocus,
  setDisabledPreservingFocus,
  setFieldError,
  shortcutKeycap,
  syncActionButton,
  transferFocusIfContained,
} from "../dom";
import {
  loadShadowGuess,
  pruneShadowGuessForRoomRound,
  saveShadowGuess,
} from "../shadowGuessStore";

const LIVE_FEEDBACK_BASE_CLASS = "text-xs sm:text-sm font-bold text-center";
const SUBMIT_BTN_BASE_CLASS =
  "w-full min-h-[54px] rounded-2xl disabled:opacity-45 disabled:pointer-events-none font-black text-lg px-5 inline-flex items-center justify-center gap-2 transition";
const SUBMIT_BTN_READY_CLASS = `${SUBMIT_BTN_BASE_CLASS} btn-primary-glow text-white`;
const SUBMIT_BTN_BLOCKED_CLASS = `${SUBMIT_BTN_BASE_CLASS} bg-slate-800/80 border border-slate-700/80 text-slate-300 hover:bg-slate-800`;
const SHADOW_BTN_BASE_CLASS =
  "w-full min-h-[54px] rounded-full disabled:opacity-45 disabled:pointer-events-none font-black text-lg px-5 inline-flex items-center justify-center gap-2 transition active:scale-[0.98]";
const SHADOW_BTN_READY_CLASS = `${SHADOW_BTN_BASE_CLASS} bg-gradient-to-r from-cyan-500 to-indigo-500 hover:from-cyan-400 hover:to-indigo-400 text-white shadow-[0_8px_24px_-6px_rgba(34,211,238,0.45)]`;
const SHADOW_BTN_BLOCKED_CLASS = `${SHADOW_BTN_BASE_CLASS} bg-slate-800/80 border border-slate-700/80 text-slate-300 hover:bg-slate-800`;
const SHADOW_CARD_BASE_CLASS =
  "glass-card rounded-3xl p-5 sm:p-6 space-y-3.5 border border-cyan-400/45 bg-gradient-to-b from-cyan-500/10 to-indigo-500/5 shadow-[0_0_32px_-8px_rgba(34,211,238,0.2)]";
const ROUND_EXTENSION_MS = 15_000;
const MAX_ROUND_EXTENSIONS = 3;
const LIVE_FEEDBACK_ANNOUNCE_DEBOUNCE_MS = 250;

const TIMER_PILL_BASE_CLASS =
  "inline-flex items-center gap-2 px-4 py-2 rounded-2xl border transition-colors";
const TIMER_PILL_NORMAL_CLASS = `${TIMER_PILL_BASE_CLASS} glass-pill border-indigo-400/35 text-white`;
const TIMER_PILL_URGENT_CLASS = `timer-urgent ${TIMER_PILL_BASE_CLASS} border-rose-400/70 bg-rose-500/20 text-rose-100`;
const TIMER_PILL_PAUSED_CLASS = `${TIMER_PILL_BASE_CLASS} border-amber-400/65 bg-amber-500/20 text-amber-100`;

const TIMER_BAR_BASE_CLASS =
  "h-full w-full rounded-full origin-left rtl:origin-right transition-transform duration-150 ease-linear will-change-transform";
const TIMER_BAR_NORMAL_CLASS = `${TIMER_BAR_BASE_CLASS} bg-gradient-to-l from-amber-400 via-pink-500 to-violet-500`;
const TIMER_BAR_URGENT_CLASS = `${TIMER_BAR_BASE_CLASS} bg-gradient-to-l from-rose-500 to-amber-500`;
const TIMER_BAR_PAUSED_CLASS = `${TIMER_BAR_BASE_CLASS} bg-gradient-to-l from-amber-400 via-amber-500 to-amber-400`;

type TimerVisualState = "normal" | "urgent" | "paused";

function getPlayerChipItemSignature(
  player: Player,
  done: boolean,
  isHostView: boolean,
  confirmingKickPlayerId: string | null,
): string {
  const canKick = isHostView && !player.isHost;
  const isConfirmingKick =
    canKick && requiresKickConfirmation(player) && confirmingKickPlayerId === player.id;
  return `${player.id}|${player.nickname}|${player.isHost ? 1 : 0}|${player.isBot ? 1 : 0}|${player.avatarEmoji ?? ""}|${player.avatarColor ?? ""}|${player.botEmoji ?? ""}|${player.connected ? 1 : 0}|${done ? 1 : 0}|${canKick ? 1 : 0}|${isConfirmingKick ? 1 : 0}`;
}

function getPlayerChipSignature(
  activePlayers: readonly Player[],
  submittedSet: ReadonlySet<string>,
  isHostView: boolean,
  confirmingKickPlayerId: string | null,
): string {
  return activePlayers
    .map((p) =>
      getPlayerChipItemSignature(p, submittedSet.has(p.id), isHostView, confirmingKickPlayerId),
    )
    .join("\n");
}

function getLiveFeedbackToneClass(result: LiveInputValidation): string {
  if (result.level === "valid") {
    return result.matchesConstraint === "deferred" ? "text-sky-300" : "text-emerald-300";
  }
  if (result.level === "warning") return "text-amber-300";
  if (result.level === "error") return "text-rose-300";
  return "text-slate-300";
}

interface InputCallbacks {
  onSubmitGuess: (guess: string) => boolean | Promise<boolean> | undefined;
  onFinishRoundEarly: () => void;
  onKickPlayer: (playerId: string) => void;
  onTogglePause?: () => void;
  onExtendTimer?: () => void;
  onRetryScoring?: () => void;
  onSkipRound?: () => void;
  onClaimSeat?: () => boolean | undefined;
}

interface InputDailyChallengeInfo {
  dateKey: string;
  puzzleNumber: number;
  isArchive?: boolean;
}

interface InputOptions {
  soloMode?: boolean;
  dailyChallenge?: boolean | InputDailyChallengeInfo | null;
  locale?: UiLocale;
  isOffline?: () => boolean;
}

const dailyBadgeDateFormatters = new Map<UiLocale, Intl.DateTimeFormat>();

function formatDailyBadgeDate(dateKey: string, locale: UiLocale): string {
  const parts = dateKey.split("-");
  if (parts.length !== 3) return dateKey;
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return dateKey;
  }
  let formatter = dailyBadgeDateFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale === "he" ? "he-IL" : "en-US", {
      month: "short",
      day: "numeric",
      timeZone: "UTC",
    });
    dailyBadgeDateFormatters.set(locale, formatter);
  }
  return formatter.format(new Date(Date.UTC(year, month - 1, day)));
}

export interface InputView {
  element: HTMLElement;
  updateTimer: (remainingMs: number, totalMs: number) => void;
  patchRoom: (room: RoomState) => void;
  resetClaimPending?: () => void;
  focusInput: () => void;
  dispose: () => void;
}

const GUESS_SEND_TIMEOUT_MS = 8_000;
const COMPACT_MOBILE_MAX_WIDTH = 960;
const COMPACT_MOBILE_MAX_HEIGHT = 520;
const COMPACT_MOBILE_KEYBOARD_DELTA = 150;
const SCROLL_PADDING_TOP_VAR = "--namesis-sticky-header-offset";
const SCROLL_PADDING_TOP_BUFFER_PX = 16;
const SCROLL_PADDING_TOP_FALLBACK = "calc(6.5rem + env(safe-area-inset-top, 0px))";

export function createInputScreen(
  initialRoom: RoomState,
  role: AppRole,
  localPlayerId: string | null,
  callbacks: InputCallbacks,
  options: InputOptions = {},
): InputView {
  const isHost = role === "host";
  const isSpectator = role === "spectator";
  const isSoloMode = Boolean(options.soloMode);
  const dailyChallengeInfo: InputDailyChallengeInfo | null =
    options.dailyChallenge && typeof options.dailyChallenge === "object"
      ? options.dailyChallenge
      : null;
  const isDailyChallenge = Boolean(options.dailyChallenge);
  const allowHostTimerControls = isHost && !isDailyChallenge;
  const checkOffline = options.isOffline ?? isBrowserOffline;
  const canHostKick = isHost && !isSoloMode;
  const showEarlyFinishControls = isHost && !isSoloMode;
  const country = initialRoom.settings.country ?? DEFAULT_COUNTRY_CODE;
  const uiLocale = options.locale;
  const effectiveLocale: UiLocale = uiLocale ?? getLocale();
  const constraint = getConstraintById(initialRoom.constraint, country, uiLocale);
  const localPlayer =
    !isSpectator && localPlayerId
      ? getOwnRecordValue(initialRoom.players, localPlayerId)
      : undefined;
  const localCanPlay = Boolean(!isSpectator && localPlayer && !localPlayer.joinedMidRound);
  const localJoinedMidRound = Boolean(!isSpectator && localPlayer && localPlayer.joinedMidRound);
  const isShadowPlayAlong = isSpectator || localJoinedMidRound;

  pruneShadowGuessForRoomRound(initialRoom.code, initialRoom.round);
  let shadowLockedGuessText = isShadowPlayAlong
    ? (loadShadowGuess(initialRoom.code, initialRoom.round) ?? "")
    : "";
  let isEditingShadowGuess = false;

  const initialSubmission = localPlayerId
    ? getOwnRecordValue(initialRoom.submissions[initialRoom.round], localPlayerId)
    : undefined;
  let hasSubmittedLocally = Boolean(initialSubmission);
  let submitState: "idle" | "sending" | "locked" = hasSubmittedLocally ? "locked" : "idle";
  let pendingSubmitToken = 0;
  let sendTimeoutHandle: ReturnType<typeof setTimeout> | null = null;
  let confirmedGuessText = initialSubmission?.rawName || "";
  let pendingGuessText = "";
  let isEditingSubmitted = false;
  let currentPhase: RoomState["phase"] = initialRoom.phase;
  let latestRoom: RoomState = initialRoom;
  let latestRemainingMs = Math.max(0, initialRoom.roundRemainingMs);
  let latestSubmittedCountHintText = isSoloMode
    ? t("input.waitingBots")
    : t("input.waitingPlayers");
  let lastRenderedHintText = "";

  const clearSendTimeout = (): void => {
    if (sendTimeoutHandle !== null) {
      clearTimeout(sendTimeoutHandle);
      sendTimeoutHandle = null;
    }
  };

  // Top Timer Bar & Pill (updated in-place without touching input!)
  const timerSecondsEl = el("span", {
    id: "timer-seconds",
    className: "text-xl font-black tabular-nums",
    text: String(Math.max(0, Math.ceil(initialRoom.roundRemainingMs / 1000))),
  });

  const timerPill = el(
    "div",
    {
      id: "timer-pill",
      className: TIMER_PILL_NORMAL_CLASS,
      attrs: { "aria-live": "off" },
    },
    icon(Clock, "w-5 h-5 text-amber-300"),
    timerSecondsEl,
    el("span", { className: "text-xs font-bold text-slate-300", text: t("input.secShort") }),
  );

  const timerBarFill = el("div", {
    id: "timer-bar-fill",
    className: TIMER_BAR_NORMAL_CLASS,
    attrs: { style: "transform: scaleX(1);" },
  });

  const initialMaxSecs =
    initialRoom.roundTotalDurationMs > 0
      ? Math.max(1, Math.ceil(initialRoom.roundTotalDurationMs / 1000))
      : Math.max(1, Math.round(initialRoom.settings.roundDurationSec));
  const initialSecs = Math.max(0, Math.ceil(initialRoom.roundRemainingMs / 1000));
  const formatTimerValueText = (secs: number): string =>
    secs === 1 ? t("input.timerValueTextOne") : t("input.timerValueText", { secs });

  const timerProgressBar = el(
    "div",
    {
      className:
        "input-timer-progress w-full h-2.5 rounded-full bg-slate-900/90 border border-slate-700/70 overflow-hidden",
      attrs: {
        role: "progressbar",
        "aria-label": t("input.timerProgressAria"),
        "aria-valuemin": "0",
        "aria-valuemax": String(initialMaxSecs),
        "aria-valuenow": String(initialSecs),
        "aria-valuetext": formatTimerValueText(initialSecs),
      },
    },
    timerBarFill,
  );

  const dailyBadgeDateLabel = dailyChallengeInfo
    ? formatDailyBadgeDate(dailyChallengeInfo.dateKey, effectiveLocale)
    : "";
  const dailyBadgeWrap = dailyChallengeInfo
    ? el(
        "div",
        {
          className:
            "input-daily-badge-wrap order-last sm:order-none basis-full sm:basis-auto flex justify-center min-w-0",
        },
        el(
          "div",
          {
            id: "input-daily-badge",
            className:
              "input-daily-badge inline-flex items-center justify-center gap-1.5 px-3 sm:px-3.5 py-1.5 rounded-full bg-amber-400/15 border border-amber-400/45 text-xs sm:text-sm font-bold text-amber-200 shadow-[0_0_18px_-6px_rgba(251,191,36,0.35)] max-w-full",
            attrs: {
              "aria-label": dailyChallengeInfo.isArchive
                ? t("input.dailyArchiveBadgeAria", {
                    number: dailyChallengeInfo.puzzleNumber,
                    date: dailyBadgeDateLabel,
                  })
                : t("input.dailyBadgeAria", {
                    number: dailyChallengeInfo.puzzleNumber,
                    date: dailyBadgeDateLabel,
                  }),
            },
            dataset: {
              dailyPuzzleNumber: String(dailyChallengeInfo.puzzleNumber),
              dailyDateKey: dailyChallengeInfo.dateKey,
              dailyArchive: String(Boolean(dailyChallengeInfo.isArchive)),
            },
          },
          icon(Calendar, "w-3.5 h-3.5 sm:w-4 sm:h-4 text-amber-300 shrink-0"),
          el(
            "span",
            { className: "inline-flex items-center gap-1.5 flex-wrap justify-center min-w-0" },
            el(
              "span",
              { className: "inline-flex items-center gap-1 font-black whitespace-nowrap" },
              el("span", {
                className: "text-amber-200",
                text: t("input.dailyBadgePrefix").trimEnd(),
              }),
              el("bdi", {
                className: "text-white tabular-nums",
                attrs: { dir: "ltr" },
                text: `#${dailyChallengeInfo.puzzleNumber}`,
              }),
            ),
            dailyBadgeDateLabel
              ? el("span", {
                  className: "text-amber-300/70 select-none",
                  attrs: { "aria-hidden": "true" },
                  text: "·",
                })
              : null,
            dailyBadgeDateLabel
              ? el("span", {
                  className: "font-bold text-amber-100/95 whitespace-nowrap",
                  text: dailyBadgeDateLabel,
                })
              : null,
            dailyChallengeInfo.isArchive
              ? el("span", {
                  className:
                    "px-1.5 py-0.5 rounded-full bg-amber-300/20 border border-amber-300/40 text-[10px] font-black uppercase tracking-wide text-amber-100 whitespace-nowrap",
                  text: t("input.dailyArchiveTag"),
                })
              : null,
          ),
        ),
      )
    : null;

  const topStrip = el(
    "div",
    { className: "input-top-strip w-full space-y-2.5" },
    el(
      "div",
      {
        className: dailyBadgeWrap
          ? "input-top-strip-row flex flex-wrap sm:flex-nowrap items-center justify-between gap-2 sm:gap-3"
          : "input-top-strip-row flex items-center justify-between gap-3",
      },
      el("div", {
        className:
          "input-round-pill px-3.5 py-1.5 rounded-full glass-pill text-xs sm:text-sm font-black text-indigo-200 shrink-0",
        text: t("input.roundCounter", {
          round: initialRoom.round,
          roundsCount: initialRoom.settings.roundsCount,
        }),
      }),
      dailyBadgeWrap,
      timerPill,
    ),
    timerProgressBar,
  );

  const ruleDescriptionText =
    initialRoom.constraint === "none"
      ? getCountryMeta(initialRoom.settings.country).openConstraintDescription
      : constraint.description;

  const staticRuleDescriptionEl = applyUiLocaleAttributes(
    el(
      "p",
      {
        className: "input-rule-desc text-sm text-slate-200",
      },
      el("span", {
        className: "input-rule-desc-text",
        text: ruleDescriptionText,
      }),
    ),
    uiLocale,
  );

  const compactRuleDescriptionBtn = applyUiLocaleAttributes(
    el(
      "button",
      {
        className: "input-rule-desc text-sm text-slate-200",
        attrs: {
          type: "button",
          "aria-expanded": "false",
        },
        dataset: { ruleExpanded: "false" },
        on: {
          click: () => {
            const nextExpanded = compactRuleDescriptionBtn.dataset.ruleExpanded !== "true";
            compactRuleDescriptionBtn.dataset.ruleExpanded = nextExpanded ? "true" : "false";
            compactRuleDescriptionBtn.setAttribute(
              "aria-expanded",
              nextExpanded ? "true" : "false",
            );
            syncScrollPaddingTop();
            scheduleScrollPaddingTopSync();
          },
        },
      },
      el("span", {
        className: "input-rule-desc-text",
        text: ruleDescriptionText,
      }),
      icon(ChevronDown, "input-rule-desc-chevron"),
    ),
    uiLocale,
  );

  let activeRuleDescriptionEl: HTMLElement = staticRuleDescriptionEl;

  // Final Round 2× Double Points Banner (mounted once; never recreated on timer ticks or SYNC_ROOM)
  const isDoublePoints =
    resolveRoundMultiplier(initialRoom, { dailyChallenge: isDailyChallenge }) > 1;
  const doublePointsBanner = isDoublePoints
    ? el(
        "div",
        {
          id: "input-double-points-banner",
          className:
            "w-full rounded-2xl border border-amber-400/60 bg-amber-400/15 px-4 py-2.5 flex items-center justify-center gap-2.5 flex-wrap text-center shadow-[0_0_24px_rgba(245,158,11,0.22)]",
          dataset: { doublePoints: "true" },
        },
        el(
          "span",
          {
            className:
              "inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-amber-400 text-slate-950 text-xs font-black shrink-0",
          },
          icon(Zap, "w-3.5 h-3.5 shrink-0"),
          el(
            "span",
            {},
            t("input.finalRoundDoublePrefix"),
            el("bdi", { attrs: { dir: "ltr" }, text: "2×" }),
            t("input.finalRoundDoubleSuffix"),
          ),
        ),
        el("span", {
          className: "text-xs sm:text-sm font-bold text-amber-100",
          text: t("input.finalRoundDoubleDesc"),
        }),
      )
    : null;

  // Constraint Banner
  const constraintBanner = el(
    "section",
    {
      className:
        "input-constraint-banner glass-card-highlight w-full rounded-3xl px-5 py-4 text-center space-y-1",
    },
    el(
      "div",
      {
        className:
          "input-constraint-badge inline-flex items-center gap-1.5 text-xs font-bold text-amber-300",
      },
      icon(Sparkles, "w-3.5 h-3.5"),
      el("span", { text: t("input.constraintBadge") }),
    ),
    el(
      "div",
      { className: "input-rule-title-wrap" },
      icon(Sparkles, "input-rule-title-sparkle hidden w-3.5 h-3.5 text-amber-400 shrink-0"),
      applyUiLocaleAttributes(
        el("h1", {
          className: "input-rule-title text-xl sm:text-2xl font-black text-white",
          text: constraint.label,
        }),
        uiLocale,
      ),
    ),
    activeRuleDescriptionEl,
  );

  const stickyHeader = el(
    "header",
    { className: "input-sticky-header w-full flex flex-col gap-4" },
    topStrip,
    constraintBanner,
  );

  // Guess Card Slot (only swaps on explicit confirmed submit / edit toggle; NEVER touched on sync/timer ticks!)
  const guessCardSlot = el("div", { id: "guess-card-slot", className: "w-full" });
  let guessInput: HTMLInputElement | null = null;
  let guessLabel: HTMLLabelElement | null = null;
  let liveFeedbackMsgEl: HTMLElement | null = null;
  let submitBtn: HTMLButtonElement | null = null;
  let cancelEditBtn: HTMLButtonElement | null = null;
  let lockedGuessIndicatorText: HTMLElement | null = null;
  let editGuessBtn: HTMLButtonElement | null = null;
  let shadowInput: HTMLInputElement | null = null;
  let shadowLabel: HTMLLabelElement | null = null;
  let shadowLiveFeedbackEl: HTMLElement | null = null;
  let shadowSubmitBtn: HTMLButtonElement | null = null;
  let shadowEditBtn: HTMLButtonElement | null = null;
  let shadowCancelEditBtn: HTMLButtonElement | null = null;
  let submittedCountHint: HTMLElement | null = null;
  let isRoomPaused = Boolean(initialRoom.isPaused);
  let isRoomFinalizing = initialRoom.phase === "finalizing" || initialRoom.isFinalizingRound;
  const initialTotalMs =
    initialRoom.roundTotalDurationMs > 0
      ? initialRoom.roundTotalDurationMs
      : initialRoom.settings.roundDurationSec * 1000;
  let lastElapsedMs = Math.max(0, initialTotalMs - initialRoom.roundRemainingMs);
  let prevPausedForSr = isRoomPaused;
  let prevFinalizingForSr = isRoomFinalizing;
  let prevTotalDurationMs = initialTotalMs;
  const initialActivePlayers = Object.values(initialRoom.players).filter((p) => !p.joinedMidRound);
  const initialSubmittedSet = new Set(initialRoom.submittedPlayerIds);
  let prevSubmittedCount = initialActivePlayers.filter((p) => initialSubmittedSet.has(p.id)).length;

  const canAcceptInput = (): boolean =>
    currentPhase === "input" && !isRoomFinalizing && !isRoomPaused && latestRemainingMs > 0;

  const canEditSubmitted = (): boolean => !isSoloMode && canAcceptInput();

  let pauseToggleBtn: HTMLButtonElement | null = null;
  let extendTimerBtn: HTMLButtonElement | null = null;
  let earlyFinishBtn: HTMLButtonElement | null = null;
  let progressHeading: HTMLElement | null = null;
  let sendingFocusFallback: HTMLElement | null = null;

  const getMainContentFallback = (): HTMLElement | null =>
    typeof document !== "undefined" ? document.getElementById("main-content") : null;

  const getInputFocusFallbacks = (): ReadonlyArray<HTMLElement | null | undefined> => [
    pauseToggleBtn,
    earlyFinishBtn,
    getMainContentFallback(),
    progressHeading,
  ];

  const syncInteractiveLockState = (): void => {
    const editLocked = !canEditSubmitted();
    if (editGuessBtn && editGuessBtn.disabled !== editLocked) {
      editGuessBtn.disabled = editLocked;
    }
    const inputDisabled = !canAcceptInput() || submitState === "sending";
    if (guessInput && guessInput.disabled !== inputDisabled) {
      guessInput.disabled = inputDisabled;
    }
    if (submitBtn && submitBtn.disabled !== inputDisabled) {
      submitBtn.disabled = inputDisabled;
    }
    const cancelDisabled = submitState === "sending" || isRoomFinalizing;
    if (cancelEditBtn && cancelEditBtn.disabled !== cancelDisabled) {
      cancelEditBtn.disabled = cancelDisabled;
    }
    const shadowDisabled = !canAcceptInput();
    if (shadowInput && shadowInput.disabled !== shadowDisabled) {
      shadowInput.disabled = shadowDisabled;
    }
    if (shadowSubmitBtn && shadowSubmitBtn.disabled !== shadowDisabled) {
      shadowSubmitBtn.disabled = shadowDisabled;
    }
    if (shadowEditBtn && shadowEditBtn.disabled !== shadowDisabled) {
      shadowEditBtn.disabled = shadowDisabled;
    }
    const shadowCancelDisabled = isRoomFinalizing;
    if (shadowCancelEditBtn && shadowCancelEditBtn.disabled !== shadowCancelDisabled) {
      shadowCancelEditBtn.disabled = shadowCancelDisabled;
    }
  };

  let liveFeedbackAnnounceTimer: number | null = null;
  let lastAnnouncedLiveFeedback = "";

  const clearLiveFeedbackAnnounceTimer = (): void => {
    if (liveFeedbackAnnounceTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(liveFeedbackAnnounceTimer);
      liveFeedbackAnnounceTimer = null;
    }
  };

  const scheduleLiveFeedbackAnnounce = (message: string): void => {
    const normalized = message.trim();
    if (!normalized) {
      clearLiveFeedbackAnnounceTimer();
      lastAnnouncedLiveFeedback = "";
      return;
    }
    if (normalized === lastAnnouncedLiveFeedback) return;
    clearLiveFeedbackAnnounceTimer();
    if (typeof window === "undefined") {
      lastAnnouncedLiveFeedback = normalized;
      announcePolite(normalized);
      return;
    }
    liveFeedbackAnnounceTimer = window.setTimeout(() => {
      liveFeedbackAnnounceTimer = null;
      if (normalized !== lastAnnouncedLiveFeedback) {
        lastAnnouncedLiveFeedback = normalized;
        announcePolite(normalized);
      }
    }, LIVE_FEEDBACK_ANNOUNCE_DEBOUNCE_MS);
  };

  const renderGuessForm = (initialValue = ""): void => {
    clearLiveFeedbackAnnounceTimer();
    lastAnnouncedLiveFeedback = "";
    editGuessBtn = null;
    cancelEditBtn = null;
    lockedGuessIndicatorText = null;
    submittedCountHint = null;
    lastRenderedHintText = "";

    const activeCountry = resolveGameCountry(latestRoom.settings.country);
    const activeCountryMeta = getCountryMeta(activeCountry);

    const liveFeedbackMsg = applyUiLocaleAttributes(
      el("p", {
        id: "live-constraint-feedback",
        className: `${LIVE_FEEDBACK_BASE_CLASS} text-slate-300`,
        attrs: { hidden: true },
      }),
      uiLocale,
    );
    liveFeedbackMsgEl = liveFeedbackMsg;

    const submitErrorMsg = el("p", {
      id: "submit-error-msg",
      className: `${LIVE_FEEDBACK_BASE_CLASS} text-rose-300`,
      attrs: { hidden: true },
    });

    const feedbackSlot = el(
      "div",
      {
        id: "guess-feedback-slot",
        className: "min-h-[2.25rem] flex items-center justify-center",
      },
      liveFeedbackMsg,
      submitErrorMsg,
    );

    const localSubmitBtn = el(
      "button",
      {
        id: "btn-submit-guess",
        className: SUBMIT_BTN_BLOCKED_CLASS,
        attrs: { type: "submit", "aria-disabled": "true" },
      },
      icon(Send, "w-5 h-5 rtl:scale-x-[-1]"),
      el("span", { text: isEditingSubmitted ? t("input.updateName") : t("input.submitName") }),
    );
    submitBtn = localSubmitBtn;

    const showEditControls = isEditingSubmitted && Boolean(confirmedGuessText);

    const cancelEdit = (): void => {
      if (submitState === "sending" || isRoomFinalizing || !confirmedGuessText) return;
      renderLockedSubmissionCard(confirmedGuessText);
      announcePolite(t("input.editCancelledSr", { guess: confirmedGuessText }));
    };

    const localCancelEditBtn = showEditControls
      ? el(
          "button",
          {
            id: "btn-cancel-edit",
            className:
              "w-full min-h-[54px] rounded-2xl bg-slate-800/90 hover:bg-slate-700 disabled:opacity-45 disabled:pointer-events-none border border-slate-600/80 text-slate-200 font-bold text-base px-5 inline-flex items-center justify-center gap-2 transition",
            attrs: { type: "button", disabled: submitState === "sending" || isRoomFinalizing },
            on: { click: cancelEdit },
          },
          icon(X, "w-4 h-4 text-slate-400"),
          el("span", { text: t("input.cancelEdit") }),
        )
      : null;
    cancelEditBtn = localCancelEditBtn;

    const lockedGuessIndicator = showEditControls
      ? (() => {
          const textEl = el("span", {
            text: t("input.lockedGuessIndicator", { guess: confirmedGuessText }),
          });
          lockedGuessIndicatorText = textEl;
          return el(
            "div",
            { className: "flex justify-center" },
            el(
              "div",
              {
                id: "locked-guess-indicator",
                className:
                  "inline-flex items-center gap-2 bg-emerald-500/10 border border-emerald-500/35 text-emerald-300 text-xs font-bold px-3.5 py-1.5 rounded-full",
              },
              icon(Lock, "w-3.5 h-3.5 shrink-0"),
              textEl,
            ),
          );
        })()
      : null;

    const actionRow = localCancelEditBtn
      ? el(
          "div",
          { className: "grid grid-cols-1 sm:grid-cols-2 gap-3" },
          localSubmitBtn,
          localCancelEditBtn,
        )
      : localSubmitBtn;

    const setSendingVisualState = (sending: boolean): void => {
      const fallbacks = getInputFocusFallbacks();
      if (sending) {
        const movedFromSubmit = setDisabledPreservingFocus(localSubmitBtn, true, ...fallbacks);
        localSubmitBtn.setAttribute("aria-busy", "true");
        localSubmitBtn.replaceChildren(
          icon(LoaderCircle, "w-5 h-5 animate-spin"),
          el("span", { text: t("input.sending") }),
        );
        const movedFromInput = guessInput
          ? setDisabledPreservingFocus(guessInput, true, ...fallbacks)
          : null;
        const movedFromCancel = cancelEditBtn
          ? setDisabledPreservingFocus(cancelEditBtn, true, ...fallbacks)
          : null;
        sendingFocusFallback = movedFromSubmit ?? movedFromInput ?? movedFromCancel;
      } else {
        sendingFocusFallback = null;
        const locked = !canAcceptInput();
        setDisabledPreservingFocus(localSubmitBtn, locked, ...fallbacks);
        localSubmitBtn.removeAttribute("aria-busy");
        localSubmitBtn.replaceChildren(
          icon(Send, "w-5 h-5 rtl:scale-x-[-1]"),
          el("span", { text: isEditingSubmitted ? t("input.updateName") : t("input.submitName") }),
        );
        if (guessInput) {
          setDisabledPreservingFocus(guessInput, locked, ...fallbacks);
        }
        if (cancelEditBtn) {
          setDisabledPreservingFocus(cancelEditBtn, isRoomFinalizing, ...fallbacks);
        }
      }
    };

    const syncSubmitButtonState = (canSubmit: boolean): void => {
      if (canSubmit) {
        localSubmitBtn.removeAttribute("aria-disabled");
        localSubmitBtn.className = SUBMIT_BTN_READY_CLASS;
      } else {
        localSubmitBtn.setAttribute("aria-disabled", "true");
        localSubmitBtn.className = SUBMIT_BTN_BLOCKED_CLASS;
      }
    };

    guessInput = el("input", {
      id: "inp-guess",
      className:
        "namesis-input w-full min-h-[60px] rounded-2xl bg-slate-950/85 border-2 px-4 text-center text-2xl sm:text-3xl font-black text-white placeholder:text-lg placeholder:font-medium transition",
      attrs: {
        type: "text",
        autocomplete: "off",
        autocorrect: "off",
        autocapitalize: "off",
        spellcheck: "false",
        enterkeyhint: "send",
        maxlength: "30",
        placeholder: activeCountryMeta.inputPlaceholder,
        "aria-describedby": "live-constraint-feedback",
      },
    });
    guessInput.value = initialValue;
    syncCountryInputAttributes(guessInput, activeCountry, uiLocale);

    const clearLiveFeedback = (): void => {
      clearLiveFeedbackAnnounceTimer();
      lastAnnouncedLiveFeedback = "";
      if (!liveFeedbackMsg.hidden || liveFeedbackMsg.textContent) {
        liveFeedbackMsg.hidden = true;
        liveFeedbackMsg.textContent = "";
      }
    };

    const updateLiveFeedback = (rawValue: string): void => {
      if (!rawValue.trim()) {
        clearLiveFeedback();
        syncSubmitButtonState(false);
        return;
      }
      const currentCountry = resolveGameCountry(latestRoom.settings.country);
      const result = validateLiveInput(rawValue, initialRoom.constraint, currentCountry, uiLocale);
      syncSubmitButtonState(result.canSubmit);
      applyUiLocaleAttributes(liveFeedbackMsg, uiLocale);
      liveFeedbackMsg.textContent = result.message;
      liveFeedbackMsg.className = `${LIVE_FEEDBACK_BASE_CLASS} ${getLiveFeedbackToneClass(result)}`;
      liveFeedbackMsg.hidden = false;
      scheduleLiveFeedbackAnnounce(result.message);
    };

    const clearSubmitError = (): void => {
      if (!submitErrorMsg.hidden || submitErrorMsg.textContent) {
        submitErrorMsg.hidden = true;
        submitErrorMsg.textContent = "";
      }
      setFieldError(guessInput, "submit-error-msg", false);
    };

    // Show spoiler-free syntax and deterministic-constraint feedback while typing;
    // NEVER query NAMES_DB or reveal dictionary membership.
    guessInput.addEventListener("input", () => {
      if (!submitErrorMsg.hidden || guessInput?.getAttribute("aria-invalid") === "true") {
        clearSubmitError();
      }
      if (guessInput) {
        syncCountryInputAttributes(
          guessInput,
          resolveGameCountry(latestRoom.settings.country),
          uiLocale,
        );
        updateLiveFeedback(guessInput.value);
      }
    });

    const showSubmitError = (msg: string, isValidationMessage = false): void => {
      clearLiveFeedback();
      if (isValidationMessage) {
        applyUiLocaleAttributes(submitErrorMsg, uiLocale);
      } else {
        submitErrorMsg.removeAttribute("dir");
        submitErrorMsg.removeAttribute("lang");
      }
      submitErrorMsg.textContent = msg;
      submitErrorMsg.hidden = false;
      setFieldError(guessInput, "submit-error-msg", true);
      announceAssertive(msg);
      guessInput?.focus();
    };

    const handleSendFailure = (msg: string): void => {
      clearSendTimeout();
      pendingGuessText = "";
      if (submitState === "locked") return;
      submitState = "idle";
      setSendingVisualState(false);
      showSubmitError(msg);
    };

    guessLabel = applyUiLocaleAttributes(
      el("label", {
        className: "sr-only",
        text: activeCountryMeta.inputLabel,
        attrs: { for: "inp-guess" },
      }),
      uiLocale,
    );

    const form = el(
      "form",
      {
        className: "input-guess-form glass-card rounded-3xl p-5 sm:p-6 flex flex-col gap-3.5",
        attrs: { novalidate: true },
        on: {
          keydown: (ev) => {
            if (
              ev.key === "Escape" &&
              isEditingSubmitted &&
              submitState !== "sending" &&
              !isRoomFinalizing &&
              confirmedGuessText
            ) {
              ev.preventDefault();
              ev.stopPropagation();
              cancelEdit();
            }
          },
          submit: (ev) => {
            ev.preventDefault();
            if (!guessInput || guessInput.disabled || !canAcceptInput() || submitState !== "idle") {
              return;
            }
            if (hasSubmittedLocally && !isEditingSubmitted) return;
            const raw = guessInput.value.trim();
            const result = validateLiveInput(
              raw,
              initialRoom.constraint,
              resolveGameCountry(latestRoom.settings.country),
              uiLocale,
            );

            if (!result.canSubmit) {
              syncSubmitButtonState(false);
              showSubmitError(result.message, true);
              return;
            }

            clearLiveFeedback();
            clearSubmitError();
            pendingGuessText = raw;

            let submitOutcome: boolean | Promise<boolean> | undefined;
            try {
              submitOutcome = callbacks.onSubmitGuess(raw);
            } catch (err) {
              reportDiagnostic("ui.input_submit", err, {
                failureStage: "submit_guess",
                phase: "room:input",
                errorKind: classifyErrorKind(err),
              });
              handleSendFailure(t("input.sendFailed"));
              return;
            }

            if (submitOutcome === undefined || submitOutcome === true) {
              renderLockedSubmissionCard(raw);
              return;
            }

            if (submitOutcome === false) {
              handleSendFailure(t("input.sendFailed"));
              return;
            }

            // Asynchronous delivery confirmation
            const focusedBeforeSend = isFocusWithin(guessCardSlot);
            submitState = "sending";
            setSendingVisualState(true);
            pendingSubmitToken += 1;
            const token = pendingSubmitToken;

            clearSendTimeout();
            sendTimeoutHandle = setTimeout(() => {
              sendTimeoutHandle = null;
              if (token !== pendingSubmitToken || submitState !== "sending") return;
              handleSendFailure(t("input.sendTimeout"));
            }, GUESS_SEND_TIMEOUT_MS);

            void Promise.resolve(submitOutcome).then(
              (delivered) => {
                if (token !== pendingSubmitToken || submitState !== "sending") return;
                if (delivered) {
                  renderLockedSubmissionCard(raw, focusedBeforeSend);
                } else {
                  handleSendFailure(t("input.sendFailed"));
                }
              },
              () => {
                if (token !== pendingSubmitToken || submitState !== "sending") return;
                handleSendFailure(t("input.sendFailed"));
              },
            );
          },
        },
      },
      lockedGuessIndicator,
      guessLabel,
      guessInput,
      feedbackSlot,
      actionRow,
    );

    if (initialValue.trim()) {
      updateLiveFeedback(initialValue);
    }

    guessCardSlot.replaceChildren(form);
    syncInteractiveLockState();
  };

  const renderLockedSubmissionCard = (guessText: string, restoreIfBody = false): void => {
    const fallbackTarget = sendingFocusFallback;
    sendingFocusFallback = null;
    const shouldMoveFocus =
      isFocusWithin(guessCardSlot) ||
      (restoreIfBody &&
        typeof document !== "undefined" &&
        (document.activeElement === document.body ||
          (fallbackTarget !== null && document.activeElement === fallbackTarget)));
    clearSendTimeout();
    clearLiveFeedbackAnnounceTimer();
    lastAnnouncedLiveFeedback = "";
    pendingSubmitToken += 1;
    if (guessText) {
      confirmedGuessText = guessText;
    }
    pendingGuessText = "";
    hasSubmittedLocally = true;
    submitState = "locked";
    isEditingSubmitted = false;
    guessInput = null;
    guessLabel = null;
    liveFeedbackMsgEl = null;
    submitBtn = null;
    cancelEditBtn = null;
    lockedGuessIndicatorText = null;
    submittedCountHint = el("p", {
      className: "text-sm text-slate-300 font-medium",
      text: latestSubmittedCountHintText,
    });
    lastRenderedHintText = latestSubmittedCountHintText;

    const lockedHeading = el(
      "h2",
      {
        className: "text-xl font-black text-white",
        attrs: { tabindex: "-1" },
      },
      t("input.guessLockedHeading"),
      " ",
      decorativeIcon("🔒"),
    );

    editGuessBtn = isSoloMode
      ? null
      : el(
          "button",
          {
            id: "btn-edit-guess",
            className:
              "min-h-[44px] px-4 rounded-xl bg-slate-800/90 hover:bg-slate-700 disabled:opacity-40 disabled:pointer-events-none border border-slate-600/80 text-slate-100 text-sm font-bold inline-flex items-center justify-center gap-2 transition",
            attrs: { type: "button", disabled: !canEditSubmitted() },
            on: {
              click: () => {
                if (!canEditSubmitted()) return;
                isEditingSubmitted = true;
                submitState = "idle";
                renderGuessForm(confirmedGuessText);
                if (guessInput && !guessInput.disabled) {
                  guessInput.focus();
                  const len = guessInput.value.length;
                  guessInput.setSelectionRange(len, len);
                }
              },
            },
          },
          icon(Pencil, "w-4 h-4 text-amber-300"),
          el("span", { text: t("input.editGuess") }),
        );

    const editActionRow = editGuessBtn
      ? el("div", { className: "pt-1 flex justify-center" }, editGuessBtn)
      : null;

    guessCardSlot.replaceChildren(
      el(
        "section",
        {
          className:
            "glass-card rounded-3xl p-6 text-center space-y-3 border border-emerald-400/35",
        },
        el(
          "div",
          {
            className:
              "w-14 h-14 mx-auto rounded-2xl bg-emerald-500/20 border border-emerald-400/40 text-emerald-300 flex items-center justify-center",
          },
          icon(Lock, "w-7 h-7"),
        ),
        lockedHeading,
        el("div", {
          className:
            "inline-block px-5 py-2 rounded-2xl bg-slate-950/80 border border-slate-700 text-2xl font-black text-amber-300",
          text: guessText,
        }),
        submittedCountHint,
        editActionRow,
      ),
    );

    if (shouldMoveFocus) {
      focusFirstAvailable(editGuessBtn, lockedHeading);
    }
  };

  const buildShadowBadge = (): HTMLElement =>
    el(
      "div",
      { className: "flex justify-center" },
      el(
        "div",
        {
          className:
            "inline-flex items-center gap-1.5 px-3.5 py-1 rounded-full bg-cyan-500/15 border border-cyan-400/35 text-cyan-200 text-xs font-bold",
        },
        icon(isSpectator ? Eye : Sparkles, "w-3.5 h-3.5 text-cyan-300 shrink-0"),
        el("span", {
          text: isSpectator ? t("input.shadowSpectatorBadge") : t("input.shadowMidRoundBadge"),
        }),
      ),
    );

  const shadowCardId = isSpectator ? "spectator-watch-card" : "mid-round-shadow-card";

  const renderShadowLockedCard = (guessText: string): void => {
    const shouldMoveFocus = isFocusWithin(guessCardSlot);
    clearLiveFeedbackAnnounceTimer();
    lastAnnouncedLiveFeedback = "";
    shadowLockedGuessText = guessText;
    isEditingShadowGuess = false;
    shadowInput = null;
    shadowLabel = null;
    shadowLiveFeedbackEl = null;
    shadowSubmitBtn = null;
    shadowCancelEditBtn = null;

    const lockedHeading = el("h2", {
      className: "text-xl font-black text-white",
      text: t("input.shadowLockedHeading"),
      attrs: { tabindex: "-1" },
    });

    shadowEditBtn = el(
      "button",
      {
        id: "btn-edit-shadow-guess",
        className:
          "min-h-[44px] px-4 rounded-xl bg-slate-800/90 hover:bg-slate-700 disabled:opacity-40 disabled:pointer-events-none border border-cyan-400/40 text-slate-100 text-sm font-bold inline-flex items-center justify-center gap-2 transition",
        attrs: { type: "button", disabled: !canAcceptInput() },
        on: {
          click: () => {
            if (!canAcceptInput()) return;
            isEditingShadowGuess = true;
            renderShadowGuessForm(shadowLockedGuessText);
            if (shadowInput && !shadowInput.disabled) {
              shadowInput.focus();
              const len = shadowInput.value.length;
              shadowInput.setSelectionRange(len, len);
            }
          },
        },
      },
      icon(Pencil, "w-4 h-4 text-cyan-300"),
      el("span", { text: t("input.shadowEditBtn") }),
    );

    guessCardSlot.replaceChildren(
      el(
        "section",
        {
          id: shadowCardId,
          className: `${SHADOW_CARD_BASE_CLASS} text-center`,
          dataset: { shadowPlayAlong: "true", shadowLocked: "true" },
        },
        buildShadowBadge(),
        el(
          "div",
          {
            className:
              "w-12 h-12 mx-auto rounded-2xl bg-cyan-500/15 border border-cyan-400/35 text-cyan-300 flex items-center justify-center",
          },
          icon(Lock, "w-6 h-6"),
        ),
        lockedHeading,
        el(
          "div",
          {
            id: "shadow-locked-guess-value",
            className:
              "inline-block px-5 py-2 rounded-2xl bg-slate-950/80 border border-cyan-400/30 text-2xl font-black text-cyan-200",
          },
          isolateCountryNameText(guessText, latestRoom.settings.country),
        ),
        el("p", {
          className: "text-xs sm:text-sm text-slate-300",
          text: isSpectator ? t("input.shadowLockedCaption") : t("input.shadowMidRoundCaption"),
        }),
        el("div", { className: "pt-1 flex justify-center" }, shadowEditBtn),
      ),
    );

    syncInteractiveLockState();
    if (shouldMoveFocus) {
      focusFirstAvailable(shadowEditBtn, lockedHeading);
    }
  };

  const renderShadowGuessForm = (initialValue = ""): void => {
    clearLiveFeedbackAnnounceTimer();
    lastAnnouncedLiveFeedback = "";
    shadowEditBtn = null;
    shadowCancelEditBtn = null;

    const activeCountry = resolveGameCountry(latestRoom.settings.country);
    const activeCountryMeta = getCountryMeta(activeCountry);

    const liveFeedbackText = el("span");
    const liveFeedbackIconSlot = el("span", {
      className: "inline-flex items-center shrink-0",
      attrs: { hidden: true },
    });
    const liveFeedbackMsg = applyUiLocaleAttributes(
      el(
        "p",
        {
          id: "shadow-live-feedback",
          className: `${LIVE_FEEDBACK_BASE_CLASS} inline-flex items-center justify-center gap-1.5 text-slate-300`,
          attrs: { hidden: true },
        },
        liveFeedbackIconSlot,
        liveFeedbackText,
      ),
      uiLocale,
    );
    shadowLiveFeedbackEl = liveFeedbackMsg;

    const submitErrorMsg = el("p", {
      id: "shadow-submit-error-msg",
      className: `${LIVE_FEEDBACK_BASE_CLASS} text-rose-300`,
      attrs: { hidden: true },
    });

    const feedbackSlot = el(
      "div",
      {
        id: "shadow-feedback-slot",
        className: "min-h-[2rem] flex items-center justify-center",
      },
      liveFeedbackMsg,
      submitErrorMsg,
    );

    const localShadowSubmitBtn = el(
      "button",
      {
        id: "btn-lock-shadow-guess",
        className: SHADOW_BTN_BLOCKED_CLASS,
        attrs: { type: "submit", "aria-disabled": "true" },
      },
      el("span", {
        text: isEditingShadowGuess ? t("input.shadowUpdateBtn") : t("input.shadowLockBtn"),
      }),
    );
    shadowSubmitBtn = localShadowSubmitBtn;

    const showCancelEdit = isEditingShadowGuess && Boolean(shadowLockedGuessText);
    const cancelShadowEdit = (): void => {
      if (isRoomFinalizing || !shadowLockedGuessText) return;
      renderShadowLockedCard(shadowLockedGuessText);
      announcePolite(t("input.editCancelledSr", { guess: shadowLockedGuessText }));
    };

    const localCancelShadowBtn = showCancelEdit
      ? el(
          "button",
          {
            id: "btn-cancel-shadow-edit",
            className:
              "w-full min-h-[54px] rounded-full bg-slate-800/90 hover:bg-slate-700 disabled:opacity-45 disabled:pointer-events-none border border-slate-600/80 text-slate-200 font-bold text-base px-5 inline-flex items-center justify-center gap-2 transition",
            attrs: { type: "button", disabled: isRoomFinalizing },
            on: { click: cancelShadowEdit },
          },
          icon(X, "w-4 h-4 text-slate-400"),
          el("span", { text: t("input.cancelEdit") }),
        )
      : null;
    shadowCancelEditBtn = localCancelShadowBtn;

    const actionRow = localCancelShadowBtn
      ? el(
          "div",
          { className: "grid grid-cols-1 sm:grid-cols-2 gap-3" },
          localShadowSubmitBtn,
          localCancelShadowBtn,
        )
      : localShadowSubmitBtn;

    const syncShadowBtnState = (canSubmit: boolean): void => {
      if (canSubmit) {
        localShadowSubmitBtn.removeAttribute("aria-disabled");
        localShadowSubmitBtn.className = SHADOW_BTN_READY_CLASS;
      } else {
        localShadowSubmitBtn.setAttribute("aria-disabled", "true");
        localShadowSubmitBtn.className = SHADOW_BTN_BLOCKED_CLASS;
      }
    };

    const localShadowInput = applyCountryNameAttributes(
      el("input", {
        id: "inp-shadow-guess",
        className:
          "namesis-input w-full min-h-[60px] rounded-2xl bg-slate-950/85 border-2 border-slate-700/80 focus:border-cyan-400 px-4 text-center text-2xl sm:text-3xl font-black text-white placeholder:text-lg placeholder:font-medium transition",
        attrs: {
          type: "text",
          autocomplete: "off",
          autocorrect: "off",
          autocapitalize: "off",
          spellcheck: "false",
          enterkeyhint: "done",
          maxlength: "30",
          placeholder: activeCountryMeta.inputPlaceholder,
          "aria-describedby": "shadow-live-feedback",
        },
      }),
      activeCountry,
    );
    shadowInput = localShadowInput;
    localShadowInput.value = initialValue;

    const clearShadowFeedback = (): void => {
      clearLiveFeedbackAnnounceTimer();
      lastAnnouncedLiveFeedback = "";
      if (!liveFeedbackMsg.hidden || liveFeedbackText.textContent) {
        liveFeedbackMsg.hidden = true;
        liveFeedbackText.textContent = "";
        liveFeedbackIconSlot.hidden = true;
        liveFeedbackIconSlot.replaceChildren();
      }
    };

    const updateShadowLiveFeedback = (rawValue: string): void => {
      if (!rawValue.trim()) {
        clearShadowFeedback();
        syncShadowBtnState(false);
        return;
      }
      const currentCountry = resolveGameCountry(latestRoom.settings.country);
      // Spoiler-free syntax and deterministic-constraint validation ONLY;
      // NEVER query NameDatabase during the input phase.
      const result = validateLiveInput(rawValue, initialRoom.constraint, currentCountry, uiLocale);
      syncShadowBtnState(result.canSubmit);
      applyUiLocaleAttributes(liveFeedbackMsg, uiLocale);
      liveFeedbackMsg.className = `${LIVE_FEEDBACK_BASE_CLASS} inline-flex items-center justify-center gap-1.5 ${getLiveFeedbackToneClass(result)}`;
      if (result.level === "valid" && result.matchesConstraint !== "deferred") {
        liveFeedbackText.textContent = result.message.replace(/\s*✓\s*$/u, "");
        liveFeedbackIconSlot.replaceChildren(icon(CheckCircle2, "w-4 h-4 text-emerald-400"));
        liveFeedbackIconSlot.hidden = false;
      } else {
        liveFeedbackText.textContent = result.message;
        liveFeedbackIconSlot.replaceChildren();
        liveFeedbackIconSlot.hidden = true;
      }
      liveFeedbackMsg.hidden = false;
      scheduleLiveFeedbackAnnounce(result.message);
    };

    const clearShadowError = (): void => {
      if (!submitErrorMsg.hidden || submitErrorMsg.textContent) {
        submitErrorMsg.hidden = true;
        submitErrorMsg.textContent = "";
      }
      setFieldError(shadowInput, "shadow-submit-error-msg", false);
    };

    localShadowInput.addEventListener("input", () => {
      if (!submitErrorMsg.hidden || localShadowInput.getAttribute("aria-invalid") === "true") {
        clearShadowError();
      }
      updateShadowLiveFeedback(localShadowInput.value);
    });

    shadowLabel = applyUiLocaleAttributes(
      el("label", {
        className: "sr-only",
        text: activeCountryMeta.inputLabel,
        attrs: { for: "inp-shadow-guess" },
      }),
      uiLocale,
    );

    const form = el(
      "form",
      {
        id: shadowCardId,
        className: SHADOW_CARD_BASE_CLASS,
        attrs: { novalidate: true },
        dataset: { shadowPlayAlong: "true", shadowLocked: "false" },
        on: {
          keydown: (ev) => {
            if (
              ev.key === "Escape" &&
              isEditingShadowGuess &&
              !isRoomFinalizing &&
              shadowLockedGuessText
            ) {
              ev.preventDefault();
              ev.stopPropagation();
              cancelShadowEdit();
            }
          },
          submit: (ev) => {
            ev.preventDefault();
            if (!shadowInput || shadowInput.disabled || !canAcceptInput()) {
              return;
            }
            const raw = shadowInput.value.trim();
            const currentCountry = resolveGameCountry(latestRoom.settings.country);
            const result = validateLiveInput(raw, initialRoom.constraint, currentCountry, uiLocale);
            if (!result.canSubmit) {
              syncShadowBtnState(false);
              clearShadowFeedback();
              applyUiLocaleAttributes(submitErrorMsg, uiLocale);
              submitErrorMsg.textContent = result.message;
              submitErrorMsg.hidden = false;
              setFieldError(shadowInput, "shadow-submit-error-msg", true);
              announceAssertive(result.message);
              shadowInput.focus();
              return;
            }

            // Strictly client-local: NEVER call callbacks.onSubmitGuess or send network traffic!
            clearShadowFeedback();
            clearShadowError();
            saveShadowGuess(latestRoom.code, latestRoom.round, raw);
            renderShadowLockedCard(raw);
            announcePolite(t("input.shadowLockedSr", { guess: raw }));
          },
        },
      },
      buildShadowBadge(),
      shadowLabel,
      shadowInput,
      feedbackSlot,
      actionRow,
      el("p", {
        className: "text-xs text-slate-300/85 text-center leading-relaxed",
        text: isSpectator ? t("input.shadowCaption") : t("input.shadowMidRoundCaption"),
      }),
    );

    if (initialValue.trim()) {
      updateShadowLiveFeedback(initialValue);
    }

    guessCardSlot.replaceChildren(form);
    syncInteractiveLockState();
  };

  if (isShadowPlayAlong) {
    if (shadowLockedGuessText) {
      renderShadowLockedCard(shadowLockedGuessText);
    } else {
      renderShadowGuessForm();
    }
  } else if (localCanPlay) {
    if (hasSubmittedLocally) {
      renderLockedSubmissionCard(confirmedGuessText);
    } else {
      renderGuessForm();
    }
  }

  // Live Player Submission Chips (`#submission-status-chips`) — NEVER reveals guesses!
  const submittedCounter = el("span", {
    id: "submitted-counter",
    className: "text-xs font-bold text-slate-300",
  });

  const chipsGrid = el("div", {
    id: "submission-status-chips",
    className: "flex flex-wrap items-center justify-center gap-2",
  });

  // Host Round Controls: Pause/Resume, +15s Extension, Early-Finish CTA & Inline Two-Tap Confirmation Strip
  const initialSingleKeyShortcuts = loadSingleKeyShortcutsEnabled();
  pauseToggleBtn = allowHostTimerControls
    ? el(
        "button",
        {
          id: "btn-toggle-pause",
          className:
            "min-h-[44px] px-4 rounded-xl bg-slate-800/90 hover:bg-slate-700 disabled:opacity-40 disabled:pointer-events-none border border-slate-600/80 text-slate-100 text-sm font-bold inline-flex items-center justify-center gap-2 transition",
          attrs: {
            type: "button",
            "aria-keyshortcuts": initialSingleKeyShortcuts ? "P" : undefined,
          },
          dataset: { keyshortcutsEnabled: "P", keyshortcutsDisabled: "" },
          on: { click: () => callbacks.onTogglePause?.() },
        },
        icon(Pause, "w-4 h-4 text-amber-300"),
        el("span", { text: t("input.pauseRound") }),
        shortcutKeycap("P", "subtle", { hidden: !initialSingleKeyShortcuts }),
      )
    : null;
  let lastPauseButtonState = false;

  extendTimerBtn = allowHostTimerControls
    ? el(
        "button",
        {
          id: "btn-extend-timer",
          className:
            "min-h-[44px] px-4 rounded-xl btn-action-indigo disabled:opacity-40 disabled:pointer-events-none border border-indigo-400/60 text-white text-sm font-bold inline-flex items-center justify-center gap-1.5 transition",
          attrs: {
            type: "button",
            "aria-label": t("input.extend15sAria"),
            "aria-keyshortcuts": initialSingleKeyShortcuts ? "+ =" : undefined,
          },
          dataset: { keyshortcutsEnabled: "+ =", keyshortcutsDisabled: "" },
          on: { click: () => callbacks.onExtendTimer?.() },
        },
        icon(Plus, "w-4 h-4 text-amber-300"),
        el("span", { text: t("input.extend15s") }),
        shortcutKeycap("+", "on-accent", { hidden: !initialSingleKeyShortcuts }),
      )
    : null;

  let pendingHumanCount = 0;
  let pendingBotCount = 0;
  let isConfirmingEarlyFinish = false;

  const formatEarlyFinishLabel = (humansPending: number, botsPending: number): string => {
    if (humansPending > 0) {
      return humansPending === 1
        ? t("input.earlyFinishOneHuman")
        : t("input.earlyFinishManyHumans", { count: humansPending });
    }
    if (botsPending > 0) {
      return t("input.earlyFinishRushBots");
    }
    return t("input.earlyFinishNow");
  };

  const formatConfirmWarningText = (humansPending: number, botsPending: number): string => {
    const humanPart =
      humansPending === 1
        ? t("input.confirmWarnOneHuman")
        : t("input.confirmWarnManyHumans", { count: humansPending });
    return botsPending > 0 ? t("input.confirmWarnBotsSuffix", { humanPart }) : humanPart;
  };

  const formatConfirmButtonLabel = (humansPending: number): string =>
    humansPending === 1
      ? t("input.confirmBtnOneHuman")
      : t("input.confirmBtnManyHumans", { count: humansPending });

  const earlyFinishLabel = showEarlyFinishControls
    ? el("span", {
        text: t("input.earlyFinishNow"),
      })
    : null;

  const earlyFinishConfirmWarningText = showEarlyFinishControls ? el("span", { text: "" }) : null;
  const earlyFinishConfirmBtn = showEarlyFinishControls
    ? el("button", {
        id: "btn-confirm-finish-round-early",
        className:
          "flex-1 min-h-[44px] py-2.5 px-4 rounded-2xl btn-action-danger active:scale-[0.98] disabled:opacity-40 disabled:pointer-events-none text-white text-sm font-bold shadow-lg shadow-rose-900/30 transition",
        attrs: { type: "button" },
      })
    : null;

  const earlyFinishCancelBtn = showEarlyFinishControls
    ? el("button", {
        id: "btn-cancel-finish-round-early",
        className:
          "min-h-[44px] py-2.5 px-4 rounded-2xl bg-slate-800/90 hover:bg-slate-700 active:scale-[0.98] border border-white/10 text-slate-200 text-sm font-semibold transition shrink-0",
        attrs: { type: "button" },
        text: t("input.cancel"),
      })
    : null;

  const earlyFinishConfirmBar =
    showEarlyFinishControls &&
    earlyFinishConfirmWarningText &&
    earlyFinishConfirmBtn &&
    earlyFinishCancelBtn
      ? el(
          "div",
          {
            id: "early-finish-confirm-bar",
            className: "w-full flex flex-col gap-2.5 pt-1",
            attrs: { hidden: true },
          },
          el(
            "div",
            {
              className:
                "flex items-start gap-2 px-3.5 py-2.5 rounded-2xl bg-rose-500/10 border border-rose-400/25 text-rose-200 text-xs leading-relaxed",
            },
            icon(TriangleAlert, "w-4 h-4 text-rose-400 shrink-0 mt-0.5"),
            earlyFinishConfirmWarningText,
          ),
          el(
            "div",
            { className: "flex items-center gap-2.5" },
            earlyFinishConfirmBtn,
            earlyFinishCancelBtn,
          ),
        )
      : null;

  progressHeading = el("h2", {
    className: "text-sm font-black text-white",
    text:
      isHost && !initialRoom.settings.hostPlays
        ? t("input.progressHostSpectating")
        : t("input.progressDefault"),
    attrs: { tabindex: "-1" },
  });

  const resetEarlyFinishConfirm = (): void => {
    isConfirmingEarlyFinish = false;
    if (earlyFinishBtn) {
      earlyFinishBtn.hidden = false;
    }
    if (earlyFinishConfirmBar) {
      transferFocusIfContained(
        earlyFinishConfirmBar,
        earlyFinishBtn,
        pauseToggleBtn,
        extendTimerBtn,
        progressHeading,
      );
      earlyFinishConfirmBar.hidden = true;
    }
  };

  const syncEarlyFinishCopy = (): void => {
    if (earlyFinishLabel) {
      earlyFinishLabel.textContent = formatEarlyFinishLabel(pendingHumanCount, pendingBotCount);
    }
    if (earlyFinishConfirmWarningText && pendingHumanCount > 0) {
      earlyFinishConfirmWarningText.textContent = formatConfirmWarningText(
        pendingHumanCount,
        pendingBotCount,
      );
    }
    if (earlyFinishConfirmBtn && pendingHumanCount > 0) {
      earlyFinishConfirmBtn.textContent = formatConfirmButtonLabel(pendingHumanCount);
    }
  };

  const enterEarlyFinishConfirm = (): void => {
    if (!earlyFinishBtn || !earlyFinishConfirmBar || isRoomFinalizing || pendingHumanCount <= 0) {
      return;
    }
    isConfirmingEarlyFinish = true;
    syncEarlyFinishCopy();
    earlyFinishConfirmBar.hidden = false;
    if (earlyFinishConfirmWarningText?.textContent) {
      announcePolite(earlyFinishConfirmWarningText.textContent);
    }
    transferFocusIfContained(earlyFinishBtn, earlyFinishCancelBtn, earlyFinishConfirmBtn);
    earlyFinishBtn.hidden = true;
  };

  if (showEarlyFinishControls && earlyFinishLabel) {
    earlyFinishBtn = el(
      "button",
      {
        id: "btn-finish-round-early",
        className:
          "min-h-[44px] px-4 rounded-xl bg-slate-800/90 hover:bg-slate-700 disabled:opacity-40 disabled:pointer-events-none border border-slate-600/80 text-slate-100 text-sm font-bold inline-flex items-center justify-center gap-2 transition",
        attrs: { type: "button", disabled: true },
        on: {
          click: () => {
            if (isRoomFinalizing || earlyFinishBtn?.disabled) return;
            if (pendingHumanCount > 0) {
              enterEarlyFinishConfirm();
            } else {
              callbacks.onFinishRoundEarly();
            }
          },
        },
      },
      icon(SkipForward, "w-4 h-4 text-amber-300 rtl:scale-x-[-1] shrink-0"),
      earlyFinishLabel,
    );
  }

  if (earlyFinishConfirmBar) {
    earlyFinishConfirmBar.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape" && isConfirmingEarlyFinish) {
        ev.preventDefault();
        ev.stopPropagation();
        resetEarlyFinishConfirm();
      }
    });
  }

  if (earlyFinishCancelBtn) {
    earlyFinishCancelBtn.addEventListener("click", () => {
      resetEarlyFinishConfirm();
    });
  }

  if (earlyFinishConfirmBtn) {
    earlyFinishConfirmBtn.addEventListener("click", () => {
      if (isRoomFinalizing) return;
      resetEarlyFinishConfirm();
      callbacks.onFinishRoundEarly();
    });
  }

  const hasHostRoundControls = Boolean(
    pauseToggleBtn || extendTimerBtn || earlyFinishBtn || earlyFinishConfirmBar,
  );
  const progressCard = el(
    "section",
    { className: "glass-card w-full rounded-3xl p-4 sm:p-5 space-y-3" },
    el(
      "div",
      { className: "flex items-center justify-between gap-2 flex-wrap" },
      progressHeading,
      submittedCounter,
    ),
    chipsGrid,
    hasHostRoundControls
      ? el(
          "div",
          { className: "pt-1 flex flex-col items-center w-full gap-2.5" },
          el(
            "div",
            { className: "flex flex-wrap items-center justify-center gap-2.5" },
            pauseToggleBtn,
            extendTimerBtn,
            earlyFinishBtn,
          ),
          earlyFinishConfirmBar,
        )
      : null,
  );

  // Paused Banner (shown in-place on all screens when `room.isPaused && !isFinalizing`)
  const pausedBannerResumeBtn = isHost
    ? el(
        "button",
        {
          id: "btn-resume-paused-round",
          className:
            "min-h-[38px] px-3.5 py-1.5 rounded-xl btn-action-emerald border border-emerald-400/70 text-white text-xs sm:text-sm font-bold inline-flex items-center justify-center gap-1.5 shrink-0 transition",
          attrs: { type: "button" },
          on: { click: () => callbacks.onTogglePause?.() },
        },
        icon(Play, "w-3.5 h-3.5 text-white shrink-0"),
        el("span", { text: t("input.resumeRound") }),
      )
    : null;

  const pausedBanner = el(
    "div",
    {
      id: "paused-banner",
      className:
        "w-full rounded-2xl border border-amber-400/50 bg-amber-500/15 px-4 py-3 text-sm font-bold text-amber-100 flex flex-wrap items-center justify-center gap-2.5",
      attrs: { hidden: true },
    },
    icon(Pause, "w-4 h-4 text-amber-300 shrink-0"),
    el("span", {
      text: isSoloMode
        ? t("input.pausedBannerSolo")
        : isHost
          ? t("input.pausedBannerHost")
          : t("input.pausedBannerGuest"),
    }),
    pausedBannerResumeBtn,
  );

  // Finalizing Banner (shown in-place when `phase === "finalizing"` and no active scoring error)
  const finalizingBannerTextEl = el("span", {
    text: getCountryMeta(initialRoom.settings.country).finalizingBannerText,
  });
  const finalizingBanner = el(
    "div",
    {
      id: "finalizing-banner",
      className:
        "w-full rounded-2xl border border-amber-400/45 bg-amber-500/15 px-4 py-3 text-sm font-bold text-amber-200 flex items-center justify-center gap-2.5",
      attrs: { hidden: true },
    },
    icon(LoaderCircle, "w-4 h-4 animate-spin text-amber-300"),
    finalizingBannerTextEl,
  );

  // Scoring Error Recovery Banner (shown in-place when `phase === "finalizing"` and `room.scoringError` is active)
  let isConfirmingSkipRound = false;
  let lastScoringErrorMessage = "";

  const scoringErrorDetail = el("p", {
    id: "scoring-error-detail",
    className: isHost
      ? "text-sm text-rose-100/85 mt-1 leading-relaxed"
      : "text-sm font-semibold text-rose-100/90 leading-relaxed",
    text: isHost ? t("se.zero", { reason: t("se.db") }) : t("se.gCalc"),
  });

  const retryScoringBtn = isHost
    ? createRecoveryActionButton({
        id: "btn-retry-scoring",
        label: t("se.retry"),
        variant: "primary",
        shape: "rounded",
        size: "md",
        iconNode: RefreshCw,
        className: "px-5 py-2.5 cursor-pointer",
      })
    : null;

  const skipRoundBtn = isHost
    ? createRecoveryActionButton({
        id: "btn-skip-round",
        label: t("se.skip"),
        variant: "neutral",
        shape: "rounded",
        size: "md",
        className: "py-2.5 cursor-pointer",
      })
    : null;

  const skipRoundConfirmBtn = isHost
    ? createRecoveryActionButton({
        id: "btn-confirm-skip-round",
        label: t("se.skipOk"),
        variant: "danger",
        shape: "rounded",
        size: "md",
        className: "flex-1 py-2.5 shadow-lg shadow-rose-950/35 cursor-pointer",
      })
    : null;

  const skipRoundCancelBtn = isHost
    ? createRecoveryActionButton({
        id: "btn-cancel-skip-round",
        label: t("se.cancel"),
        variant: "neutral",
        shape: "rounded",
        size: "md",
        className: "py-2.5 shrink-0 cursor-pointer",
      })
    : null;

  const skipRoundConfirmPromptText = t("se.skipMsg");

  const skipRoundConfirmBanner =
    isHost && skipRoundConfirmBtn && skipRoundCancelBtn
      ? createRecoveryBanner({
          id: "skip-round-confirm-bar",
          tag: "div",
          className: "w-full flex flex-col gap-2.5 mt-3 pt-3 border-t border-rose-500/25",
          hidden: true,
          politeness: "polite",
          children: [
            el("p", {
              className: "text-xs text-rose-100/90 leading-relaxed",
              text: skipRoundConfirmPromptText,
            }),
            el(
              "div",
              { className: "flex flex-wrap items-center gap-2.5" },
              skipRoundConfirmBtn,
              skipRoundCancelBtn,
            ),
          ],
        })
      : null;
  const skipRoundConfirmBar = skipRoundConfirmBanner?.element ?? null;

  const resetSkipRoundConfirm = (): void => {
    isConfirmingSkipRound = false;
    if (skipRoundBtn) {
      skipRoundBtn.hidden = false;
    }
    if (skipRoundConfirmBanner && skipRoundConfirmBar) {
      transferFocusIfContained(skipRoundConfirmBar, skipRoundBtn, retryScoringBtn, progressHeading);
      skipRoundConfirmBanner.setVisible(false);
    }
  };

  if (retryScoringBtn) {
    retryScoringBtn.addEventListener("click", () => {
      resetSkipRoundConfirm();
      callbacks.onRetryScoring?.();
    });
  }

  if (skipRoundBtn && skipRoundConfirmBanner && skipRoundConfirmBar) {
    skipRoundBtn.addEventListener("click", () => {
      isConfirmingSkipRound = true;
      skipRoundConfirmBanner.setVisible(true);
      skipRoundConfirmBanner.announce(skipRoundConfirmPromptText, "polite");
      transferFocusIfContained(skipRoundBtn, skipRoundCancelBtn, skipRoundConfirmBtn);
      skipRoundBtn.hidden = true;
    });
  }

  if (skipRoundConfirmBar) {
    skipRoundConfirmBar.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape" && isConfirmingSkipRound) {
        ev.preventDefault();
        ev.stopPropagation();
        resetSkipRoundConfirm();
      }
    });
  }

  if (skipRoundCancelBtn) {
    skipRoundCancelBtn.addEventListener("click", () => {
      resetSkipRoundConfirm();
    });
  }

  if (skipRoundConfirmBtn) {
    skipRoundConfirmBtn.addEventListener("click", () => {
      resetSkipRoundConfirm();
      callbacks.onSkipRound?.();
    });
  }

  const scoringErrorBannerView = createRecoveryBanner({
    id: "scoring-error-banner",
    tag: "section",
    className:
      "w-full rounded-2xl bg-rose-950/80 border border-rose-500/40 px-5 py-4 sm:px-6 sm:py-5 shadow-lg shadow-rose-950/25",
    hidden: true,
    politeness: isHost ? "assertive" : "polite",
    children: [
      el(
        "div",
        { className: "flex items-start gap-3.5" },
        el(
          "div",
          {
            className:
              "shrink-0 w-10 h-10 rounded-xl bg-rose-500/20 border border-rose-400/30 flex items-center justify-center text-rose-400 mt-0.5",
          },
          icon(TriangleAlert, "w-5 h-5"),
        ),
        isHost
          ? el(
              "div",
              { className: "flex-1 min-w-0" },
              el("p", {
                className: "text-base font-bold text-white",
                text: t("se.head"),
              }),
              scoringErrorDetail,
              el(
                "div",
                { className: "flex flex-wrap items-center gap-3 mt-4" },
                retryScoringBtn,
                skipRoundBtn,
              ),
              skipRoundConfirmBar,
            )
          : el("div", { className: "flex-1 min-w-0 py-1" }, scoringErrorDetail),
      ),
    ],
  });
  const scoringErrorBanner = scoringErrorBannerView.element;

  const spectatorSeatBanner =
    isSpectator && callbacks.onClaimSeat
      ? createSpectatorSeatBanner(initialRoom, {
          layout: "stacked",
          onClaimSeat: callbacks.onClaimSeat,
          getFocusFallback: () =>
            shadowInput ??
            guessCardSlot.querySelector<HTMLElement>(
              "button:not([disabled]), input:not([disabled])",
            ) ??
            progressHeading,
        })
      : null;

  const main = el(
    "div",
    {
      className:
        "input-screen relative z-10 flex-1 w-full max-w-2xl mx-auto px-4 pb-10 pt-2 flex flex-col items-center gap-4",
    },
    stickyHeader,
    doublePointsBanner,
    pausedBanner,
    finalizingBanner,
    scoringErrorBanner,
    spectatorSeatBanner?.element ?? null,
    isSpectator || localCanPlay || localJoinedMidRound ? guessCardSlot : null,
    progressCard,
  );

  const computeCompactMobile = (): boolean => {
    if (typeof window === "undefined") return false;
    const vv = window.visualViewport;
    const viewportWidth = vv ? vv.width : window.innerWidth;
    if (viewportWidth > COMPACT_MOBILE_MAX_WIDTH) return false;
    const viewportHeight = vv ? vv.height : window.innerHeight;
    const shrunkByKeyboard = vv
      ? window.innerHeight - vv.height > COMPACT_MOBILE_KEYBOARD_DELTA
      : false;
    return viewportHeight <= COMPACT_MOBILE_MAX_HEIGHT || shrunkByKeyboard;
  };

  let disposed = false;
  let stickyHeaderResizeObserver: ResizeObserver | null = null;
  let scrollPaddingTopRafId: number | null = null;
  let lastScrollPaddingTopValue: string | null = null;

  const clearStickyHeaderOffset = (): void => {
    if (scrollPaddingTopRafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(scrollPaddingTopRafId);
      scrollPaddingTopRafId = null;
    }
    stickyHeaderResizeObserver?.disconnect();
    stickyHeaderResizeObserver = null;
    lastScrollPaddingTopValue = null;
    if (typeof document !== "undefined") {
      document.documentElement.style.removeProperty(SCROLL_PADDING_TOP_VAR);
    }
  };

  const syncScrollPaddingTop = (): void => {
    if (disposed || main.dataset.compactMobile !== "true" || typeof document === "undefined") {
      return;
    }
    const rectHeight = stickyHeader.getBoundingClientRect().height;
    const headerHeight = rectHeight > 0 ? rectHeight : stickyHeader.offsetHeight;
    const nextValue =
      headerHeight > 0
        ? `${Math.ceil(headerHeight) + SCROLL_PADDING_TOP_BUFFER_PX}px`
        : SCROLL_PADDING_TOP_FALLBACK;
    if (nextValue === lastScrollPaddingTopValue) return;
    lastScrollPaddingTopValue = nextValue;
    document.documentElement.style.setProperty(SCROLL_PADDING_TOP_VAR, nextValue);
  };

  const scheduleScrollPaddingTopSync = (): void => {
    if (disposed || main.dataset.compactMobile !== "true") return;
    if (typeof requestAnimationFrame !== "function") return;
    if (scrollPaddingTopRafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(scrollPaddingTopRafId);
    }
    scrollPaddingTopRafId = requestAnimationFrame(() => {
      scrollPaddingTopRafId = null;
      syncScrollPaddingTop();
    });
  };

  const syncCompactMobileState = (): void => {
    if (disposed) return;
    const compact = computeCompactMobile();
    main.dataset.compactMobile = compact ? "true" : "false";
    if (!compact) {
      if (activeRuleDescriptionEl !== staticRuleDescriptionEl) {
        transferFocusIfContained(
          compactRuleDescriptionBtn,
          guessInput,
          guessCardSlot.querySelector<HTMLElement>("button:not([disabled]), input:not([disabled])"),
          earlyFinishBtn,
          main.closest<HTMLElement>("main[tabindex]"),
        );
        activeRuleDescriptionEl.replaceWith(staticRuleDescriptionEl);
        activeRuleDescriptionEl = staticRuleDescriptionEl;
      }
      compactRuleDescriptionBtn.dataset.ruleExpanded = "false";
      compactRuleDescriptionBtn.setAttribute("aria-expanded", "false");
      clearStickyHeaderOffset();
      return;
    }
    if (activeRuleDescriptionEl !== compactRuleDescriptionBtn) {
      activeRuleDescriptionEl.replaceWith(compactRuleDescriptionBtn);
      activeRuleDescriptionEl = compactRuleDescriptionBtn;
    }
    syncScrollPaddingTop();
    if (!stickyHeaderResizeObserver && typeof ResizeObserver === "function") {
      stickyHeaderResizeObserver = new ResizeObserver(() => {
        syncScrollPaddingTop();
      });
      stickyHeaderResizeObserver.observe(stickyHeader);
    }
    scheduleScrollPaddingTopSync();
  };

  const visualViewport = typeof window !== "undefined" ? window.visualViewport : null;
  const handleViewportResize = (): void => {
    syncCompactMobileState();
  };
  syncCompactMobileState();
  visualViewport?.addEventListener("resize", handleViewportResize);
  if (typeof window !== "undefined") {
    window.addEventListener("resize", handleViewportResize);
  }

  let alertedUrgent = false;
  let lastDisplayedSec = initialSecs;
  let lastAriaSecs = initialSecs;
  let lastAriaMaxSecs = initialMaxSecs;
  let lastTimerScale = 1;
  let lastTimerVisualState: TimerVisualState = "normal";
  let lastEarlyFinishDisabled = true;
  let lastSubmittedCounterText = "";
  let lastChipsSignature = "";
  const chipEntries = new Map<string, { node: HTMLElement; signature: string }>();

  const kickConfirmController = createKickConfirmationController({
    enabled: canHostKick,
    container: chipsGrid,
    getArmedRow: (playerId) => chipEntries.get(playerId)?.node ?? null,
    onStateChange: (change) => {
      renderPlayerChips(latestRoom, change.focusConfirmForId, change.focusKickForId);
    },
  });

  const buildPlayerChip = (player: Player, done: boolean): HTMLElement => {
    const disconnected = !player.connected && !player.isBot;
    const isConfirmingKick =
      canHostKick && requiresKickConfirmation(player) && kickConfirmController.isArmed(player.id);

    const chipTone = isConfirmingKick
      ? "border-rose-400/70 bg-rose-500/15 text-rose-100"
      : done
        ? "border-emerald-400/45 bg-emerald-500/15 text-emerald-100"
        : disconnected
          ? "border-rose-400/40 bg-rose-500/10 text-rose-200"
          : "border-slate-700/80 bg-slate-900/70 text-slate-200";

    const kickMidRoundBtn =
      canHostKick && !player.isHost
        ? createKickPlayerControls({
            player,
            controller: kickConfirmController,
            onKick: (id) => callbacks.onKickPlayer(id),
            buttonExtraClassName: "-my-2 -me-2",
            armedGroupExtraClassName: "-my-2 -me-1",
            title: t("input.kickPlayerTitle"),
            disconnectedAriaLabel: t("input.kickDisconnectedAria", { nickname: player.nickname }),
            disconnectedTitle: t("input.kickDisconnectedTitle"),
            disconnectedExtraClassName: "-my-2 -me-2",
          })
        : null;

    return el(
      "div",
      {
        className: `inline-flex items-center gap-2 px-3 py-1.5 rounded-2xl border text-sm font-bold ${chipTone}`,
        dataset: { playerChipId: player.id },
      },
      createPlayerAvatarBadge(player, { size: "xs" }),
      done
        ? icon(Check, "w-4 h-4 text-emerald-300 shrink-0")
        : el("span", {
            className: `w-2 h-2 rounded-full shrink-0 ${disconnected ? "bg-rose-400" : "bg-amber-400 animate-pulse"}`,
            attrs: { "aria-hidden": "true" },
          }),
      el("span", {
        className: "truncate max-w-[140px]",
        text: player.nickname,
      }),
      done || disconnected
        ? el("span", {
            className: "text-xs opacity-80",
            text: done ? t("input.statusSubmitted") : t("input.statusDisconnected"),
          })
        : el(
            "span",
            { className: "text-xs opacity-80" },
            el("span", {
              attrs: { "aria-hidden": "true" },
              text: "...",
            }),
            el("span", {
              className: "sr-only",
              text: t("input.statusWaitingSr"),
            }),
          ),
      kickMidRoundBtn,
    );
  };

  const syncEarlyFinishAvailability = (): void => {
    if (!earlyFinishBtn) return;
    const shouldDisable =
      isRoomFinalizing ||
      currentPhase !== "input" ||
      latestRemainingMs <= 0 ||
      !(
        isRoomPaused ||
        lastElapsedMs >= 5000 ||
        (initialRoom.settings.hostPlays && hasSubmittedLocally)
      );
    if (shouldDisable !== lastEarlyFinishDisabled) {
      lastEarlyFinishDisabled = shouldDisable;
      setDisabledPreservingFocus(
        earlyFinishBtn,
        shouldDisable,
        pauseToggleBtn,
        extendTimerBtn,
        getMainContentFallback(),
        progressHeading,
      );
    }
  };

  const updateTimer = (remainingMs: number, totalMs: number): void => {
    latestRemainingMs = Math.max(0, remainingMs);
    const secs = Math.max(0, Math.ceil(latestRemainingMs / 1000));
    if (secs !== lastDisplayedSec) {
      lastDisplayedSec = secs;
      timerSecondsEl.textContent = String(secs);
    }

    const maxSecs =
      totalMs > 0
        ? Math.max(1, Math.ceil(totalMs / 1000))
        : Math.max(1, Math.round(initialRoom.settings.roundDurationSec));
    if (maxSecs !== lastAriaMaxSecs) {
      lastAriaMaxSecs = maxSecs;
      timerProgressBar.setAttribute("aria-valuemax", String(maxSecs));
    }
    if (secs !== lastAriaSecs) {
      lastAriaSecs = secs;
      timerProgressBar.setAttribute("aria-valuenow", String(secs));
      timerProgressBar.setAttribute("aria-valuetext", formatTimerValueText(secs));
    }

    const rawScale = totalMs > 0 ? Math.max(0, Math.min(1, latestRemainingMs / totalMs)) : 0;
    const roundedScale = Math.round(rawScale * 1000) / 1000;
    if (roundedScale !== lastTimerScale) {
      lastTimerScale = roundedScale;
      timerBarFill.style.transform = `scaleX(${roundedScale})`;
    }

    if (secs > 5) {
      alertedUrgent = false;
    }

    const isUrgent = !isRoomPaused && secs <= 5 && secs > 0;
    const nextVisualState: TimerVisualState = isRoomPaused
      ? "paused"
      : isUrgent
        ? "urgent"
        : "normal";
    if (nextVisualState !== lastTimerVisualState) {
      lastTimerVisualState = nextVisualState;
      if (nextVisualState === "paused") {
        timerPill.className = TIMER_PILL_PAUSED_CLASS;
        timerBarFill.className = TIMER_BAR_PAUSED_CLASS;
      } else if (nextVisualState === "urgent") {
        timerPill.className = TIMER_PILL_URGENT_CLASS;
        timerBarFill.className = TIMER_BAR_URGENT_CLASS;
      } else {
        timerPill.className = TIMER_PILL_NORMAL_CLASS;
        timerBarFill.className = TIMER_BAR_NORMAL_CLASS;
      }
    }
    if (isUrgent && !alertedUrgent) {
      alertedUrgent = true;
      announceAssertive(t("input.fiveSecsLeftSr"));
    }

    lastElapsedMs = Math.max(0, totalMs - latestRemainingMs);
    syncInteractiveLockState();
    syncEarlyFinishAvailability();
  };

  const renderPlayerChips = (
    room: RoomState,
    focusConfirmForId?: string,
    focusKickForId?: string,
  ): void => {
    const activePlayers: Player[] = Object.values(room.players).filter((p) => !p.joinedMidRound);
    const displayPlayers = isSoloMode ? activePlayers.filter((p) => p.isBot) : activePlayers;
    const submittedSet = new Set(room.submittedPlayerIds);

    kickConfirmController.reconcile(displayPlayers);
    const armedKickPlayerId = kickConfirmController.getArmedPlayerId();

    const nextChipsSignature = getPlayerChipSignature(
      displayPlayers,
      submittedSet,
      canHostKick,
      armedKickPlayerId,
    );
    if (nextChipsSignature !== lastChipsSignature) {
      lastChipsSignature = nextChipsSignature;

      mutateContainerPreservingFocus(
        chipsGrid,
        () => {
          if (chipEntries.size === 0 && displayPlayers.length > 0) {
            const frag = document.createDocumentFragment();
            for (const player of displayPlayers) {
              const done = submittedSet.has(player.id);
              const itemSig = getPlayerChipItemSignature(
                player,
                done,
                canHostKick,
                armedKickPlayerId,
              );
              const node = buildPlayerChip(player, done);
              chipEntries.set(player.id, { node, signature: itemSig });
              frag.appendChild(node);
            }
            chipsGrid.appendChild(frag);
          } else {
            const displayIds = new Set(displayPlayers.map((p) => p.id));
            for (const [id, entry] of chipEntries) {
              if (!displayIds.has(id)) {
                entry.node.remove();
                chipEntries.delete(id);
              }
            }

            for (let i = 0; i < displayPlayers.length; i += 1) {
              const player = displayPlayers[i];
              if (!player) continue;
              const done = submittedSet.has(player.id);
              const itemSig = getPlayerChipItemSignature(
                player,
                done,
                canHostKick,
                armedKickPlayerId,
              );
              const existing = chipEntries.get(player.id);

              if (!existing) {
                const node = buildPlayerChip(player, done);
                chipEntries.set(player.id, { node, signature: itemSig });
                chipsGrid.insertBefore(node, chipsGrid.children[i] ?? null);
              } else if (existing.signature !== itemSig) {
                const node = buildPlayerChip(player, done);
                existing.node.replaceWith(node);
                existing.node = node;
                existing.signature = itemSig;
                if (chipsGrid.children[i] !== node) {
                  chipsGrid.insertBefore(node, chipsGrid.children[i] ?? null);
                }
              } else if (chipsGrid.children[i] !== existing.node) {
                chipsGrid.insertBefore(existing.node, chipsGrid.children[i] ?? null);
              }
            }
          }
        },
        {
          itemSelector: 'button[data-kick-btn="true"]',
          fallbacks: [
            pauseToggleBtn,
            extendTimerBtn,
            earlyFinishBtn,
            earlyFinishCancelBtn,
            progressHeading,
          ],
        },
      );
    }

    kickConfirmController.applyFocus(chipsGrid, focusConfirmForId, focusKickForId);
  };

  const patchRoom = (room: RoomState): void => {
    latestRoom = room;
    currentPhase = room.phase;
    if (room.phase === "finalizing" || room.roundRemainingMs <= 0) {
      latestRemainingMs = 0;
    } else if (room.isPaused || latestRemainingMs === 0) {
      latestRemainingMs = room.roundRemainingMs;
    }

    const activePlayers: Player[] = Object.values(room.players).filter((p) => !p.joinedMidRound);
    const submittedSet = new Set(room.submittedPlayerIds);

    // If local player's submission came back via SYNC_ROOM (e.g., after reconnect), lock cleanly —
    // never tear down `#inp-guess` if the player is actively editing a submitted guess!
    const currentSubmission =
      !isSpectator && localPlayerId
        ? getOwnRecordValue(room.submissions[room.round], localPlayerId)
        : undefined;
    if (currentSubmission?.rawName) {
      confirmedGuessText = currentSubmission.rawName;
      if (lockedGuessIndicatorText && isEditingSubmitted) {
        lockedGuessIndicatorText.textContent = t("input.lockedGuessIndicator", {
          guess: confirmedGuessText,
        });
      }
    }
    if (
      !isSpectator &&
      localPlayerId &&
      !hasSubmittedLocally &&
      !isEditingSubmitted &&
      (submittedSet.has(localPlayerId) || Boolean(currentSubmission))
    ) {
      hasSubmittedLocally = true;
      const resolvedGuess =
        currentSubmission?.rawName ||
        pendingGuessText ||
        confirmedGuessText ||
        t("input.submittedFallback");
      renderLockedSubmissionCard(resolvedGuess);
    }

    const submittedCount = activePlayers.filter((p) => submittedSet.has(p.id)).length;
    const displayPlayers = isSoloMode ? activePlayers.filter((p) => p.isBot) : activePlayers;
    const displaySubmittedCount = isSoloMode
      ? displayPlayers.filter((p) => submittedSet.has(p.id)).length
      : submittedCount;
    const nextCounterText = isSoloMode
      ? displayPlayers.length === 1
        ? t("input.submittedCounterBotsOne", { submitted: displaySubmittedCount })
        : t("input.submittedCounterBots", {
            submitted: displaySubmittedCount,
            total: displayPlayers.length,
          })
      : t("input.submittedCounterPlayers", {
          submitted: displaySubmittedCount,
          total: displayPlayers.length,
        });
    if (nextCounterText !== lastSubmittedCounterText) {
      lastSubmittedCounterText = nextCounterText;
      submittedCounter.textContent = nextCounterText;
    }

    latestSubmittedCountHintText = isSoloMode
      ? displayPlayers.length === 1
        ? t("input.submittedHintBotsOne", { submitted: displaySubmittedCount })
        : t("input.submittedHintBots", {
            submitted: displaySubmittedCount,
            total: displayPlayers.length,
          })
      : t("input.submittedHintPlayers", {
          submitted: displaySubmittedCount,
          total: displayPlayers.length,
        });
    if (submittedCountHint && latestSubmittedCountHintText !== lastRenderedHintText) {
      lastRenderedHintText = latestSubmittedCountHintText;
      submittedCountHint.textContent = latestSubmittedCountHintText;
    }

    renderPlayerChips(room);

    const isFinalizing = room.phase === "finalizing" || room.isFinalizingRound;
    const hasScoringError = room.phase === "finalizing" && Boolean(room.scoringError);
    const isPaused = Boolean(room.isPaused) && !isFinalizing;
    isRoomFinalizing = isFinalizing;
    isRoomPaused = isPaused;
    pendingHumanCount = activePlayers.filter(
      (p) => !p.isBot && p.connected && !submittedSet.has(p.id),
    ).length;
    pendingBotCount = activePlayers.filter((p) => p.isBot && !submittedSet.has(p.id)).length;

    finalizingBanner.hidden = !isFinalizing || hasScoringError;
    scoringErrorBannerView.setVisible(hasScoringError);
    pausedBanner.hidden = !isPaused;
    spectatorSeatBanner?.sync(room);

    if (hasScoringError && room.scoringError) {
      const submittedCount = activePlayers.filter((p) => submittedSet.has(p.id)).length;
      const baseReason =
        room.scoringError.kind === "db_load_failed"
          ? checkOffline()
            ? t("se.dbOffline")
            : t("se.db")
          : t("se.calc");
      const nextDetail = isHost
        ? submittedCount > 1
          ? t("se.many", { reason: baseReason, count: submittedCount })
          : submittedCount === 1
            ? t("se.one", { reason: baseReason })
            : t("se.zero", { reason: baseReason })
        : room.scoringError.kind === "db_load_failed"
          ? t("se.gDb")
          : t("se.gCalc");
      if (nextDetail !== lastScoringErrorMessage) {
        lastScoringErrorMessage = nextDetail;
        scoringErrorDetail.textContent = nextDetail;
      }
      scoringErrorBannerView.announce(
        isHost ? `${t("se.head")}. ${nextDetail}` : nextDetail,
        isHost ? "assertive" : "polite",
      );
    } else {
      lastScoringErrorMessage = "";
      if (isConfirmingSkipRound) {
        resetSkipRoundConfirm();
      }
    }

    syncInteractiveLockState();

    if (pauseToggleBtn) {
      setDisabledPreservingFocus(
        pauseToggleBtn,
        isFinalizing,
        earlyFinishBtn,
        extendTimerBtn,
        getMainContentFallback(),
        progressHeading,
      );
      if (isPaused !== lastPauseButtonState) {
        lastPauseButtonState = isPaused;
        syncActionButton(pauseToggleBtn);
        const pauseKeycapHidden = !pauseToggleBtn.hasAttribute("aria-keyshortcuts");
        if (isPaused) {
          pauseToggleBtn.className =
            "min-h-[44px] px-4 rounded-xl btn-action-emerald disabled:opacity-40 disabled:pointer-events-none border border-emerald-400/70 text-white text-sm font-bold inline-flex items-center justify-center gap-2 transition";
          pauseToggleBtn.replaceChildren(
            icon(Play, "w-4 h-4 text-white"),
            el("span", { text: t("input.resumeRound") }),
            shortcutKeycap("P", "on-accent", { hidden: pauseKeycapHidden }),
          );
        } else {
          pauseToggleBtn.className =
            "min-h-[44px] px-4 rounded-xl bg-slate-800/90 hover:bg-slate-700 disabled:opacity-40 disabled:pointer-events-none border border-slate-600/80 text-slate-100 text-sm font-bold inline-flex items-center justify-center gap-2 transition";
          pauseToggleBtn.replaceChildren(
            icon(Pause, "w-4 h-4 text-amber-300"),
            el("span", { text: t("input.pauseRound") }),
            shortcutKeycap("P", "subtle", { hidden: pauseKeycapHidden }),
          );
        }
      }
    }
    const baseDurationMs = room.settings.roundDurationSec * 1000;
    const effectiveTotalMs =
      room.roundTotalDurationMs > 0 ? room.roundTotalDurationMs : baseDurationMs;
    const extensionsUsed = Math.floor(
      Math.max(0, effectiveTotalMs - baseDurationMs) / ROUND_EXTENSION_MS,
    );

    if (extendTimerBtn) {
      const maxedOut = extensionsUsed >= MAX_ROUND_EXTENSIONS;
      setDisabledPreservingFocus(
        extendTimerBtn,
        isFinalizing || maxedOut,
        pauseToggleBtn,
        earlyFinishBtn,
        getMainContentFallback(),
        progressHeading,
      );
      extendTimerBtn.title = maxedOut
        ? isSoloMode
          ? t("input.extendMaxedSolo")
          : t("input.extendMaxedHost")
        : t("input.extendTooltip");
    }

    if (earlyFinishConfirmBtn) {
      setDisabledPreservingFocus(
        earlyFinishConfirmBtn,
        isFinalizing,
        earlyFinishCancelBtn,
        pauseToggleBtn,
        earlyFinishBtn,
        getMainContentFallback(),
        progressHeading,
      );
    }

    syncEarlyFinishAvailability();

    if (isConfirmingEarlyFinish && (pendingHumanCount === 0 || isFinalizing)) {
      resetEarlyFinishConfirm();
    }
    syncEarlyFinishCopy();

    const activeCountryMeta = getCountryMeta(room.settings.country);
    if (guessInput) {
      syncCountryInputAttributes(guessInput, room.settings.country, uiLocale);
      if (guessInput.getAttribute("placeholder") !== activeCountryMeta.inputPlaceholder) {
        guessInput.setAttribute("placeholder", activeCountryMeta.inputPlaceholder);
      }
    }
    if (guessLabel) {
      if (guessLabel.textContent !== activeCountryMeta.inputLabel) {
        guessLabel.textContent = activeCountryMeta.inputLabel;
      }
      applyUiLocaleAttributes(guessLabel, uiLocale);
    }
    if (liveFeedbackMsgEl) {
      applyUiLocaleAttributes(liveFeedbackMsgEl, uiLocale);
    }
    if (shadowInput) {
      applyCountryNameAttributes(shadowInput, room.settings.country);
      if (shadowInput.getAttribute("placeholder") !== activeCountryMeta.inputPlaceholder) {
        shadowInput.setAttribute("placeholder", activeCountryMeta.inputPlaceholder);
      }
    }
    if (shadowLabel) {
      if (shadowLabel.textContent !== activeCountryMeta.inputLabel) {
        shadowLabel.textContent = activeCountryMeta.inputLabel;
      }
      applyUiLocaleAttributes(shadowLabel, uiLocale);
    }
    if (shadowLiveFeedbackEl) {
      applyUiLocaleAttributes(shadowLiveFeedbackEl, uiLocale);
    }
    if (finalizingBannerTextEl.textContent !== activeCountryMeta.finalizingBannerText) {
      finalizingBannerTextEl.textContent = activeCountryMeta.finalizingBannerText;
    }

    if (isFinalizing && !prevFinalizingForSr) {
      prevFinalizingForSr = true;
      prevPausedForSr = isPaused;
      prevSubmittedCount = submittedCount;
      announcePolite(activeCountryMeta.finalizingBannerText);
    } else {
      prevFinalizingForSr = isFinalizing;
      if (isPaused !== prevPausedForSr) {
        prevPausedForSr = isPaused;
        announcePolite(isPaused ? t("input.srPaused") : t("input.srResumed"));
      } else if (effectiveTotalMs > prevTotalDurationMs) {
        announcePolite(t("input.srExtended15s"));
      } else if (submittedCount !== prevSubmittedCount && activePlayers.length > 0) {
        announcePolite(
          submittedCount === activePlayers.length
            ? t("input.srAllSubmitted", { total: activePlayers.length })
            : t("input.srSomeSubmitted", {
                submitted: submittedCount,
                total: activePlayers.length,
              }),
        );
      }
      prevSubmittedCount = submittedCount;
    }
    prevTotalDurationMs = effectiveTotalMs;
  };

  patchRoom(initialRoom);

  return {
    element: main,
    updateTimer,
    patchRoom,
    resetClaimPending: () => {
      spectatorSeatBanner?.resetPending();
    },
    focusInput: () => {
      if (guessInput && !guessInput.disabled) {
        guessInput.focus();
      }
    },
    dispose: () => {
      disposed = true;
      clearStickyHeaderOffset();
      visualViewport?.removeEventListener("resize", handleViewportResize);
      if (typeof window !== "undefined") {
        window.removeEventListener("resize", handleViewportResize);
      }
      kickConfirmController.dispose();
      clearSendTimeout();
      clearLiveFeedbackAnnounceTimer();
      pendingSubmitToken += 1;
    },
  };
}
