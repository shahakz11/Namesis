/**
 * Navigation bar, filter bar, month-empty banner, and weekday header controls
 * for the Daily Hub Archive tab.
 */

import { Check, ChevronLeft, ChevronRight, Filter, Play } from "lucide";
import { parseArchiveMonthKey } from "@/engine/dailyArchive";
import { t } from "@/i18n";
import type { UiLocale } from "@/types";
import { el, icon } from "../../dom";
import { ARCHIVE_WEEKDAY_KEYS, formatArchiveMonthLabel } from "./formatting";

export function getUnplayedToggleClass(pressed: boolean): string {
  return pressed
    ? "min-h-[44px] px-2.5 sm:px-3 py-1.5 rounded-xl bg-amber-400/20 hover:bg-amber-400/30 border border-amber-400/60 text-amber-200 text-[11px] sm:text-xs font-bold inline-flex items-center justify-center gap-1 sm:gap-1.5 transition-colors whitespace-nowrap"
    : "min-h-[44px] px-2.5 sm:px-3 py-1.5 rounded-xl bg-white/[0.05] hover:bg-white/[0.1] border border-white/10 text-slate-200 hover:text-white text-[11px] sm:text-xs font-bold inline-flex items-center justify-center gap-1 sm:gap-1.5 transition-colors whitespace-nowrap";
}

export function createArchiveControls(params: {
  availableMonthKeys: readonly string[];
  locale: UiLocale;
  inProgressDateKey: string | null;
  nextUnplayedDateKey: string | null;
  isAllCaughtUp: boolean;
  onPlayNextUnplayed: () => void;
  onJumpToNearestUnplayedMonth: () => void;
}) {
  const {
    availableMonthKeys,
    locale,
    inProgressDateKey,
    nextUnplayedDateKey,
    isAllCaughtUp,
    onPlayNextUnplayed,
    onJumpToNearestUnplayedMonth,
  } = params;

  const unplayedToggleBtn = el(
    "button",
    {
      id: "daily-archive-unplayed-toggle",
      className: getUnplayedToggleClass(false),
      attrs: {
        type: "button",
        "aria-pressed": "false",
      },
    },
    icon(Filter, "w-3.5 h-3.5 shrink-0"),
    el("span", { text: t("modals.daily.unplayedOnlyFilter") }),
  );

  const playNextUnplayedBtn = el(
    "button",
    {
      id: "daily-archive-play-next",
      className: inProgressDateKey
        ? "min-h-[44px] px-2.5 sm:px-3.5 py-1.5 rounded-xl bg-white/[0.05] hover:bg-amber-400/15 border border-amber-400/45 text-amber-200 font-bold text-[11px] sm:text-xs inline-flex items-center justify-center gap-1 sm:gap-1.5 transition-colors whitespace-nowrap"
        : "min-h-[44px] px-2.5 sm:px-3.5 py-1.5 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-bold text-[11px] sm:text-xs inline-flex items-center justify-center gap-1 sm:gap-1.5 transition-colors shadow-sm whitespace-nowrap",
      attrs: {
        type: "button",
        hidden: isAllCaughtUp,
      },
      dataset: nextUnplayedDateKey ? { nextUnplayedDateKey } : {},
      on: {
        click: onPlayNextUnplayed,
      },
    },
    icon(Play, "w-3.5 h-3.5 fill-current shrink-0"),
    el("span", { text: t("modals.daily.playNextUnplayed") }),
  );

  const allCaughtUpStatusEl = el(
    "div",
    {
      id: "daily-archive-all-caught-up",
      className:
        "inline-flex items-center gap-1.5 rounded-xl bg-emerald-500/15 border border-emerald-400/35 px-3 py-2 text-xs font-bold text-emerald-200",
      attrs: {
        hidden: !isAllCaughtUp,
      },
    },
    icon(Check, "w-3.5 h-3.5 text-emerald-400 shrink-0"),
    el("span", { text: t("modals.daily.allCaughtUp") }),
  );

  const monthEmptyJumpBtn = el("button", {
    id: "daily-archive-jump-unplayed-month",
    className:
      "min-h-[44px] px-3 py-1.5 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-bold text-xs inline-flex items-center gap-1.5 transition-colors shadow-sm whitespace-nowrap shrink-0",
    attrs: { type: "button" },
    on: {
      click: onJumpToNearestUnplayedMonth,
    },
  });

  const monthEmptyBannerEl = el(
    "div",
    {
      id: "daily-archive-month-empty-banner",
      className:
        "rounded-xl bg-slate-900/80 border border-amber-400/30 px-3 py-2 flex items-center justify-between gap-2 flex-wrap",
      attrs: {
        hidden: true,
      },
    },
    el("span", {
      className: "text-xs font-medium text-slate-200",
      text: t("modals.daily.noUnplayedInMonth"),
    }),
    monthEmptyJumpBtn,
  );

  const prevMonthBtn = el(
    "button",
    {
      id: "daily-archive-prev-month",
      className:
        "min-w-[44px] min-h-[44px] rounded-xl bg-white/[0.05] hover:bg-white/[0.1] border border-white/10 flex items-center justify-center text-slate-200 hover:text-white disabled:opacity-35 disabled:cursor-not-allowed disabled:hover:bg-white/[0.05] transition-colors shrink-0",
      attrs: {
        type: "button",
        "aria-label": t("modals.daily.prevMonthAria"),
      },
    },
    icon(ChevronLeft, "w-4 h-4 rtl:rotate-180"),
  );

  const nextMonthBtn = el(
    "button",
    {
      id: "daily-archive-next-month",
      className:
        "min-w-[44px] min-h-[44px] rounded-xl bg-white/[0.05] hover:bg-white/[0.1] border border-white/10 flex items-center justify-center text-slate-200 hover:text-white disabled:opacity-35 disabled:cursor-not-allowed disabled:hover:bg-white/[0.05] transition-colors shrink-0",
      attrs: {
        type: "button",
        "aria-label": t("modals.daily.nextMonthAria"),
      },
    },
    icon(ChevronRight, "w-4 h-4 rtl:rotate-180"),
  );

  const monthSelect = el(
    "select",
    {
      id: "daily-archive-month-select",
      className:
        "min-h-[44px] min-w-0 flex-1 max-w-[11.5rem] rounded-xl bg-white/[0.05] hover:bg-white/[0.09] border border-white/10 px-1.5 sm:px-3 py-1.5 text-[11px] sm:text-sm font-bold text-white cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400",
      attrs: {
        "aria-label": t("modals.daily.monthSelectAria"),
      },
    },
    ...availableMonthKeys.map((monthKey) => {
      const parsed = parseArchiveMonthKey(monthKey);
      const label = parsed ? formatArchiveMonthLabel(parsed.year, parsed.month, locale) : monthKey;
      return el("option", {
        className: "bg-[#110f28] text-white",
        attrs: { value: monthKey },
        text: label,
      });
    }),
  );

  const jumpTodayBtn = el("button", {
    id: "daily-archive-jump-today",
    className:
      "min-h-[44px] px-2.5 sm:px-3 py-1.5 rounded-xl bg-amber-400/15 hover:bg-amber-400/25 border border-amber-400/35 text-amber-200 text-[11px] sm:text-xs font-bold transition-colors whitespace-nowrap",
    attrs: { type: "button" },
    text: t("modals.daily.jumpToToday"),
  });

  const monthCounterBadge = el("span", {
    id: "daily-archive-month-counter",
    className:
      "px-1.5 sm:px-2.5 py-0.5 sm:py-1 rounded-full bg-amber-400/15 border border-amber-400/30 text-amber-300 text-[10px] sm:text-xs font-bold tracking-tight tabular-nums whitespace-nowrap shrink-0",
  });

  const weekdayHeaderRow = el(
    "div",
    {
      id: "daily-archive-weekdays",
      className:
        "daily-archive-weekday-header grid grid-cols-7 gap-1 sm:gap-1.5 text-center py-1.5",
      attrs: { "aria-hidden": "true" },
    },
    ...ARCHIVE_WEEKDAY_KEYS.map((key) =>
      el("span", {
        className: "text-[11px] font-semibold uppercase tracking-wider text-slate-400",
        text: t(key),
      }),
    ),
  );

  const navBar = el(
    "div",
    {
      id: "daily-archive-nav-bar",
      className: "shrink-0 flex items-center justify-between gap-1 sm:gap-2 flex-wrap pt-2 sm:pt-3",
    },
    el(
      "div",
      { className: "flex items-center gap-1 sm:gap-1.5 min-w-0 flex-1" },
      prevMonthBtn,
      monthSelect,
      nextMonthBtn,
    ),
    el(
      "div",
      { className: "flex items-center gap-1.5 sm:gap-2 ms-auto shrink-0" },
      jumpTodayBtn,
      monthCounterBadge,
    ),
  );

  const filterBar = el(
    "div",
    {
      id: "daily-archive-filter-bar",
      className:
        "shrink-0 flex items-center justify-between gap-1.5 sm:gap-2 flex-wrap pt-1.5 sm:pt-2 pb-1",
    },
    unplayedToggleBtn,
    el(
      "div",
      { className: "daily-archive-filter-cta flex items-center gap-1.5 sm:gap-2 ms-auto" },
      playNextUnplayedBtn,
      allCaughtUpStatusEl,
    ),
  );

  return {
    unplayedToggleBtn,
    monthEmptyJumpBtn,
    monthEmptyBannerEl,
    prevMonthBtn,
    nextMonthBtn,
    monthSelect,
    jumpTodayBtn,
    monthCounterBadge,
    weekdayHeaderRow,
    navBar,
    filterBar,
  };
}
