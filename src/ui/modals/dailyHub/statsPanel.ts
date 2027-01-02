/**
 * Career Statistics tab panel for the Daily Hub modal.
 */

import { ArrowLeftRight, ChartColumn } from "lucide";
import { CANONICAL_ORIGIN } from "@/config/site";
import { getLocale, t } from "@/i18n";
import type { computeDailyCareerStats } from "@/network/dailyStats";
import type { CountryCode } from "@/types";
import { formatDailyCareerShareSummary, normalizeShareUrl } from "@/ui/share/shareSummary";
import { el, formatNumber, icon } from "../../dom";
import { createShareActionRow, type ShareActionRowHandle } from "../../shareIntents";
import { DAILY_RARITY_ROWS } from "./formatting";
import { createStreakFreezeStrip } from "./streakFreezeStrip";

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

export function renderDailyHubStatsPanel(params: {
  stats: DailyCareerStats;
  streakFreezes: number;
  streakFreezeProgress: number;
  country: CountryCode;
  onOpenArchive: () => void;
  onOpenBackup: () => void;
  onNotify: (message: string) => void;
}): {
  statsPanel: HTMLElement;
  shareRow: ShareActionRowHandle | null;
} {
  const {
    stats,
    streakFreezes,
    streakFreezeProgress,
    country,
    onOpenArchive,
    onOpenBackup,
    onNotify,
  } = params;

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
      createStreakFreezeStrip({
        id: "daily-stats-freeze-pill",
        streakFreezes,
        streakFreezeProgress,
      }),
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
