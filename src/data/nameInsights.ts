/**
 * Lazy-loaded official CBS (למ"ס) demographic & historical trend insights
 * for all 19,734 Israeli first names in `NAMES_DB` (born 1949–2024).
 *
 * Source: Central Bureau of Statistics of Israel (CBS / הלשכה המרכזית לסטטיסטיקה),
 * Media Release 2025/391 — "Current First Names of People Born 1949-2024"
 * (`https://www.cbs.gov.il/he/mediarelease/DocLib/2025/391/11_25_391t1.xlsx`),
 * aggregated across all 8 population × gender sheets (Jewish, Muslim, Christian-Arab,
 * and Druze; Male & Female).
 *
 * The packed JSON payload (`./nameInsightsData.json`) is loaded on demand via
 * dynamic `import()` so initial page load adds 0 KB.
 */

import { normalizeHebrewName, unifyFinalLetters } from "@/engine/normalize";

export interface NameInsightsDecade {
  label: string;
  shortLabel: string;
  startYear: number;
  endYear: number;
  count: number;
}

export interface NameInsights {
  name: string;
  total: number;
  gender: { male: number; female: number };
  sectors: { jewish: number; muslim: number; christian: number; druze: number };
  decades: NameInsightsDecade[];
  peakYear: number | null;
  peakYearCount: number;
}

/**
 * Packed 16-integer tuple layout in `nameInsightsData.json`:
 * [0] male
 * [1] female
 * [2] jewish
 * [3] muslim
 * [4] christian
 * [5] druze
 * [6] peakYearOr0 (0 when all yearly cells are CBS privacy-suppressed `< 5`)
 * [7] peakYearCount
 * [8..15] 8 decade bucket counts (1949-1959 .. 2020-2024)
 */
type PackedInsightRow = readonly number[];

interface DecadeMeta {
  readonly label: string;
  readonly shortLabel: string;
  readonly startYear: number;
  readonly endYear: number;
}

const DECADE_META: readonly DecadeMeta[] = Object.freeze([
  { label: "שנות ה-50", shortLabel: "50׳", startYear: 1949, endYear: 1959 },
  { label: "שנות ה-60", shortLabel: "60׳", startYear: 1960, endYear: 1969 },
  { label: "שנות ה-70", shortLabel: "70׳", startYear: 1970, endYear: 1979 },
  { label: "שנות ה-80", shortLabel: "80׳", startYear: 1980, endYear: 1989 },
  { label: "שנות ה-90", shortLabel: "90׳", startYear: 1990, endYear: 1999 },
  { label: "שנות ה-2000", shortLabel: "2000׳", startYear: 2000, endYear: 2009 },
  { label: "שנות ה-2010", shortLabel: "2010׳", startYear: 2010, endYear: 2019 },
  { label: "2020–2024", shortLabel: "2020+", startYear: 2020, endYear: 2024 },
]);

interface InsightsIndex {
  readonly exact: ReadonlyMap<string, PackedInsightRow>;
  readonly fuzzy: ReadonlyMap<
    string,
    { readonly canonical: string; readonly row: PackedInsightRow }
  >;
}

let indexPromise: Promise<InsightsIndex> | null = null;

function buildIndex(raw: Record<string, PackedInsightRow>): InsightsIndex {
  const exact = new Map<string, PackedInsightRow>();
  const fuzzy = new Map<string, { canonical: string; row: PackedInsightRow }>();

  for (const [canonical, row] of Object.entries(raw)) {
    exact.set(canonical, row);
    const total = (row[0] ?? 0) + (row[1] ?? 0);
    const fuzzyKey = unifyFinalLetters(canonical);
    const existing = fuzzy.get(fuzzyKey);
    const existingTotal = existing ? (existing.row[0] ?? 0) + (existing.row[1] ?? 0) : -1;
    if (!existing || total > existingTotal) {
      fuzzy.set(fuzzyKey, { canonical, row });
    }
  }

  return { exact, fuzzy };
}

function getInsightsIndex(): Promise<InsightsIndex> {
  if (!indexPromise) {
    indexPromise = import("./nameInsightsData.json")
      .then((mod) => buildIndex(mod.default as Record<string, PackedInsightRow>))
      .catch((err) => {
        indexPromise = null;
        throw err;
      });
  }
  return indexPromise;
}

function unpackInsight(canonical: string, row: PackedInsightRow): NameInsights {
  const male = row[0] ?? 0;
  const female = row[1] ?? 0;
  const jewish = row[2] ?? 0;
  const muslim = row[3] ?? 0;
  const christian = row[4] ?? 0;
  const druze = row[5] ?? 0;
  const peakYearOr0 = row[6] ?? 0;
  const peakYearCount = peakYearOr0 > 0 ? (row[7] ?? 0) : 0;

  const decades: NameInsightsDecade[] = DECADE_META.map((meta, idx) => ({
    label: meta.label,
    shortLabel: meta.shortLabel,
    startYear: meta.startYear,
    endYear: meta.endYear,
    count: row[8 + idx] ?? 0,
  }));

  return {
    name: canonical,
    total: male + female,
    gender: { male, female },
    sectors: { jewish, muslim, christian, druze },
    decades,
    peakYear: peakYearOr0 > 0 ? peakYearOr0 : null,
    peakYearCount,
  };
}

function resolveInIndex(
  index: InsightsIndex,
  norm: string,
): { canonical: string; row: PackedInsightRow } | null {
  // 1. Exact normalized match
  const exactRow = index.exact.get(norm);
  if (exactRow) {
    return { canonical: norm, row: exactRow };
  }

  // 2. Bidirectional space <-> hyphen fallback (e.g. "בת-שבע" -> "בת שבע")
  if (norm.includes(" ")) {
    const hyphenKey = norm.replace(/ /g, "-");
    const hyphenRow = index.exact.get(hyphenKey);
    if (hyphenRow) {
      return { canonical: hyphenKey, row: hyphenRow };
    }
  }
  if (norm.includes("-")) {
    const spacedKey = norm.replace(/-/g, " ");
    const spacedRow = index.exact.get(spacedKey);
    if (spacedRow) {
      return { canonical: spacedKey, row: spacedRow };
    }
  }

  // 3. Final-letter unified lookup (e.g. "אברהמ" -> "אברהם")
  const fuzzyHit = index.fuzzy.get(unifyFinalLetters(norm));
  if (fuzzyHit) {
    return fuzzyHit;
  }

  // 4. Bidirectional space <-> hyphen + final-letter unified lookup
  if (norm.includes(" ")) {
    const hyphenFuzzy = index.fuzzy.get(unifyFinalLetters(norm.replace(/ /g, "-")));
    if (hyphenFuzzy) {
      return hyphenFuzzy;
    }
  }
  if (norm.includes("-")) {
    const spacedFuzzy = index.fuzzy.get(unifyFinalLetters(norm.replace(/-/g, " ")));
    if (spacedFuzzy) {
      return spacedFuzzy;
    }
  }

  return null;
}

/**
 * Triggers background loading of the CBS name insights chunk so subsequent
 * `loadNameInsights()` calls resolve immediately from cache.
 */
export function preloadNameInsights(): void {
  void getInsightsIndex().catch(() => {
    // Swallow preload errors; explicit `loadNameInsights` calls will retry.
  });
}

/**
 * Lazy-loads the official CBS 1949–2024 demographic & decade trend insights
 * for a Hebrew first name, returning `null` if the name is not in the dataset.
 */
export async function loadNameInsights(rawName: string): Promise<NameInsights | null> {
  const norm = normalizeHebrewName(rawName);
  if (!norm) return null;

  const index = await getInsightsIndex();
  const hit = resolveInIndex(index, norm);
  if (!hit) return null;

  return unpackInsight(hit.canonical, hit.row);
}
