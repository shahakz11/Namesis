/**
 * Podium screen Daily Challenge completion summary card: rarity grid,
 * streak/archive pill, daily rollover countdown, challenger comparison, and share actions.
 */

import { Calendar, Clock, Flame, Sparkles } from "lucide";
import {
  formatDailyCountdown,
  getDailyTimezoneLabel,
  getMsUntilNextDailyReset,
} from "@/engine/dailyDate";
import type { DailyRoundOutcome } from "@/engine/dailyRarity";
import { getLocaleDir, t } from "@/i18n";
import type { DailyChallengeDeepLink } from "@/network/url";
import type { GameCountry, UiLocale } from "@/types";
import { createDailyChallengeComparisonCard } from "../../components/dailyChallengeComparison";
import { createDailyRarityGrid } from "../../components/dailyRarityGrid";
import { createScorecardShareButton } from "../../components/scorecardShareButton";
import { createDailyRolloverController, type DailyRolloverController } from "../../dailyRollover";
import { decorativeIcon, el, formatNumber, icon } from "../../dom";
import {
  createShareActionRow,
  type ShareActionRowHandle,
  type ShareIntentPayload,
} from "../../shareIntents";

export interface PodiumDailyChallengeInfo {
  dateKey: string;
  puzzleNumber: number;
  score: number;
  streak: number;
  bestStreak: number;
  rounds: readonly DailyRoundOutcome[];
  challenger?: DailyChallengeDeepLink | null;
  isArchive?: boolean;
  nextUnplayedDateKey?: string | null;
}

interface DailySummaryCardOptions {
  dailyChallenge: PodiumDailyChallengeInfo | null;
  country: GameCountry;
  activeUiLocale: UiLocale;
  getSharePayload: () => ShareIntentPayload;
  shareScorecardImage: () => Promise<void>;
  onNotify: (message: string) => void;
  onPlayTodayDaily?: () => void;
  onReturnHome: () => void;
}

interface DailySummaryCardView {
  element: HTMLElement | null;
  dispose: () => void;
}

export function createDailySummaryCard(options: DailySummaryCardOptions): DailySummaryCardView {
  const { dailyChallenge, country, activeUiLocale } = options;

  let dailyRolloverController: DailyRolloverController | null = null;
  let dailyShareRow: ShareActionRowHandle | null = null;
  let dailySummaryCard: HTMLElement | null = null;

  if (dailyChallenge) {
    const isArchiveDaily = Boolean(dailyChallenge.isArchive);
    const timezoneLabel = getDailyTimezoneLabel(country, activeUiLocale);
    const streakText =
      dailyChallenge.streak === 1
        ? t("home.dailyStreakOne")
        : t("home.dailyStreakMany", { count: formatNumber(dailyChallenge.streak) });

    let countdownRow: HTMLElement | null = null;
    if (!isArchiveDaily) {
      const countdownEl = el("bdi", {
        id: "podium-daily-countdown",
        className: "font-black text-amber-200 tabular-nums",
        attrs: { dir: "ltr" },
        text: formatDailyCountdown(getMsUntilNextDailyReset(undefined, country)),
      });

      countdownRow = el(
        "span",
        {
          className:
            "inline-flex flex-wrap items-center justify-center gap-1.5 text-slate-300 leading-snug",
        },
        icon(Clock, "w-3.5 h-3.5 text-amber-300 shrink-0"),
        el("span", { text: t("home.dailyNextIn") }),
        countdownEl,
        el("span", {
          className: "text-slate-400",
          text: timezoneLabel,
          attrs: { lang: activeUiLocale, dir: getLocaleDir(activeUiLocale) },
        }),
      );

      const initialCountdownRow = countdownRow;
      dailyRolloverController = createDailyRolloverController({
        renderedDateKey: dailyChallenge.dateKey,
        country,
        onTick: (formatted) => {
          countdownEl.textContent = formatted;
        },
        onRollover: () => {
          const rolloverBtn = el(
            "button",
            {
              id: "btn-podium-daily-rollover",
              className:
                "inline-flex items-center justify-center gap-2 min-h-[44px] px-4 py-2 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-black text-sm shadow-lg shadow-amber-500/20 transition cursor-pointer",
              attrs: { type: "button" },
              on: {
                click: () => {
                  if (options.onPlayTodayDaily) {
                    options.onPlayTodayDaily();
                  } else {
                    options.onReturnHome();
                  }
                },
              },
            },
            icon(Sparkles, "w-4 h-4 shrink-0"),
            el("span", { text: t("modals.daily.rolloverPlayBtn") }),
          );
          initialCountdownRow.replaceWith(rolloverBtn);
        },
      });
    }

    const dailyStatusPill = isArchiveDaily
      ? el(
          "span",
          {
            id: "podium-daily-archive-pill",
            className:
              "inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-400/40 text-emerald-300 text-xs font-bold",
          },
          el("span", { text: t("modals.daily.archiveCompleted") }),
          " ",
          decorativeIcon("✓"),
        )
      : dailyChallenge.streak > 0
        ? el(
            "span",
            {
              id: "podium-daily-streak-pill",
              className:
                "inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-amber-500/15 border border-amber-400/40 text-amber-300 text-xs font-bold",
            },
            icon(Flame, "w-3.5 h-3.5 text-amber-400 shrink-0"),
            el("span", { text: streakText }),
          )
        : null;

    dailyShareRow = createShareActionRow({
      getPayload: options.getSharePayload,
      onCopied: () => {
        options.onNotify(t("podium.copiedDaily"));
      },
      onPopupBlockedCopied: (message) => {
        options.onNotify(message);
      },
      onFailed: () => {
        options.onNotify(t("podium.copyFailed"));
      },
      compact: true,
      columns: "auto",
      ariaLabel: t("podium.shareDailySpoilerFree"),
      ids: {
        container: "daily-podium-share-row",
        whatsapp: "btn-daily-podium-share-whatsapp",
        telegram: "btn-daily-podium-share-telegram",
        x: "btn-daily-podium-share-x",
        primary: "btn-daily-podium-share",
      },
    });

    dailySummaryCard = el(
      "section",
      {
        id: "podium-daily-summary-card",
        className: "glass-card-daily rounded-3xl p-4 sm:p-5 space-y-3.5 text-center",
        attrs: {
          "aria-label": t("podium.dailySummaryAria", { number: dailyChallenge.puzzleNumber }),
        },
      },
      el(
        "div",
        { className: "flex items-center justify-between gap-2 flex-wrap" },
        el(
          "div",
          {
            className: "inline-flex items-center gap-2 font-black text-white text-base sm:text-lg",
          },
          icon(Calendar, "w-4 h-4 text-amber-300 shrink-0"),
          el(
            "span",
            {},
            "Namesis ",
            el("bdi", { attrs: { dir: "ltr" }, text: `#${dailyChallenge.puzzleNumber}` }),
          ),
        ),
        dailyStatusPill,
      ),
      el(
        "div",
        { className: "rounded-2xl bg-slate-950/55 border border-amber-400/25 p-3.5 space-y-2.5" },
        createDailyRarityGrid({
          tag: "div",
          id: "podium-daily-rarity-grid",
          className: "text-3xl tracking-[0.2em] select-all leading-none py-0.5",
          rounds: dailyChallenge.rounds,
          labelPrefix: t("podium.spoilerFreeGrid"),
        }),
        el(
          "div",
          { className: "flex flex-col items-center justify-center gap-1.5 text-xs sm:text-sm" },
          el(
            "span",
            { className: "font-black text-amber-300 tabular-nums" },
            decorativeIcon("🏆"),
            " ",
            t("podium.trophyScore", { score: formatNumber(dailyChallenge.score) }),
          ),
          countdownRow,
        ),
      ),
      dailyChallenge.challenger
        ? createDailyChallengeComparisonCard({
            id: "podium-daily-challenge-comparison",
            playerScore: dailyChallenge.score,
            targetScore: dailyChallenge.challenger.targetScore,
            challengerName: dailyChallenge.challenger.challengerName,
          })
        : null,
      el(
        "div",
        { className: "flex flex-col gap-2.5" },
        createScorecardShareButton({
          id: "btn-daily-podium-share-image",
          label: t("podium.shareDailyImage"),
          variant: "daily",
          compact: true,
          onClick: options.shareScorecardImage,
        }).wrapper,
        dailyShareRow.element,
      ),
    );
  }

  return {
    element: dailySummaryCard,
    dispose: () => {
      dailyRolloverController?.dispose();
      dailyRolloverController = null;
      dailyShareRow?.dispose();
      dailyShareRow = null;
    },
  };
}
