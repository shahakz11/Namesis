/**
 * Selected-day footer detail bar and polite screen-reader announcer for the
 * Daily Hub Archive tab.
 */

import { Check, Eye, Play, RotateCcw, Shield } from "lucide";
import { getDailyPuzzleNumber } from "@/engine/dailyDate";
import { t } from "@/i18n";
import {
  type DailyChallengeStorage,
  getDailyResultForDate,
  getEffectiveDailyStreak,
} from "@/network/storage/dailyHistory";
import type { UiLocale } from "@/types";
import { announcePolite } from "../../announcer";
import { createDailyRarityGrid } from "../../components/dailyRarityGrid";
import { decorativeSeparator, el, formatNumber, icon } from "../../dom";
import { type ArchiveInProgressInfo, formatArchiveDateLabel } from "./formatting";

export function createArchiveDayDetail(params: {
  storage: DailyChallengeStorage;
  todayDateKey: string;
  locale: UiLocale;
  inProgress: ArchiveInProgressInfo;
  getSelectedDateKey: () => string;
  onViewSelected: (dateKey: string) => void;
  onLaunchSelected: (dateKey: string) => void;
}): {
  selectedDayBar: HTMLElement;
  renderSelectedDayBar: () => void;
  announceSelectedDay: (dateKey: string) => void;
} {
  const {
    storage,
    todayDateKey,
    locale,
    inProgress,
    getSelectedDateKey,
    onViewSelected,
    onLaunchSelected,
  } = params;

  const selectedTitleEl = el("div", {
    id: "daily-archive-selected-title",
    className: "text-sm font-bold text-white tracking-tight flex items-center gap-1.5 flex-wrap",
  });
  const selectedSubtitleEl = el("div", {
    id: "daily-archive-selected-subtitle",
    className: "text-xs text-slate-400 flex items-center gap-2 flex-wrap",
  });
  const selectedActionBtn = el("button", {
    id: "daily-archive-action-btn",
    attrs: { type: "button" },
  });

  const frozenBadgeEl = el(
    "div",
    {
      id: "daily-archive-frozen-badge",
      className:
        "w-9 h-9 rounded-xl bg-sky-500/15 border border-sky-400/40 flex items-center justify-center text-sky-300 shrink-0",
      attrs: { "aria-hidden": "true", hidden: true },
    },
    icon(Shield, "w-4 h-4"),
  );

  const selectedDayBar = el(
    "div",
    {
      id: "daily-archive-selected-bar",
      className:
        "bg-slate-900/80 border border-white/10 rounded-xl px-3.5 py-2.5 flex items-center justify-between gap-3",
      dataset: { purpose: "selected-day-detail" },
    },
    el(
      "div",
      { className: "flex items-center gap-2.5 min-w-0" },
      frozenBadgeEl,
      el(
        "div",
        { className: "flex flex-col gap-0.5 min-w-0" },
        selectedTitleEl,
        selectedSubtitleEl,
      ),
    ),
    selectedActionBtn,
  );

  const renderSelectedDayBar = (): void => {
    const selectedDateKey = getSelectedDateKey();
    const result = getDailyResultForDate(storage, selectedDateKey);
    const isInProgress = !result && selectedDateKey === inProgress.dateKey;
    const isFrozen = !result && !isInProgress && storage.frozenDateKeys.includes(selectedDateKey);
    const puzzleNumber = getDailyPuzzleNumber(selectedDateKey);
    const isToday = selectedDateKey === todayDateKey;
    const formattedDate = formatArchiveDateLabel(selectedDateKey, locale);

    frozenBadgeEl.hidden = !isFrozen;

    selectedTitleEl.replaceChildren(
      el("bdi", { attrs: { dir: "ltr" }, text: `#${puzzleNumber}` }),
      decorativeSeparator(),
      el("span", { text: formattedDate }),
    );

    if (result) {
      selectedSubtitleEl.replaceChildren(
        createDailyRarityGrid({
          tag: "span",
          className: "text-xs leading-none tracking-tight",
          rounds: result.rounds,
        }),
        el(
          "span",
          {
            className:
              "inline-flex items-center gap-1 text-xs font-bold text-emerald-300 tabular-nums",
          },
          icon(Check, "w-3.5 h-3.5 shrink-0"),
          el("span", { text: t("count.points", { score: formatNumber(result.score) }) }),
        ),
      );
      selectedActionBtn.className =
        "min-h-[44px] bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/45 text-emerald-200 font-bold text-xs sm:text-sm px-3.5 py-2 rounded-lg inline-flex items-center gap-1.5 transition-colors shadow-sm shrink-0 whitespace-nowrap";
      selectedActionBtn.replaceChildren(
        icon(Eye, "w-3.5 h-3.5 shrink-0"),
        el("span", { text: t("modals.daily.viewResult") }),
      );
    } else if (isInProgress) {
      selectedSubtitleEl.replaceChildren(
        el("span", {
          id: "daily-archive-in-progress-badge",
          className:
            "inline-flex items-center px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-400/35 text-[10px] font-bold text-amber-300",
          text: t("modals.daily.inProgress"),
        }),
        el(
          "span",
          {
            id: "daily-archive-in-progress-meta",
            className:
              "inline-flex items-center gap-1.5 text-xs font-semibold text-amber-200 tabular-nums",
          },
          el("span", {
            text: t("home.dailyRoundBadge", {
              round: inProgress.round,
              total: inProgress.roundsCount,
            }),
          }),
          decorativeSeparator(""),
          el("span", {
            text: t("count.points", { score: formatNumber(inProgress.score) }),
          }),
        ),
      );
      selectedActionBtn.className =
        "min-h-[44px] bg-emerald-400 hover:bg-emerald-300 text-slate-950 font-extrabold text-xs sm:text-sm px-4 py-2 rounded-xl inline-flex items-center gap-1.5 shadow-[0_0_20px_rgba(52,211,153,0.28)] transition-colors shrink-0 whitespace-nowrap";
      selectedActionBtn.replaceChildren(
        icon(RotateCcw, "w-4 h-4 shrink-0"),
        el("span", { text: t("modals.daily.resume") }),
      );
    } else if (isFrozen) {
      const effectiveStreak = getEffectiveDailyStreak(storage, todayDateKey);
      const frozenDetailText =
        effectiveStreak === 1
          ? t("modals.daily.frozenDetailProtectedOne")
          : effectiveStreak > 1
            ? t("modals.daily.frozenDetailProtected", { count: formatNumber(effectiveStreak) })
            : t("modals.daily.frozenDetailUsed");
      selectedSubtitleEl.replaceChildren(
        el("span", {
          id: "daily-archive-frozen-detail",
          className: "text-xs font-medium text-sky-200",
          text: frozenDetailText,
        }),
      );
      selectedActionBtn.className =
        "min-h-[44px] bg-white/10 hover:bg-white/15 border border-white/15 text-slate-100 font-bold text-xs sm:text-sm px-3.5 py-2 rounded-lg inline-flex items-center gap-1.5 transition-colors shrink-0 whitespace-nowrap";
      selectedActionBtn.replaceChildren(
        icon(Play, "w-3.5 h-3.5 fill-current shrink-0"),
        el("span", { text: t("modals.daily.playArchive") }),
      );
    } else {
      selectedSubtitleEl.replaceChildren(
        el("span", {
          className: "text-xs text-slate-400",
          text: isToday ? t("modals.daily.notPlayed") : t("modals.daily.missed"),
        }),
      );
      selectedActionBtn.className =
        "min-h-[44px] bg-amber-400 hover:bg-amber-300 text-slate-950 font-bold text-xs sm:text-sm px-4 py-2 rounded-lg inline-flex items-center gap-1.5 transition-colors shadow-sm shrink-0 whitespace-nowrap";
      selectedActionBtn.replaceChildren(
        icon(Play, "w-3.5 h-3.5 fill-current shrink-0"),
        el("span", { text: t("modals.daily.play") }),
      );
    }
    selectedActionBtn.dataset["dateKey"] = selectedDateKey;
    selectedActionBtn.dataset["action"] = result ? "view" : isInProgress ? "resume" : "play";
  };

  selectedActionBtn.addEventListener("click", () => {
    const selectedDateKey = getSelectedDateKey();
    const result = getDailyResultForDate(storage, selectedDateKey);
    if (result) {
      onViewSelected(selectedDateKey);
    } else {
      onLaunchSelected(selectedDateKey);
    }
  });

  const announceSelectedDay = (dateKey: string): void => {
    const result = getDailyResultForDate(storage, dateKey);
    const isInProgress = !result && dateKey === inProgress.dateKey;
    const isFrozen = !result && !isInProgress && storage.frozenDateKeys.includes(dateKey);
    const puzzleNumber = getDailyPuzzleNumber(dateKey);
    const dateLabel = formatArchiveDateLabel(dateKey, locale);
    const status = result
      ? t("modals.daily.dayCompletedStatus", { score: formatNumber(result.score) })
      : isInProgress
        ? t("modals.daily.dayInProgressStatus", {
            round: String(inProgress.round),
            total: String(inProgress.roundsCount),
            score: formatNumber(inProgress.score),
          })
        : isFrozen
          ? t("modals.daily.dayFrozenStatus")
          : dateKey === todayDateKey
            ? t("modals.daily.notPlayed")
            : t("modals.daily.missed");
    announcePolite(
      t("modals.daily.daySelectedSr", {
        puzzleNumber: String(puzzleNumber),
        dateLabel,
        status,
      }),
    );
  };

  return { selectedDayBar, renderSelectedDayBar, announceSelectedDay };
}
