/**
 * Chronological inline SVG trend chart (`dir="ltr"`) for Name Insights.
 * Built 100% with `document.createElementNS` (zero `innerHTML`).
 */

import { getLocale, getLocaleDir, t } from "@/i18n";
import type { NameInsightsDecade } from "../../../data/nameInsights";
import { el, formatNumber } from "../../dom";

const SVG_NS = "http://www.w3.org/2000/svg";

let chartUidCounter = 0;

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

export const COMPARISON_SERIES_COLORS = ["#fbbf24", "#38bdf8", "#fb7185"] as const;

export interface TrendChartSeries {
  readonly name: string;
  readonly decades: readonly NameInsightsDecade[];
  readonly color?: string;
}

function buildSingleSeriesTrendChart(
  decades: readonly NameInsightsDecade[],
  name: string,
  fallbackRange?: { startYear: number; endYear: number },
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

  const startYear = decades[0]?.startYear ?? fallbackRange?.startYear ?? 1949;
  const endYear = decades[decades.length - 1]?.endYear ?? fallbackRange?.endYear ?? 2024;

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

  const locale = getLocale();
  const dir = getLocaleDir(locale);

  const svg = svgEl("svg", {
    viewBox: `0 0 ${width} ${height}`,
    class: "insights-chart-svg w-full h-auto block",
    role: "img",
    lang: locale,
    "aria-label": t("iTA", { start: startYear, end: endYear, name }),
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
            direction: dir,
            fill: "#fde68a",
            "font-size": "11",
            "font-weight": "800",
            "data-peak-decade-label": "true",
          },
          t("iTP", { count: formatNumber(pt.decade.count) }),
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
      attrs: { dir, lang: locale },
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
      attrs: { dir: "ltr", lang: locale },
    },
    svg,
    srSummary,
  );
}

function buildMultiSeriesTrendChart(
  seriesList: readonly TrendChartSeries[],
  fallbackRange?: { startYear: number; endYear: number },
): HTMLElement | null {
  const validSeries = seriesList.filter((s) => s.decades.length > 0).slice(0, 3);
  if (validSeries.length === 0) return null;
  if (validSeries.length === 1) {
    const only = validSeries[0];
    return only ? buildSingleSeriesTrendChart(only.decades, only.name, fallbackRange) : null;
  }

  let sharedMaxCount = 0;
  for (const series of validSeries) {
    for (const d of series.decades) {
      if (d.count > sharedMaxCount) {
        sharedMaxCount = d.count;
      }
    }
  }
  if (sharedMaxCount <= 0) return null;

  const axisDecades = validSeries.reduce(
    (longest, s) => (s.decades.length > longest.length ? s.decades : longest),
    validSeries[0]?.decades ?? [],
  );
  if (axisDecades.length === 0) return null;

  chartUidCounter += 1;
  const uid = chartUidCounter;
  const areaGradId = `insights-compare-area-grad-${uid}`;
  const summaryId = `insights-trend-summary-${uid}`;

  const startYear = axisDecades[0]?.startYear ?? fallbackRange?.startYear ?? 1949;
  const endYear = axisDecades[axisDecades.length - 1]?.endYear ?? fallbackRange?.endYear ?? 2024;

  const width = 360;
  const height = 160;
  const padLeft = 22;
  const padRight = 22;
  const padTop = 30;
  const plotBottom = 124;
  const plotHeight = plotBottom - padTop;
  const plotWidth = width - padLeft - padRight;
  const stepX = axisDecades.length > 1 ? plotWidth / (axisDecades.length - 1) : 0;

  const locale = getLocale();
  const dir = getLocaleDir(locale);
  const seriesNames = validSeries.map((s) => s.name).join(", ");

  const svg = svgEl("svg", {
    viewBox: `0 0 ${width} ${height}`,
    class: "insights-chart-svg w-full h-auto block",
    role: "img",
    lang: locale,
    "aria-label": t("iTAM", { start: startYear, end: endYear, names: seriesNames }),
    "aria-describedby": summaryId,
    "data-multi-series-chart": "true",
  });

  const primaryColor = validSeries[0]?.color ?? COMPARISON_SERIES_COLORS[0];
  const defs = svgEl("defs");
  const areaGrad = svgEl("linearGradient", {
    id: areaGradId,
    x1: "0",
    y1: "0",
    x2: "0",
    y2: "1",
  });
  areaGrad.append(
    svgEl("stop", { offset: "0%", "stop-color": primaryColor, "stop-opacity": "0.22" }),
    svgEl("stop", { offset: "100%", "stop-color": primaryColor, "stop-opacity": "0.0" }),
  );
  defs.append(areaGrad);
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

  interface ComputedSeries {
    readonly series: TrendChartSeries;
    readonly index: number;
    readonly color: string;
    readonly points: readonly { x: number; y: number; decade: NameInsightsDecade }[];
    readonly peakIndex: number;
    readonly peakCount: number;
  }

  const computed: ComputedSeries[] = validSeries.map((series, index) => {
    const color =
      series.color ??
      COMPARISON_SERIES_COLORS[index % COMPARISON_SERIES_COLORS.length] ??
      "#fbbf24";
    let peakIndex = 0;
    let peakCount = series.decades[0]?.count ?? 0;
    const points = series.decades.map((d, idx) => {
      if (d.count > peakCount) {
        peakIndex = idx;
        peakCount = d.count;
      }
      const x = axisDecades.length === 1 ? width / 2 : padLeft + idx * stepX;
      const ratio = sharedMaxCount > 0 ? d.count / sharedMaxCount : 0;
      const y = plotBottom - ratio * plotHeight;
      return { x, y, decade: d };
    });
    return { series, index, color, points, peakIndex, peakCount };
  });

  // Subtle area fill under primary series
  const primary = computed[0];
  if (primary && primary.points.length > 0) {
    const primaryLineD = buildSmoothLinePath(primary.points, padTop, plotBottom);
    const firstPt = primary.points[0];
    const lastPt = primary.points[primary.points.length - 1];
    if (firstPt && lastPt) {
      const areaPathD = `${primaryLineD} L ${lastPt.x.toFixed(1)} ${plotBottom.toFixed(1)} L ${firstPt.x.toFixed(1)} ${plotBottom.toFixed(1)} Z`;
      svg.appendChild(
        svgEl("path", {
          d: areaPathD,
          fill: `url(#${areaGradId})`,
          class: "insights-chart-area",
        }),
      );
    }
  }

  // Draw curves in reverse order so primary series (index 0) renders crispest on top
  for (let i = computed.length - 1; i >= 0; i -= 1) {
    const item = computed[i];
    if (!item || item.points.length === 0) continue;
    const lineD = buildSmoothLinePath(item.points, padTop, plotBottom);
    svg.appendChild(
      svgEl("path", {
        d: lineD,
        fill: "none",
        stroke: item.color,
        "stroke-width": item.index === 0 ? "2.5" : "2.15",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
        class: "insights-chart-line",
        "data-series-index": String(item.index),
        "data-series-name": item.series.name,
      }),
    );
  }

  // Draw peak markers for each series & find overall highest peak for top label
  let overallPeak: { x: number; y: number; count: number; color: string } | null = null;
  for (const item of computed) {
    const peakPt = item.points[item.peakIndex];
    if (!peakPt || item.peakCount <= 0) continue;

    if (!overallPeak || item.peakCount > overallPeak.count) {
      overallPeak = {
        x: peakPt.x,
        y: peakPt.y,
        count: item.peakCount,
        color: item.color,
      };
    }

    svg.appendChild(
      svgEl("circle", {
        cx: peakPt.x.toFixed(1),
        cy: peakPt.y.toFixed(1),
        r: "7.5",
        fill: item.color,
        "fill-opacity": "0.2",
        class: "insights-peak-halo",
      }),
    );

    const dot = svgEl("circle", {
      cx: peakPt.x.toFixed(1),
      cy: peakPt.y.toFixed(1),
      r: item.index === 0 ? "4.5" : "4",
      fill: item.color,
      stroke: "#0f172a",
      "stroke-width": "2",
      "data-series-peak": item.series.name,
      "data-decade-point": peakPt.decade.shortLabel,
    });
    dot.appendChild(
      svgEl(
        "title",
        {},
        `${item.series.name} — ${peakPt.decade.label}: ${formatNumber(peakPt.decade.count)}`,
      ),
    );
    svg.appendChild(dot);
  }

  if (overallPeak) {
    const labelHalfMargin = 54;
    const labelX = Math.max(labelHalfMargin, Math.min(width - labelHalfMargin, overallPeak.x));
    const labelY = Math.max(15, overallPeak.y - 12);
    svg.appendChild(
      svgEl(
        "text",
        {
          x: labelX.toFixed(1),
          y: labelY.toFixed(1),
          "text-anchor": "middle",
          direction: dir,
          fill: overallPeak.color,
          "font-size": "11",
          "font-weight": "800",
          "data-peak-decade-label": "true",
        },
        t("iTP", { count: formatNumber(overallPeak.count) }),
      ),
    );
  }

  // Shared X-axis decade labels
  axisDecades.forEach((d, idx) => {
    const showXAxisTick =
      axisDecades.length <= 10 || idx % 2 === 0 || idx === axisDecades.length - 1;
    if (!showXAxisTick) return;
    const x = axisDecades.length === 1 ? width / 2 : padLeft + idx * stepX;
    svg.appendChild(
      svgEl(
        "text",
        {
          x: x.toFixed(1),
          y: String(height - 12),
          "text-anchor": "middle",
          fill: "#94a3b8",
          "font-size": axisDecades.length > 10 ? "9" : "10",
          "font-weight": "600",
        },
        d.shortLabel,
      ),
    );
  });

  const srItems: HTMLElement[] = [];
  for (const item of computed) {
    for (const pt of item.points) {
      srItems.push(
        el("li", {
          text: `${item.series.name} — ${pt.decade.label}: ${formatNumber(pt.decade.count)}`,
        }),
      );
    }
  }

  const srSummary = el(
    "ul",
    {
      id: summaryId,
      className: "sr-only",
      attrs: { dir, lang: locale },
      dataset: { insightsTrendSummary: "true" },
    },
    ...srItems,
  );

  return el(
    "div",
    {
      className:
        "rounded-2xl border border-slate-700/60 bg-slate-950/65 px-2.5 pt-2 pb-1.5 w-full overflow-hidden",
      attrs: { dir: "ltr", lang: locale },
    },
    svg,
    srSummary,
  );
}

export function buildTrendChart(
  decades: readonly NameInsightsDecade[],
  name: string,
  fallbackRange?: { startYear: number; endYear: number },
): HTMLElement | null;
export function buildTrendChart(
  series: readonly TrendChartSeries[],
  fallbackRange?: { startYear: number; endYear: number },
): HTMLElement | null;
export function buildTrendChart(
  decadesOrSeries: readonly NameInsightsDecade[] | readonly TrendChartSeries[],
  nameOrRange?: string | { startYear: number; endYear: number },
  fallbackRange?: { startYear: number; endYear: number },
): HTMLElement | null {
  if (typeof nameOrRange === "string") {
    return buildSingleSeriesTrendChart(
      decadesOrSeries as readonly NameInsightsDecade[],
      nameOrRange,
      fallbackRange,
    );
  }
  return buildMultiSeriesTrendChart(decadesOrSeries as readonly TrendChartSeries[], nameOrRange);
}
