/**
 * Multi-name comparison chip bar and overlaid insights comparison card
 * for Name Explorer (2–3 names on a shared-scale trend chart + summary table).
 */

import { RotateCcw, TrendingUp, TriangleAlert, WifiOff, X } from "lucide";
import { getCountryDescriptor } from "@/data/countryRegistry";
import { loadNameInsights, type NameInsights } from "@/data/nameInsights";
import { getLocale, getLocaleDir, t } from "@/i18n";
import { classifyErrorKind, reportDiagnostic } from "@/telemetry/diagnostics";
import { DEFAULT_COUNTRY_CODE, type GameCountry } from "@/types";
import { isolateCountryNameText } from "../../bidi";
import { isBrowserOffline } from "../../connectivity";
import { el, formatNumber, icon } from "../../dom";
import { buildTrendChart, COMPARISON_SERIES_COLORS, type TrendChartSeries } from "./trendChart";

export const MAX_COMPARISON_NAMES = 3;

interface SeriesVisualStyle {
  readonly dotClass: string;
  readonly chipBorderClass: string;
  readonly color: string;
}

const DEFAULT_SERIES_STYLE: SeriesVisualStyle = {
  dotClass: "bg-amber-400",
  chipBorderClass: "border-amber-400/45",
  color: COMPARISON_SERIES_COLORS[0],
};

const SERIES_STYLES: readonly SeriesVisualStyle[] = [
  DEFAULT_SERIES_STYLE,
  {
    dotClass: "bg-sky-400",
    chipBorderClass: "border-sky-400/45",
    color: COMPARISON_SERIES_COLORS[1],
  },
  {
    dotClass: "bg-rose-400",
    chipBorderClass: "border-rose-400/45",
    color: COMPARISON_SERIES_COLORS[2],
  },
];

function getSeriesStyle(index: number): SeriesVisualStyle {
  return SERIES_STYLES[index % SERIES_STYLES.length] ?? DEFAULT_SERIES_STYLE;
}

interface ComparisonChipBarOptions {
  readonly names: readonly string[];
  readonly country: GameCountry;
  readonly isAdding: boolean;
  readonly onToggleAdd: () => void;
  readonly onRemove: (name: string) => void;
}

/**
 * Builds the removable color-coded comparison chip bar and `+ Compare name`
 * trigger button used in both single-name and multi-name Name Explorer states.
 */
export function buildComparisonChipBar(options: ComparisonChipBarOptions): HTMLElement {
  const { names, country, isAdding, onToggleAdd, onRemove } = options;
  const canRemove = names.length > 1;
  const atLimit = names.length >= MAX_COMPARISON_NAMES;

  const chips = names.map((name, idx) => {
    const style = getSeriesStyle(idx);
    const removeBtn = canRemove
      ? el(
          "button",
          {
            className:
              "w-7 h-7 rounded-full inline-flex items-center justify-center text-slate-400 hover:text-white hover:bg-white/10 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 transition shrink-0",
            attrs: {
              type: "button",
              "aria-label": t("modals.explorer.compareRemoveAria", { name }),
            },
            dataset: {
              compareRemove: name,
              compareIndex: String(idx),
            },
            on: {
              click: () => onRemove(name),
            },
          },
          icon(X, "w-3.5 h-3.5"),
        )
      : null;

    return el(
      "span",
      {
        className: `inline-flex items-center gap-2 min-h-[36px] ps-3 ${canRemove ? "pe-1" : "pe-3"} py-1 rounded-full bg-slate-950/85 border ${style.chipBorderClass} text-xs sm:text-sm font-semibold text-white`,
        dataset: {
          compareChip: name,
          compareIndex: String(idx),
        },
      },
      el("span", {
        className: `w-2.5 h-2.5 rounded-full shrink-0 ${style.dotClass}`,
        attrs: { "aria-hidden": "true" },
      }),
      isolateCountryNameText(name, country),
      removeBtn,
    );
  });

  const addBtn = el("button", {
    id: "btn-name-explorer-compare-add",
    className: atLimit
      ? "inline-flex items-center gap-1 min-h-[36px] px-3 py-1 rounded-full border border-dashed border-slate-600/50 text-xs font-semibold text-slate-500 cursor-not-allowed opacity-60"
      : isAdding
        ? "inline-flex items-center gap-1 min-h-[36px] px-3 py-1 rounded-full bg-amber-400/20 border border-amber-400/70 text-xs font-bold text-amber-200 hover:bg-amber-400/30 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 transition"
        : "inline-flex items-center gap-1 min-h-[36px] px-3 py-1 rounded-full border border-dashed border-slate-500/60 text-xs font-semibold text-slate-300 hover:text-white hover:border-slate-300/80 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 transition",
    text: isAdding ? t("modals.explorer.compareCancelBtn") : t("modals.explorer.compareAddBtn"),
    attrs: {
      type: "button",
      disabled: atLimit,
      "aria-pressed": atLimit ? undefined : String(isAdding),
      "aria-label": atLimit ? t("modals.explorer.compareMaxReached") : undefined,
      title: atLimit ? t("modals.explorer.compareMaxReached") : undefined,
    },
    dataset: {
      compareAddBtn: "true",
    },
    on: {
      click: () => {
        if (!atLimit) onToggleAdd();
      },
    },
  });

  return el(
    "div",
    {
      id: "name-explorer-compare-bar",
      className: "flex flex-wrap items-center gap-2",
      attrs: {
        role: "group",
        "aria-label": t("modals.explorer.compareChipBarAria"),
      },
      dataset: {
        compareBar: "true",
      },
    },
    ...chips,
    addBtn,
  );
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

function formatCompactGenderSplit(
  male: number,
  female: number,
): { text: string; colorClass: string } {
  const total = male + female;
  if (total <= 0) {
    return { text: "—", colorClass: "text-slate-400" };
  }
  const malePct = Math.round((male / total) * 100);
  const femalePct = 100 - malePct;
  const mLabel = t("iCmpM");
  const fLabel = t("iCmpF");

  if (malePct >= 90) {
    const display = malePct === 100 && female > 0 ? "99%" : `${malePct}%`;
    return { text: `${display} ${mLabel}`, colorClass: "text-sky-300" };
  }
  if (femalePct >= 90) {
    const display = femalePct === 100 && male > 0 ? "99%" : `${femalePct}%`;
    return { text: `${display} ${fLabel}`, colorClass: "text-rose-300" };
  }
  if (malePct >= femalePct) {
    return {
      text: `${malePct}% ${mLabel} / ${femalePct}% ${fLabel}`,
      colorClass: "text-slate-200",
    };
  }
  return {
    text: `${femalePct}% ${fLabel} / ${malePct}% ${mLabel}`,
    colorClass: "text-slate-200",
  };
}

interface ComparisonRowData {
  readonly name: string;
  readonly index: number;
  readonly insights: NameInsights | null;
}

function buildComparisonSummaryTable(
  rows: readonly ComparisonRowData[],
  country: GameCountry,
): HTMLElement {
  const descriptor = getCountryDescriptor(country).insights;
  const totalColLabel =
    descriptor.metricKind === "births" ? t("iCmpColBirths") : t("iCmpColResidents");
  const locale = getLocale();
  const dir = getLocaleDir(locale);

  const thead = el(
    "thead",
    {},
    el(
      "tr",
      { className: "border-b border-white/10 text-slate-400" },
      el("th", {
        className: "py-2 pe-3 font-medium text-start",
        attrs: { scope: "col" },
        text: t("iCmpColName"),
      }),
      el("th", {
        className: "py-2 px-3 font-medium text-end whitespace-nowrap",
        attrs: { scope: "col" },
        text: totalColLabel,
      }),
      el("th", {
        className: "py-2 px-3 font-medium text-end whitespace-nowrap",
        attrs: { scope: "col" },
        text: t("iCmpColPeak"),
      }),
      el("th", {
        className: "py-2 ps-3 font-medium text-end whitespace-nowrap",
        attrs: { scope: "col" },
        text: t("iCmpColGender"),
      }),
    ),
  );

  const tbody = el(
    "tbody",
    { className: "divide-y divide-white/5 tabular-nums" },
    ...rows.map((row) => {
      const style = getSeriesStyle(row.index);
      const displayName = row.insights?.name || row.name;
      const totalText =
        row.insights && row.insights.total > 0 ? formatNumber(row.insights.total) : "—";
      const peakText =
        row.insights && row.insights.peakYear !== null ? String(row.insights.peakYear) : "—";
      const gender = row.insights
        ? formatCompactGenderSplit(row.insights.gender.male, row.insights.gender.female)
        : { text: "—", colorClass: "text-slate-400" };

      return el(
        "tr",
        { dataset: { comparisonRow: displayName } },
        el(
          "td",
          { className: "py-2.5 pe-3 font-semibold text-white text-start" },
          el(
            "span",
            { className: "inline-flex items-center gap-2" },
            el("span", {
              className: `w-2 h-2 rounded-full shrink-0 ${style.dotClass}`,
              attrs: { "aria-hidden": "true" },
            }),
            isolateCountryNameText(displayName, country),
          ),
        ),
        el(
          "td",
          {
            className: "py-2.5 px-3 text-end text-slate-200 whitespace-nowrap",
            dataset: { comparisonTotal: displayName },
          },
          el("bdi", { attrs: { dir: "ltr" }, text: totalText }),
        ),
        el(
          "td",
          {
            className: "py-2.5 px-3 text-end text-slate-200 whitespace-nowrap",
            dataset: { comparisonPeak: displayName },
          },
          el("bdi", { attrs: { dir: "ltr" }, text: peakText }),
        ),
        el(
          "td",
          {
            className: `py-2.5 ps-3 text-end font-semibold whitespace-nowrap ${gender.colorClass}`,
            dataset: { comparisonGender: displayName },
          },
          el("bdi", { attrs: { dir: locale === "he" ? "rtl" : "ltr" }, text: gender.text }),
        ),
      );
    }),
  );

  return el(
    "div",
    {
      className: "overflow-x-auto",
      attrs: { dir, lang: locale },
      dataset: { comparisonTable: "true" },
    },
    el(
      "table",
      {
        className: "w-full border-collapse text-xs sm:text-sm",
        attrs: { "aria-label": t("iCmpTblAria") },
      },
      thead,
      tbody,
    ),
  );
}

interface NameComparisonCardOptions {
  readonly id?: string;
  readonly names: readonly string[];
  readonly country: GameCountry;
  readonly isAdding: boolean;
  readonly onToggleAdd: () => void;
  readonly onRemove: (name: string) => void;
  readonly loader?: (rawName: string) => Promise<NameInsights | null>;
  readonly isOffline?: () => boolean;
}

export interface NameComparisonCardHandle {
  readonly element: HTMLElement;
  readonly setAdding: (adding: boolean) => void;
  readonly dispose: () => void;
}

/**
 * Creates the multi-name (2–3 names) Name Explorer comparison card with
 * color-coded removable chips, overlaid shared-scale trend chart, and compact
 * localized comparison summary table.
 */
export function createNameComparisonCard(
  options: NameComparisonCardOptions,
): NameComparisonCardHandle {
  const {
    id = "name-explorer-insights-card",
    names,
    country,
    onToggleAdd,
    onRemove,
    loader: customLoader,
  } = options;
  let isAdding = options.isAdding;
  let disposed = false;
  let renderToken = 0;

  const insightsDescriptor = getCountryDescriptor(country).insights;
  const loader =
    customLoader ??
    ((rawName: string) =>
      country === DEFAULT_COUNTRY_CODE
        ? loadNameInsights(rawName)
        : loadNameInsights(rawName, country));
  const checkOffline = options.isOffline ?? isBrowserOffline;

  const chipBarSlot = el("div", { className: "min-w-0" });
  const renderChipBar = (): void => {
    chipBarSlot.replaceChildren(
      buildComparisonChipBar({
        names,
        country,
        isAdding,
        onToggleAdd,
        onRemove,
      }),
    );
  };
  renderChipBar();

  const bodySlot = el("div", { className: "min-w-0 space-y-4" });

  const card = el(
    "section",
    {
      id,
      className:
        "insights-card glass-card-highlight rounded-3xl p-4 sm:p-5 space-y-4 overflow-hidden",
      dataset: { comparisonCard: "true" },
    },
    chipBarSlot,
    bodySlot,
  );

  const renderLoading = (): void => {
    bodySlot.replaceChildren(
      el(
        "div",
        {
          className: "space-y-4 animate-pulse motion-reduce:animate-none",
          attrs: {
            role: "status",
            "aria-busy": "true",
            dir: getLocaleDir(),
            lang: getLocale(),
          },
          dataset: { insightsSkeleton: "true" },
        },
        el("span", { className: "sr-only", text: t("iCmpLoading") }),
        el("div", {
          className: "h-[160px] w-full rounded-2xl bg-slate-800/60 border border-slate-700/50",
        }),
        el(
          "div",
          { className: "space-y-2.5" },
          ...names.map(() => el("div", { className: "h-7 w-full rounded-lg bg-slate-800/50" })),
        ),
      ),
    );
  };

  const renderError = (offline: boolean): void => {
    const source = t(insightsDescriptor.shortNameKey);
    const retryBtn = el(
      "button",
      {
        className:
          "mt-4 min-h-[44px] px-6 rounded-full bg-amber-400 hover:bg-amber-300 text-slate-950 font-bold text-sm inline-flex items-center justify-center gap-2 transition",
        attrs: { type: "button" },
        dataset: { insightsRetryBtn: "true" },
        on: { click: () => void loadAll() },
      },
      icon(RotateCcw, "w-4 h-4 shrink-0"),
      el("span", { text: t("iRet") }),
    );
    bodySlot.replaceChildren(
      el(
        "div",
        {
          className:
            "rounded-2xl bg-slate-950/85 border border-slate-700/60 p-5 flex flex-col items-center text-center",
          dataset: { insightsError: "true" },
        },
        icon(offline ? WifiOff : TriangleAlert, "w-6 h-6 text-amber-400 mb-2"),
        el("p", {
          className: "text-sm font-bold text-white",
          text: t("iCmpError", { source }),
        }),
        retryBtn,
      ),
    );
  };

  const loadAll = async (): Promise<void> => {
    renderToken += 1;
    const myToken = renderToken;
    renderLoading();

    let results: (NameInsights | null)[];
    try {
      results = await Promise.all(names.map((name) => loader(name)));
    } catch (err) {
      reportDiagnostic("ui.name_insights", err, {
        failureStage: "load_comparison_insights",
        errorKind: classifyErrorKind(err),
      });
      if (disposed || myToken !== renderToken) return;
      renderError(checkOffline());
      return;
    }

    if (disposed || myToken !== renderToken) return;

    const rows: ComparisonRowData[] = names.map((name, index) => ({
      name,
      index,
      insights: results[index] ?? null,
    }));

    const series: TrendChartSeries[] = rows
      .filter((r): r is ComparisonRowData & { insights: NameInsights } =>
        Boolean(r.insights && r.insights.decades.length > 0),
      )
      .map((r) => ({
        name: r.insights.name || r.name,
        decades: r.insights.decades,
        color: getSeriesStyle(r.index).color,
      }));

    const firstWithDecades = rows.find(
      (r) => r.insights && r.insights.decades.length > 0,
    )?.insights;
    const yearRange =
      firstWithDecades?.attribution?.yearRange ??
      (firstWithDecades && firstWithDecades.decades.length > 0
        ? `${firstWithDecades.decades[0]?.startYear}–${firstWithDecades.decades[firstWithDecades.decades.length - 1]?.endYear}`
        : insightsDescriptor.yearRange);
    const shortSource = `${t(insightsDescriptor.shortNameKey)} (${yearRange})`;
    const sourceAttributionText = t("iSrc", { source: shortSource });
    const hasLatinShortSource = /[A-Za-z]/.test(shortSource);

    const fallbackStartYear = insightsDescriptor.decadeSpecs[0]?.startYear ?? 1949;
    const fallbackEndYear =
      insightsDescriptor.decadeSpecs[insightsDescriptor.decadeSpecs.length - 1]?.endYear ?? 2024;

    const chartEl =
      series.length > 0
        ? buildTrendChart(series, {
            startYear: fallbackStartYear,
            endYear: fallbackEndYear,
          })
        : null;

    const trendSection = chartEl
      ? el(
          "div",
          { className: "space-y-2", dataset: { insightsTrendSection: "true" } },
          el(
            "div",
            { className: "flex items-center justify-between gap-2 flex-wrap" },
            el(
              "div",
              { className: "inline-flex items-center gap-1.5 text-xs font-bold text-slate-200" },
              icon(TrendingUp, "w-3.5 h-3.5 text-amber-300 shrink-0"),
              el("span", { text: t("iTH", { range: yearRange }) }),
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
          chartEl,
        )
      : null;

    const tableEl = buildComparisonSummaryTable(rows, country);

    bodySlot.replaceChildren(
      el(
        "div",
        {
          className: "space-y-4 min-w-0",
          attrs: { dir: getLocaleDir(), lang: getLocale() },
          dataset: { insightsLoaded: "true", comparisonLoaded: "true" },
        },
        trendSection,
        tableEl,
      ),
    );
  };

  void loadAll();

  return {
    element: card,
    setAdding: (adding: boolean) => {
      isAdding = adding;
      renderChipBar();
    },
    dispose: () => {
      disposed = true;
      renderToken += 1;
    },
  };
}
