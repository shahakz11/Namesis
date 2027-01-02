/**
 * Home screen Daily Challenge card and pending deep-link challenge banner,
 * including daily rollover countdown timer management.
 */

import { Calendar, ChartColumn, Check, Clock, Flame, Play, RotateCcw, Share2 } from "lucide";
import { formatDailyCountdown, getMsUntilNextDailyReset } from "@/engine/dailyDate";
import type { DailyRoundOutcome } from "@/engine/dailyRarity";
import {
  getLocale,
  isDeferredEnglishCatalogLoaded,
  isDeferredHebrewCatalogLoaded,
  type TranslationKey,
  t,
} from "@/i18n";
import {
  type DailyChallengeResult,
  MAX_STREAK_FREEZES,
  STREAK_FREEZE_EARN_DAYS,
} from "@/network/storage/dailyHistory";
import type { DailyChallengeDeepLink } from "@/types";
import { type CountryCode, DEFAULT_COUNTRY_CODE, type RoomState } from "@/types";
import type { HomeArchiveDailyInProgressInfo } from "../../components/dailyArchiveResumeStrip";
import { createDailyRarityGrid } from "../../components/dailyRarityGrid";
import { createDailyRolloverController, type DailyRolloverController } from "../../dailyRollover";
import { el, formatNumber, icon, transferFocusIfContained } from "../../dom";
import {
  dailyArchiveResumeStripLoader,
  dailyChallengeBannerLoader,
} from "../../loaders/componentLoaders";

function getCheckpointPauseStatusKey(phase?: RoomState["phase"]): TranslationKey {
  switch (phase) {
    case "countdown":
      return "home.checkpointPausedCountdown";
    case "finalizing":
      return "home.checkpointPausedFinalizing";
    case "results":
      return "home.checkpointPausedResults";
    default:
      return "home.dailyTimerPaused";
  }
}

interface HomeDailyInProgressInfo {
  round: number;
  roundsCount: number;
  score: number;
  completedOutcomes: readonly DailyRoundOutcome[];
  roundRemainingMs: number;
  phase?: RoomState["phase"];
}

export interface HomeDailyChallengeState {
  country?: CountryCode;
  dateKey: string;
  puzzleNumber: number;
  currentStreak: number;
  bestStreak: number;
  streakFreezes?: number;
  streakFreezeProgress?: number;
  todayResult: DailyChallengeResult | null;
  inProgress?: HomeDailyInProgressInfo | null;
  archiveInProgress?: HomeArchiveDailyInProgressInfo | null;
}

interface HomeDailyCardOptions {
  deepLinked: boolean;
  dailyChallenge?: HomeDailyChallengeState | null;
  pendingDailyChallenge?: DailyChallengeDeepLink | null;
  pendingDailyChallengeCompleted?: boolean;
  getFocusFallbacks: () => ReadonlyArray<HTMLElement | null>;
  onStartDailyChallenge?: () => void;
  onResumeDailyChallenge?: () => void;
  onResumeArchiveDailyChallenge?: (dateKey: string) => void;
  onDiscardDailyCheckpoint?: () => void;
  onAcceptDailyChallenge?: (challenge: DailyChallengeDeepLink) => void;
  onDismissDailyChallenge?: () => void;
  onViewDailySummary?: () => void;
  onOpenDailyHub?: () => void;
  onDailyRollover?: () => void;
}

interface HomeDailyCardView {
  element: HTMLElement | null;
  dispose: () => void;
}

const OUTCOME_SQUARE_CLASS: Record<DailyRoundOutcome, string> = {
  legendary: "bg-violet-400 shadow-[0_0_8px_rgba(167,139,250,0.45)]",
  very_rare: "bg-amber-400 shadow-[0_0_8px_rgba(251,191,36,0.45)]",
  rare: "bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.45)]",
  familiar: "bg-sky-400 shadow-[0_0_8px_rgba(56,189,248,0.45)]",
  mainstream: "bg-slate-200 shadow-[0_0_8px_rgba(226,232,240,0.35)]",
  miss: "bg-slate-700 border border-slate-500/60",
};

function isDeferredCatalogMissing(): boolean {
  return getLocale() === "he"
    ? !isDeferredHebrewCatalogLoaded()
    : !isDeferredEnglishCatalogLoaded();
}

function mountDeferredSlot<T>(
  loader: { get: () => T | null; load: () => Promise<T> },
  render: (mod: T) => HTMLElement,
  placeholder: HTMLElement,
  onReplace?: (rendered: HTMLElement) => void,
): HTMLElement {
  const cached = loader.get();
  if (cached && !isDeferredCatalogMissing()) {
    return render(cached);
  }
  void loader
    .load()
    .then((mod) => {
      if (!placeholder.isConnected) return;
      const rendered = render(mod);
      onReplace?.(rendered);
      placeholder.replaceWith(rendered);
    })
    .catch(() => {
      // benign-catch: non-critical deferred home slot chunk failure; keep Home interactive
    });
  return placeholder;
}

export function createHomeDailyCard(options: HomeDailyCardOptions): HomeDailyCardView {
  let dailyRolloverController: DailyRolloverController | null = null;
  let dailyCard: HTMLElement | null = null;
  const dailyState = options.dailyChallenge ?? null;
  const pendingChallenge = !options.deepLinked ? (options.pendingDailyChallenge ?? null) : null;

  if (pendingChallenge) {
    const isChallengeCompleted = Boolean(options.pendingDailyChallengeCompleted);
    const bannerOptions = {
      challenge: pendingChallenge,
      isCompleted: isChallengeCompleted,
      onAccept: (challenge: DailyChallengeDeepLink) => {
        options.onAcceptDailyChallenge?.(challenge);
      },
      onDismiss: (bannerEl: HTMLElement) => {
        transferFocusIfContained(bannerEl, ...options.getFocusFallbacks());
        options.onDismissDailyChallenge?.();
      },
    };
    dailyCard = mountDeferredSlot(
      dailyChallengeBannerLoader,
      (mod) => mod.createDailyChallengeBanner(bannerOptions),
      el("section", {
        id: "home-daily-challenge-banner-slot",
        className:
          "glass-card-daily rounded-3xl p-4 sm:p-5 min-h-[168px] border-amber-400/60 shadow-[0_0_25px_rgba(245,158,11,0.14)]",
      }),
      (rendered) => {
        dailyCard = rendered;
      },
    );
  } else if (dailyState) {
    const todayResult = dailyState.todayResult;
    const isCompleted = todayResult !== null;
    const inProgress = !isCompleted ? (dailyState.inProgress ?? null) : null;
    const isInProgress = inProgress !== null;
    const streakLabel =
      dailyState.currentStreak === 1
        ? t("home.dailyStreakOne")
        : t("home.dailyStreakMany", { count: formatNumber(dailyState.currentStreak) });

    const pillCls =
      "inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full border text-xs font-bold shrink-0";
    const streakPill =
      dailyState.currentStreak > 0
        ? el(
            "div",
            {
              id: "home-daily-streak-pill",
              className: `${pillCls} bg-amber-500/15 border-amber-400/40 text-amber-300`,
            },
            icon(Flame, "w-3.5 h-3.5 text-amber-400 shrink-0"),
            el("span", { text: streakLabel }),
          )
        : null;

    const fc = Math.max(0, Math.min(MAX_STREAK_FREEZES, Math.floor(dailyState.streakFreezes ?? 0)));
    const fp = Math.max(
      0,
      Math.min(STREAK_FREEZE_EARN_DAYS - 1, Math.floor(dailyState.streakFreezeProgress ?? 0)),
    );
    let freezePill: HTMLElement | null = null;
    if (fc > 0 || fp > 0 || dailyState.currentStreak > 0) {
      const remaining = Math.max(1, STREAK_FREEZE_EARN_DAYS - fp);
      const formattedCount = formatNumber(fc);
      const pillText =
        fc >= MAX_STREAK_FREEZES
          ? t("home.dailyFreezePillFull", { count: formattedCount })
          : remaining === 1
            ? t("home.dailyFreezePillOneDay", { count: formattedCount })
            : t("home.dailyFreezePill", {
                count: formattedCount,
                days: formatNumber(remaining),
              });
      freezePill = el(
        "div",
        {
          id: "home-daily-freeze-pill",
          className: `${pillCls} bg-sky-500/15 border-sky-400/40 text-sky-200 tabular-nums`,
        },
        icon(
          [["path", { d: "M12 2 4 5v7c0 5 8 10 8 10s8-5 8-10V5z" }]],
          "w-3.5 h-3.5 text-sky-300 shrink-0",
        ),
        el("span", { text: pillText }),
      );
    }

    const roundProgressBadge = inProgress
      ? el("span", {
          id: "home-daily-round-badge",
          className: `${pillCls} bg-amber-500/15 border-amber-400/40 text-amber-300 tabular-nums`,
          text: t("home.dailyRoundBadge", {
            round: inProgress.round,
            total: inProgress.roundsCount,
          }),
        })
      : null;

    const completedBadge = isCompleted
      ? el(
          "span",
          {
            id: "home-daily-completed-badge",
            className: `${pillCls} bg-emerald-500/15 border-emerald-400/40 text-emerald-300`,
          },
          icon(Check, "w-3.5 h-3.5 text-emerald-400 shrink-0"),
          el("span", { text: t("home.dailyCompleted") }),
        )
      : null;

    let dailyMiddleContent: HTMLElement;
    if (todayResult) {
      const dailyCountry = dailyState.country ?? DEFAULT_COUNTRY_CODE;
      const countdownEl = el("bdi", {
        id: "home-daily-countdown",
        className: "font-black text-amber-200 tabular-nums",
        attrs: { dir: "ltr" },
        text: formatDailyCountdown(getMsUntilNextDailyReset(undefined, dailyCountry)),
      });

      dailyRolloverController = createDailyRolloverController({
        renderedDateKey: dailyState.dateKey,
        country: dailyCountry,
        onTick: (formatted) => {
          countdownEl.textContent = formatted;
        },
        onRollover: () => {
          options.onDailyRollover?.();
        },
      });

      dailyMiddleContent = el(
        "div",
        {
          className:
            "flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-slate-950/45 border border-amber-400/20 px-3.5 py-2.5",
        },
        el(
          "div",
          { className: "flex items-center gap-2.5" },
          createDailyRarityGrid({
            tag: "span",
            id: "home-daily-grid-preview",
            className: "text-base tracking-wider leading-none",
            rounds: todayResult.rounds,
          }),
          el("span", {
            id: "home-daily-score",
            className: "text-sm font-black text-amber-300 tabular-nums",
            text: t("count.points", { score: formatNumber(todayResult.score) }),
          }),
        ),
        el(
          "div",
          { className: "inline-flex items-center gap-1.5 text-xs text-slate-300" },
          icon(Clock, "w-3.5 h-3.5 text-amber-300 shrink-0"),
          el("span", { text: t("home.dailyNextIn") }),
          countdownEl,
        ),
      );
    } else if (inProgress) {
      const progressSquares = Array.from({ length: inProgress.roundsCount }, (_, idx) => {
        const outcome = inProgress.completedOutcomes[idx];
        return el("span", {
          className: outcome
            ? `w-3 h-3 rounded-[4px] ${OUTCOME_SQUARE_CLASS[outcome]}`
            : "w-3 h-3 rounded-[4px] border border-white/25 bg-white/5",
          dataset: { roundSquareState: outcome ?? "remaining" },
        });
      });

      dailyMiddleContent = el(
        "div",
        {
          id: "home-daily-progress-strip",
          className:
            "flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-slate-950/55 border border-white/10 px-3.5 py-2.5",
        },
        el(
          "div",
          { className: "flex items-center gap-2.5" },
          el(
            "div",
            {
              id: "home-daily-progress-squares",
              className: "flex items-center gap-1.5",
              attrs: {
                role: "img",
                dir: "ltr",
                "aria-label": t("home.dailyProgressAria", {
                  completed: inProgress.completedOutcomes.length,
                  total: inProgress.roundsCount,
                }),
              },
            },
            ...progressSquares,
          ),
          el("span", {
            id: "home-daily-progress-score",
            className: "text-xs sm:text-sm font-black text-amber-300 tabular-nums",
            text: t("count.points", { score: formatNumber(inProgress.score) }),
          }),
        ),
        el(
          "div",
          {
            className:
              "inline-flex items-center gap-1.5 text-xs font-medium text-slate-300 shrink-0",
          },
          icon(Clock, "w-3.5 h-3.5 text-slate-400 shrink-0"),
          el("span", {
            id: "home-daily-paused-label",
            text: t(getCheckpointPauseStatusKey(inProgress.phase)),
          }),
        ),
      );
    } else {
      dailyMiddleContent = el("p", {
        className: "text-xs sm:text-sm text-slate-300/90 leading-snug text-start",
        text: t("home.dailySubtitle"),
      });
    }

    const ctaBaseCls =
      "w-full sm:flex-1 min-h-[48px] rounded-2xl font-black text-sm sm:text-base px-5 inline-flex items-center justify-center gap-2";
    const dailyCtaBtn = el(
      "button",
      {
        id: "btn-daily-challenge",
        className: isCompleted
          ? `${ctaBaseCls} bg-emerald-700 hover:bg-emerald-800 border border-emerald-300/40 text-white transition`
          : `${ctaBaseCls} btn-daily-glow text-slate-950`,
        attrs: { type: "button" },
        dataset: {
          dailyState: isCompleted ? "completed" : isInProgress ? "in_progress" : "unplayed",
        },
        on: {
          click: () => {
            if (isCompleted) {
              options.onViewDailySummary?.();
            } else if (isInProgress) {
              (options.onResumeDailyChallenge ?? options.onStartDailyChallenge)?.();
            } else {
              options.onStartDailyChallenge?.();
            }
          },
        },
      },
      icon(isCompleted ? Share2 : isInProgress ? RotateCcw : Play, "w-4 h-4 shrink-0"),
      el("span", {
        text: isCompleted
          ? t("home.dailySummaryBtn")
          : isInProgress
            ? t("home.dailyResumeBtn")
            : t("home.dailyPlayBtn"),
      }),
    );

    const dailyHubBtn = el(
      "button",
      {
        id: "btn-daily-hub",
        className:
          "w-full sm:w-auto sm:shrink-0 sm:whitespace-nowrap min-h-[44px] sm:min-h-[48px] rounded-2xl bg-slate-900/70 hover:bg-slate-800/85 border border-amber-400/25 hover:border-amber-400/45 text-slate-100 font-bold text-xs sm:text-sm px-4 sm:px-5 inline-flex items-center justify-center gap-2 transition",
        attrs: { type: "button" },
        on: {
          click: () => {
            options.onOpenDailyHub?.();
          },
        },
      },
      icon(ChartColumn, "w-4 h-4 text-amber-300 shrink-0"),
      el("span", { text: t("home.dailyArchiveBtn") }),
    );

    const discardDailyBtn = isInProgress
      ? el(
          "button",
          {
            id: "btn-discard-daily-checkpoint",
            className:
              "self-center min-h-[44px] px-3 py-1.5 text-xs font-medium text-slate-300 hover:text-white underline underline-offset-4 decoration-slate-500 hover:decoration-slate-300 transition",
            attrs: { type: "button" },
            on: {
              click: () => {
                transferFocusIfContained(
                  discardDailyBtn,
                  dailyCtaBtn,
                  ...options.getFocusFallbacks(),
                );
                options.onDiscardDailyCheckpoint?.();
              },
            },
          },
          el("span", { text: t("home.dailyDiscardBtn") }),
        )
      : null;

    const archiveInProgress = dailyState.archiveInProgress ?? null;
    let archiveResumeStrip: HTMLElement | null = null;
    if (archiveInProgress) {
      const archiveStripOptions = {
        archiveInProgress,
        getFocusFallbacks: () => [dailyCtaBtn, ...options.getFocusFallbacks()],
        onResume: options.onResumeArchiveDailyChallenge,
        onDiscard: options.onDiscardDailyCheckpoint,
      };
      archiveResumeStrip = mountDeferredSlot(
        dailyArchiveResumeStripLoader,
        (mod) => mod.createDailyArchiveResumeStrip(archiveStripOptions),
        el("div", {
          id: "home-daily-archive-resume-slot",
          attrs: { hidden: true },
        }),
      );
    }

    const headerBadges =
      roundProgressBadge || streakPill || freezePill
        ? el(
            "div",
            { className: "flex flex-wrap items-center gap-1.5" },
            roundProgressBadge,
            streakPill,
            freezePill,
          )
        : null;

    dailyCard = el(
      "section",
      {
        id: "home-daily-card",
        className: "glass-card-daily rounded-3xl p-3.5 sm:p-4 flex flex-col gap-2.5",
        attrs: { "aria-label": t("home.dailyAria", { number: dailyState.puzzleNumber }) },
        dataset: {
          dailyDateKey: dailyState.dateKey,
          dailyCompleted: String(isCompleted),
          dailyInProgress: String(isInProgress),
          dailyArchiveInProgress: String(Boolean(archiveInProgress)),
        },
      },
      el(
        "div",
        { className: "flex items-center justify-between gap-2 flex-wrap" },
        el(
          "div",
          { className: "flex items-center gap-2.5 min-w-0" },
          el(
            "span",
            {
              className:
                "w-8 h-8 rounded-xl bg-amber-500/15 border border-amber-400/35 text-amber-300 flex items-center justify-center shrink-0",
              attrs: { "aria-hidden": "true" },
            },
            icon(Calendar, "w-4 h-4"),
          ),
          el(
            "h2",
            { className: "text-base sm:text-lg font-black text-white tracking-tight" },
            t("home.dailyHeadingPrefix"),
            el("bdi", { attrs: { dir: "ltr" }, text: `#${dailyState.puzzleNumber}` }),
          ),
          completedBadge,
        ),
        headerBadges,
      ),
      dailyMiddleContent,
      archiveResumeStrip,
      el(
        "div",
        { className: "flex flex-col gap-1.5" },
        el(
          "div",
          { className: "flex flex-col sm:flex-row items-stretch gap-2 sm:gap-2.5" },
          dailyCtaBtn,
          dailyHubBtn,
        ),
        discardDailyBtn,
      ),
    );
  }

  return {
    element: dailyCard,
    dispose: () => {
      dailyRolloverController?.dispose();
      dailyRolloverController = null;
    },
  };
}
