/**
 * Daily Challenge summary modal with spoiler-free rarity grid, streak badge,
 * private round breakdown, countdown/rollover timer, and share actions.
 */

import { Calendar, ChartColumn, ChevronDown, Clock, Flame, Search, Sparkles, Trophy } from "lucide";
import { getCountryMeta } from "@/data/countryMeta";
import { getConstraintById } from "@/engine/constraints";
import {
  formatDailyCountdown,
  getDailyTimezoneLabel,
  getMsUntilNextDailyReset,
} from "@/engine/dailyDate";
import { formatRankOrdinal, getLocale, getLocaleDir, t } from "@/i18n";
import type { DailyChallengeResult } from "@/network/storage/dailyHistory";
import type { DailyChallengeDeepLink, DailyRoundDetail } from "@/types";
import { type CountryCode, DEFAULT_COUNTRY_CODE, type GameCountry, type UiLocale } from "@/types";
import { shareOrDownloadScorecard } from "@/ui/share/scorecardExport";
import { buildDailyScorecardModel } from "@/ui/share/scorecardModel";
import { formatDailyShareSummary, normalizeShareUrl } from "@/ui/share/shareSummary";
import { applyCountryNameAttributes, renderCanonicalizedName } from "../bidi";
import { createDailyChallengeComparisonCard } from "../components/dailyChallengeComparison";
import { createDailyRarityGrid } from "../components/dailyRarityGrid";
import {
  getNonValidStatusBadge,
  getRarityTierBadge,
  renderStatusBadgeContent,
  type StatusBadge,
} from "../components/roundBadges";
import { createScorecardShareButton } from "../components/scorecardShareButton";
import { createDailyRolloverController, type DailyRolloverController } from "../dailyRollover";
import { decorativeIcon, decorativeSeparator, el, formatNumber, icon } from "../dom";
import type { ModalHandle } from "../exitConfirmDialog";
import { createShareActionRow } from "../shareIntents";
import { createAccessibleDialog } from "./dialog";

export type DailyHubTab = "stats" | "archive";

interface DailySummaryModalOptions {
  result: DailyChallengeResult;
  currentStreak: number;
  bestStreak: number;
  shareUrl: string;
  country?: CountryCode;
  challenger?: DailyChallengeDeepLink | null;
  locale?: UiLocale;
  isArchive?: boolean;
  expandReview?: boolean;
  focusReviewRound?: number;
  onNotify: (message: string) => void;
  onInspectName?: (name: string, country: GameCountry, roundNum: number) => void;
  onOpenDailyHub?: (initialTab?: DailyHubTab) => void;
  onPlayTodayDaily?: () => void;
  onClose?: () => void;
}

function formatDailyReviewPopulation(
  count: number,
  country: GameCountry,
  locale: UiLocale,
): string {
  if (count <= 0) return "";
  const countryMeta = getCountryMeta(country, locale);
  if (count < 100) {
    return countryMeta.formatOnlyInCountry(formatNumber(count), locale);
  }
  return countryMeta.formatCountInCountry(formatNumber(count));
}

function getDailyReviewBadge(detail: DailyRoundDetail): StatusBadge {
  if (detail.status === "valid" && detail.outcome !== "miss") {
    return getRarityTierBadge(detail.outcome, {
      legendaryBorderClass: "border-violet-400/50",
    });
  }
  if (detail.status === "no_submission") {
    return {
      text: t("modals.daily.tierMiss"),
      className: "border-slate-700 bg-slate-800 text-slate-400",
    };
  }
  return getNonValidStatusBadge(detail.status);
}

function createDailyRoundBreakdownSection(
  result: DailyChallengeResult,
  country: GameCountry,
  activeLocale: UiLocale,
  options?: {
    expandReview?: boolean;
    focusReviewRound?: number;
    onInspectName?: (name: string, country: GameCountry, roundNum: number) => void;
  },
): { element: HTMLElement; focusedAnswerButton: HTMLButtonElement | null } {
  const details = result.roundDetails;
  const hasDetails = Array.isArray(details) && details.length > 0;
  const initiallyExpanded = Boolean(options?.expandReview);
  let focusedAnswerButton: HTMLButtonElement | null = null;
  const chevron = icon(
    ChevronDown,
    `w-4 h-4 text-slate-400 transition-transform duration-200 shrink-0${initiallyExpanded ? " rotate-180" : ""}`,
  );

  const panelContent: HTMLElement = hasDetails
    ? el(
        "ul",
        {
          id: "daily-modal-review-list",
          className: "divide-y divide-slate-800/90 text-start",
        },
        ...details.map((detail, index) => {
          const roundNum = index + 1;
          const constraintLabel = getConstraintById(
            detail.constraintId,
            country,
            activeLocale,
          ).label;
          const populationText = formatDailyReviewPopulation(detail.count, country, activeLocale);
          const badge = getDailyReviewBadge(detail);
          const nameColorClass =
            detail.status === "valid" && detail.outcome === "legendary"
              ? "text-amber-300"
              : detail.status === "valid"
                ? "text-slate-100"
                : "text-slate-300";

          const inspectTargetName = (detail.canonicalName || detail.submittedName || "").trim();
          let nameNode: HTMLElement;
          if (detail.status === "no_submission" || !inspectTargetName) {
            nameNode = el("span", {
              className: "italic namesis-muted-text truncate",
              text: t("modals.daily.noSubmission"),
            });
          } else {
            const inspectBtn = el(
              "button",
              {
                className: `min-h-[44px] px-2 -my-1.5 rounded-lg inline-flex items-center gap-1.5 max-w-full font-bold hover:bg-amber-400/15 hover:text-amber-200 focus-visible:outline-2 focus-visible:outline-amber-400 transition cursor-pointer ${nameColorClass}`,
                attrs: {
                  type: "button",
                  title: t("modals.daily.inspectNameHint"),
                },
                dataset: {
                  dailyReviewInspectName: inspectTargetName,
                  dailyReviewInspectCountry: country,
                },
                on: {
                  click: () => {
                    options?.onInspectName?.(inspectTargetName, country, roundNum);
                  },
                },
              },
              el(
                "span",
                { className: "truncate underline decoration-dotted underline-offset-4" },
                renderCanonicalizedName(
                  detail.submittedName,
                  detail.canonicalName,
                  detail.status,
                  country,
                ),
              ),
              icon(Search, "w-3.5 h-3.5 text-amber-300/80 shrink-0"),
              el("span", {
                className: "sr-only",
                text: ` — ${t("modals.daily.inspectNameHint")}`,
              }),
            );
            applyCountryNameAttributes(inspectBtn, country);
            if (options?.focusReviewRound === roundNum) {
              focusedAnswerButton = inspectBtn;
            }
            nameNode = inspectBtn;
          }

          return el(
            "li",
            {
              className:
                "px-3.5 py-1.5 flex flex-wrap sm:flex-nowrap items-center justify-between gap-2 text-xs",
              dataset: {
                dailyReviewRound: String(roundNum),
                dailyReviewStatus: detail.status,
                dailyReviewOutcome: detail.outcome,
              },
            },
            el(
              "div",
              { className: "flex flex-wrap sm:flex-nowrap items-center gap-1.5 sm:gap-2 min-w-0" },
              el("span", {
                className:
                  "px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 font-semibold text-[11px] shrink-0 whitespace-nowrap",
                text: t("modals.daily.roundShort", { round: formatNumber(roundNum) }),
              }),
              el("span", {
                className:
                  "px-2 py-0.5 rounded bg-indigo-500/15 text-indigo-300 text-[11px] font-medium shrink-0 whitespace-nowrap",
                text: constraintLabel,
              }),
              nameNode,
              populationText
                ? el("span", {
                    className: "text-[11px] text-slate-400 shrink-0 whitespace-nowrap",
                    text: populationText,
                  })
                : null,
            ),
            el(
              "div",
              { className: "flex items-center gap-2 shrink-0 ms-auto" },
              el(
                "span",
                {
                  className: `px-2 py-0.5 rounded-full border text-[11px] font-semibold whitespace-nowrap ${badge.className}`,
                },
                renderStatusBadgeContent(badge),
              ),
              detail.points > 0
                ? el(
                    "span",
                    {
                      className:
                        "min-w-[3.5rem] text-end font-bold text-slate-100 tabular-nums whitespace-nowrap",
                    },
                    el("bdi", {
                      attrs: { dir: "ltr" },
                      text: `+${formatNumber(detail.points)}`,
                    }),
                    t("podium.pointsSuffix"),
                  )
                : el("span", {
                    className:
                      "min-w-[3.5rem] text-end font-medium namesis-muted-text tabular-nums whitespace-nowrap",
                    text: t("podium.zeroPoints"),
                  }),
            ),
          );
        }),
      )
    : el("p", {
        id: "daily-modal-review-legacy",
        className: "px-4 py-3 text-xs text-slate-400 text-start",
        text: t("modals.daily.legacyDetailsUnavailable"),
      });

  const panel = el(
    "div",
    {
      id: "daily-modal-review-panel",
      className: `${initiallyExpanded ? "" : "hidden "}border-t border-slate-800/90`,
    },
    panelContent,
  );

  const toggleBtn = el(
    "button",
    {
      id: "btn-daily-modal-review-toggle",
      className:
        "w-full px-4 py-2.5 flex items-center justify-between gap-3 text-start hover:bg-white/[0.03] transition-colors",
      attrs: {
        type: "button",
        "aria-expanded": String(initiallyExpanded),
        "aria-controls": "daily-modal-review-panel",
      },
      on: {
        click: () => {
          const isExpanded = toggleBtn.getAttribute("aria-expanded") === "true";
          const nextExpanded = !isExpanded;
          toggleBtn.setAttribute("aria-expanded", String(nextExpanded));
          panel.classList.toggle("hidden", !nextExpanded);
          chevron.classList.toggle("rotate-180", nextExpanded);
        },
      },
    },
    el(
      "div",
      { className: "min-w-0 flex-1 text-start" },
      el("div", {
        className: "text-xs font-bold text-slate-100 tracking-wide",
        text: t("modals.daily.reviewTitle", { count: formatNumber(result.rounds.length) }),
      }),
      el("div", {
        className: "text-[11px] text-slate-400",
        text: t("modals.daily.reviewSubtitle"),
      }),
    ),
    chevron,
  );

  return {
    element: el(
      "section",
      {
        id: "daily-modal-review-card",
        className:
          "rounded-xl bg-slate-950/75 border border-slate-700/60 overflow-hidden text-start",
      },
      toggleBtn,
      panel,
    ),
    focusedAnswerButton,
  };
}

/**
 * Opens an accessible modal displaying a completed Daily Challenge result,
 * spoiler-free 5-tile rarity emoji grid, streak, countdown to next midnight,
 * a one-tap share/copy button, and an optional shortcut to the Daily Hub.
 */
export function openDailySummaryModal(
  container: HTMLElement,
  options: DailySummaryModalOptions,
): ModalHandle {
  const {
    result,
    currentStreak,
    bestStreak,
    shareUrl,
    country = DEFAULT_COUNTRY_CODE,
    challenger = null,
    locale,
    isArchive = false,
    expandReview = false,
    focusReviewRound,
    onNotify,
    onInspectName,
    onOpenDailyHub,
  } = options;
  const activeLocale = locale ?? getLocale();
  const streakLabel =
    currentStreak === 1
      ? t("home.dailyStreakOne")
      : t("home.dailyStreakMany", { count: formatNumber(currentStreak) });
  const timezoneLabel = getDailyTimezoneLabel(country, locale);

  let handle: ModalHandle | null = null;
  let rolloverController: DailyRolloverController | null = null;
  let countdownBox: HTMLElement | null = null;
  if (!isArchive) {
    const countdownTextEl = el("bdi", {
      id: "daily-modal-countdown",
      className: "font-black text-amber-200 tabular-nums",
      attrs: { dir: "ltr" },
      text: formatDailyCountdown(getMsUntilNextDailyReset(undefined, country)),
    });

    countdownBox = el(
      "div",
      {
        className:
          "inline-flex flex-wrap items-center justify-center gap-2 px-3.5 py-2 rounded-xl bg-slate-900/70 border border-slate-700/70 text-xs text-slate-300",
      },
      icon(Clock, "w-3.5 h-3.5 text-amber-300 shrink-0"),
      el("span", { text: t("home.dailyNextIn") }),
      countdownTextEl,
      el("span", {
        className: "text-slate-400",
        text: timezoneLabel,
        attrs: { lang: activeLocale, dir: getLocaleDir(activeLocale) },
      }),
    );

    const initialCountdownBox = countdownBox;
    rolloverController = createDailyRolloverController({
      renderedDateKey: result.dateKey,
      country,
      onTick: (formatted) => {
        countdownTextEl.textContent = formatted;
      },
      onRollover: () => {
        const rolloverBtn = el(
          "button",
          {
            id: "btn-daily-modal-rollover",
            className:
              "w-full min-h-[44px] rounded-2xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-black text-sm px-4 inline-flex items-center justify-center gap-2 shadow-lg shadow-amber-500/20 transition cursor-pointer",
            attrs: { type: "button" },
            on: {
              click: () => {
                handle?.close();
                options.onPlayTodayDaily?.();
              },
            },
          },
          icon(Sparkles, "w-4 h-4 shrink-0"),
          el("span", { text: t("modals.daily.rolloverPlayBtn") }),
        );
        initialCountdownBox.replaceWith(rolloverBtn);
      },
    });
  }

  const stopTimer = (): void => {
    rolloverController?.dispose();
    rolloverController = null;
  };

  const shareImageBtn = createScorecardShareButton({
    id: "btn-daily-modal-share-image",
    label: t("podium.shareDailyImage"),
    variant: "daily",
    compact: true,
    onClick: async () => {
      const activeLocale = locale ?? getLocale();
      const model = buildDailyScorecardModel(
        {
          puzzleNumber: result.puzzleNumber,
          score: result.score,
          streak: isArchive ? 0 : currentStreak,
          rounds: result.rounds,
          shareUrl,
          rank: result.rank,
          isArchive,
        },
        country,
        activeLocale,
      );
      const outcome = await shareOrDownloadScorecard(model);
      if (outcome === "shared" || outcome === "aborted") {
        return;
      }
      onNotify(
        outcome === "downloaded" ? t("podium.scorecardDownloaded") : t("podium.scorecardFailed"),
      );
    },
  });

  const shareRow = createShareActionRow({
    getPayload: () => {
      const currentLocale = locale ?? getLocale();
      const normalizedUrl = normalizeShareUrl(shareUrl, {
        preserveDailyParams: true,
        country,
        locale: currentLocale,
      });
      const summary = formatDailyShareSummary(
        {
          puzzleNumber: result.puzzleNumber,
          score: result.score,
          streak: isArchive ? 0 : currentStreak,
          rounds: result.rounds,
          shareUrl: normalizedUrl,
          isArchive,
        },
        country,
        currentLocale,
      );
      return {
        title: `Namesis #${result.puzzleNumber}`,
        text: summary,
        url: normalizedUrl,
        fallbackText: summary,
      };
    },
    onCopied: () => onNotify(t("podium.copiedDaily")),
    onPopupBlockedCopied: (message) => onNotify(message),
    onFailed: () => onNotify(t("podium.copyFailed")),
    compact: true,
    columns: 2,
    ids: {
      container: "daily-modal-share-row",
      whatsapp: "btn-daily-modal-share-whatsapp",
      telegram: "btn-daily-modal-share-telegram",
      x: "btn-daily-modal-share-x",
      primary: "btn-daily-modal-share",
    },
  });

  const hubShortcutBtn = onOpenDailyHub
    ? el(
        "button",
        {
          id: "btn-daily-summary-hub",
          className:
            "w-full min-h-[44px] rounded-2xl bg-slate-900/75 hover:bg-slate-800/90 border border-amber-400/25 hover:border-amber-400/45 text-slate-100 font-bold text-sm px-4 inline-flex items-center justify-center gap-2 transition",
          attrs: { type: "button" },
          on: {
            click: () => {
              handle?.close();
              onOpenDailyHub(isArchive ? "archive" : "stats");
            },
          },
        },
        icon(isArchive ? Calendar : ChartColumn, "w-4 h-4 text-amber-300 shrink-0"),
        el("span", {
          text: isArchive ? t("modals.daily.openArchiveBtn") : t("home.dailyArchiveBtn"),
        }),
      )
    : null;

  const reviewBreakdown = createDailyRoundBreakdownSection(result, country, activeLocale, {
    expandReview,
    focusReviewRound,
    onInspectName,
  });

  const body = el(
    "div",
    { className: "space-y-3 text-center" },
    el(
      "div",
      { className: "flex items-center justify-center gap-2 flex-wrap" },
      el(
        "span",
        {
          className:
            "inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-500/15 border border-emerald-400/40 text-emerald-300 text-xs font-bold",
        },
        el("span", {
          text: isArchive ? t("modals.daily.archiveCompleted") : t("modals.daily.todayCompleted"),
        }),
        " ",
        decorativeIcon("✓"),
      ),
      !isArchive && currentStreak > 0
        ? el(
            "span",
            {
              className:
                "inline-flex items-center gap-1 px-3 py-1 rounded-full bg-amber-500/15 border border-amber-400/40 text-amber-300 text-xs font-bold",
            },
            icon(Flame, "w-3.5 h-3.5 text-amber-400"),
            el("span", { text: streakLabel }),
          )
        : null,
    ),
    el(
      "div",
      {
        className: "rounded-2xl bg-slate-900/75 border border-amber-400/30 p-3.5 space-y-2",
      },
      el("div", {
        className: "text-xs font-bold text-slate-300",
        text: t("modals.daily.rarityGridTitle"),
      }),
      createDailyRarityGrid({
        tag: "div",
        id: "daily-modal-rarity-grid",
        className: "text-3xl tracking-[0.2em] select-all leading-none py-1",
        rounds: result.rounds,
      }),
      el(
        "div",
        { className: "flex items-center justify-center flex-wrap gap-x-3 gap-y-1 pt-1 text-sm" },
        el(
          "div",
          {
            className:
              "inline-flex items-center gap-1.5 font-black text-amber-300 whitespace-nowrap",
          },
          icon(Trophy, "w-4 h-4 shrink-0"),
          el("span", { text: t("count.points", { score: formatNumber(result.score) }) }),
        ),
        decorativeSeparator(),
        el("span", {
          className: "text-xs font-bold text-slate-300 whitespace-nowrap",
          text: t("modals.daily.rankVsBots", { rank: formatRankOrdinal(result.rank) }),
        }),
        !isArchive && bestStreak > 1 ? decorativeSeparator() : null,
        !isArchive && bestStreak > 1
          ? el("span", {
              className: "text-xs font-semibold text-slate-300 whitespace-nowrap",
              text: t("modals.daily.bestStreak", { count: formatNumber(bestStreak) }),
            })
          : null,
      ),
    ),
    challenger
      ? createDailyChallengeComparisonCard({
          id: "daily-modal-challenge-comparison",
          playerScore: result.score,
          targetScore: challenger.targetScore,
          challengerName: challenger.challengerName,
        })
      : null,
    reviewBreakdown.element,
    countdownBox,
  );

  const footer = el(
    "div",
    { className: "flex flex-col gap-2" },
    shareImageBtn.wrapper,
    shareRow.element,
    hubShortcutBtn,
  );

  handle = createAccessibleDialog(container, {
    id: "daily-summary-modal",
    titleId: "daily-summary-modal-title",
    titleContent: [
      t("home.dailyHeadingPrefix"),
      el("bdi", { attrs: { dir: "ltr" }, text: `#${result.puzzleNumber}` }),
    ],
    titleIcon: el(
      "span",
      {
        className:
          "w-9 h-9 rounded-xl bg-amber-500/15 border border-amber-400/40 text-amber-300 flex items-center justify-center shrink-0",
      },
      icon(Calendar, "w-5 h-5"),
    ),
    body,
    footer,
    closeLabel: t("modals.daily.closeSummaryAria"),
    maxWidthClass: "max-w-[560px]",
    initialFocus: reviewBreakdown.focusedAnswerButton ?? shareRow.whatsappButton,
    onClose: () => {
      stopTimer();
      shareRow.dispose();
      options.onClose?.();
    },
  });

  return {
    element: handle.element,
    close: () => {
      stopTimer();
      shareRow.dispose();
      handle.close();
    },
  };
}
