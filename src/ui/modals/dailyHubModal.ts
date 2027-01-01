/**
 * Tabbed Daily Hub modal featuring Career Statistics and a full monthly
 * calendar Archive back to `DAILY_LAUNCH_DATE_KEY`.
 */

import {
  ArrowLeftRight,
  Calendar,
  ChartColumn,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  Eye,
  Filter,
  Play,
  RotateCcw,
} from "lucide";
import { CANONICAL_ORIGIN } from "@/config/site";
import { getCountryMeta } from "@/data/countryMeta";
import {
  buildDailyArchiveMonthGrid,
  findNearestMonthWithUnplayedDaily,
  findNextUnplayedDailyDateKey,
  getDailyArchiveMonthBounds,
  getDailyArchiveMonthKeys,
  getMonthKeyFromDateKey,
  parseArchiveMonthKey,
} from "@/engine/dailyArchive";
import { DAILY_LAUNCH_DATE_KEY, getDailyPuzzleNumber } from "@/engine/dailyDate";
import type { DailyRoundOutcome } from "@/engine/dailyRarity";
import { getLocale, getLocaleDir, type TranslationKey, t } from "@/i18n";
import { computeDailyCareerStats } from "@/network/dailyStats";
import {
  clearDailyCheckpoint,
  loadDailyCheckpoint,
  type SavedSoloDailyCheckpoint,
} from "@/network/storage/checkpoints";
import {
  type DailyChallengeStorage,
  getDailyResultForDate,
  loadDailyChallengeState,
} from "@/network/storage/dailyHistory";
import { type CountryCode, DEFAULT_COUNTRY_CODE, type UiLocale } from "@/types";
import { formatDailyCareerShareSummary, normalizeShareUrl } from "@/ui/share/shareSummary";
import { announcePolite } from "../announcer";
import { createDailyRarityGrid } from "../components/dailyRarityGrid";
import {
  appendChildren,
  type DomChild,
  decorativeSeparator,
  el,
  formatNumber,
  icon,
  renderCountryLabel,
  setDisabledPreservingFocus,
} from "../dom";
import type { ModalHandle } from "../exitConfirmDialog";
import { createShareActionRow, type ShareActionRowHandle } from "../shareIntents";
import { openDailyOverwriteConfirmModal } from "./dailyOverwriteConfirm";
import type { DailyHubTab } from "./dailySummaryModal";
import { createAccessibleDialog } from "./dialog";
import { openStatsBackupModal } from "./statsBackupModal";

interface DailyHubModalOptions {
  country?: CountryCode;
  todayDateKey: string;
  storage: DailyChallengeStorage;
  initialTab?: DailyHubTab;
  onTabChange?: (tab: DailyHubTab) => void;
  onPlayDate: (dateKey: string) => void;
  onViewResult: (dateKey: string) => void;
  onOpenBackup?: () => void;
  onNotify?: (message: string) => void;
  onClose?: () => void;
}

export const DAILY_RARITY_ROWS: ReadonlyArray<{
  key: DailyRoundOutcome;
  labelKey: TranslationKey;
  labelClass: string;
  barClass: string;
}> = [
  {
    key: "legendary",
    labelKey: "modals.daily.tierLegendary",
    labelClass: "text-violet-300",
    barClass: "bg-gradient-to-l from-violet-400 to-purple-500",
  },
  {
    key: "very_rare",
    labelKey: "modals.daily.tierVeryRare",
    labelClass: "text-amber-300",
    barClass: "bg-gradient-to-l from-amber-400 to-yellow-500",
  },
  {
    key: "rare",
    labelKey: "modals.daily.tierRare",
    labelClass: "text-emerald-300",
    barClass: "bg-gradient-to-l from-emerald-400 to-teal-500",
  },
  {
    key: "familiar",
    labelKey: "modals.daily.tierFamiliar",
    labelClass: "text-sky-300",
    barClass: "bg-gradient-to-l from-sky-400 to-blue-500",
  },
  {
    key: "mainstream",
    labelKey: "modals.daily.tierCommon",
    labelClass: "text-slate-300",
    barClass: "bg-slate-400",
  },
  {
    key: "miss",
    labelKey: "modals.daily.tierMiss",
    labelClass: "text-rose-300",
    barClass: "bg-rose-400/90",
  },
];

const ARCHIVE_WEEKDAY_KEYS: readonly TranslationKey[] = [
  "modals.daily.weekdaySun",
  "modals.daily.weekdayMon",
  "modals.daily.weekdayTue",
  "modals.daily.weekdayWed",
  "modals.daily.weekdayThu",
  "modals.daily.weekdayFri",
  "modals.daily.weekdaySat",
];

// --- Archive Date Formatting Helpers ---

type ArchiveDateFormatKind = "month" | "date";

const archiveDateFormatters = new Map<string, Intl.DateTimeFormat>();

function getArchiveDateFormatter(
  locale: UiLocale,
  kind: ArchiveDateFormatKind,
): Intl.DateTimeFormat {
  const intlLocale = locale === "he" ? "he-IL" : "en-US";
  const cacheKey = `${intlLocale}:${kind}`;
  let formatter = archiveDateFormatters.get(cacheKey);
  if (!formatter) {
    formatter =
      kind === "month"
        ? new Intl.DateTimeFormat(intlLocale, {
            month: "long",
            year: "numeric",
            timeZone: "UTC",
          })
        : new Intl.DateTimeFormat(intlLocale, {
            month: "short",
            day: "numeric",
            year: "numeric",
            timeZone: "UTC",
          });
    archiveDateFormatters.set(cacheKey, formatter);
  }
  return formatter;
}

export function resetArchiveDateFormatterCacheForTests(): void {
  archiveDateFormatters.clear();
}

function formatArchiveMonthLabel(year: number, month: number, locale: UiLocale): string {
  return getArchiveDateFormatter(locale, "month").format(new Date(Date.UTC(year, month - 1, 1)));
}

function formatArchiveDateLabel(dateKey: string, locale: UiLocale): string {
  const parts = dateKey.split("-");
  if (parts.length !== 3) return dateKey;
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return dateKey;
  }
  return getArchiveDateFormatter(locale, "date").format(new Date(Date.UTC(year, month - 1, day)));
}

function shiftDateKeyByDays(dateKey: string, deltaDays: number): string {
  const parts = dateKey.split("-");
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  const dt = new Date(Date.UTC(year, month - 1, day + deltaDays));
  const y = String(dt.getUTCFullYear()).padStart(4, "0");
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function setFooterHint(target: HTMLElement, text: string): void {
  const parts = text.split(" • ");
  if (parts.length <= 1) {
    target.textContent = text;
    return;
  }
  const children: DomChild[] = [];
  parts.forEach((part, idx) => {
    if (idx > 0) {
      children.push(" ", decorativeSeparator(""), " ");
    }
    children.push(part);
  });
  target.replaceChildren();
  appendChildren(target, children);
}

// --- Stats Tab Rendering ---

type DailyCareerStats = ReturnType<typeof computeDailyCareerStats>;

function createStatCard(
  value: string,
  label: string,
  id: string,
  valueClass = "text-white",
): HTMLElement {
  return el(
    "div",
    {
      id,
      className:
        "rounded-2xl bg-white/[0.04] border border-white/10 p-3 flex flex-col items-center justify-center text-center",
    },
    el("span", {
      className: `text-2xl font-extrabold tabular-nums leading-none mb-1 ${valueClass}`,
      text: value,
    }),
    el("span", {
      className: "text-[11px] font-medium text-slate-300",
      text: label,
    }),
  );
}

function renderDailyHubStatsPanel(params: {
  stats: DailyCareerStats;
  country: CountryCode;
  onOpenArchive: () => void;
  onOpenBackup: () => void;
  onNotify: (message: string) => void;
}): {
  statsPanel: HTMLElement;
  shareRow: ShareActionRowHandle | null;
} {
  const { stats, country, onOpenArchive, onOpenBackup, onNotify } = params;

  const backupTriggerBtn = el(
    "button",
    {
      id: "btn-daily-hub-backup",
      className:
        stats.played === 0
          ? "min-h-[44px] px-4 py-2 rounded-xl bg-white/[0.06] hover:bg-white/[0.12] border border-white/15 text-slate-100 font-bold text-xs inline-flex items-center justify-center gap-2 transition"
          : "w-full min-h-[44px] px-4 py-2.5 rounded-xl bg-white/[0.06] hover:bg-white/[0.12] border border-white/15 text-slate-100 font-bold text-xs sm:text-sm inline-flex items-center justify-center gap-2 transition",
      attrs: { type: "button" },
      on: { click: onOpenBackup },
    },
    icon(ArrowLeftRight, "w-4 h-4 text-amber-400 shrink-0"),
    el("span", { text: t("modals.daily.backupTransferBtn") }),
  );

  let statsPanelContent: HTMLElement;
  let shareRow: ShareActionRowHandle | null = null;

  if (stats.played === 0) {
    const emptyArchiveCtaBtn = el(
      "button",
      {
        id: "btn-daily-hub-empty-archive",
        className:
          "min-h-[44px] px-4 py-2 rounded-xl bg-amber-400/15 hover:bg-amber-400/25 border border-amber-400/40 text-amber-200 font-bold text-xs transition",
        attrs: { type: "button" },
        on: { click: onOpenArchive },
      },
      el("span", { text: t("modals.daily.openArchiveBtn") }),
    );

    statsPanelContent = el(
      "div",
      {
        id: "daily-hub-stats-empty",
        className:
          "rounded-2xl bg-slate-900/65 border border-white/10 p-5 text-center flex flex-col items-center gap-3",
      },
      el(
        "div",
        {
          className:
            "w-12 h-12 rounded-2xl bg-amber-500/15 border border-amber-400/35 text-amber-300 flex items-center justify-center",
          attrs: { "aria-hidden": "true" },
        },
        icon(ChartColumn, "w-6 h-6"),
      ),
      el("p", {
        className: "text-sm font-bold text-white",
        text: t("modals.daily.emptyTitle"),
      }),
      el("p", {
        className: "text-xs text-slate-300 leading-relaxed max-w-xs",
        text: t("modals.daily.emptyDesc"),
      }),
      el(
        "div",
        { className: "flex flex-wrap items-center justify-center gap-2 pt-1" },
        emptyArchiveCtaBtn,
        backupTriggerBtn,
      ),
    );
  } else {
    const maxTierCount = Math.max(
      1,
      ...DAILY_RARITY_ROWS.map((row) => stats.rarityCounts[row.key]),
    );

    const rarityRows = DAILY_RARITY_ROWS.map((row) => {
      const count = stats.rarityCounts[row.key];
      const pct = count > 0 ? Math.max(6, Math.round((count / maxTierCount) * 100)) : 0;
      const fillBar = el("div", {
        className: `h-full rounded-full ${row.barClass}`,
      });
      fillBar.style.width = `${pct}%`;

      return el(
        "div",
        {
          className: "flex items-center gap-2.5 text-xs",
          dataset: { rarityTier: row.key, rarityCount: String(count) },
        },
        el("span", {
          className: `w-16 text-start font-semibold shrink-0 ${row.labelClass}`,
          text: t(row.labelKey),
        }),
        el(
          "div",
          {
            className: "flex-1 h-2.5 rounded-full bg-slate-800/90 overflow-hidden",
            attrs: { "aria-hidden": "true" },
          },
          fillBar,
        ),
        el("span", {
          className: "w-7 text-end font-bold text-slate-200 tabular-nums shrink-0",
          text: formatNumber(count),
        }),
      );
    });

    shareRow = createShareActionRow({
      getPayload: () => {
        const currentLocale = getLocale();
        const normalizedUrl = normalizeShareUrl(CANONICAL_ORIGIN, {
          country,
          locale: currentLocale,
        });
        const summary = formatDailyCareerShareSummary(stats, country, currentLocale);
        return {
          title: t("modals.daily.shareCareerTitle"),
          text: summary,
          url: normalizedUrl,
          fallbackText: summary,
        };
      },
      onCopied: () => onNotify(t("modals.daily.shareCareerCopied")),
      onPopupBlockedCopied: (message) => onNotify(message),
      onFailed: () => onNotify(t("modals.daily.shareCareerFailed")),
      compact: true,
      columns: 2,
      ariaLabel: t("modals.daily.shareCareerAria"),
      ids: {
        container: "daily-hub-share-row",
        whatsapp: "btn-daily-hub-share-whatsapp",
        telegram: "btn-daily-hub-share-telegram",
        x: "btn-daily-hub-share-x",
        primary: "btn-daily-hub-share",
      },
    });

    statsPanelContent = el(
      "div",
      { id: "daily-hub-stats-content", className: "flex flex-col gap-3.5" },
      el(
        "div",
        { className: "grid grid-cols-2 gap-2.5", dataset: { purpose: "stat-grid" } },
        createStatCard(
          formatNumber(stats.played),
          t("modals.daily.statPlayed"),
          "daily-stat-played",
        ),
        createStatCard(
          `${stats.winRate}%`,
          t("modals.daily.statWins"),
          "daily-stat-winrate",
          "text-amber-400",
        ),
        createStatCard(
          formatNumber(stats.currentStreak),
          t("modals.daily.statCurrentStreak"),
          "daily-stat-current-streak",
        ),
        createStatCard(
          formatNumber(stats.bestStreak),
          t("modals.daily.statBestStreak"),
          "daily-stat-best-streak",
        ),
      ),
      el(
        "div",
        { className: "grid grid-cols-2 gap-2.5" },
        el(
          "div",
          {
            id: "daily-stat-avg-score",
            className:
              "rounded-xl bg-slate-900/65 border border-white/10 px-3 py-2 flex items-center justify-between gap-2 text-xs",
          },
          el("span", { className: "text-slate-300 font-medium", text: t("modals.daily.avgScore") }),
          el("span", {
            className: "font-extrabold text-white tabular-nums",
            text: formatNumber(stats.averageScore),
          }),
        ),
        el(
          "div",
          {
            id: "daily-stat-best-score",
            className:
              "rounded-xl bg-slate-900/65 border border-white/10 px-3 py-2 flex items-center justify-between gap-2 text-xs",
          },
          el("span", {
            className: "text-slate-300 font-medium",
            text: t("modals.daily.bestScore"),
          }),
          el("span", {
            className: "font-extrabold text-amber-300 tabular-nums",
            text: formatNumber(stats.bestScore),
          }),
        ),
      ),
      el(
        "div",
        { className: "flex flex-col gap-2", dataset: { purpose: "rarity-distribution" } },
        el("h3", {
          className: "text-xs font-bold text-slate-300 tracking-wide",
          text: t("modals.daily.rarityDistTitle"),
        }),
        el("div", { className: "flex flex-col gap-2" }, ...rarityRows),
      ),
      el(
        "div",
        { className: "flex flex-col gap-2", dataset: { purpose: "career-share" } },
        el("h3", {
          className: "text-xs font-bold text-slate-300 tracking-wide",
          text: t("modals.daily.shareCareerTitle"),
        }),
        shareRow.element,
      ),
      backupTriggerBtn,
    );
  }

  const statsPanel = el(
    "div",
    {
      id: "daily-hub-panel-stats",
      attrs: {
        role: "tabpanel",
        "aria-labelledby": "daily-hub-tab-stats",
      },
    },
    statsPanelContent,
  );

  return { statsPanel, shareRow };
}

// --- Archive Calendar Rendering ---

interface RenderedDayEntry {
  button: HTMLButtonElement;
  dayNumberEl: HTMLSpanElement;
  isCompleted: boolean;
  isInProgress: boolean;
  isToday: boolean;
}

function renderDailyHubArchivePanel(params: {
  container: HTMLElement;
  country: CountryCode;
  todayDateKey: string;
  storage: DailyChallengeStorage;
  locale: UiLocale;
  onPlayDate: (dateKey: string) => void;
  onViewResult: (dateKey: string) => void;
  closeDialog: () => void;
}): {
  archivePanel: HTMLElement;
  archiveNavBar: HTMLElement | null;
  archiveFilterBar: HTMLElement | null;
  selectedDayBar: HTMLElement | null;
} {
  const {
    container,
    country,
    todayDateKey,
    storage,
    locale,
    onPlayDate,
    onViewResult,
    closeDialog,
  } = params;
  const rawDailyCheckpoint = loadDailyCheckpoint(country);
  const activeDailyCheckpoint: SavedSoloDailyCheckpoint | null =
    rawDailyCheckpoint?.dailyChallenge &&
    getDailyResultForDate(storage, rawDailyCheckpoint.dailyChallenge.dateKey) === null
      ? rawDailyCheckpoint
      : null;
  const inProgressDateKey = activeDailyCheckpoint?.dailyChallenge?.dateKey ?? null;
  const inProgressRound = activeDailyCheckpoint ? Math.max(1, activeDailyCheckpoint.room.round) : 0;
  const inProgressRoundsCount = activeDailyCheckpoint?.room.settings.roundsCount ?? 5;
  const inProgressScore = activeDailyCheckpoint
    ? (activeDailyCheckpoint.room.players[activeDailyCheckpoint.localPlayerId]?.score ?? 0)
    : 0;
  const inProgressPuzzleNumber = activeDailyCheckpoint?.dailyChallenge?.puzzleNumber ?? 0;

  const monthBounds = getDailyArchiveMonthBounds(todayDateKey);
  const availableMonthKeys = getDailyArchiveMonthKeys(todayDateKey);
  const todayMonthKey = getMonthKeyFromDateKey(todayDateKey);

  let archivePanelChildren: DomChild[];
  let selectedDayBar: HTMLElement | null = null;
  let archiveNavBar: HTMLElement | null = null;
  let archiveFilterBar: HTMLElement | null = null;

  if (!monthBounds || !todayMonthKey || availableMonthKeys.length === 0) {
    archivePanelChildren = [
      el("p", {
        className: "text-xs text-slate-400 text-center py-6",
        text: t("modals.daily.noArchiveAvailable"),
      }),
    ];
  } else {
    let displayedMonthKey = todayMonthKey;
    let selectedDateKey = todayDateKey;
    let unplayedOnly = false;
    let nearestUnplayedMonth: { monthKey: string; dateKey: string } | null = null;
    const nextUnplayedDateKey = findNextUnplayedDailyDateKey(todayDateKey, storage.history);
    const isAllCaughtUp = nextUnplayedDateKey === null;

    const getUnplayedToggleClass = (pressed: boolean): string =>
      pressed
        ? "min-h-[44px] px-2.5 sm:px-3 py-1.5 rounded-xl bg-amber-400/20 hover:bg-amber-400/30 border border-amber-400/60 text-amber-200 text-[11px] sm:text-xs font-bold inline-flex items-center justify-center gap-1 sm:gap-1.5 transition-colors whitespace-nowrap"
        : "min-h-[44px] px-2.5 sm:px-3 py-1.5 rounded-xl bg-white/[0.05] hover:bg-white/[0.1] border border-white/10 text-slate-200 hover:text-white text-[11px] sm:text-xs font-bold inline-flex items-center justify-center gap-1 sm:gap-1.5 transition-colors whitespace-nowrap";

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

    const launchDateWithGuard = (targetDateKey: string): void => {
      if (activeDailyCheckpoint && inProgressDateKey && targetDateKey !== inProgressDateKey) {
        openDailyOverwriteConfirmModal(container, {
          savedPuzzleNumber: inProgressPuzzleNumber,
          savedRound: inProgressRound,
          savedRoundsCount: inProgressRoundsCount,
          targetPuzzleNumber: getDailyPuzzleNumber(targetDateKey),
          onResumeSaved: () => {
            closeDialog();
            onPlayDate(inProgressDateKey);
          },
          onConfirmReplace: () => {
            clearDailyCheckpoint(country);
            closeDialog();
            onPlayDate(targetDateKey);
          },
        });
        return;
      }
      closeDialog();
      onPlayDate(targetDateKey);
    };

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
          click: () => {
            if (!nextUnplayedDateKey) return;
            launchDateWithGuard(nextUnplayedDateKey);
          },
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
        click: () => {
          if (!nearestUnplayedMonth) return;
          displayedMonthKey = nearestUnplayedMonth.monthKey;
          selectedDateKey = nearestUnplayedMonth.dateKey;
          renderMonth({ announceMonth: true, focusSelected: true });
        },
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
        const label = parsed
          ? formatArchiveMonthLabel(parsed.year, parsed.month, locale)
          : monthKey;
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

    const calendarGridEl = el("div", {
      id: "daily-hub-archive-grid",
      className: "grid grid-cols-7 gap-1 sm:gap-1.5",
      attrs: { role: "group" },
    });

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

    selectedDayBar = el(
      "div",
      {
        id: "daily-archive-selected-bar",
        className:
          "bg-slate-900/80 border border-white/10 rounded-xl px-3.5 py-2.5 flex items-center justify-between gap-3",
        dataset: { purpose: "selected-day-detail" },
      },
      el(
        "div",
        { className: "flex flex-col gap-0.5 min-w-0" },
        selectedTitleEl,
        selectedSubtitleEl,
      ),
      selectedActionBtn,
    );

    const renderSelectedDayBar = (): void => {
      const result = getDailyResultForDate(storage, selectedDateKey);
      const isInProgress = !result && selectedDateKey === inProgressDateKey;
      const puzzleNumber = getDailyPuzzleNumber(selectedDateKey);
      const isToday = selectedDateKey === todayDateKey;
      const formattedDate = formatArchiveDateLabel(selectedDateKey, locale);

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
                round: inProgressRound,
                total: inProgressRoundsCount,
              }),
            }),
            decorativeSeparator(""),
            el("span", {
              text: t("count.points", { score: formatNumber(inProgressScore) }),
            }),
          ),
        );
        selectedActionBtn.className =
          "min-h-[44px] bg-emerald-400 hover:bg-emerald-300 text-slate-950 font-extrabold text-xs sm:text-sm px-4 py-2 rounded-xl inline-flex items-center gap-1.5 shadow-[0_0_20px_rgba(52,211,153,0.28)] transition-colors shrink-0 whitespace-nowrap";
        selectedActionBtn.replaceChildren(
          icon(RotateCcw, "w-4 h-4 shrink-0"),
          el("span", { text: t("modals.daily.resume") }),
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
      const result = getDailyResultForDate(storage, selectedDateKey);
      if (result) {
        closeDialog();
        onViewResult(selectedDateKey);
      } else {
        launchDateWithGuard(selectedDateKey);
      }
    });

    const getDayButtonClass = (
      isCompleted: boolean,
      isInProgress: boolean,
      isToday: boolean,
      isSelected: boolean,
      isDimmed: boolean,
    ): string => {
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
    };

    const getDayNumberClass = (
      isCompleted: boolean,
      isInProgress: boolean,
      isToday: boolean,
      isSelected: boolean,
      isDimmed: boolean,
    ): string => {
      if (isDimmed) {
        return "text-sm font-bold namesis-muted-tile-number leading-none tabular-nums";
      }
      if (isInProgress) {
        return "text-xs sm:text-sm font-extrabold text-white leading-none tabular-nums";
      }
      return isCompleted || isSelected || isToday || unplayedOnly
        ? "text-sm font-bold text-white leading-none tabular-nums"
        : "text-sm font-medium text-slate-200 leading-none tabular-nums";
    };

    const renderedDayEntries = new Map<string, RenderedDayEntry>();

    const applyDaySelectionState = (entry: RenderedDayEntry, isSelected: boolean): void => {
      const isDimmed = unplayedOnly && entry.isCompleted;
      entry.button.setAttribute("aria-pressed", isSelected ? "true" : "false");
      entry.button.setAttribute("tabindex", isSelected ? "0" : "-1");
      entry.button.dataset["archiveDimmed"] = isDimmed ? "true" : "false";
      entry.button.className = getDayButtonClass(
        entry.isCompleted,
        entry.isInProgress,
        entry.isToday,
        isSelected,
        isDimmed,
      );
      entry.dayNumberEl.className = getDayNumberClass(
        entry.isCompleted,
        entry.isInProgress,
        entry.isToday,
        isSelected,
        isDimmed,
      );
    };

    const announceSelectedDay = (dateKey: string): void => {
      const result = getDailyResultForDate(storage, dateKey);
      const isInProgress = !result && dateKey === inProgressDateKey;
      const puzzleNumber = getDailyPuzzleNumber(dateKey);
      const dateLabel = formatArchiveDateLabel(dateKey, locale);
      const status = result
        ? t("modals.daily.dayCompletedStatus", { score: formatNumber(result.score) })
        : isInProgress
          ? t("modals.daily.dayInProgressStatus", {
              round: String(inProgressRound),
              total: String(inProgressRoundsCount),
              score: formatNumber(inProgressScore),
            })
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

    const selectDayInCurrentMonth = (
      nextDateKey: string,
      selectOptions: { focusSelected?: boolean } = {},
    ): void => {
      const previousDateKey = selectedDateKey;
      if (previousDateKey === nextDateKey) return;

      const prevEntry = renderedDayEntries.get(previousDateKey);
      const nextEntry = renderedDayEntries.get(nextDateKey);
      selectedDateKey = nextDateKey;

      if (!prevEntry || !nextEntry) {
        renderMonth({ focusSelected: selectOptions.focusSelected });
        announceSelectedDay(nextDateKey);
        return;
      }

      applyDaySelectionState(prevEntry, false);
      applyDaySelectionState(nextEntry, true);
      renderSelectedDayBar();

      if (selectOptions.focusSelected) {
        nextEntry.button.focus();
      }
      announceSelectedDay(nextDateKey);
    };

    const renderMonth = (
      renderOptions: {
        announceMonth?: boolean;
        focusSelected?: boolean;
        statusPrefix?: string;
      } = {},
    ): void => {
      const grid = buildDailyArchiveMonthGrid(displayedMonthKey, todayDateKey);
      if (!grid) return;

      renderedDayEntries.clear();

      displayedMonthKey = grid.monthKey;
      monthSelect.value = grid.monthKey;

      jumpTodayBtn.hidden = grid.monthKey === todayMonthKey;

      const unplayedInMonth = grid.validDateKeys.filter(
        (key) => getDailyResultForDate(storage, key) === null,
      );

      if (!grid.validDateKeys.includes(selectedDateKey)) {
        selectedDateKey =
          unplayedOnly && unplayedInMonth.length > 0
            ? (unplayedInMonth[unplayedInMonth.length - 1] ?? todayDateKey)
            : grid.monthKey === todayMonthKey
              ? todayDateKey
              : (grid.validDateKeys[grid.validDateKeys.length - 1] ?? todayDateKey);
      } else if (
        unplayedOnly &&
        unplayedInMonth.length > 0 &&
        getDailyResultForDate(storage, selectedDateKey) !== null
      ) {
        selectedDateKey = unplayedInMonth[unplayedInMonth.length - 1] ?? selectedDateKey;
      }

      const wasMonthEmptyHidden = monthEmptyBannerEl.hidden;
      if (unplayedOnly && unplayedInMonth.length === 0 && !isAllCaughtUp) {
        nearestUnplayedMonth = findNearestMonthWithUnplayedDaily(
          grid.monthKey,
          todayDateKey,
          storage.history,
        );
        if (nearestUnplayedMonth) {
          const parsedNearest = parseArchiveMonthKey(nearestUnplayedMonth.monthKey);
          const nearestLabel = parsedNearest
            ? formatArchiveMonthLabel(parsedNearest.year, parsedNearest.month, locale)
            : nearestUnplayedMonth.monthKey;
          monthEmptyJumpBtn.textContent = t("modals.daily.jumpToUnplayedMonth", {
            monthLabel: nearestLabel,
          });
          monthEmptyJumpBtn.dataset["targetMonthKey"] = nearestUnplayedMonth.monthKey;
          monthEmptyJumpBtn.dataset["targetDateKey"] = nearestUnplayedMonth.dateKey;
          monthEmptyBannerEl.hidden = false;
        } else {
          monthEmptyBannerEl.hidden = true;
        }
      } else {
        nearestUnplayedMonth = null;
        monthEmptyBannerEl.hidden = true;
      }
      const monthEmptyBecameVisible = wasMonthEmptyHidden && !monthEmptyBannerEl.hidden;

      calendarGridEl.dataset["unplayedFilter"] = unplayedOnly ? "true" : "false";

      const monthLabel = formatArchiveMonthLabel(grid.year, grid.month, locale);
      const monthCompleted = grid.validDateKeys.filter(
        (key) => getDailyResultForDate(storage, key) !== null,
      ).length;
      const monthTotal = grid.validDateKeys.length;

      monthCounterBadge.textContent = t("modals.daily.archiveCompletedCount", {
        completed: formatNumber(monthCompleted),
        total: formatNumber(monthTotal),
      });
      calendarGridEl.setAttribute("aria-label", t("modals.daily.calendarGridAria", { monthLabel }));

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
        const isInProgress = !isCompleted && day.dateKey === inProgressDateKey;
        const isSelected = day.dateKey === selectedDateKey;
        const isDimmed = unplayedOnly && isCompleted;
        const dateLabel = formatArchiveDateLabel(day.dateKey, locale);
        const statusText = isCompleted
          ? t("modals.daily.dayCompletedStatus", { score: formatNumber(existingResult.score) })
          : isInProgress
            ? t("modals.daily.dayInProgressStatus", {
                round: String(inProgressRound),
                total: String(inProgressRoundsCount),
                score: formatNumber(inProgressScore),
              })
            : day.isToday
              ? t("modals.daily.notPlayed")
              : t("modals.daily.missed");

        const dayNumberEl = el("span", {
          className: getDayNumberClass(
            isCompleted,
            isInProgress,
            day.isToday,
            isSelected,
            isDimmed,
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
              day.isToday,
              isSelected,
              isDimmed,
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
              archiveStatus: isCompleted ? "completed" : isInProgress ? "in_progress" : "unplayed",
              archiveDimmed: isDimmed ? "true" : "false",
            },
            on: {
              click: () => {
                selectDayInCurrentMonth(day.dateKey, { focusSelected: true });
              },
            },
          },
          ...content,
        );

        renderedDayEntries.set(day.dateKey, {
          button: dayBtn,
          dayNumberEl,
          isCompleted,
          isInProgress,
          isToday: day.isToday,
        });

        if (isSelected) {
          selectedButtonEl = dayBtn;
        }
        cells.push(dayBtn);
      }

      calendarGridEl.replaceChildren(...cells);
      renderSelectedDayBar();

      // Re-enable any newly available month button first so boundary navigation
      // (including 2-month archives) can transfer focus to the opposite enabled button.
      if (grid.hasPrevMonth) {
        prevMonthBtn.disabled = false;
      }
      if (grid.hasNextMonth) {
        nextMonthBtn.disabled = false;
      }
      setDisabledPreservingFocus(
        prevMonthBtn,
        !grid.hasPrevMonth,
        nextMonthBtn,
        monthSelect,
        selectedButtonEl,
      );
      setDisabledPreservingFocus(
        nextMonthBtn,
        !grid.hasNextMonth,
        prevMonthBtn,
        monthSelect,
        selectedButtonEl,
      );

      const announcements: string[] = [];
      if (renderOptions.statusPrefix) {
        announcements.push(renderOptions.statusPrefix);
      }
      if (renderOptions.announceMonth) {
        announcements.push(
          t("modals.daily.monthChangedSr", {
            monthLabel,
            completed: formatNumber(monthCompleted),
            total: formatNumber(monthTotal),
          }),
        );
      }
      if (monthEmptyBecameVisible) {
        announcements.push(t("modals.daily.noUnplayedInMonth"));
      }
      if (announcements.length > 0) {
        announcePolite(announcements.join(" "));
      }

      if (renderOptions.focusSelected && selectedButtonEl) {
        selectedButtonEl.focus();
      }
    };

    const navigateToMonth = (targetMonthKey: string, focusSelected = false): void => {
      if (targetMonthKey === displayedMonthKey) return;
      displayedMonthKey = targetMonthKey;
      renderMonth({ announceMonth: true, focusSelected });
    };

    prevMonthBtn.addEventListener("click", () => {
      const grid = buildDailyArchiveMonthGrid(displayedMonthKey, todayDateKey);
      if (grid?.prevMonthKey) {
        navigateToMonth(grid.prevMonthKey);
      }
    });

    nextMonthBtn.addEventListener("click", () => {
      const grid = buildDailyArchiveMonthGrid(displayedMonthKey, todayDateKey);
      if (grid?.nextMonthKey) {
        navigateToMonth(grid.nextMonthKey);
      }
    });

    monthSelect.addEventListener("change", () => {
      navigateToMonth(monthSelect.value);
    });

    jumpTodayBtn.addEventListener("click", () => {
      displayedMonthKey = todayMonthKey;
      selectedDateKey = todayDateKey;
      renderMonth({ announceMonth: true, focusSelected: true });
    });

    unplayedToggleBtn.addEventListener("click", () => {
      unplayedOnly = !unplayedOnly;
      unplayedToggleBtn.setAttribute("aria-pressed", unplayedOnly ? "true" : "false");
      unplayedToggleBtn.className = getUnplayedToggleClass(unplayedOnly);
      renderMonth({
        statusPrefix: t(
          unplayedOnly ? "modals.daily.filterEnabledSr" : "modals.daily.filterDisabledSr",
        ),
      });
    });

    const findAdjacentUnplayedDateKey = (startKey: string, step: 1 | -1): string | null => {
      let cursor = shiftDateKeyByDays(startKey, step);
      while (cursor >= DAILY_LAUNCH_DATE_KEY && cursor <= todayDateKey) {
        if (getDailyResultForDate(storage, cursor) === null) {
          return cursor;
        }
        cursor = shiftDateKeyByDays(cursor, step);
      }
      return null;
    };

    calendarGridEl.addEventListener("keydown", (ev) => {
      const target =
        ev.target instanceof HTMLElement
          ? ev.target.closest<HTMLButtonElement>("button[data-date-key]")
          : null;
      if (!target) return;
      const currentKey = target.dataset["dateKey"];
      if (!currentKey) return;

      const grid = buildDailyArchiveMonthGrid(displayedMonthKey, todayDateKey);
      if (!grid) return;

      const isRtl = getLocaleDir() === "rtl";
      let nextKey: string | null = null;

      if (ev.key === "ArrowRight") {
        const delta: 1 | -1 = isRtl ? -1 : 1;
        nextKey = unplayedOnly
          ? findAdjacentUnplayedDateKey(currentKey, delta)
          : shiftDateKeyByDays(currentKey, delta);
      } else if (ev.key === "ArrowLeft") {
        const delta: 1 | -1 = isRtl ? 1 : -1;
        nextKey = unplayedOnly
          ? findAdjacentUnplayedDateKey(currentKey, delta)
          : shiftDateKeyByDays(currentKey, delta);
      } else if (ev.key === "ArrowDown") {
        if (unplayedOnly) {
          let candidate = shiftDateKeyByDays(currentKey, 7);
          if (candidate > todayDateKey) candidate = todayDateKey;
          if (
            candidate >= DAILY_LAUNCH_DATE_KEY &&
            getDailyResultForDate(storage, candidate) === null
          ) {
            nextKey = candidate;
          } else {
            nextKey =
              findAdjacentUnplayedDateKey(candidate, 1) ??
              findAdjacentUnplayedDateKey(currentKey, 1);
          }
        } else {
          nextKey = shiftDateKeyByDays(currentKey, 7);
        }
      } else if (ev.key === "ArrowUp") {
        if (unplayedOnly) {
          let candidate = shiftDateKeyByDays(currentKey, -7);
          if (candidate < DAILY_LAUNCH_DATE_KEY) candidate = DAILY_LAUNCH_DATE_KEY;
          if (candidate <= todayDateKey && getDailyResultForDate(storage, candidate) === null) {
            nextKey = candidate;
          } else {
            nextKey =
              findAdjacentUnplayedDateKey(candidate, -1) ??
              findAdjacentUnplayedDateKey(currentKey, -1);
          }
        } else {
          nextKey = shiftDateKeyByDays(currentKey, -7);
        }
      } else if (ev.key === "Home") {
        if (unplayedOnly) {
          const firstUnplayed = grid.validDateKeys.find(
            (key) => getDailyResultForDate(storage, key) === null,
          );
          nextKey = firstUnplayed ?? currentKey;
        } else {
          nextKey = grid.validDateKeys[0] ?? currentKey;
        }
      } else if (ev.key === "End") {
        if (unplayedOnly) {
          const unplayedKeys = grid.validDateKeys.filter(
            (key) => getDailyResultForDate(storage, key) === null,
          );
          nextKey = unplayedKeys[unplayedKeys.length - 1] ?? currentKey;
        } else {
          nextKey = grid.validDateKeys[grid.validDateKeys.length - 1] ?? currentKey;
        }
      } else if (ev.key === "PageUp") {
        if (grid.prevMonthKey) {
          ev.preventDefault();
          navigateToMonth(grid.prevMonthKey, true);
        }
        return;
      } else if (ev.key === "PageDown") {
        if (grid.nextMonthKey) {
          ev.preventDefault();
          navigateToMonth(grid.nextMonthKey, true);
        }
        return;
      } else {
        return;
      }

      ev.preventDefault();
      if (!nextKey) return;

      // Clamp to valid inclusive archive range [DAILY_LAUNCH_DATE_KEY, todayDateKey]
      if (nextKey < DAILY_LAUNCH_DATE_KEY) {
        nextKey = DAILY_LAUNCH_DATE_KEY;
      } else if (nextKey > todayDateKey) {
        nextKey = todayDateKey;
      }

      if (nextKey === selectedDateKey) return;

      const targetMonth = getMonthKeyFromDateKey(nextKey);
      if (targetMonth && targetMonth !== displayedMonthKey) {
        selectedDateKey = nextKey;
        displayedMonthKey = targetMonth;
        renderMonth({ announceMonth: true, focusSelected: true });
      } else {
        selectDayInCurrentMonth(nextKey, { focusSelected: true });
      }
    });

    renderMonth();

    const navBar = el(
      "div",
      {
        id: "daily-archive-nav-bar",
        className:
          "shrink-0 flex items-center justify-between gap-1 sm:gap-2 flex-wrap pt-2 sm:pt-3",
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

    archiveNavBar = navBar;
    archiveFilterBar = filterBar;

    const streakCaptionEl = el("p", {
      id: "daily-archive-streak-caption",
      className: "text-center text-[11px] leading-snug text-slate-400 pt-0.5",
    });
    setFooterHint(streakCaptionEl, t("modals.daily.footerArchiveHint"));

    archivePanelChildren = [
      el(
        "section",
        {
          className: "flex flex-col gap-1.5 sm:gap-2",
          attrs: { "aria-label": t("modals.daily.calendarRegionAria") },
        },
        monthEmptyBannerEl,
        weekdayHeaderRow,
        calendarGridEl,
        streakCaptionEl,
      ),
    ];
  }

  const archivePanel = el(
    "div",
    {
      id: "daily-hub-panel-archive",
      className: "flex flex-col gap-2",
      attrs: {
        role: "tabpanel",
        "aria-labelledby": "daily-hub-tab-archive",
      },
    },
    ...archivePanelChildren,
  );

  return { archivePanel, archiveNavBar, archiveFilterBar, selectedDayBar };
}

/**
 * Opens the accessible tabbed Daily Hub modal featuring Career Statistics (`סטטיסטיקה`)
 * and a full monthly calendar Archive (`ארכיון`) back to `DAILY_LAUNCH_DATE_KEY`.
 */
export function openDailyHubModal(
  container: HTMLElement,
  options: DailyHubModalOptions,
): ModalHandle {
  const {
    country = DEFAULT_COUNTRY_CODE,
    todayDateKey,
    storage,
    initialTab = "stats",
    onTabChange,
    onPlayDate,
    onViewResult,
    onClose,
  } = options;

  const stats = computeDailyCareerStats(storage, todayDateKey);
  const countryMeta = getCountryMeta(country);
  const locale = getLocale();

  let activeTab: DailyHubTab = initialTab;
  let dialogHandle: ModalHandle | null = null;

  const openBackupFromHub = (): void => {
    if (options.onOpenBackup) {
      options.onOpenBackup();
      return;
    }
    dialogHandle?.close();
    openStatsBackupModal(container, {
      onBack: () => {
        openDailyHubModal(container, {
          ...options,
          storage: loadDailyChallengeState(undefined, country),
          initialTab: "stats",
        });
      },
      onRestored: (_summary, status) => {
        if (status === "partial") return;
        openDailyHubModal(container, {
          ...options,
          storage: loadDailyChallengeState(undefined, country),
          initialTab: "stats",
        });
      },
    });
  };

  const notify = (message: string): void => {
    announcePolite(message);
    options.onNotify?.(message);
  };

  const { statsPanel, shareRow } = renderDailyHubStatsPanel({
    stats,
    country,
    onOpenArchive: () => setActiveTab("archive", true),
    onOpenBackup: openBackupFromHub,
    onNotify: notify,
  });

  const { archivePanel, archiveNavBar, archiveFilterBar, selectedDayBar } =
    renderDailyHubArchivePanel({
      container,
      country,
      todayDateKey,
      storage,
      locale,
      onPlayDate,
      onViewResult,
      closeDialog: () => dialogHandle?.close(),
    });

  // --- Segmented Tab Bar ---
  const statsTabBtn = el(
    "button",
    {
      id: "daily-hub-tab-stats",
      attrs: {
        type: "button",
        role: "tab",
        "aria-controls": "daily-hub-panel-stats",
        "aria-selected": "true",
        tabindex: "0",
      },
      on: {
        click: () => setActiveTab("stats", false),
      },
    },
    el("span", { text: t("modals.daily.tabStats") }),
  );

  const archiveTabBtn = el(
    "button",
    {
      id: "daily-hub-tab-archive",
      attrs: {
        type: "button",
        role: "tab",
        "aria-controls": "daily-hub-panel-archive",
        "aria-selected": "false",
        tabindex: "-1",
      },
      on: {
        click: () => setActiveTab("archive", false),
      },
    },
    el("span", { text: t("modals.daily.tabArchive") }),
  );

  const tabList = el(
    "div",
    {
      id: "daily-hub-tablist",
      className: "grid grid-cols-2 gap-1.5 p-1 rounded-2xl bg-slate-900/85 border border-white/10",
      attrs: {
        role: "tablist",
        "aria-label": t("modals.daily.tabListAria"),
      },
      on: {
        keydown: (ev) => {
          if (
            ev.key === "ArrowLeft" ||
            ev.key === "ArrowRight" ||
            ev.key === "Home" ||
            ev.key === "End"
          ) {
            ev.preventDefault();
            if (ev.key === "Home") {
              setActiveTab("stats", true);
            } else if (ev.key === "End") {
              setActiveTab("archive", true);
            } else {
              setActiveTab(activeTab === "stats" ? "archive" : "stats", true);
            }
          }
        },
      },
    },
    statsTabBtn,
    archiveTabBtn,
  );

  // --- Footer Strip ---
  const footerHintEl = el("p", {
    className: "text-[11px] leading-snug text-slate-300",
  });
  setFooterHint(footerHintEl, t("modals.daily.footerStatsHint"));

  const footerSwitchBtn = el(
    "button",
    {
      id: "btn-daily-hub-footer-switch",
      className:
        "shrink-0 min-h-[44px] px-3.5 py-2 rounded-xl bg-white/10 hover:bg-white/15 border border-white/15 text-white font-semibold text-xs transition whitespace-nowrap",
      attrs: { type: "button" },
      on: {
        click: () => setActiveTab(activeTab === "stats" ? "archive" : "stats", true),
      },
    },
    el("span", { text: t("modals.daily.goToArchive") }),
  );

  const statsFooterStrip = el(
    "div",
    {
      id: "daily-hub-stats-footer",
      className:
        "rounded-2xl bg-slate-900/75 border border-white/10 p-3 flex items-center justify-between gap-2.5",
    },
    el(
      "div",
      { className: "flex items-center gap-2 min-w-0" },
      icon(Calendar, "w-4 h-4 text-amber-400/85 shrink-0"),
      footerHintEl,
    ),
    footerSwitchBtn,
  );

  const footer = el("div", { className: "w-full" }, statsFooterStrip, selectedDayBar);

  const ACTIVE_TAB_CLASS =
    "min-h-[44px] py-2 px-3 rounded-xl bg-gradient-to-r from-amber-500 to-amber-400 text-slate-950 font-extrabold text-xs shadow-md transition";
  const INACTIVE_TAB_CLASS =
    "min-h-[44px] py-2 px-3 rounded-xl bg-transparent hover:bg-white/5 text-slate-300 font-semibold text-xs transition";

  const setActiveTab = (nextTab: DailyHubTab, moveFocus: boolean): void => {
    activeTab = nextTab;
    onTabChange?.(nextTab);
    const isStats = nextTab === "stats";

    statsTabBtn.className = isStats ? ACTIVE_TAB_CLASS : INACTIVE_TAB_CLASS;
    statsTabBtn.setAttribute("aria-selected", String(isStats));
    statsTabBtn.tabIndex = isStats ? 0 : -1;

    archiveTabBtn.className = !isStats ? ACTIVE_TAB_CLASS : INACTIVE_TAB_CLASS;
    archiveTabBtn.setAttribute("aria-selected", String(!isStats));
    archiveTabBtn.tabIndex = !isStats ? 0 : -1;

    statsPanel.hidden = !isStats;
    archivePanel.hidden = isStats;
    if (archiveNavBar) {
      archiveNavBar.hidden = isStats;
    }
    if (archiveFilterBar) {
      archiveFilterBar.hidden = isStats;
    }

    if (isStats) {
      statsFooterStrip.hidden = false;
      if (selectedDayBar) {
        selectedDayBar.hidden = true;
      }
      setFooterHint(footerHintEl, t("modals.daily.footerStatsHint"));
      footerSwitchBtn.textContent = t("modals.daily.goToArchive");
      footerSwitchBtn.hidden = stats.played === 0;
    } else {
      statsFooterStrip.hidden = true;
      if (selectedDayBar) {
        selectedDayBar.hidden = false;
      }
    }

    if (dialogHandle) {
      dialogHandle.element.dataset["activeTab"] = nextTab;
      const footerWrapper =
        dialogHandle.element.querySelector<HTMLElement>(".namesis-dialog-footer");
      if (footerWrapper) {
        footerWrapper.hidden = !isStats && !selectedDayBar;
      }
      const scrollBodyEl = dialogHandle.element.querySelector<HTMLElement>(
        ".namesis-dialog-scroll-body",
      );
      scrollBodyEl?.dispatchEvent(new Event("scroll"));
    }

    if (moveFocus) {
      (isStats ? statsTabBtn : archiveTabBtn).focus();
    }
  };

  setActiveTab(initialTab, false);

  const body = el("div", { className: "flex flex-col" }, statsPanel, archivePanel);
  const pinnedControls = [archiveNavBar, archiveFilterBar].filter(
    (node): node is HTMLElement => node !== null,
  );

  dialogHandle = createAccessibleDialog(container, {
    id: "daily-hub-modal",
    titleId: "daily-hub-modal-title",
    titleContent: [
      t("modals.daily.hubTitlePrefix"),
      el(
        "span",
        {
          className:
            "inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-white/5 border border-white/10 text-[11px] sm:text-xs font-bold text-slate-200 align-middle",
        },
        renderCountryLabel(countryMeta),
      ),
    ],
    titleIcon: el(
      "span",
      {
        className:
          "w-9 h-9 sm:w-10 sm:h-10 rounded-xl bg-amber-500/15 border border-amber-500/35 text-amber-400 flex items-center justify-center shrink-0",
      },
      icon(Calendar, "w-4 h-4 sm:w-5 sm:h-5"),
    ),
    headerSubbar: tabList,
    pinnedControls,
    body,
    footer,
    closeLabel: t("modals.daily.closeHubAria"),
    maxWidthClass: "max-w-lg",
    initialFocus: initialTab === "archive" ? archiveTabBtn : statsTabBtn,
    onClose: () => {
      shareRow?.dispose();
      onClose?.();
    },
  });

  dialogHandle.element.dataset["activeTab"] = activeTab;
  dialogHandle.element.dataset["hasArchive"] = selectedDayBar ? "true" : "false";
  const initialFooterWrapper =
    dialogHandle.element.querySelector<HTMLElement>(".namesis-dialog-footer");
  if (initialFooterWrapper) {
    initialFooterWrapper.hidden = activeTab === "archive" && !selectedDayBar;
  }

  const handle = dialogHandle;
  return {
    element: handle.element,
    close: () => {
      shareRow?.dispose();
      handle.close();
    },
  };
}
