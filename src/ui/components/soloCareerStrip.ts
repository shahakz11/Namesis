/**
 * Compact Hebrew RTL Solo Career Stats Strip.
 *
 * Shared between the Home screen start card (returning solo players) and the
 * Solo Podium screen (below the 3 match highlight cards).
 */

import { Check, Gem, Share2, Trophy } from "lucide";
import { CANONICAL_ORIGIN } from "@/config/site";
import { getLocale, t } from "@/i18n";
import type { SoloCareerStats } from "@/network/storage/soloStats";
import { DEFAULT_COUNTRY_CODE, type GameCountry } from "@/types";
import { formatSoloCareerShareSummary, normalizeShareUrl } from "@/ui/share/shareSummary";
import { announcePolite } from "../announcer";
import { isolateCountryNameText } from "../bidi";
import { decorativeIcon, el, formatNumber, icon, shareOrCopy } from "../dom";

const COPY_FEEDBACK_MS = 2000;

interface SoloCareerStripOptions {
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

  const shareAriaLabel = t("sShA");
  let copyResetTimer: number | null = null;

  const shareBtn = el(
    "button",
    {
      id: `${options.id}-share-btn`,
      className:
        "min-w-[44px] min-h-[44px] px-2.5 rounded-xl bg-white/[0.06] hover:bg-white/[0.12] border border-white/15 text-slate-200 hover:text-white inline-flex items-center justify-center gap-1 text-[11px] font-bold transition active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 shrink-0 whitespace-nowrap",
      attrs: {
        type: "button",
        "aria-label": shareAriaLabel,
        title: shareAriaLabel,
      },
      dataset: { action: "share-solo-stats" },
    },
    icon(Share2, "w-4 h-4 shrink-0"),
  );

  const flashCopied = (): void => {
    if (copyResetTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(copyResetTimer);
    }
    const copiedLabel = t("sShCpd");
    shareBtn.replaceChildren(
      icon(Check, "w-3.5 h-3.5 text-emerald-300 shrink-0"),
      el("span", { className: "text-emerald-200", text: copiedLabel }),
    );
    shareBtn.dataset["copied"] = "true";
    shareBtn.setAttribute("aria-label", copiedLabel);
    shareBtn.setAttribute("title", copiedLabel);

    if (typeof window !== "undefined") {
      copyResetTimer = window.setTimeout(() => {
        copyResetTimer = null;
        if (!shareBtn.isConnected) return;
        shareBtn.replaceChildren(icon(Share2, "w-4 h-4 shrink-0"));
        delete shareBtn.dataset["copied"];
        shareBtn.setAttribute("aria-label", shareAriaLabel);
        shareBtn.setAttribute("title", shareAriaLabel);
      }, COPY_FEEDBACK_MS);
    }
  };

  shareBtn.addEventListener("click", () => {
    const activeLocale = getLocale();
    const country = options.country ?? DEFAULT_COUNTRY_CODE;
    const summary = formatSoloCareerShareSummary(stats, country, activeLocale);
    const normalizedUrl = normalizeShareUrl(CANONICAL_ORIGIN, {
      country,
      locale: activeLocale,
    });
    const shareData: ShareData = {
      title: t("sShT"),
      text: summary,
      ...(summary.includes(normalizedUrl) ? {} : { url: normalizedUrl }),
    };

    void shareOrCopy(shareData, summary).then((outcome) => {
      if (outcome === "shared" || outcome === "aborted") {
        return;
      }
      if (outcome === "copied") {
        flashCopied();
        announcePolite(t("sShOk"));
      } else {
        announcePolite(t("sShErr"));
      }
    });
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
    // Header row: Trophy + title on start, streak pill + share button on end
    el(
      "div",
      { className: "flex items-center justify-between gap-2 mb-1.5" },
      el(
        "div",
        { className: "flex items-center gap-1.5 min-w-0" },
        icon(Trophy, "w-3.5 h-3.5 text-amber-400 shrink-0"),
        el("span", {
          className: "text-xs font-bold text-slate-200 tracking-wide truncate",
          text: headingText,
        }),
      ),
      el("div", { className: "flex items-center gap-1.5 shrink-0" }, streakPill, shareBtn),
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
