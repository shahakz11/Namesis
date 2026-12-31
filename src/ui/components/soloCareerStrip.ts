/**
 * Compact Hebrew RTL Solo Career Stats Strip.
 *
 * Shared between the Home screen start card (returning solo players) and the
 * Solo Podium screen (below the 3 match highlight cards).
 */

import { Gem, Trophy } from "lucide";
import { t } from "@/i18n";
import type { SoloCareerStats } from "@/network/storage";
import type { GameCountry } from "@/types";
import { isolateCountryNameText } from "../bidi";
import { decorativeIcon, el, formatNumber, icon } from "../dom";

export interface SoloCareerStripOptions {
  id: string;
  country?: GameCountry;
  className?: string;
  isNewBestScore?: boolean;
  isNewRarestName?: boolean;
}

export function createSoloCareerStrip(
  stats: SoloCareerStats,
  options: SoloCareerStripOptions,
): HTMLElement {
  const winRate = stats.gamesPlayed > 0 ? Math.round((stats.wins / stats.gamesPlayed) * 100) : 0;

  const hasActiveStreak = stats.currentStreak > 0;
  const streakPill = hasActiveStreak
    ? el(
        "span",
        {
          className:
            "inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-amber-500/15 border border-amber-400/35 text-amber-300 text-[11px] font-bold shrink-0",
          dataset: { stat: "current-streak" },
        },
        el("span", { text: t("sS1", { count: formatNumber(stats.currentStreak) }) }),
        " ",
        decorativeIcon("🔥"),
      )
    : el("span", {
        className:
          "inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-slate-800/80 border border-slate-600/50 text-slate-300 text-[11px] font-semibold shrink-0",
        text: t("sS0"),
        dataset: { stat: "current-streak" },
      });

  const rarestLabel = stats.rarestName
    ? `${stats.rarestName.name} (${formatNumber(stats.rarestName.count)})`
    : "—";

  const rarestValue = stats.rarestName
    ? el(
        "div",
        {
          className:
            "text-xs font-bold text-violet-300 tabular-nums inline-flex items-center justify-center gap-1 max-w-full",
          attrs: { title: rarestLabel },
          dataset: { stat: "rarest-name" },
        },
        icon(Gem, "w-3 h-3 text-violet-400 shrink-0"),
        el(
          "span",
          { className: "truncate" },
          isolateCountryNameText(stats.rarestName.name, options.country),
          ` (${formatNumber(stats.rarestName.count)})`,
        ),
      )
    : el("div", {
        className: "text-xs font-bold text-slate-400 tabular-nums",
        text: "—",
        dataset: { stat: "rarest-name" },
      });

  const bestScoreClass = options.isNewBestScore
    ? "text-xs font-black text-amber-200 tabular-nums"
    : "text-xs font-bold text-amber-300 tabular-nums";

  const headingText = t("sH");

  return el(
    "section",
    {
      id: options.id,
      className: `solo-stats-strip rounded-2xl px-3.5 py-2.5 ${options.className ?? ""}`.trim(),
      attrs: { "aria-label": headingText },
    },
    // Header row: Trophy + title on start, streak pill on end
    el(
      "div",
      { className: "flex items-center justify-between gap-2 mb-2" },
      el(
        "div",
        { className: "flex items-center gap-1.5 min-w-0" },
        icon(Trophy, "w-3.5 h-3.5 text-amber-400 shrink-0"),
        el("span", {
          className: "text-xs font-bold text-slate-200 tracking-wide truncate",
          text: headingText,
        }),
      ),
      streakPill,
    ),
    // 4-column horizontal tabular summary with soft vertical dividers on sm+
    el(
      "div",
      {
        className:
          "grid grid-cols-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,0.75fr)_minmax(0,0.85fr)_minmax(0,1.4fr)] gap-y-2 sm:gap-y-0 sm:divide-x rtl:sm:divide-x-reverse sm:divide-slate-700/70 text-center pt-0.5",
      },
      // 1. Personal Best
      el(
        "div",
        { className: "px-1 min-w-0" },
        el("div", {
          className: "text-[10px] text-slate-400 mb-0.5",
          text: t("sBs"),
        }),
        el("div", {
          className: bestScoreClass,
          text: t("count.points", { score: formatNumber(stats.bestScore) }),
          dataset: { stat: "best-score" },
        }),
      ),
      // 2. Games Played
      el(
        "div",
        { className: "px-1 min-w-0" },
        el("div", {
          className: "text-[10px] text-slate-400 mb-0.5",
          text: t("sGp"),
        }),
        el("div", {
          className: "text-xs font-bold text-white tabular-nums",
          text: formatNumber(stats.gamesPlayed),
          dataset: { stat: "games-played" },
        }),
      ),
      // 3. Win Rate
      el(
        "div",
        { className: "px-1 min-w-0" },
        el("div", {
          className: "text-[10px] text-slate-400 mb-0.5",
          text: t("sWr"),
        }),
        el("div", {
          className: "text-xs font-bold text-emerald-400 tabular-nums",
          text: `${winRate}%`,
          dataset: { stat: "win-rate" },
        }),
      ),
      // 4. Rarest Name
      el(
        "div",
        { className: "px-1 min-w-0" },
        el(
          "div",
          { className: "text-[10px] text-slate-400 mb-0.5" },
          t("sRn"),
          options.isNewRarestName ? " " : null,
          options.isNewRarestName ? decorativeIcon("✨") : null,
        ),
        rarestValue,
      ),
    ),
  );
}
