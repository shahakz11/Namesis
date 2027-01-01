/**
 * Active Input & Finalizing Screen (`room.phase === "input" | "finalizing"`).
 *
 * Thin coordinator composing cohesive sub-modules:
 * - Primary guess form & locked-submission card (`./input/guessCard`)
 * - Spectator / mid-round shadow play-along card (`./input/shadowGuessCard`)
 * - Host round controls & status/recovery banners (`./input/hostRoundControls`)
 * - Live player submission chips (`./input/playerChips`)
 * - Compact mobile/landscape viewport & sticky header offset (`./input/compactViewport`)
 *
 * CRITICAL GUARANTEE (Fixes #6 P0-2 & P0-3):
 * - Mounted ONCE per round when entering `input`.
 * - `#inp-guess` is NEVER destroyed or recreated on timer ticks or incoming `SYNC_ROOM` packets!
 * - Timer (`#timer-seconds`, `#timer-bar-fill`), submission chips (`#submission-status-chips`),
 *   host early-finish enablement, and `finalizing` overlay patch strictly in-place.
 */

import { Calendar, Clock, Infinity as InfinityIcon, Moon, Sparkles, Zap } from "lucide";
import { getCountryMeta } from "@/data/countryMeta";
import { getConstraintById } from "@/engine/constraints";
import { getLocale, t } from "@/i18n";
import {
  type AppRole,
  DEFAULT_COUNTRY_CODE,
  getOwnRecordValue,
  isUntimedRound,
  type Player,
  type RoomState,
  resolveRoundMultiplier,
  type UiLocale,
} from "@/types";
import { announceAssertive, announcePolite } from "../announcer";
import { applyUiLocaleAttributes } from "../bidi";
import { createSpectatorSeatBanner } from "../components/spectatorSeatBanner";
import { createTeamBadge } from "../components/teamBadge";
import { isBrowserOffline } from "../connectivity";
import { el, formatNumber, icon, renderMaskedValue, transferFocusIfContained } from "../dom";
import { createCompactViewportController } from "./input/compactViewport";
import { createGuessCardController } from "./input/guessCard";
import { createHostRoundControls } from "./input/hostRoundControls";
import { createPlayerChipsController } from "./input/playerChips";
import { createShadowGuessCardController } from "./input/shadowGuessCard";

const TIMER_PILL_BASE_CLASS =
  "inline-flex items-center gap-2 px-4 py-2 rounded-2xl border transition-colors";
const TIMER_PILL_NORMAL_CLASS = `${TIMER_PILL_BASE_CLASS} glass-pill border-indigo-400/35 text-white`;
const TIMER_PILL_UNTIMED_CLASS = `${TIMER_PILL_BASE_CLASS} glass-pill border-amber-400/35 text-amber-200`;
const TIMER_PILL_URGENT_CLASS = `timer-urgent ${TIMER_PILL_BASE_CLASS} border-rose-400/70 bg-rose-500/20 text-rose-100`;
const TIMER_PILL_PAUSED_CLASS = `${TIMER_PILL_BASE_CLASS} border-amber-400/65 bg-amber-500/20 text-amber-100`;

const TIMER_BAR_BASE_CLASS =
  "h-full w-full rounded-full origin-left rtl:origin-right transition-transform duration-150 ease-linear will-change-transform";
const TIMER_BAR_NORMAL_CLASS = `${TIMER_BAR_BASE_CLASS} bg-gradient-to-l from-amber-400 via-pink-500 to-violet-500`;
const TIMER_BAR_URGENT_CLASS = `${TIMER_BAR_BASE_CLASS} bg-gradient-to-l from-rose-500 to-amber-500`;
const TIMER_BAR_PAUSED_CLASS = `${TIMER_BAR_BASE_CLASS} bg-gradient-to-l from-amber-400 via-amber-500 to-amber-400`;

type TimerVisualState = "normal" | "urgent" | "paused";

interface InputCallbacks {
  onSubmitGuess: (guess: string) => boolean | Promise<boolean> | undefined;
  onFinishRoundEarly: () => void;
  onKickPlayer: (playerId: string) => void;
  onTransferHost?: (playerId: string) => void;
  onTogglePause?: () => void;
  onExtendTimer?: () => void;
  onRetryScoring?: () => void;
  onSkipRound?: () => void;
  onClaimSeat?: () => boolean | undefined;
  onReturnFromAfk?: () => boolean | undefined;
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
  relayFailoverActive?: boolean;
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
  const isUntimed = isUntimedRound(initialRoom.settings, {
    soloMode: isSoloMode,
    dailyChallenge: isDailyChallenge,
  });
  const allowHostTimerControls = isHost && !isDailyChallenge && !isUntimed;
  const checkOffline = options.isOffline ?? isBrowserOffline;
  const canHostKick = isHost && !isSoloMode;
  const canHostTransfer =
    isHost &&
    !isSoloMode &&
    !isDailyChallenge &&
    Boolean(options.relayFailoverActive) &&
    Boolean(callbacks.onTransferHost);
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

  let currentPhase: RoomState["phase"] = initialRoom.phase;
  let latestRoom: RoomState = initialRoom;
  let latestRemainingMs = Math.max(0, initialRoom.roundRemainingMs);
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
  const initialActivePlayers = Object.values(initialRoom.players).filter(
    (p) => !p.joinedMidRound && !p.isAfkBenched,
  );
  const initialSubmittedSet = new Set(initialRoom.submittedPlayerIds);
  let prevSubmittedCount = initialActivePlayers.filter((p) => initialSubmittedSet.has(p.id)).length;

  const canAcceptInput = (): boolean =>
    currentPhase === "input" &&
    !isRoomFinalizing &&
    !isRoomPaused &&
    (isUntimed || latestRemainingMs > 0);

  const canEditSubmitted = (): boolean => !isSoloMode && canAcceptInput();

  const getMainContentFallback = (): HTMLElement | null =>
    typeof document !== "undefined" ? document.getElementById("main-content") : null;

  // Top Timer Bar & Pill (updated in-place without touching input!)
  const timerSecondsEl = el("span", {
    id: "timer-seconds",
    className: "text-xl font-black tabular-nums",
    text: String(Math.max(0, Math.ceil(initialRoom.roundRemainingMs / 1000))),
  });

  const timerPill = isUntimed
    ? el(
        "div",
        {
          id: "timer-pill",
          className: TIMER_PILL_UNTIMED_CLASS,
          dataset: { untimed: "true" },
        },
        icon(InfinityIcon, "w-5 h-5 text-amber-300 shrink-0"),
        renderMaskedValue(
          t("input.untimedBadge"),
          t("input.untimedAria"),
          "text-sm sm:text-base font-black tracking-tight",
        ),
      )
    : el(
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

  const localTeam =
    initialRoom.settings.teamMode === true && localPlayer?.teamId
      ? getOwnRecordValue(initialRoom.teams, localPlayer.teamId)
      : undefined;
  const localSquadBadge = localTeam
    ? el(
        "div",
        { id: "input-local-squad-badge", className: "shrink-0" },
        createTeamBadge(localTeam, { prefix: t("input.yourSquad") }),
      )
    : null;

  const topStrip = el(
    "div",
    { className: "input-top-strip w-full space-y-2.5" },
    el(
      "div",
      {
        className:
          dailyBadgeWrap || localSquadBadge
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
      localSquadBadge,
      timerPill,
    ),
    isUntimed ? null : timerProgressBar,
  );

  const ruleDescriptionText =
    initialRoom.constraint === "none"
      ? getCountryMeta(initialRoom.settings.country).openConstraintDescription
      : constraint.description;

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

  const guessCardSlot = el("div", {
    id: "guess-card-slot",
    className: "w-full transition-colors duration-200",
    on: {
      input: () => {
        if (isLocalAwayBannerVisible && guessCard.getGuessInput()?.value.trim()) {
          guessCardSlot.classList.remove("namesis-muted-card");
        }
      },
    },
  });

  const awayBannerDesc = el("p", {
    id: "away-banner-desc",
    className: "text-sm text-slate-300 max-w-md leading-relaxed",
    text: t("input.awayBannerDesc", { score: formatNumber(localPlayer?.score ?? 0) }),
  });

  const awayReturnBtn = el(
    "button",
    {
      id: "btn-return-from-afk",
      className:
        "btn-action-indigo w-full sm:w-auto min-h-[44px] px-6 py-3 rounded-2xl border border-indigo-400/50 text-white text-sm sm:text-base font-bold cursor-pointer transition active:scale-[0.98]",
      attrs: { type: "button" },
      on: {
        click: () => {
          callbacks.onReturnFromAfk?.();
        },
      },
    },
    el("span", { text: t("input.awayReturnBtn") }),
  );

  const awayBanner =
    localCanPlay && !isSoloMode
      ? el(
          "section",
          {
            id: "away-banner",
            className:
              "w-full rounded-3xl border border-amber-400/30 bg-gradient-to-br from-slate-800/95 to-amber-950/50 p-5 sm:p-6 flex flex-col items-center text-center gap-3.5 shadow-lg shadow-amber-950/20",
            attrs: { hidden: true, "aria-labelledby": "away-banner-title" },
          },
          el(
            "div",
            {
              className:
                "w-11 h-11 rounded-full bg-amber-400/15 border border-amber-400/30 flex items-center justify-center text-amber-300 shrink-0",
            },
            icon(Moon, "w-5 h-5"),
          ),
          el(
            "div",
            { className: "flex flex-col items-center gap-1" },
            el("p", {
              id: "away-banner-title",
              className: "text-lg sm:text-xl font-black text-white",
              text: t("input.awayBannerTitle"),
            }),
            awayBannerDesc,
          ),
          awayReturnBtn,
        )
      : null;

  const awayGuessHelper =
    localCanPlay && !isSoloMode
      ? el("p", {
          id: "away-guess-helper",
          className: "text-xs font-semibold text-slate-300 text-center -mt-2",
          attrs: { hidden: true },
          text: t("input.awayGuessHelper"),
        })
      : null;

  let isLocalAwayBannerVisible = false;

  const progressHeading = el("h2", {
    className: "text-sm font-black text-white",
    text:
      isHost && !initialRoom.settings.hostPlays
        ? t("input.progressHostSpectating")
        : t("input.progressDefault"),
    attrs: { tabindex: "-1" },
  });

  const submittedCounter = el("span", {
    id: "submitted-counter",
    className: "text-xs font-bold text-slate-300",
  });

  const getInputFocusFallbacks = (): ReadonlyArray<HTMLElement | null | undefined> => [
    hostControls.pauseToggleBtn,
    hostControls.earlyFinishBtn,
    getMainContentFallback(),
    progressHeading,
  ];

  // Sub-module controllers (bound via late-resolved getters so no circular references occur)
  const guessCard = createGuessCardController({
    initialRoom,
    guessCardSlot,
    localPlayerId,
    isSpectator,
    isSoloMode,
    uiLocale,
    onSubmitGuess: callbacks.onSubmitGuess,
    getLatestRoom: () => latestRoom,
    canAcceptInput,
    canEditSubmitted,
    isRoomFinalizing: () => isRoomFinalizing,
    getFocusFallbacks: getInputFocusFallbacks,
  });

  const shadowGuessCard = createShadowGuessCardController({
    initialRoom,
    guessCardSlot,
    isSpectator,
    isShadowPlayAlong,
    uiLocale,
    getLatestRoom: () => latestRoom,
    canAcceptInput,
    isRoomFinalizing: () => isRoomFinalizing,
    getFocusFallbacks: getInputFocusFallbacks,
  });

  const hostControls = createHostRoundControls({
    initialRoom,
    isHost,
    isSoloMode,
    allowHostTimerControls,
    showEarlyFinishControls,
    checkOffline,
    progressHeading,
    getMainContentFallback,
    isRoomFinalizing: () => isRoomFinalizing,
    isRoomPaused: () => isRoomPaused,
    getCurrentPhase: () => currentPhase,
    getLatestRemainingMs: () => latestRemainingMs,
    getLastElapsedMs: () => lastElapsedMs,
    hasSubmittedLocally: () => guessCard.hasSubmittedLocally(),
    onFinishRoundEarly: callbacks.onFinishRoundEarly,
    onTogglePause: callbacks.onTogglePause,
    onExtendTimer: callbacks.onExtendTimer,
    onRetryScoring: callbacks.onRetryScoring,
    onSkipRound: callbacks.onSkipRound,
  });

  const playerChips = createPlayerChipsController({
    isSoloMode,
    canHostKick,
    canHostTransfer,
    onKickPlayer: callbacks.onKickPlayer,
    onTransferHost: callbacks.onTransferHost,
    getLatestRoom: () => latestRoom,
    getFocusFallbacks: () => [
      hostControls.pauseToggleBtn,
      hostControls.extendTimerBtn,
      hostControls.earlyFinishBtn,
      hostControls.earlyFinishCancelBtn,
      progressHeading,
    ],
  });

  if (isShadowPlayAlong) {
    shadowGuessCard.mountInitial();
  } else if (localCanPlay) {
    guessCard.mountInitial();
  }

  let main: HTMLElement | null = null;
  const compactViewport = createCompactViewportController({
    ruleDescriptionText,
    uiLocale,
    getFocusFallbacks: () => [
      guessCard.getGuessInput(),
      guessCardSlot.querySelector<HTMLElement>("button:not([disabled]), input:not([disabled])"),
      hostControls.earlyFinishBtn,
      main?.closest<HTMLElement>("main[tabindex]"),
    ],
  });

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
    compactViewport.initialRuleDescriptionEl,
  );

  const stickyHeader = el(
    "header",
    { className: "input-sticky-header w-full flex flex-col gap-4" },
    topStrip,
    constraintBanner,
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
    playerChips.chipsGrid,
    hostControls.hostControlsRow,
  );

  const spectatorSeatBanner =
    isSpectator && callbacks.onClaimSeat
      ? createSpectatorSeatBanner(initialRoom, {
          layout: "stacked",
          onClaimSeat: callbacks.onClaimSeat,
          getFocusFallback: () =>
            shadowGuessCard.getShadowInput() ??
            guessCardSlot.querySelector<HTMLElement>(
              "button:not([disabled]), input:not([disabled])",
            ) ??
            progressHeading,
        })
      : null;

  main = el(
    "div",
    {
      className:
        "input-screen relative z-10 flex-1 w-full max-w-2xl mx-auto px-4 pb-10 pt-2 flex flex-col items-center gap-4",
    },
    stickyHeader,
    doublePointsBanner,
    hostControls.pausedBanner,
    hostControls.finalizingBanner,
    hostControls.scoringErrorBanner,
    spectatorSeatBanner?.element ?? null,
    awayBanner,
    isSpectator || localCanPlay || localJoinedMidRound ? guessCardSlot : null,
    awayGuessHelper,
    progressCard,
  );

  compactViewport.mount(main, stickyHeader);

  let alertedUrgent = false;
  let lastDisplayedSec = initialSecs;
  let lastAriaSecs = initialSecs;
  let lastAriaMaxSecs = initialMaxSecs;
  let lastTimerScale = 1;
  let lastTimerVisualState: TimerVisualState = "normal";
  let lastSubmittedCounterText = "";

  const syncInteractiveLockState = (): void => {
    guessCard.syncInteractiveLockState();
    shadowGuessCard.syncInteractiveLockState();
  };

  const updateTimer = (remainingMs: number, totalMs: number): void => {
    if (isUntimed) {
      latestRemainingMs = 0;
      syncInteractiveLockState();
      hostControls.syncEarlyFinishAvailability();
      return;
    }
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
    hostControls.syncEarlyFinishAvailability();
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
    const countedActivePlayers: Player[] = activePlayers.filter((p) => !p.isAfkBenched);
    const submittedSet = new Set(room.submittedPlayerIds);

    guessCard.syncSubmittedRoomState(room, submittedSet);

    const submittedCount = countedActivePlayers.filter((p) => submittedSet.has(p.id)).length;
    const displayPlayers = isSoloMode ? activePlayers.filter((p) => p.isBot) : countedActivePlayers;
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

    const nextHintText = isSoloMode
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
    guessCard.syncSubmittedCountHint(nextHintText);

    playerChips.render(room);

    const isFinalizing = room.phase === "finalizing" || room.isFinalizingRound;
    const hasScoringError = room.phase === "finalizing" && Boolean(room.scoringError);
    const isPaused = Boolean(room.isPaused) && !isFinalizing;
    isRoomFinalizing = isFinalizing;
    isRoomPaused = isPaused;

    const currentLocalPlayer =
      !isSpectator && localPlayerId ? getOwnRecordValue(room.players, localPlayerId) : undefined;
    const showAwayBanner = Boolean(
      awayBanner &&
        currentLocalPlayer?.isAfkBenched &&
        !submittedSet.has(currentLocalPlayer.id) &&
        !guessCard.hasSubmittedLocally() &&
        !isFinalizing,
    );
    const didShowAwayBanner = Boolean(awayBanner && !isLocalAwayBannerVisible && showAwayBanner);
    if (awayBanner) {
      if (currentLocalPlayer) {
        const score = formatNumber(currentLocalPlayer.score);
        const nextAwayDesc = t("input.awayBannerDesc", { score });
        if (awayBannerDesc.textContent !== nextAwayDesc) awayBannerDesc.textContent = nextAwayDesc;
      }
      if (isLocalAwayBannerVisible && !showAwayBanner) {
        transferFocusIfContained(awayBanner, guessCard.getGuessInput(), progressHeading);
      }
      awayBanner.hidden = !showAwayBanner;
      isLocalAwayBannerVisible = showAwayBanner;
    }
    if (awayGuessHelper) awayGuessHelper.hidden = !showAwayBanner;
    guessCardSlot.classList.toggle("namesis-muted-card", showAwayBanner);

    spectatorSeatBanner?.sync(room);
    syncInteractiveLockState();

    const baseDurationMs = room.settings.roundDurationSec * 1000;
    const effectiveTotalMs =
      room.roundTotalDurationMs > 0 ? room.roundTotalDurationMs : baseDurationMs;
    const activeCountryMeta = getCountryMeta(room.settings.country);

    hostControls.syncRoomState({
      room,
      activePlayers,
      submittedSet,
      isFinalizing,
      hasScoringError,
      isPaused,
      effectiveTotalMs,
      activeCountryMeta,
    });

    guessCard.syncCountryMeta(room.settings.country, activeCountryMeta);
    shadowGuessCard.syncCountryMeta(room.settings.country, activeCountryMeta);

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
      } else if (didShowAwayBanner) {
        announcePolite(
          `${t("input.awayBannerTitle")}. ${awayBannerDesc.textContent} ${t("input.awayGuessHelper")}`,
        );
      } else if (submittedCount !== prevSubmittedCount && countedActivePlayers.length > 0) {
        announcePolite(
          submittedCount === countedActivePlayers.length
            ? t("input.srAllSubmitted", { total: countedActivePlayers.length })
            : t("input.srSomeSubmitted", {
                submitted: submittedCount,
                total: countedActivePlayers.length,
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
    focusInput: guessCard.focusInput,
    dispose: () => {
      compactViewport.dispose();
      playerChips.dispose();
      guessCard.dispose();
      shadowGuessCard.dispose();
    },
  };
}
