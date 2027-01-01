/**
 * Demographic & historical insights body builder (total/peak badges,
 * gender split bar, population sector bar & legend chips, trend section,
 * and matching skeleton outline).
 */

import { Info, RotateCcw, Sparkles, TrendingUp, TriangleAlert, Users, WifiOff } from "lucide";
import { COUNTRY_REGISTRY, getCountryDescriptor } from "@/data/countryRegistry";
import { getLocale, getLocaleDir, type TranslationKey, t } from "@/i18n";
import { DEFAULT_COUNTRY_CODE } from "@/types";
import type { NameInsights } from "../../../data/nameInsights";
import { el, formatNumber, icon } from "../../dom";
import { buildTrendChart } from "./trendChart";

type SectorKey = keyof NonNullable<NameInsights["sectors"]>;

interface SectorMeta {
  key: SectorKey;
  labelKey: TranslationKey;
  barClass: string;
  dotClass: string;
  chipClass: string;
}

const SECTOR_META: readonly SectorMeta[] = [
  {
    key: "jewish",
    labelKey: "iSJ",
    barClass: "bg-indigo-400",
    dotClass: "bg-indigo-400",
    chipClass: "border-indigo-400/35 bg-indigo-500/15 text-indigo-100",
  },
  {
    key: "muslim",
    labelKey: "iSM",
    barClass: "bg-emerald-400",
    dotClass: "bg-emerald-400",
    chipClass: "border-emerald-400/35 bg-emerald-500/15 text-emerald-100",
  },
  {
    key: "christian",
    labelKey: "iSC",
    barClass: "bg-amber-400",
    dotClass: "bg-amber-400",
    chipClass: "border-amber-400/35 bg-amber-500/15 text-amber-100",
  },
  {
    key: "druze",
    labelKey: "iSD",
    barClass: "bg-violet-400",
    dotClass: "bg-violet-400",
    chipClass: "border-violet-400/35 bg-violet-500/15 text-violet-100",
  },
];

function formatSharePct(part: number, total: number): string {
  if (total <= 0 || part <= 0) return "0%";
  const raw = (part / total) * 100;
  if (raw < 1) return "<1%";
  return `${Math.round(raw)}%`;
}

function renderTextWithLtrToken(text: string, token: string): (string | HTMLElement)[] {
  if (!token) return [text];
  const idx = text.indexOf(token);
  if (idx === -1) return [text];
  const parts: (string | HTMLElement)[] = [];
  if (idx > 0) parts.push(text.slice(0, idx));
  parts.push(el("bdi", { attrs: { dir: "ltr" }, text: token }));
  const rest = text.slice(idx + token.length);
  if (rest) parts.push(rest);
  return parts;
}

/**
 * Renders the full demographic & historical insights body for a single `NameInsights` record.
 * Exported for direct unit testing as well as internal use by `createNameInsightsCard`.
 */
export function buildNameInsightsBody(insights: NameInsights): HTMLElement {
  const birthsCountry =
    Object.values(COUNTRY_REGISTRY).find((d) => d.insights.metricKind === "births")?.code ??
    DEFAULT_COUNTRY_CODE;
  const resolvedCountry =
    insights.country ??
    (insights.attribution?.metricKind === "births" ? birthsCountry : DEFAULT_COUNTRY_CODE);
  const insightsDescriptor = getCountryDescriptor(resolvedCountry).insights;
  const locale = getLocale();
  const dir = getLocaleDir(locale);
  const yearRange =
    insights.attribution?.yearRange ??
    (insights.decades.length > 0
      ? `${insights.decades[0]?.startYear}–${insights.decades[insights.decades.length - 1]?.endYear}`
      : insightsDescriptor.yearRange);
  const shortSource = `${t(insightsDescriptor.shortNameKey)} (${yearRange})`;
  const totalBadgeText = t(insightsDescriptor.totalBadgeKey, {
    count: formatNumber(insights.total),
    range: yearRange,
  });
  const sourceAttributionText = t("iSrc", { source: shortSource });
  const hasLatinShortSource = /[A-Za-z]/.test(shortSource);

  const genderTotal = insights.gender.male + insights.gender.female;
  const maleShare = formatSharePct(insights.gender.male, genderTotal);
  const femaleShare = formatSharePct(insights.gender.female, genderTotal);

  const maleWidth = genderTotal > 0 ? (insights.gender.male / genderTotal) * 100 : 0;
  const femaleWidth = genderTotal > 0 ? (insights.gender.female / genderTotal) * 100 : 0;

  // Header Badges (Total Count + Peak Year)
  const badgesRow = el(
    "div",
    { className: "flex flex-wrap items-center gap-2" },
    el(
      "span",
      {
        className:
          "inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border border-emerald-400/35 bg-emerald-500/15 text-emerald-100 text-xs font-bold",
        dataset: { insightsTotalBadge: "true" },
      },
      icon(Users, "w-3.5 h-3.5 text-emerald-300 shrink-0"),
      hasLatinShortSource && totalBadgeText.includes(shortSource)
        ? el("span", {}, ...renderTextWithLtrToken(totalBadgeText, shortSource))
        : el("span", {
            text: totalBadgeText,
          }),
    ),
    insights.peakYear !== null
      ? el(
          "span",
          {
            className:
              "inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border border-amber-400/40 bg-amber-500/15 text-amber-100 text-xs font-bold",
            dataset: { insightsPeakYear: String(insights.peakYear) },
          },
          icon(Sparkles, "w-3.5 h-3.5 text-amber-300 shrink-0"),
          el("span", {
            text: t("iPk", {
              year: insights.peakYear,
              count: formatNumber(insights.peakYearCount),
            }),
          }),
        )
      : null,
  );

  // Gender Split Section
  const genderSection =
    genderTotal > 0
      ? el(
          "div",
          { className: "space-y-2" },
          el("div", {
            className: "text-xs font-bold text-slate-300",
            text: t("iGH"),
          }),
          el(
            "div",
            {
              className:
                "w-full h-3 rounded-full bg-slate-950/85 border border-slate-700/60 overflow-hidden flex",
              attrs: {
                role: "img",
                "aria-label": t("iGA", { male: maleShare, female: femaleShare }),
              },
            },
            insights.gender.male > 0
              ? el("div", {
                  className: "insights-bar-segment h-full bg-sky-400",
                  attrs: { style: `width: ${maleWidth.toFixed(2)}%` },
                  dataset: { genderSegment: "male" },
                })
              : null,
            insights.gender.female > 0
              ? el("div", {
                  className: "insights-bar-segment h-full bg-pink-400",
                  attrs: { style: `width: ${femaleWidth.toFixed(2)}%` },
                  dataset: { genderSegment: "female" },
                })
              : null,
          ),
          el(
            "div",
            { className: "flex items-center justify-between gap-2 text-xs flex-wrap" },
            el(
              "span",
              { className: "inline-flex items-center gap-1.5 font-bold text-sky-200" },
              el("span", { className: "w-2.5 h-2.5 rounded-full bg-sky-400 shrink-0" }),
              el(
                "span",
                {},
                `${t("iM")} `,
                el("bdi", { attrs: { dir: "ltr" }, text: maleShare }),
                ` (${formatNumber(insights.gender.male)})`,
              ),
            ),
            el(
              "span",
              { className: "inline-flex items-center gap-1.5 font-bold text-pink-200" },
              el("span", { className: "w-2.5 h-2.5 rounded-full bg-pink-400 shrink-0" }),
              el(
                "span",
                {},
                `${t("iF")} `,
                el("bdi", { attrs: { dir: "ltr" }, text: femaleShare }),
                ` (${formatNumber(insights.gender.female)})`,
              ),
            ),
          ),
        )
      : null;

  // Population / Sector Split Section (omitted completely when sectors is absent, e.g. US SSA)
  const sectors = insights.sectors;
  const sectorTotal = sectors
    ? sectors.jewish + sectors.muslim + sectors.christian + sectors.druze
    : 0;

  const activeSectors = sectors
    ? SECTOR_META.map((meta) => ({
        meta,
        label: t(meta.labelKey),
        count: sectors[meta.key],
      })).filter((entry) => entry.count > 0)
    : [];

  const sectorBreakdown = activeSectors
    .map(({ label, count }) => `${label} ${formatSharePct(count, sectorTotal)}`)
    .join(", ");
  const sectorAriaLabel = t("iSA", { breakdown: sectorBreakdown });

  const sectorSection =
    activeSectors.length > 0
      ? el(
          "div",
          { className: "space-y-2", dataset: { insightsSectorSection: "true" } },
          el("div", {
            className: "text-xs font-bold text-slate-300",
            text: t("iSH"),
          }),
          el(
            "div",
            {
              className:
                "w-full h-3 rounded-full bg-slate-950/85 border border-slate-700/60 overflow-hidden flex gap-[1px]",
              attrs: {
                role: "img",
                "aria-label": sectorAriaLabel,
              },
            },
            ...activeSectors.map(({ meta, count }) => {
              const pct = sectorTotal > 0 ? (count / sectorTotal) * 100 : 0;
              return el("div", {
                className: `insights-bar-segment h-full ${meta.barClass}`,
                attrs: { style: `width: ${pct.toFixed(2)}%` },
                dataset: { sectorSegment: meta.key },
              });
            }),
          ),
          el(
            "div",
            { className: "flex flex-wrap items-center gap-1.5" },
            ...activeSectors.map(({ meta, label, count }) =>
              el(
                "span",
                {
                  className: `inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-xs font-bold ${meta.chipClass}`,
                  dataset: { sectorChip: meta.key },
                },
                el("span", {
                  className: `w-2 h-2 rounded-full shrink-0 ${meta.dotClass}`,
                }),
                el(
                  "span",
                  {},
                  `${label} `,
                  el("bdi", { attrs: { dir: "ltr" }, text: formatSharePct(count, sectorTotal) }),
                  ` (${formatNumber(count)})`,
                ),
              ),
            ),
          ),
        )
      : null;

  // Historical Popularity Chart Section (silently omitted when no decade data exists)
  const fallbackStartYear = insightsDescriptor.decadeSpecs[0]?.startYear ?? 1949;
  const fallbackEndYear =
    insightsDescriptor.decadeSpecs[insightsDescriptor.decadeSpecs.length - 1]?.endYear ?? 2024;
  const trendChartEl = buildTrendChart(insights.decades, insights.name, {
    startYear: fallbackStartYear,
    endYear: fallbackEndYear,
  });
  const trendSection = trendChartEl
    ? el(
        "div",
        { className: "space-y-2", dataset: { insightsTrendSection: "true" } },
        el(
          "div",
          { className: "flex items-center justify-between gap-2 flex-wrap" },
          el(
            "div",
            { className: "inline-flex items-center gap-1.5 text-xs font-bold text-slate-300" },
            icon(TrendingUp, "w-3.5 h-3.5 text-amber-300 shrink-0"),
            el("span", {
              text: t("iTH", { range: yearRange }),
            }),
          ),
          hasLatinShortSource
            ? el(
                "span",
                {
                  className: "text-[11px] font-semibold text-slate-400",
                  dataset: { insightsAttribution: "true" },
                },
                ...renderTextWithLtrToken(sourceAttributionText, shortSource),
              )
            : el("span", {
                className: "text-[11px] font-semibold text-slate-400",
                dataset: { insightsAttribution: "true" },
                text: sourceAttributionText,
              }),
        ),
        trendChartEl,
      )
    : null;

  return el(
    "div",
    {
      className: "space-y-4 min-w-0",
      attrs: { dir, lang: locale },
      dataset: { insightsLoaded: "true" },
    },
    badgesRow,
    genderSection,
    sectorSection,
    trendSection,
  );
}

/**
 * Renders the placeholder skeleton matching the insights body layout for loading,
 * error, and empty states.
 */
export function buildSkeletonOutlines(hasSectors: boolean, animated: boolean): HTMLElement {
  return el(
    "div",
    {
      className: animated
        ? "insights-skeleton min-h-[420px] flex flex-col justify-between gap-4 animate-pulse motion-reduce:animate-none"
        : "absolute inset-0 flex flex-col justify-between gap-4 opacity-25 pointer-events-none select-none",
      attrs: { "aria-hidden": "true" },
    },
    // Two header badge placeholders
    el(
      "div",
      { className: "flex flex-wrap items-center gap-2" },
      el("div", {
        className: "h-7 w-36 rounded-full bg-slate-700/60 border border-slate-600/35",
      }),
      el("div", {
        className: "h-7 w-44 rounded-full bg-slate-700/50 border border-slate-600/35",
      }),
    ),
    // Gender bar placeholder
    el(
      "div",
      { className: "space-y-2" },
      el("div", { className: "h-3 w-28 rounded bg-slate-700/55" }),
      el("div", { className: "h-3 w-full rounded-full bg-slate-700/65" }),
      el(
        "div",
        { className: "flex items-center justify-between gap-2" },
        el("div", { className: "h-3 w-24 rounded bg-slate-700/45" }),
        el("div", { className: "h-3 w-24 rounded bg-slate-700/45" }),
      ),
    ),
    // Sector bar placeholder (only for countries with demographic sectors)
    hasSectors
      ? el(
          "div",
          { className: "space-y-2" },
          el("div", { className: "h-3 w-32 rounded bg-slate-700/55" }),
          el("div", { className: "h-3 w-full rounded-full bg-slate-700/65" }),
          el(
            "div",
            { className: "flex flex-wrap items-center gap-1.5" },
            el("div", { className: "h-6 w-28 rounded-full bg-slate-700/45" }),
            el("div", { className: "h-6 w-24 rounded-full bg-slate-700/40" }),
          ),
        )
      : null,
    // 160px trend chart area placeholder
    el(
      "div",
      { className: "space-y-2" },
      el(
        "div",
        { className: "flex items-center justify-between gap-2" },
        el("div", { className: "h-3 w-44 rounded bg-slate-700/55" }),
        el("div", { className: "h-3 w-24 rounded bg-slate-700/40" }),
      ),
      el("div", {
        className: "h-[160px] w-full rounded-2xl bg-slate-800/60 border border-slate-700/50",
      }),
    ),
  );
}

function buildStateOverlay(
  hasSectors: boolean,
  dataset: Record<string, string>,
  ...cardChildren: (HTMLElement | null)[]
): HTMLElement {
  return el(
    "div",
    {
      className:
        "relative min-h-[420px] rounded-2xl overflow-hidden flex items-center justify-center",
      attrs: { dir: getLocaleDir(), lang: getLocale() },
      dataset,
    },
    buildSkeletonOutlines(hasSectors, false),
    el(
      "div",
      {
        className:
          "relative z-10 w-full rounded-2xl bg-slate-950/92 border border-slate-700/60 shadow-[0_12px_32px_rgba(0,0,0,0.55)] p-5 flex flex-col items-center text-center",
      },
      ...cardChildren,
    ),
  );
}

export function buildInsightsErrorState(options: {
  hasSectors: boolean;
  source: string;
  candidateName: string;
  offline: boolean;
  onRetry: () => void;
}): { container: HTMLElement; retryBtn: HTMLButtonElement } {
  const { hasSectors, source, candidateName, offline, onRetry } = options;
  const retryBtn = el(
    "button",
    {
      className:
        "mt-5 min-h-[44px] px-7 rounded-full bg-amber-400 hover:bg-amber-300 text-slate-950 font-bold text-sm shadow-[0_4px_16px_rgba(251,191,36,0.25)] inline-flex items-center justify-center gap-2 transition active:scale-[0.98]",
      attrs: {
        type: "button",
        "aria-label": t("iRetA", { source, name: candidateName }),
      },
      dataset: { insightsRetry: "true", insightsRetryBtn: "true" },
      on: { click: onRetry },
    },
    icon(RotateCcw, "w-4 h-4 shrink-0"),
    el("span", { text: t("iRet") }),
  );

  const errorDataset: Record<string, string> = offline
    ? { insightsError: "true", insightsOfflineError: "true" }
    : { insightsError: "true" };

  const container = buildStateOverlay(
    hasSectors,
    errorDataset,
    el(
      "div",
      {
        className:
          "w-12 h-12 rounded-2xl bg-amber-500/15 border border-amber-400/25 flex items-center justify-center mb-3.5",
        attrs: { "aria-hidden": "true" },
      },
      icon(offline ? WifiOff : TriangleAlert, "w-6 h-6 text-amber-400"),
    ),
    el("h3", {
      className: "text-base font-bold text-white leading-snug",
      text: t(offline ? "iOffErr" : "iErr", { source }),
    }),
    el("p", {
      className: "text-xs text-slate-400 mt-1.5 leading-relaxed max-w-[260px]",
      text: t(offline ? "iOffErrS" : "iErrS"),
    }),
    retryBtn,
  );

  return { container, retryBtn };
}

export function buildInsightsEmptyState(options: {
  hasSectors: boolean;
  source: string;
  candidateName: string;
  hasMultipleCandidates: boolean;
}): HTMLElement {
  const { hasSectors, source, candidateName, hasMultipleCandidates } = options;
  return buildStateOverlay(
    hasSectors,
    { insightsEmpty: "true", insightsNoData: "true" },
    el(
      "div",
      {
        className:
          "w-12 h-12 rounded-2xl bg-indigo-500/15 border border-indigo-400/25 flex items-center justify-center mb-3.5",
        attrs: { "aria-hidden": "true" },
      },
      icon(Info, "w-6 h-6 text-indigo-300"),
    ),
    el("h3", {
      className: "text-base font-bold text-white leading-snug break-words",
      text: t("iEmp", { source, name: candidateName }),
    }),
    hasMultipleCandidates
      ? el("p", {
          className: "text-xs text-slate-400 mt-1.5 leading-relaxed max-w-[260px]",
          text: t("iEmpH"),
        })
      : null,
  );
}
