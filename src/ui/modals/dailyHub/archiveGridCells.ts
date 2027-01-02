/**
 * Day-cell rendering, state styling, and selection-state updates for the
 * Daily Hub Archive calendar grid.
 */

import { Check, Clock, Shield } from "lucide";
import type { buildDailyArchiveMonthGrid } from "@/engine/dailyArchive";
import { t } from "@/i18n";
import { type DailyChallengeStorage, getDailyResultForDate } from "@/network/storage/dailyHistory";
import type { UiLocale } from "@/types";
import { type DomChild, el, formatNumber, icon } from "../../dom";
import { type ArchiveInProgressInfo, formatArchiveDateLabel } from "./formatting";

type DailyArchiveMonthGrid = NonNullable<ReturnType<typeof buildDailyArchiveMonthGrid>>;

export interface RenderedDayEntry {
  button: HTMLButtonElement;
  dayNumberEl: HTMLSpanElement;
  isCompleted: boolean;
  isInProgress: boolean;
  isFrozen: boolean;
  isToday: boolean;
}

function getDayButtonClass(
  isCompleted: boolean,
  isInProgress: boolean,
  isFrozen: boolean,
  isToday: boolean,
  isSelected: boolean,
  isDimmed: boolean,
  unplayedOnly: boolean,
): string {
  const base =
    "min-h-11 sm:min-h-12 py-1 w-full rounded-xl flex flex-col items-center justify-center transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400";
  if (isDimmed) {
    if (isSelected) {
      return `${base} namesis-muted-tile border-2 border-amber-400 shadow-[0_0_14px_rgba(251,191,36,0.28)] gap-0.5`;
    }
    return isToday
      ? `${base} namesis-muted-tile border-2 border-amber-400/60 gap-0.5`
      : `${base} namesis-muted-tile border gap-0.5`;
  }
  if (isInProgress) {
    return isSelected
      ? `${base} namesis-in-progress-tile ring-2 ring-amber-400/80 gap-0.5`
      : `${base} namesis-in-progress-tile gap-0.5`;
  }
  if (isFrozen) {
    return isSelected
      ? `${base} bg-sky-500/20 border-2 border-sky-400/45 ring-2 ring-sky-400 gap-0.5`
      : `${base} bg-sky-500/15 border border-sky-400/40 gap-0.5`;
  }
  if (isSelected) {
    return isCompleted
      ? `${base} bg-emerald-500/25 border-2 border-amber-400 shadow-[0_0_14px_rgba(251,191,36,0.28)] gap-0.5`
      : `${base} bg-amber-400/15 border-2 border-amber-400 shadow-[0_0_14px_rgba(251,191,36,0.28)]`;
  }
  if (isCompleted) {
    return isToday
      ? `${base} bg-emerald-500/15 border-2 border-amber-400/75 hover:bg-emerald-500/20 gap-0.5`
      : `${base} bg-emerald-500/15 border border-emerald-500/40 hover:bg-emerald-500/20 gap-0.5`;
  }
  if (isToday) {
    return unplayedOnly
      ? `${base} bg-amber-400/15 border-2 border-amber-400/85 hover:bg-amber-400/20`
      : `${base} bg-amber-400/[0.06] border-2 border-amber-400/75 hover:bg-amber-400/15`;
  }
  return unplayedOnly
    ? `${base} bg-amber-400/[0.08] border border-amber-300/35 hover:bg-amber-400/15`
    : `${base} bg-white/[0.04] border border-white/[0.07] hover:bg-white/[0.09]`;
}

function getDayNumberClass(
  isCompleted: boolean,
  isInProgress: boolean,
  isFrozen: boolean,
  isToday: boolean,
  isSelected: boolean,
  isDimmed: boolean,
  unplayedOnly: boolean,
): string {
  if (isDimmed) {
    return "text-sm font-bold namesis-muted-tile-number leading-none tabular-nums";
  }
  if (isInProgress) {
    return "text-xs sm:text-sm font-extrabold text-white leading-none tabular-nums";
  }
  return isCompleted || isFrozen || isSelected || isToday || unplayedOnly
    ? "text-sm font-bold text-white leading-none tabular-nums"
    : "text-sm font-medium text-slate-200 leading-none tabular-nums";
}

export function applyDaySelectionState(
  entry: RenderedDayEntry,
  isSelected: boolean,
  unplayedOnly: boolean,
): void {
  const isDimmed = unplayedOnly && entry.isCompleted;
  entry.button.setAttribute("aria-pressed", isSelected ? "true" : "false");
  entry.button.setAttribute("tabindex", isSelected ? "0" : "-1");
  entry.button.dataset["archiveDimmed"] = isDimmed ? "true" : "false";
  entry.button.className = getDayButtonClass(
    entry.isCompleted,
    entry.isInProgress,
    entry.isFrozen,
    entry.isToday,
    isSelected,
    isDimmed,
    unplayedOnly,
  );
  entry.dayNumberEl.className = getDayNumberClass(
    entry.isCompleted,
    entry.isInProgress,
    entry.isFrozen,
    entry.isToday,
    isSelected,
    isDimmed,
    unplayedOnly,
  );
}

export function buildArchiveMonthCells(params: {
  grid: DailyArchiveMonthGrid;
  storage: DailyChallengeStorage;
  locale: UiLocale;
  selectedDateKey: string;
  unplayedOnly: boolean;
  inProgress: ArchiveInProgressInfo;
  renderedDayEntries: Map<string, RenderedDayEntry>;
  onSelectDay: (dateKey: string) => void;
}): {
  cells: HTMLElement[];
  selectedButtonEl: HTMLButtonElement | null;
} {
  const {
    grid,
    storage,
    locale,
    selectedDateKey,
    unplayedOnly,
    inProgress,
    renderedDayEntries,
    onSelectDay,
  } = params;

  const cells: HTMLElement[] = [];
  for (let i = 0; i < grid.leadingBlankSlots; i += 1) {
    cells.push(
      el("div", {
        className: "min-h-11 sm:min-h-12 w-full",
        attrs: { "aria-hidden": "true" },
      }),
    );
  }

  let selectedButtonEl: HTMLButtonElement | null = null;

  for (const day of grid.days) {
    if (!day.inRange) {
      cells.push(
        el("button", {
          className:
            "min-h-11 sm:min-h-12 py-1 w-full rounded-xl bg-white/[0.02] border border-white/[0.04] flex flex-col items-center justify-center text-sm font-medium text-slate-600 opacity-45 cursor-not-allowed",
          attrs: {
            type: "button",
            disabled: true,
            "aria-disabled": "true",
          },
          dataset: {
            calendarDate: day.dateKey,
            archiveStatus: "disabled",
          },
          text: String(day.dayOfMonth),
        }),
      );
      continue;
    }

    const existingResult = getDailyResultForDate(storage, day.dateKey);
    const isCompleted = existingResult !== null;
    const isInProgress = !isCompleted && day.dateKey === inProgress.dateKey;
    const isFrozen = !isCompleted && !isInProgress && storage.frozenDateKeys.includes(day.dateKey);
    const isSelected = day.dateKey === selectedDateKey;
    const isDimmed = unplayedOnly && isCompleted;
    const dateLabel = formatArchiveDateLabel(day.dateKey, locale);
    const statusText = isCompleted
      ? t("modals.daily.dayCompletedStatus", { score: formatNumber(existingResult.score) })
      : isInProgress
        ? t("modals.daily.dayInProgressStatus", {
            round: String(inProgress.round),
            total: String(inProgress.roundsCount),
            score: formatNumber(inProgress.score),
          })
        : isFrozen
          ? t("modals.daily.dayFrozenStatus")
          : day.isToday
            ? t("modals.daily.notPlayed")
            : t("modals.daily.missed");

    const dayNumberEl = el("span", {
      className: getDayNumberClass(
        isCompleted,
        isInProgress,
        isFrozen,
        day.isToday,
        isSelected,
        isDimmed,
        unplayedOnly,
      ),
      text: String(day.dayOfMonth),
    });
    const content: DomChild[] = [dayNumberEl];

    if (isCompleted && day.isToday) {
      content.push(
        " ",
        el(
          "span",
          {
            className:
              "inline-flex flex-wrap items-center justify-center gap-0.5 max-w-full leading-none mt-0.5",
          },
          icon(Check, "w-2.5 h-2.5 sm:w-3 sm:h-3 text-emerald-400 shrink-0"),
          el("span", {
            className: "text-[0.625rem] font-bold namesis-muted-tile-today-label leading-none",
            text: t("modals.daily.today"),
          }),
        ),
      );
    } else if (isCompleted) {
      content.push(icon(Check, "w-3 h-3 text-emerald-400 shrink-0"));
    } else if (isInProgress) {
      content.push(
        " ",
        el(
          "span",
          {
            className:
              "inline-flex items-center justify-center gap-0.5 max-w-full text-[0.4375rem] sm:text-[0.5rem] font-bold text-amber-300 leading-none tracking-tighter",
          },
          icon(Clock, "w-2 h-2 shrink-0"),
          el("span", {
            className: "truncate",
            text: t("modals.daily.inProgress"),
          }),
        ),
      );
    } else if (isFrozen) {
      content.push(icon(Shield, "w-3 h-3 text-sky-200 shrink-0"));
    } else if (day.isToday) {
      content.push(
        " ",
        el("span", {
          className: "text-[0.625rem] font-bold text-amber-400 leading-none mt-0.5",
          text: t("modals.daily.today"),
        }),
      );
    }

    const visibleDayLabel = isInProgress
      ? `${day.dayOfMonth} ${t("modals.daily.inProgress")}`
      : day.isToday
        ? `${day.dayOfMonth} ${t("modals.daily.today")}`
        : String(day.dayOfMonth);
    const daySummary = t("modals.daily.daySelectedSr", {
      puzzleNumber: String(day.puzzleNumber ?? 1),
      dateLabel,
      status: statusText,
    });

    const dayBtn = el(
      "button",
      {
        className: getDayButtonClass(
          isCompleted,
          isInProgress,
          isFrozen,
          day.isToday,
          isSelected,
          isDimmed,
          unplayedOnly,
        ),
        attrs: {
          type: "button",
          "aria-current": day.isToday ? "date" : undefined,
          "aria-pressed": isSelected ? "true" : "false",
          "aria-label": `${visibleDayLabel} — ${daySummary}`,
          tabindex: isSelected ? "0" : "-1",
        },
        dataset: {
          dateKey: day.dateKey,
          calendarDate: day.dateKey,
          puzzleNumber: String(day.puzzleNumber ?? 1),
          archiveStatus: isCompleted
            ? "completed"
            : isInProgress
              ? "in_progress"
              : isFrozen
                ? "frozen"
                : "unplayed",
          archiveFrozen: isFrozen ? "true" : "false",
          archiveDimmed: isDimmed ? "true" : "false",
        },
        on: {
          click: () => onSelectDay(day.dateKey),
        },
      },
      ...content,
    );

    renderedDayEntries.set(day.dateKey, {
      button: dayBtn,
      dayNumberEl,
      isCompleted,
      isInProgress,
      isFrozen,
      isToday: day.isToday,
    });

    if (isSelected) {
      selectedButtonEl = dayBtn;
    }
    cells.push(dayBtn);
  }

  return { cells, selectedButtonEl };
}
