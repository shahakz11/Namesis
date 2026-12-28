/**
 * Generalized CBS Name Insights Spotlight Card (`#winner-insights-card` / `#podium-insights-card`).
 *
 * Displays rich official CBS (למ"ס) demographic & historical popularity insights
 * for any submitted round name or podium highlight name:
 * - Header with trophy/chart icon, dynamic winner vs non-winner heading, subtitle, total Israelis badge, and Peak Year pill
 * - Quick-select pill switcher (>= 44px touch targets) whenever 2+ candidate names exist
 * - External synchronization via `selectName(name)` and `onSelectName`
 * - Gender split horizontal bar (בנים / בנות) with percentages & formatted counts
 * - Population sector split horizontal bar & legend chips (יהודים / מוסלמים / נוצרים ערבים / דרוזים)
 * - Chronological (1949-2024) inline SVG area + smooth polyline + data points trend chart (`dir="ltr"`)
 *   built 100% with `document.createElementNS` (ZERO raw `innerHTML` XSS!), silently omitted when no decade data exists
 */

import {
  ChartColumn,
  Info,
  RotateCcw,
  Sparkles,
  TrendingUp,
  TriangleAlert,
  Trophy,
  Users,
} from "lucide";
import type { CountryCode } from "@/types";
import { DEFAULT_COUNTRY_CODE } from "@/types";
import {
  loadNameInsights,
  type NameInsights,
  type NameInsightsDecade,
} from "../../data/nameInsights";
import { announceAssertive, announcePolite } from "../announcer";
import { applyCountryTextAttributes, isolateCountryText } from "../bidi";
import { el, formatNumber, icon } from "../dom";

const SVG_NS = "http://www.w3.org/2000/svg";

let chartUidCounter = 0;

export interface NameInsightCandidate {
  name: string;
  playerNames: readonly string[];
  /** Optional chip label override (e.g. "🥇 נבו" or "את/ה • נועה"). Defaults to `name`. */
  chipLabel?: string;
  /** True for Rank 1 round winners (uses winner heading + trophy icon). */
  isWinner?: boolean;
  /** Optional subtitle detail appended after "נתוני הלמ״ס הרשמיים" (e.g. "הוגש ע״י שחק (את/ה)"). */
  subtitleDetail?: string;
}

export interface NameInsightsCardOptions {
  candidates: readonly NameInsightCandidate[];
  country?: CountryCode;
  loader?: (rawName: string) => Promise<NameInsights | null>;
  /** Card element id (defaults to "winner-insights-card"). */
  id?: string;
  /** Initial candidate name to select (defaults to the first candidate). */
  initialSelectedName?: string;
  /** Accessible label for the switcher pill group. */
  switcherAriaLabel?: string;
  /** Fired whenever the active candidate changes via chip click or `selectName()`. */
  onSelectName?: (name: string, candidate: NameInsightCandidate) => void;
}

export interface NameInsightsCardHandle {
  element: HTMLElement;
  /** Programmatically selects a candidate by name and loads its insights. */
  selectName: (name: string) => boolean;
  /** Returns the currently selected candidate name, or `null` if none exist. */
  getSelectedName: () => string | null;
  dispose: () => void;
}

type SectorKey = keyof NonNullable<NameInsights["sectors"]>;

interface SectorMeta {
  key: SectorKey;
  label: string;
  barClass: string;
  dotClass: string;
  chipClass: string;
}

const SECTOR_META: readonly SectorMeta[] = [
  {
    key: "jewish",
    label: "יהודים",
    barClass: "bg-indigo-400",
    dotClass: "bg-indigo-400",
    chipClass: "border-indigo-400/35 bg-indigo-500/15 text-indigo-100",
  },
  {
    key: "muslim",
    label: "מוסלמים",
    barClass: "bg-emerald-400",
    dotClass: "bg-emerald-400",
    chipClass: "border-emerald-400/35 bg-emerald-500/15 text-emerald-100",
  },
  {
    key: "christian",
    label: "נוצרים ערבים",
    barClass: "bg-amber-400",
    dotClass: "bg-amber-400",
    chipClass: "border-amber-400/35 bg-amber-500/15 text-amber-100",
  },
  {
    key: "druze",
    label: "דרוזים",
    barClass: "bg-violet-400",
    dotClass: "bg-violet-400",
    chipClass: "border-violet-400/35 bg-violet-500/15 text-violet-100",
  },
];

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {},
  text?: string,
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) {
    node.setAttribute(key, String(value));
  }
  if (text !== undefined) {
    node.textContent = text;
  }
  return node;
}

function formatSharePct(part: number, total: number): string {
  if (total <= 0 || part <= 0) return "0%";
  const raw = (part / total) * 100;
  if (raw < 1) return "<1%";
  return `${Math.round(raw)}%`;
}

/**
 * Builds a smooth cubic Bezier SVG path through a list of points using
 * Catmull-Rom-to-Bezier tangents clamped cleanly to avoid overshooting below the baseline.
 */
function buildSmoothLinePath(
  points: readonly { x: number; y: number }[],
  minY: number,
  maxY: number,
): string {
  const first = points[0];
  if (!first) return "";
  if (points.length === 1) {
    return `M ${first.x.toFixed(1)} ${first.y.toFixed(1)}`;
  }

  const clampY = (y: number): number => Math.max(minY, Math.min(maxY, y));
  let d = `M ${first.x.toFixed(1)} ${first.y.toFixed(1)}`;

  for (let i = 0; i < points.length - 1; i += 1) {
    const p1 = points[i];
    const p2 = points[i + 1];
    if (!p1 || !p2) continue;
    const p0 = points[Math.max(0, i - 1)] ?? p1;
    const p3 = points[Math.min(points.length - 1, i + 2)] ?? p2;

    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp1y = clampY(p1.y + (p2.y - p0.y) / 6);
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    const cp2y = clampY(p2.y - (p3.y - p1.y) / 6);

    d += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
  }

  return d;
}

function buildTrendChart(
  decades: readonly NameInsightsDecade[],
  name: string,
  isUs = false,
): HTMLElement | null {
  const maxCount = decades.reduce((acc, d) => Math.max(acc, d.count), 0);

  if (decades.length === 0 || maxCount <= 0) {
    return null;
  }

  chartUidCounter += 1;
  const uid = chartUidCounter;
  const areaGradId = `insights-area-grad-${uid}`;
  const lineGradId = `insights-line-grad-${uid}`;
  const summaryId = `insights-trend-summary-${uid}`;

  const startYear = decades[0]?.startYear ?? (isUs ? 1880 : 1949);
  const endYear = decades[decades.length - 1]?.endYear ?? (isUs ? 2025 : 2024);

  const width = 360;
  const height = 160;
  const padLeft = 22;
  const padRight = 22;
  const padTop = 30;
  const plotBottom = 124;
  const plotHeight = plotBottom - padTop;
  const plotWidth = width - padLeft - padRight;

  const stepX = decades.length > 1 ? plotWidth / (decades.length - 1) : 0;

  let peakIndex = 0;
  let peakDecadeCount = decades[0]?.count ?? 0;
  for (let i = 1; i < decades.length; i += 1) {
    const entry = decades[i];
    if (entry && entry.count > peakDecadeCount) {
      peakIndex = i;
      peakDecadeCount = entry.count;
    }
  }

  const points = decades.map((d, idx) => {
    const x = decades.length === 1 ? width / 2 : padLeft + idx * stepX;
    const ratio = maxCount > 0 ? d.count / maxCount : 0;
    const y = plotBottom - ratio * plotHeight;
    return { x, y, decade: d };
  });

  const svg = svgEl("svg", {
    viewBox: `0 0 ${width} ${height}`,
    class: "insights-chart-svg w-full h-auto block",
    role: "img",
    lang: isUs ? "en" : "he",
    "aria-label": isUs
      ? `Popularity trend from ${startYear} to ${endYear} for ${name}`
      : `גרף פופולריות לאורך השנים ${startYear} עד ${endYear} עבור ${name}`,
    "aria-describedby": summaryId,
  });

  // Gradients
  const defs = svgEl("defs");

  const areaGrad = svgEl("linearGradient", {
    id: areaGradId,
    x1: "0",
    y1: "0",
    x2: "0",
    y2: "1",
  });
  areaGrad.append(
    svgEl("stop", { offset: "0%", "stop-color": "#fbbf24", "stop-opacity": "0.38" }),
    svgEl("stop", { offset: "55%", "stop-color": "#a78bfa", "stop-opacity": "0.18" }),
    svgEl("stop", { offset: "100%", "stop-color": "#a78bfa", "stop-opacity": "0.0" }),
  );

  const lineGrad = svgEl("linearGradient", {
    id: lineGradId,
    x1: "0",
    y1: "0",
    x2: "1",
    y2: "0",
  });
  lineGrad.append(
    svgEl("stop", { offset: "0%", "stop-color": "#a78bfa" }),
    svgEl("stop", { offset: "50%", "stop-color": "#f472b6" }),
    svgEl("stop", { offset: "100%", "stop-color": "#fbbf24" }),
  );

  defs.append(areaGrad, lineGrad);
  svg.appendChild(defs);

  // Subtle horizontal gridlines (100%, 50%, baseline 0%)
  for (const frac of [0, 0.5, 1]) {
    const gy = plotBottom - frac * plotHeight;
    svg.appendChild(
      svgEl("line", {
        x1: padLeft,
        y1: gy.toFixed(1),
        x2: width - padRight,
        y2: gy.toFixed(1),
        stroke: frac === 0 ? "rgba(148, 163, 184, 0.28)" : "rgba(148, 163, 184, 0.14)",
        "stroke-width": "1",
        "stroke-dasharray": frac === 0 ? "none" : "3 4",
      }),
    );
  }

  // Smooth curve + area fill
  const linePathD = buildSmoothLinePath(points, padTop, plotBottom);
  const firstPt = points[0];
  const lastPt = points[points.length - 1];
  if (firstPt && lastPt) {
    const areaPathD = `${linePathD} L ${lastPt.x.toFixed(1)} ${plotBottom.toFixed(1)} L ${firstPt.x.toFixed(1)} ${plotBottom.toFixed(1)} Z`;

    svg.appendChild(
      svgEl("path", {
        d: areaPathD,
        fill: `url(#${areaGradId})`,
        class: "insights-chart-area",
      }),
    );
  }

  svg.appendChild(
    svgEl("path", {
      d: linePathD,
      fill: "none",
      stroke: `url(#${lineGradId})`,
      "stroke-width": "2.75",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
      class: "insights-chart-line",
    }),
  );

  // Data points & X-axis decade labels
  points.forEach((pt, idx) => {
    const isPeak = idx === peakIndex;

    if (isPeak) {
      svg.appendChild(
        svgEl("circle", {
          cx: pt.x.toFixed(1),
          cy: pt.y.toFixed(1),
          r: "8.5",
          fill: "rgba(251, 191, 36, 0.22)",
          class: "insights-peak-halo",
        }),
      );
    }

    const dot = svgEl("circle", {
      cx: pt.x.toFixed(1),
      cy: pt.y.toFixed(1),
      r: isPeak ? "4.6" : "3.2",
      fill: isPeak ? "#fbbf24" : "#e2e8f0",
      stroke: isPeak ? "#0f172a" : "#6366f1",
      "stroke-width": isPeak ? "2" : "1.5",
      "data-decade-point": pt.decade.shortLabel,
    });
    dot.appendChild(svgEl("title", {}, `${pt.decade.label}: ${formatNumber(pt.decade.count)}`));
    svg.appendChild(dot);

    if (isPeak) {
      const labelHalfMargin = 54;
      const labelX = Math.max(labelHalfMargin, Math.min(width - labelHalfMargin, pt.x));
      const labelY = Math.max(15, pt.y - 12);
      svg.appendChild(
        svgEl(
          "text",
          {
            x: labelX.toFixed(1),
            y: labelY.toFixed(1),
            "text-anchor": "middle",
            direction: isUs ? "ltr" : "rtl",
            fill: "#fde68a",
            "font-size": "11",
            "font-weight": "800",
            "data-peak-decade-label": "true",
          },
          isUs
            ? `${formatNumber(pt.decade.count)} / decade`
            : `${formatNumber(pt.decade.count)} בעשור`,
        ),
      );
    }

    const showXAxisTick = decades.length <= 10 || idx % 2 === 0 || idx === decades.length - 1;
    if (showXAxisTick) {
      svg.appendChild(
        svgEl(
          "text",
          {
            x: pt.x.toFixed(1),
            y: String(height - 12),
            "text-anchor": "middle",
            fill: isPeak ? "#fde68a" : "#94a3b8",
            "font-size": decades.length > 10 ? "9" : "10",
            "font-weight": isPeak ? "800" : "600",
          },
          pt.decade.shortLabel,
        ),
      );
    }
  });

  const srSummary = el(
    "ul",
    {
      id: summaryId,
      className: "sr-only",
      attrs: { dir: isUs ? "ltr" : "rtl", lang: isUs ? "en" : "he" },
      dataset: { insightsTrendSummary: "true" },
    },
    ...decades.map((d) =>
      el("li", {
        text: `${d.label}: ${formatNumber(d.count)}`,
      }),
    ),
  );

  return el(
    "div",
    {
      className:
        "rounded-2xl border border-slate-700/60 bg-slate-950/65 px-2.5 pt-2 pb-1.5 w-full overflow-hidden",
      attrs: { dir: "ltr", lang: isUs ? "en" : "he" },
    },
    svg,
    srSummary,
  );
}

/**
 * Renders the full demographic & historical insights body for a single `NameInsights` record.
 * Exported for direct unit testing as well as internal use by `createNameInsightsCard`.
 */
export function buildNameInsightsBody(insights: NameInsights): HTMLElement {
  const isUs = insights.country === "US" || insights.attribution?.metricKind === "births";
  const yearRange =
    insights.attribution?.yearRange ??
    (insights.decades.length > 0
      ? `${insights.decades[0]?.startYear}–${insights.decades[insights.decades.length - 1]?.endYear}`
      : isUs
        ? "1880–2025"
        : "1949–2024");
  const shortSource =
    insights.attribution?.shortSource ?? (isUs ? `SSA (${yearRange})` : `למ״ס (${yearRange})`);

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
      el("span", {
        text: isUs
          ? `${formatNumber(insights.total)} SSA births (${yearRange})`
          : `${formatNumber(insights.total)} אנשים בישראל`,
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
            text: isUs
              ? `Peak year: ${insights.peakYear} (${formatNumber(insights.peakYearCount)})`
              : `שיא פופולריות: ${insights.peakYear} (${formatNumber(insights.peakYearCount)})`,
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
            text: isUs ? "Gender split" : "פיצול זכר / נקבה",
          }),
          el(
            "div",
            {
              className:
                "w-full h-3 rounded-full bg-slate-950/85 border border-slate-700/60 overflow-hidden flex",
              attrs: {
                role: "img",
                "aria-label": isUs
                  ? `Gender split: Male ${maleShare}, Female ${femaleShare}`
                  : `פיצול מגדרי: בנים ${maleShare}, בנות ${femaleShare}`,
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
                isUs ? "Male " : "בנים ",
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
                isUs ? "Female " : "בנות ",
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
        count: sectors[meta.key],
      })).filter((entry) => entry.count > 0)
    : [];

  const sectorAriaLabel = `פיצול לפי אוכלוסייה: ${activeSectors
    .map(({ meta, count }) => `${meta.label} ${formatSharePct(count, sectorTotal)}`)
    .join(", ")}`;

  const sectorSection =
    activeSectors.length > 0
      ? el(
          "div",
          { className: "space-y-2", dataset: { insightsSectorSection: "true" } },
          el("div", {
            className: "text-xs font-bold text-slate-300",
            text: "פיצול לפי אוכלוסייה",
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
            ...activeSectors.map(({ meta, count }) =>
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
                  `${meta.label} `,
                  el("bdi", { attrs: { dir: "ltr" }, text: formatSharePct(count, sectorTotal) }),
                  ` (${formatNumber(count)})`,
                ),
              ),
            ),
          ),
        )
      : null;

  // Historical Popularity Chart Section (silently omitted when no decade data exists)
  const trendChartEl = buildTrendChart(insights.decades, insights.name, isUs);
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
              text: isUs
                ? `Popularity trend (${yearRange})`
                : `גרף פופולריות לאורך השנים (${yearRange})`,
            }),
          ),
          el("span", {
            className: "text-[11px] font-semibold text-slate-400",
            dataset: { insightsAttribution: "true" },
            text: isUs ? `Source: ${shortSource}` : `מקור: ${shortSource}`,
          }),
        ),
        trendChartEl,
      )
    : null;

  return applyCountryTextAttributes(
    el(
      "div",
      { className: "space-y-4 min-w-0", dataset: { insightsLoaded: "true" } },
      badgesRow,
      genderSection,
      sectorSection,
      trendSection,
    ),
    isUs ? "US" : "IL",
  );
}

function renderCandidateHeading(
  headingEl: HTMLElement,
  candidate: NameInsightCandidate | undefined,
  country: CountryCode = DEFAULT_COUNTRY_CODE,
  displayName?: string,
): void {
  if (!candidate) {
    headingEl.replaceChildren("מאחורי השם");
    return;
  }
  const name = displayName || candidate.name;
  const prefix = candidate.isWinner ? "מאחורי השם המנצח" : "מאחורי השם";
  headingEl.replaceChildren(`${prefix}: `, isolateCountryText(name, country));
}

function renderCandidateSubtitle(
  subtitleEl: HTMLElement,
  candidate: NameInsightCandidate | undefined,
  country: CountryCode = DEFAULT_COUNTRY_CODE,
): void {
  const sourceLabel =
    country === "US" ? "Official U.S. SSA Data (1880–2025)" : "נתוני הלמ״ס הרשמיים";
  const sourceNode = country === "US" ? isolateCountryText(sourceLabel, country) : sourceLabel;
  if (candidate?.subtitleDetail) {
    subtitleEl.replaceChildren(sourceNode, " • ", candidate.subtitleDetail);
    return;
  }
  subtitleEl.replaceChildren(sourceNode);
}

/**
 * Creates the async-loading CBS Name Insights card component for Results and Podium screens.
 * Supports multi-name switching with >=44px pill buttons, external selection synchronization
 * via `selectName()` / `onSelectName`, and guards against stale async responses via a
 * monotonic render token + `dispose()`.
 */
export function createNameInsightsCard(options: NameInsightsCardOptions): NameInsightsCardHandle {
  const {
    candidates,
    country = DEFAULT_COUNTRY_CODE,
    loader: customLoader,
    id = "winner-insights-card",
    initialSelectedName,
    switcherAriaLabel,
    onSelectName,
  } = options;
  const isUs = country === "US";
  const loader =
    customLoader ??
    ((rawName: string) =>
      country === DEFAULT_COUNTRY_CODE
        ? loadNameInsights(rawName)
        : loadNameInsights(rawName, country));
  let disposed = false;
  let renderToken = 0;

  const initialIdx = initialSelectedName
    ? Math.max(
        0,
        candidates.findIndex((c) => c.name === initialSelectedName),
      )
    : 0;
  let selectedIndex = candidates.length > 0 ? initialIdx : -1;

  const allWinners = candidates.length > 0 && candidates.every((c) => Boolean(c.isWinner));
  const initialCandidate = selectedIndex >= 0 ? candidates[selectedIndex] : undefined;

  const headerIconBox = el(
    "span",
    {
      className:
        "w-9 h-9 rounded-xl bg-amber-400/20 border border-amber-400/40 text-amber-300 flex items-center justify-center shrink-0",
      attrs: { "aria-hidden": "true" },
    },
    icon(initialCandidate?.isWinner ? Trophy : ChartColumn, "w-4 h-4"),
  );

  const headingTitle = el("h2", {
    className: "text-base sm:text-lg font-black text-white break-words min-w-0",
  });
  renderCandidateHeading(headingTitle, initialCandidate, country);

  const subtitleText = el("span");
  renderCandidateSubtitle(subtitleText, initialCandidate, country);

  const syncHeaderForCandidate = (
    candidate: NameInsightCandidate | undefined,
    displayName?: string,
  ): void => {
    renderCandidateHeading(headingTitle, candidate, country, displayName);
    renderCandidateSubtitle(subtitleText, candidate, country);
    headerIconBox.replaceChildren(icon(candidate?.isWinner ? Trophy : ChartColumn, "w-4 h-4"));
  };

  const headerRow = el(
    "div",
    { className: "flex items-center gap-2.5 min-w-0" },
    headerIconBox,
    el(
      "div",
      { className: "min-w-0 flex-1" },
      headingTitle,
      el(
        "div",
        {
          className: "inline-flex items-center gap-1 text-[11px] font-bold text-indigo-200/90",
        },
        icon(ChartColumn, "w-3 h-3 text-indigo-300 shrink-0"),
        subtitleText,
      ),
    ),
  );

  const switcherButtons: HTMLButtonElement[] = [];
  const switcherRow =
    candidates.length > 1
      ? el(
          "div",
          {
            className: "flex flex-wrap items-center gap-2",
            attrs: {
              role: "group",
              lang: isUs && !switcherAriaLabel ? "en" : undefined,
              "aria-label":
                switcherAriaLabel ??
                (isUs
                  ? allWinners
                    ? "Select winning name to view SSA insights"
                    : "Select name to view SSA insights"
                  : allWinners
                    ? "בחירת שם מנצח להצגת נתונים"
                    : "בחירת שם להצגת נתוני למ״ס"),
            },
          },
          ...candidates.map((candidate, idx) => {
            const btn = el("button", {
              className: "",
              text: candidate.chipLabel ?? candidate.name,
              attrs: {
                type: "button",
                "aria-pressed": String(idx === selectedIndex),
              },
              dataset: {
                winnerSwitchIndex: String(idx),
                insightSwitchName: candidate.name,
              },
              on: {
                click: () => {
                  selectIndex(idx);
                },
              },
            });
            if (isUs && !candidate.chipLabel) {
              applyCountryTextAttributes(btn, country);
            }
            switcherButtons.push(btn);
            return btn;
          }),
        )
      : null;

  const syncSwitcherStyles = (): void => {
    switcherButtons.forEach((btn, idx) => {
      const active = idx === selectedIndex;
      btn.setAttribute("aria-pressed", String(active));
      btn.className = active
        ? "min-h-[44px] px-4 rounded-full bg-amber-400 text-slate-950 border border-amber-300 font-black text-sm shadow-[0_4px_16px_rgba(251,191,36,0.28)] transition active:scale-[0.98]"
        : "min-h-[44px] px-4 rounded-full bg-slate-900/75 hover:bg-slate-800 text-slate-200 border border-slate-700/80 font-bold text-sm transition active:scale-[0.98]";
    });
  };
  syncSwitcherStyles();

  const bodySlot = el("div", { className: "min-w-0" });

  const card = el(
    "section",
    {
      id,
      className:
        "insights-card glass-card-highlight rounded-3xl p-4 sm:p-5 space-y-4 overflow-hidden",
    },
    headerRow,
    switcherRow,
    bodySlot,
  );

  const buildSkeletonOutlines = (animated: boolean): HTMLElement =>
    el(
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
      // Sector bar placeholder (IL only)
      isUs
        ? null
        : el(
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
          ),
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

  const renderLoading = (candidate: NameInsightCandidate): void => {
    const loadingLabel = isUs
      ? candidate.isWinner
        ? "Loading SSA insights for the winning name..."
        : `Loading SSA insights for ${candidate.name}...`
      : candidate.isWinner
        ? "טוען נתוני למ״ס על השם המנצח..."
        : `טוען נתוני למ״ס עבור ${candidate.name}...`;
    bodySlot.replaceChildren(
      applyCountryTextAttributes(
        el(
          "div",
          {
            className: "min-h-[420px]",
            attrs: { role: "status", "aria-busy": "true" },
            dataset: { insightsSkeleton: "true" },
          },
          el("span", {
            className: "sr-only",
            text: loadingLabel,
          }),
          buildSkeletonOutlines(true),
        ),
        country,
      ),
    );
  };

  const renderError = (idx: number, candidateName: string): void => {
    const retryBtn = el(
      "button",
      {
        className:
          "mt-5 min-h-[44px] px-7 rounded-full bg-amber-400 hover:bg-amber-300 text-slate-950 font-bold text-sm shadow-[0_4px_16px_rgba(251,191,36,0.25)] inline-flex items-center justify-center gap-2 transition active:scale-[0.98]",
        attrs: {
          type: "button",
          "aria-label": isUs
            ? `Retry loading SSA insights for ${candidateName}`
            : `נסה שוב לטעון את נתוני הלמ״ס עבור ${candidateName}`,
        },
        dataset: { insightsRetry: "true", insightsRetryBtn: "true" },
        on: {
          click: () => {
            void loadCandidate(idx);
          },
        },
      },
      icon(RotateCcw, "w-4 h-4 shrink-0"),
      el("span", { text: isUs ? "Try again" : "נסה שוב" }),
    );

    bodySlot.replaceChildren(
      applyCountryTextAttributes(
        el(
          "div",
          {
            className:
              "relative min-h-[420px] rounded-2xl overflow-hidden flex items-center justify-center",
            dataset: { insightsError: "true" },
          },
          buildSkeletonOutlines(false),
          el(
            "div",
            {
              className:
                "relative z-10 w-full rounded-2xl bg-slate-950/92 border border-slate-700/60 shadow-[0_12px_32px_rgba(0,0,0,0.55)] p-5 flex flex-col items-center text-center",
            },
            el(
              "div",
              {
                className:
                  "w-12 h-12 rounded-2xl bg-amber-500/15 border border-amber-400/25 flex items-center justify-center mb-3.5",
                attrs: { "aria-hidden": "true" },
              },
              icon(TriangleAlert, "w-6 h-6 text-amber-400"),
            ),
            el("h3", {
              className: "text-base font-bold text-white leading-snug",
              text: isUs ? "Could not load SSA insights" : "לא הצלחנו לטעון את נתוני הלמ״ס",
            }),
            el("p", {
              className: "text-xs text-slate-400 mt-1.5 leading-relaxed max-w-[240px]",
              text: isUs
                ? "You can try again without leaving the game"
                : "אפשר לנסות שוב בלי לעזוב את המשחק",
            }),
            retryBtn,
          ),
        ),
        country,
      ),
    );
  };

  const renderEmpty = (candidateName: string): void => {
    bodySlot.replaceChildren(
      applyCountryTextAttributes(
        el(
          "div",
          {
            className:
              "relative min-h-[420px] rounded-2xl overflow-hidden flex items-center justify-center",
            dataset: { insightsEmpty: "true", insightsNoData: "true" },
          },
          buildSkeletonOutlines(false),
          el(
            "div",
            {
              className:
                "relative z-10 w-full rounded-2xl bg-slate-950/92 border border-slate-700/60 shadow-[0_12px_32px_rgba(0,0,0,0.55)] p-5 flex flex-col items-center text-center",
            },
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
              text: isUs
                ? `No SSA data available for ${candidateName}`
                : `אין נתוני למ״ס זמינים עבור ${candidateName}`,
            }),
            el("p", {
              className: "text-xs text-slate-400 mt-1.5 leading-relaxed max-w-[260px]",
              text: isUs
                ? allWinners
                  ? "Select another winning name above to view insights"
                  : "Select another name above to view insights"
                : allWinners
                  ? "ניתן לבחור שם מנצח אחר למעלה כדי לצפות בנתונים"
                  : "ניתן לבחור שם אחר למעלה כדי לצפות בנתונים",
            }),
          ),
        ),
        country,
      ),
    );
  };

  const loadCandidate = async (idx: number): Promise<void> => {
    const candidate = candidates[idx];
    if (!candidate) {
      card.hidden = true;
      return;
    }

    renderToken += 1;
    const myToken = renderToken;
    syncHeaderForCandidate(candidate);
    card.hidden = false;
    renderLoading(candidate);
    announcePolite(
      isUs
        ? `Loading SSA insights for ${candidate.name}...`
        : `טוען נתוני למ״ס עבור ${candidate.name}...`,
    );

    let insights: NameInsights | null = null;
    let loadFailed = false;
    try {
      insights = await loader(candidate.name);
    } catch {
      loadFailed = true;
    }

    if (disposed || myToken !== renderToken) return;

    if (loadFailed) {
      card.hidden = false;
      renderError(idx, candidate.name);
      announceAssertive(
        isUs
          ? `Could not load SSA insights for ${candidate.name}`
          : `לא הצלחנו לטעון את נתוני הלמ״ס עבור ${candidate.name}`,
      );
      return;
    }

    if (!insights || insights.total <= 0) {
      if (candidates.length <= 1) {
        card.hidden = true;
        bodySlot.replaceChildren();
      } else {
        renderEmpty(candidate.name);
        announcePolite(
          isUs
            ? `No SSA data available for ${candidate.name}`
            : `אין נתוני למ״ס זמינים עבור ${candidate.name}`,
        );
      }
      return;
    }

    const displayName = insights.name || candidate.name;
    syncHeaderForCandidate(candidate, displayName);
    bodySlot.replaceChildren(buildNameInsightsBody(insights));
    announcePolite(
      isUs ? `Loaded SSA insights for ${displayName}` : `נטענו נתוני למ״ס עבור ${displayName}`,
    );
  };

  const selectIndex = (idx: number): boolean => {
    const candidate = candidates[idx];
    if (!candidate) return false;
    if (idx === selectedIndex) {
      syncSwitcherStyles();
      return true;
    }
    selectedIndex = idx;
    syncSwitcherStyles();
    onSelectName?.(candidate.name, candidate);
    void loadCandidate(idx);
    return true;
  };

  const selectName = (name: string): boolean => {
    const trimmed = name.trim();
    if (!trimmed) return false;
    const idx = candidates.findIndex((c) => c.name === trimmed);
    if (idx < 0) return false;
    return selectIndex(idx);
  };

  const getSelectedName = (): string | null => {
    const candidate = selectedIndex >= 0 ? candidates[selectedIndex] : undefined;
    return candidate ? candidate.name : null;
  };

  if (candidates.length === 0) {
    card.hidden = true;
  } else {
    void loadCandidate(selectedIndex);
  }

  return {
    element: card,
    selectName,
    getSelectedName,
    dispose: () => {
      disposed = true;
      renderToken += 1;
    },
  };
}
